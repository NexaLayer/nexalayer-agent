import NodeCache from 'node-cache';
import { prisma } from '../../app';
import { decrypt } from '../../utils/crypto';
import { AppError } from '../../utils/response';
import { ERROR_CODES } from '../../config/constants';
import { env } from '../../config/env';
import * as backend from '../../gateway/backend-client';
import type { ListProductsQuery } from './product.schema';
import {
  getOpenAgentPriceMap,
  getOpenAgentDynamicPrice,
  findOpenAgentPrice,
  isDynamicProfitMode,
  isStaticProfitMode,
  getDynamicProfitUsd,
  getStaticProfitUsd,
  usdWithProfit,
} from './agent-pricing';
import { canonicalStaticCity } from '../session/session-policy';
import { toPublicProductNo } from './public-product-no';
import { codeToEnglishName } from '../nl-agent/geo-mapping';

const productCache = new NodeCache({
  stdTTL: env.PRODUCT_CACHE_TTL_SECONDS,
  checkperiod: env.PRODUCT_CACHE_TTL_SECONDS,
  useClones: true,
});

const catalogRetryAfter = new Map<string, number>();
const catalogRefreshes = new Map<
  string,
  Promise<ProductListItem[]>
>();

type CatalogCacheEntry = {
  items: ProductListItem[];
  refreshedAt: number;
};

export type ProductListItem = {
  product_no: string;
  name: string;
  type: 'dynamic' | 'static';
  sharing: 'exclusive' | 'shared';
  available: boolean;
  price: number;
  currency: 'USD';
  unit: string;
  country?: string;
  city?: string;
  city_code?: string;
  duration?: number;
  duration_unit?: number;
  stock?: number;
  proxy_type?: number;
  product_type?: number | string;
  project_required?: boolean;
  projects?: Record<string, unknown>[];
};

type SafeProductListItem = Pick<
  ProductListItem,
  | 'product_no'
  | 'name'
  | 'type'
  | 'sharing'
  | 'available'
  | 'price'
  | 'currency'
  | 'unit'
  | 'country'
  | 'city'
  | 'stock'
  | 'city_code'
  | 'duration'
  | 'duration_unit'
>;

function toSafeProductListItem(
  product: ProductListItem
): SafeProductListItem {
  return {
    product_no: product.product_no,
    name: product.name,
    type: product.type,
    sharing: product.sharing,
    available: product.available,
    price: product.price,
    currency: product.currency,
    unit: product.unit,
    ...(product.country ? { country: product.country } : {}),
    ...(product.city ? { city: product.city } : {}),
    ...(product.city_code ? { city_code: product.city_code } : {}),
    ...(product.duration === undefined ? {} : { duration: product.duration, duration_unit: product.duration_unit }),
    ...(product.stock === undefined
      ? {}
      : { stock: product.stock }),
  };
}

async function getPricingToken(): Promise<string> {
  const cached = productCache.get<string>('pricing-token');
  if (cached) return cached;
  const agent = await prisma.agentApp.findUnique({
    where: { id: env.PRICING_AGENT_APP_ID },
  });
  if (!agent?.backendUsername || !agent.backendPasswordEnc) {
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Pricing account is not configured');
  }
  const identity = await backend.getUserIdentity(
    agent.backendUsername,
    decrypt(agent.backendPasswordEnc)
  );
  const owner = identity.agentId === undefined
    ? await backend.getBackendUserOwner(agent.backendUsername)
    : { agentId: identity.agentId };
  if (owner.agentId !== env.PRICING_OWNER_AGENT_ID) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Pricing account owner does not match the configured reseller'
    );
  }
  productCache.set('pricing-token', identity.token, 300);
  return identity.token;
}

async function getExchangeRate(userToken: string): Promise<number> {
  const cached = productCache.get<number>('usd-cny-rate');
  if (cached) return cached;
  const rate = await backend.getUsdtRate(userToken);
  const exchangeRate = Number(rate.effective_rate ?? rate.rate);
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Backend exchange rate is unavailable');
  }
  productCache.set('usd-cny-rate', exchangeRate, 300);
  return exchangeRate;
}

