/**
 * Public catalog product_no aliases.
 *
 * The live catalog is pulled from upstream, and static items historically
 * used product.productId as the public product_no. Those IDs often start
 * with the ZT_ supplier prefix. Developers and models read
 * GET /v1/public/products, so newly published numbers must not expose
 * that brand. SKUs already published on the public catalog as of 2026-11-30,
 * including inventory that later rotated out, keep their current product_no
 * so existing clients keep working.
 */

export const GRANDFATHERED_PUBLIC_PRODUCT_NOS: ReadonlySet<string> = new Set([
  'ZT_AE_Dubai_1',
  'ZT_AE_Dubai_2',
  'ZT_DE_Frankfurt am Main_1',
  'ZT_JP_Asagaya-minami_1',
  'ZT_US_Los Angeles_2',
  'ZT_US_Englewood_4',
  'ZT_US_Englewood_6',
  'ZT_US_Englewood_7',
  'ZT_US_Los Angeles_3',
  'ZT_US_Los Angeles_4',
  'ZT_US_Los Angeles_5',
  'ZT_ZZ_Any_1',
  'ZT_US_Houston_1',
  'ZT_US_Englewood_1',
  'ZT_US_Englewood_2',
  'ZT_US_Englewood_3',
  'ZT_US_Englewood_5',
  'ZT_US_Los Angeles_7',
  'ZT_US_Murray_1',
  'ZT_US_New York City_1',
  'ZT_US_New York City_2',
  'ZT_US_Seattle_1',
]);

const SUPPLIER_BRAND_PREFIX = 'ZT_';
const PUBLIC_PREFIX = 'NL_';

export function toPublicProductNo(upstreamId: string): string {
  if (GRANDFATHERED_PUBLIC_PRODUCT_NOS.has(upstreamId)) {
    return upstreamId;
  }
  if (upstreamId.startsWith(SUPPLIER_BRAND_PREFIX)) {
    return PUBLIC_PREFIX + upstreamId.slice(SUPPLIER_BRAND_PREFIX.length);
  }
  return upstreamId;
}

/** IDs a client may send that should resolve to this upstream product. */
export function acceptedProductNos(upstreamId: string): string[] {
  const nos = [upstreamId];
  if (upstreamId.startsWith(SUPPLIER_BRAND_PREFIX)) {
    nos.push(PUBLIC_PREFIX + upstreamId.slice(SUPPLIER_BRAND_PREFIX.length));
  }
  return nos;
}

export function matchesPublicOrUpstream(
  requested: string,
  upstreamId: string
): boolean {
  return acceptedProductNos(upstreamId).includes(requested);
}
