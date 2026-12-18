import { beforeEach, describe, expect, it, vi } from 'vitest';

const getDynamicProducts = vi.fn();
const getStaticProducts = vi.fn();
vi.mock('../../src/app', () => ({ prisma: {} }));
vi.mock('../../src/utils/crypto', () => ({ encrypt: vi.fn(), decrypt: vi.fn() }));
vi.mock('../../src/gateway/backend-client', () => ({ getDynamicProducts, getStaticProducts }));
vi.mock('../../src/modules/product/agent-pricing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/product/agent-pricing')>();
  return {
    ...actual,
    getOpenAgentDynamicPrice: () => 1.5,
    getOpenAgentPriceMap: vi.fn(),
    resolveOpenAgentPrice: vi.fn(() => 5),
    isDynamicProfitMode: () => false,
    isStaticProfitMode: () => false,
  };
});

describe('session product lookup errors', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns PRODUCT_NOT_FOUND for an unknown dynamic product', async () => {
    getDynamicProducts.mockResolvedValue([]);
    const { lookupProductInfo } = await import('../../src/modules/session/session.service');
    await expect(lookupProductInfo('token', 'missing', 'dynamic')).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
  });

  it('returns PRODUCT_NOT_FOUND for an unknown static product', async () => {
    getStaticProducts.mockResolvedValue([]);
    const { lookupProductInfo } = await import('../../src/modules/session/session.service');
    await expect(lookupProductInfo('token', 'missing', 'static')).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
  });

  it('accepts a dynamic product returned by the upstream saleable-product query', async () => {
    getDynamicProducts.mockResolvedValue([
      { type: 'dynamic_2', backendProductNo: 'out_dynamic_ipweb', proxyType: 104, price: 1.5, flow: 0, stock: 1000, duration: 30, unit: 1 },
    ]);
    const { lookupProductInfo } = await import('../../src/modules/session/session.service');
    await expect(lookupProductInfo('token', 'dynamic_2', 'dynamic')).resolves.toMatchObject({
      backendProductNo: 'out_dynamic_ipweb',
      price: 1.5,
    });
  });

  it('resolves an internal product number stored by a legacy dynamic session', async () => {
    getDynamicProducts.mockResolvedValue([
      { type: 'dynamic_2', backendProductNo: 'out_dynamic_ipweb', proxyType: 104, price: 15 },
    ]);
    const { lookupProductInfo } = await import('../../src/modules/session/session.service');
    await expect(lookupProductInfo('token', 'out_dynamic_ipweb', 'dynamic', { checkPrice: false }))
      .resolves.toMatchObject({ backendProductNo: 'out_dynamic_ipweb' });
  });

  it('rejects dynamic purchase when upstream would charge more than the advertised price', async () => {
    getDynamicProducts.mockResolvedValue([
      { type: 'dynamic_2', backendProductNo: 'out_dynamic_ipweb', proxyType: 104, price: 15, flow: 0, stock: 1000, duration: 30, unit: 1 },
    ]);
    const { lookupProductInfo } = await import('../../src/modules/session/session.service');
    await expect(lookupProductInfo('token', 'dynamic_2', 'dynamic')).rejects.toMatchObject({
      code: 'PRICE_MISMATCH',
    });
  });

  it('resolves a public NL_ alias to the upstream ZT_ static product', async () => {
    getStaticProducts.mockResolvedValue([
      {
        productId: 'ZT_JP_Shibuya_1',
        id: 0,
        status: 1,
        stock: 2,
        price: 5,
        proxyType: 103,
        flow: 0,
        duration: 30,
        unit: 1,
      },
    ]);
    const { lookupProductInfo } = await import('../../src/modules/session/session.service');
    await expect(lookupProductInfo('token', 'NL_JP_Shibuya_1', 'static')).resolves.toMatchObject({
      backendProductNo: 'ZT_JP_Shibuya_1',
      price: 5,
    });
    await expect(lookupProductInfo('token', 'ZT_JP_Shibuya_1', 'static')).resolves.toMatchObject({
      backendProductNo: 'ZT_JP_Shibuya_1',
    });
  });
});