function formatDisplayCity(rawCity?: string): string | undefined {
  const trimmed = rawCity?.trim();
  if (!trimmed || /^[-–—]+$/.test(trimmed)) return undefined;
  const upper = trimmed.toUpperCase();
  // Nationwide region codes (e.g. DNK000000, ROU000000) should not appear as raw city codes in names.
  if (/^[A-Z]{3}0{6}$/.test(upper)) return undefined;
  // Raw upstream 9-char geo codes (e.g. DEU000FFO, JPN000013, BRA0000RJ): translate if known, otherwise omit.
  if (/^[A-Z]{3}0[A-Z0-9]{5}$/.test(upper)) {
    return codeToEnglishName(upper);
  }
  return trimmed;
}

function englishStaticName(product: {
  productId: string;
  country?: string;
  city?: string;
  productType?: number | string;
}): string {
  const ztLocation = product.productId.match(/^ZT_([A-Z]{2})_(.+)_\d+$/);
  const city = ztLocation
    ? ztLocation[2].replace(/_/g, ' ').trim().toUpperCase()
    : formatDisplayCity(product.city);
  const country = ztLocation ? ztLocation[1] : product.country;
  const location = [city, country]
    .filter((part): part is string => Boolean(part && /^[\x20-\x7E]+$/.test(part)))
    .join(', ');
  const isShared = product.productType === 2 || product.productType === '2';
  const suffix = isShared
    ? 'Shared Static Proxy'
    : 'Dedicated Static Residential (ISP) Proxy';
  return `${location ? `${location} ` : ''}${suffix}`;
}

async function loadCatalog(
  type: ListProductsQuery['type']
): Promise<ProductListItem[]> {
  const cacheKey = `open-agent-catalog:${type}`;
  const cached = productCache.get<CatalogCacheEntry>(cacheKey);
  if (cached) {
    if (
      Date.now() - cached.refreshedAt >
      env.PRODUCT_CACHE_TTL_SECONDS * 1000 &&
      Date.now() >= (catalogRetryAfter.get(cacheKey) ?? 0)
    ) {
      void refreshCatalog(type, cacheKey).catch((error) => {
        console.error(
          `[products] background refresh failed for ${type}:`,
          (error as Error).message
        );
      });
    }
    return cached.items;
  }
  return refreshCatalog(type, cacheKey);
}

async function refreshCatalog(
  type: ListProductsQuery['type'],
  cacheKey: string
): Promise<ProductListItem[]> {
  const running = catalogRefreshes.get(cacheKey);
  if (running) return running;

  const refresh = fetchCatalog(type)
    .catch((error: unknown) => {
      catalogRetryAfter.set(cacheKey, Date.now() + env.PRODUCT_CACHE_TTL_SECONDS * 1000);
      throw error;
    })
    .finally(() => {
      catalogRefreshes.delete(cacheKey);
    });
  catalogRefreshes.set(cacheKey, refresh);
  return refresh;
}

