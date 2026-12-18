import { beforeEach, describe, expect, it, vi } from 'vitest';

const findUnique = vi.fn();
const getUserIdentity = vi.fn();
const getUsdtRate = vi.fn();
const getDynamicProducts = vi.fn();
const getStaticProducts = vi.fn();
const getAgentProductPrices = vi.fn();

vi.mock('../../src/app', () => ({
  prisma: { agentApp: { findUnique } },
}));
vi.mock('../../src/config/env', () => ({
  env: {
    PRICING_AGENT_APP_ID: 139,
    PRICING_OWNER_AGENT_ID: 1474,
    NEXALAYER_DYNAMIC_PRICE_CNY: 1.5,
    PRODUCT_CACHE_TTL_SECONDS: 60,
  },
}));
vi.mock('../../src/utils/crypto', () => ({ decrypt: () => 'password' }));
vi.mock('../../src/gateway/backend-client', () => ({
  getUserIdentity,
  getBackendUserOwner: vi.fn(),
  getUsdtRate,
  getDynamicProducts,
  getStaticProducts,
  getAgentProductPrices,
  getAreaHierarchy: vi.fn(),
}));

describe('openAgent product catalog', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const service = await import('../../src/modules/product/product.service');
    service.clearProductCacheForTests();
    findUnique.mockResolvedValue({ backendUsername: 'pricing', backendPasswordEnc: 'encrypted' });
    getUserIdentity.mockResolvedValue({ token: 'token', agentId: 1474 });
    getUsdtRate.mockResolvedValue({ effective_rate: 7 });
    getDynamicProducts.mockResolvedValue([
      { id: 1, type: 'DYN-1', name: 'Dynamic Proxy', proxyType: 104, price: 1.5, flow: 0, stock: 0, country: 'US', city: '' },
    ]);
    getStaticProducts.mockResolvedValue([
      { id: 0, productId: 'STATIC-SHARED', proxyType: 103, productType: 2, price: 5, stock: 2, status: 1, country: 'US', city: 'New York' },
      { id: 0, productId: 'STATIC-PRICE-MISMATCH', proxyType: 103, productType: 2, price: 33, stock: 2, status: 1, country: 'US', city: 'Chicago' },
      { id: 0, productId: 'INTERNAL-NO-PRICE', proxyType: 103, productType: 1, price: 999, stock: 2, status: 1, country: 'US', city: 'Internal' },
    ]);
    getAgentProductPrices.mockResolvedValue([
      { id: 1, type: 'dynamic', price: 1.5, costPrice: 0, globalPrice: 15 },
      { id: 2, type: 'dynamic', price: 1.5, costPrice: 0, globalPrice: 15 },
      { id: 201, type: 'STATIC-SHARED', price: 5, costPrice: 0, globalPrice: 70 },
      { id: 202, type: 'STATIC-PRICE-MISMATCH', price: 5, costPrice: 0, globalPrice: 33 },
    ]);
  });

  it('uses AgentApp 139 owned by openAgent 1474 and caches upstream reads for 60s', async () => {
    const service = await import('../../src/modules/product/product.service');
    const query = { type: 'all' as const, in_stock: true, limit: 20 };
    const first = await service.listProducts(query);
    const second = await service.listProducts(query);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 139 } });
    expect(getUserIdentity).toHaveBeenCalledTimes(1);
    expect(getDynamicProducts).toHaveBeenCalledTimes(1);
    expect(getUsdtRate).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first).not.toHaveProperty('pricing_owner_agent_id');
    expect(first.cache_ttl_seconds).toBe(60);
    expect(first.items.every((item) => /^[\x20-\x7E]+$/.test(item.name))).toBe(true);
  });

  it('warms dynamic and static catalogs so the first request uses cache', async () => {
    const service = await import('../../src/modules/product/product.service');
    await service.warmProductCache();
    await service.listProducts({ type: 'dynamic', in_stock: true, limit: 20 });
    expect(getDynamicProducts).toHaveBeenCalledTimes(1);
    expect(getStaticProducts).toHaveBeenCalledTimes(1);
  });

  it('serves the last public snapshot even after a long upstream outage', async () => {
    const service = await import('../../src/modules/product/product.service');
    const query = { type: 'all' as const, in_stock: true, limit: 20 };
    const before = await service.listPublicProducts(query);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30 * 60_000);
    getStaticProducts.mockRejectedValueOnce(new Error('temporary upstream failure'));
    try {
      await expect(service.listPublicProducts(query)).resolves.toEqual(before);
      await vi.waitFor(() => expect(getStaticProducts).toHaveBeenCalledTimes(2));
      await expect(service.listPublicProducts(query)).resolves.toEqual(before);
    } finally {
      clock.mockRestore();
    }
  });

  it('treats products returned by the upstream saleable-product query as available', async () => {
    const service = await import('../../src/modules/product/product.service');
    const all = await service.listProducts({ type: 'dynamic', in_stock: false, limit: 20 });
    expect(all.items[0]).toMatchObject({ product_no: 'DYN-1', available: true });
    expect(all.items[0]).not.toHaveProperty('stock');
    expect(getStaticProducts).not.toHaveBeenCalled();
    expect(getAgentProductPrices).not.toHaveBeenCalled();
    const available = await service.listProducts({ type: 'all', country: 'US', in_stock: true, limit: 1 });
    expect(available.items).toHaveLength(1);
    expect(available.next_cursor).not.toBeNull();
    expect(available.items[0]).toMatchObject({ sharing: 'shared', available: true, price: 0.21 });
    expect(available.items.every((item) => /^[\x20-\x7E]+$/.test(item.name))).toBe(true);
  });

  it('uses openAgent prices rather than the ordinary pricing-account prices', async () => {
    const service = await import('../../src/modules/product/product.service');
    const result = await service.listProducts({ type: 'all', in_stock: true, limit: 20 });
    expect(getAgentProductPrices).toHaveBeenCalledWith(1474, [103]);
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ product_no: 'DYN-1', price: 0.21 }),
      expect.objectContaining({ product_no: 'STATIC-SHARED', sharing: 'shared', price: 0.71 }),
    ]));
    expect(result.items.some((item) => item.product_no === 'INTERNAL-NO-PRICE')).toBe(false);
    expect(result.items.some((item) => item.product_no === 'STATIC-PRICE-MISMATCH')).toBe(false);
  });

  it.each(['listProducts', 'listPublicProducts'] as const)(
    '%s whitelists fields and does not expose internal pricing metadata',
    async (method) => {
    const service = await import('../../src/modules/product/product.service');
    const result = await service[method]({ type: 'static', in_stock: true, limit: 20 });
    expect(result).not.toHaveProperty('pricing_owner_agent_id');
    expect(result.items[0]).not.toHaveProperty('proxy_type');
    expect(result.items[0]).not.toHaveProperty('product_type');
    expect(result.items[0]).not.toHaveProperty('projects');
    expect(result.items[0]).not.toHaveProperty('project_required');
    }
  );

  it('hides a dynamic product when the upstream user price differs from the advertised price', async () => {
    getDynamicProducts.mockResolvedValueOnce([
      { id: 1, type: 'DYN-EXPENSIVE', name: 'Dynamic Proxy', proxyType: 104, price: 15, flow: 0, stock: 1000, country: 'US', city: '' },
    ]);
    const service = await import('../../src/modules/product/product.service');
    const result = await service.listProducts({ type: 'dynamic', in_stock: false, limit: 20 });
    expect(result.items).toEqual([]);
  });

  it('uses the ZT product number as the canonical location label', async () => {
    getStaticProducts.mockResolvedValueOnce([
      { id: 0, productId: 'ZT_US_Englewood_5', proxyType: 103, productType: 2, price: 5, stock: 2, status: 1, country: 'US', city: 'LOS_ANGELES' },
    ]);
    getAgentProductPrices.mockResolvedValueOnce([
      { id: 201, type: 'ZT_US_Englewood_5', price: 5, costPrice: 0, globalPrice: 70 },
    ]);
    const service = await import('../../src/modules/product/product.service');
    const result = await service.listProducts({ type: 'static', in_stock: true, limit: 20 });
    expect(result.items[0]).toMatchObject({
      product_no: 'ZT_US_Englewood_5',
      name: 'ENGLEWOOD, US Shared Static Proxy',
      city: 'ENGLEWOOD',
    });
  });

  it('aliases a newly seen ZT_ product number to NL_ on the public catalog', async () => {
    getStaticProducts.mockResolvedValueOnce([
      { id: 0, productId: 'ZT_JP_Shibuya_1', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'JP', city: 'TOKYO' },
    ]);
    getAgentProductPrices.mockResolvedValueOnce([
      { id: 201, type: 'ZT_JP_Shibuya_1', price: 5, costPrice: 0, globalPrice: 70 },
    ]);
    const service = await import('../../src/modules/product/product.service');
    const result = await service.listPublicProducts({ type: 'static', in_stock: true, limit: 20 });
    expect(result.items[0]).toMatchObject({
      product_no: 'NL_JP_Shibuya_1',
      name: 'SHIBUYA, JP Dedicated Static Residential (ISP) Proxy',
      city: 'SHIBUYA',
    });
  });

  it('humanizes raw upstream geo codes and omits nationwide/placeholder codes in product names while preserving city_code', async () => {
    getStaticProducts.mockResolvedValueOnce([
      { id: 0, productId: 'ids_dk-sv_gqc3zgsbg', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'DK', city: 'DNK000000' },
      { id: 0, productId: 'ids_ro_gqc3zg3fw', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'RO', city: 'ROU000000' },
      { id: 0, productId: '203265624547472c8ba5dadfb2fbbd05', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'DE', city: 'DEU000FFO' },
      { id: 0, productId: '67ebedea890e4b42bf129ab35a78789c', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'JP', city: 'JPN000013' },
      { id: 0, productId: 'e57047b5c8c64fcebba3e5d299a68be1', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'BR', city: 'BRA0000RJ' },
      { id: 0, productId: 'c08e3591504e4680896e184b743a4a2a', proxyType: 103, productType: 1, price: 5, stock: 2, status: 1, country: 'AU', city: '-' },
    ]);
    getAgentProductPrices.mockResolvedValueOnce([
      { id: 201, type: 'ids_dk-sv_gqc3zgsbg', price: 5, costPrice: 0, globalPrice: 70 },
      { id: 202, type: 'ids_ro_gqc3zg3fw', price: 5, costPrice: 0, globalPrice: 70 },
      { id: 203, type: '203265624547472c8ba5dadfb2fbbd05', price: 5, costPrice: 0, globalPrice: 70 },
      { id: 204, type: '67ebedea890e4b42bf129ab35a78789c', price: 5, costPrice: 0, globalPrice: 70 },
      { id: 205, type: 'e57047b5c8c64fcebba3e5d299a68be1', price: 5, costPrice: 0, globalPrice: 70 },
      { id: 206, type: 'c08e3591504e4680896e184b743a4a2a', price: 5, costPrice: 0, globalPrice: 70 },
    ]);
    const service = await import('../../src/modules/product/product.service');
    const result = await service.listPublicProducts({ type: 'static', in_stock: true, limit: 20 });
    expect(result.items).toEqual([
      expect.objectContaining({ product_no: 'ids_dk-sv_gqc3zgsbg', name: 'DK Dedicated Static Residential (ISP) Proxy', city: 'DNK000000', city_code: 'DNK000000' }),
      expect.objectContaining({ product_no: 'ids_ro_gqc3zg3fw', name: 'RO Dedicated Static Residential (ISP) Proxy', city: 'ROU000000', city_code: 'ROU000000' }),
      expect.objectContaining({ product_no: '203265624547472c8ba5dadfb2fbbd05', name: 'Frankfurt, DE Dedicated Static Residential (ISP) Proxy', city: 'DEU000FFO', city_code: 'DEU000FFO' }),
      expect.objectContaining({ product_no: '67ebedea890e4b42bf129ab35a78789c', name: 'Tokyo, JP Dedicated Static Residential (ISP) Proxy', city: 'JPN000013', city_code: 'JPN000013' }),
      expect.objectContaining({ product_no: 'e57047b5c8c64fcebba3e5d299a68be1', name: 'BR Dedicated Static Residential (ISP) Proxy', city: 'BRA0000RJ', city_code: 'BRA0000RJ' }),
      expect.objectContaining({ product_no: 'c08e3591504e4680896e184b743a4a2a', name: 'AU Dedicated Static Residential (ISP) Proxy', city: '-', city_code: '-' }),
    ]);
  });
});