async function fetchCatalog(
  type: ListProductsQuery['type']
): Promise<ProductListItem[]> {

  const userToken = await getPricingToken();
  const includeDynamic = type !== 'static';
  const includeStatic = type !== 'dynamic';
  const dynamicProfitMode = isDynamicProfitMode();
  const staticProfitMode = isStaticProfitMode();
  const dynamicProfitUsd = getDynamicProfitUsd();
  const staticProfitUsd = getStaticProfitUsd();
  const [exchangeRate, dynamicProducts, staticProducts, agentPrices] = await Promise.all([
    getExchangeRate(userToken),
    includeDynamic ? backend.getDynamicProducts(userToken) : Promise.resolve([]),
    includeStatic ? backend.getStaticProducts(userToken) : Promise.resolve([]),
    includeStatic && !staticProfitMode ? getOpenAgentPriceMap([103]) : Promise.resolve(new Map()),
  ]);

  const items: ProductListItem[] = [
    ...dynamicProducts.flatMap((product) => {
      if (!(product.price > 0)) return [];
      let upstreamPriceCny = product.price;
      if (!dynamicProfitMode) {
        const configured = getOpenAgentDynamicPrice();
        // IPProxy recalculates the user's dynamic price at order time. Do not
        // advertise a configured NexaLayer price unless the authenticated
        // pricing account sees the same upstream unit price.
        if (Math.abs(product.price - configured) > 0.0001) return [];
        upstreamPriceCny = configured;
      }
      return [{
      product_no: product.type,
      name: product.name,
      type: 'dynamic' as const,
      sharing: 'shared' as const,
      // The standard upstream endpoint already filters disabled/inactive
      // products. Dynamic traffic is quota-based and does not use the static
      // inventory column, which is normally zero for dynamic_2.
      available: true,
      price: usdWithProfit(upstreamPriceCny, exchangeRate, dynamicProfitUsd),
      currency: 'USD' as const,
      unit: 'GB',
      country: product.country || undefined,
      city: product.city || undefined,
      proxy_type: product.proxyType,
      }];
    }),
    ...staticProducts.flatMap((product) => {
      if (!(product.price > 0)) return [];
      let upstreamPriceCny = product.price;
      if (!staticProfitMode) {
        const price = findOpenAgentPrice(
          product.id,
          [product.productId],
          agentPrices
        );
        if (price === undefined) return [];
        // IPProxy does not inherit AgentPrice as an ordinary user's sale price.
        // Until the child user has a matching UserPrice, the order endpoint will
        // replace our displayed price with its (usually higher) user/global price.
        // Never advertise a product that cannot be charged at the shown price.
        if (Math.abs(product.price - price) > 0.0001) return [];
        upstreamPriceCny = price;
      }
      return [{
      product_no: toPublicProductNo(product.productId),
      name: englishStaticName(product),
      type: 'static' as const,
      sharing: product.productType === 2 || product.productType === '2'
        ? 'shared' as const
        : 'exclusive' as const,
      available: product.status === 1 && product.stock > 0,
      price: usdWithProfit(upstreamPriceCny, exchangeRate, staticProfitUsd),
      currency: 'USD' as const,
      unit: 'month',
      stock: product.stock,
      country: product.country || undefined,
      city: canonicalStaticCity(product.productId, product.city) || undefined,
      city_code: product.city || undefined,
      duration: product.duration,
      duration_unit: product.unit,
      proxy_type: product.proxyType,
      product_type: product.productType,
      project_required: Boolean(product.projectList?.length),
      projects: product.projectList,
      }];
    }),
  ];
  const refreshedAt = Date.now();
  productCache.set(`open-agent-catalog:${type}`, { items, refreshedAt }, 0);
  if (type === 'all') {
    for (const subset of ['dynamic', 'static'] as const) {
      productCache.set(`open-agent-catalog:${subset}`, {
        items: items.filter((item) => item.type === subset),
        refreshedAt,
      }, 0);
    }
  }
  return items;
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const value = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Number.isInteger(value) && value >= 0) return value;
  } catch {
    // Converted to a public validation error below.
  }
  throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid product cursor');
}

export async function listProducts(query: ListProductsQuery) {
  const country = (query.country ?? query.country_code)?.toLowerCase();
  const filtered = (await loadCatalog(query.type)).filter((product) => {
    if (query.type !== 'all' && product.type !== query.type) return false;
    if (query.in_stock && !product.available) return false;
    if (
      country &&
      ![product.country, product.city]
        .filter(Boolean)
        .some((value) => value!.toLowerCase() === country)
    ) return false;
    return true;
  });
  const offset = decodeCursor(query.cursor);
  const items = filtered
    .slice(offset, offset + query.limit)
    .map(toSafeProductListItem);
  const nextOffset = offset + items.length;
  return {
    items,
    next_cursor:
      nextOffset < filtered.length
        ? Buffer.from(String(nextOffset)).toString('base64url')
        : null,
    total: filtered.length,
    cache_ttl_seconds: env.PRODUCT_CACHE_TTL_SECONDS,
  };
}

export async function listPublicProducts(query: ListProductsQuery) {
  return listProducts(query);
}

export async function listRegions(_agentId: number) {
  const hierarchy = await backend.getAreaHierarchy(await getPricingToken());
  const items = hierarchy.areas.map((area) => ({
    code: area.areaCode,
    name: area.areaName,
    countries: area.countries.map((country) => ({
      code: country.countryCode,
      name: country.countryName,
      cities: country.cities.map((city) => ({
        code: city.cityCode,
        name: city.cityName,
      })),
    })),
  }));
  const staticProducts = await loadCatalog('static').catch(() => []);
  return {
    items,
    static_locations: staticProducts.filter((product) => product.country).map((product) => ({
      product_no: product.product_no,
      country_code: product.country,
      city_code: product.city_code ?? null,
    })),
  };
}

export function clearProductCacheForTests(): void {
  productCache.flushAll();
  catalogRefreshes.clear();
  catalogRetryAfter.clear();
}

export async function warmProductCache(): Promise<void> {
  await loadCatalog('all');
}
