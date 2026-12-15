import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUsdtRecharge, getTransactions } from '../../src/modules/billing/billing.service';

const mocks = vi.hoisted(() => ({
  getTransactions: vi.fn(),
  getUsdtRate: vi.fn(),
  createUsdtRechargeOrder: vi.fn(),
}));

vi.mock('../../src/app', () => ({
  prisma: {
    agentApp: {
      findUnique: vi.fn().mockResolvedValue({
        backendUserId: 3,
        backendUsername: 'test',
        backendPasswordEnc: 'encrypted',
      }),
    },
    agentUsageRecord: { create: vi.fn(async () => undefined) },
  },
}));
vi.mock('../../src/utils/crypto', () => ({ decrypt: () => 'local-test' }));
vi.mock('../../src/gateway/backend-client', () => ({
  ...mocks,
  getUserToken: vi.fn().mockResolvedValue('test-token'),
}));

describe('USDT recharge minimum', () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    mocks.getUsdtRate.mockResolvedValue({ effective_rate: 6.6354 });
    mocks.createUsdtRechargeOrder.mockResolvedValue({ order_id: 'test-order' });
  });

  it.each([
    [10, 66.36],
    [20, 132.71],
  ])('converts $%i without going below the minimum', async (usd, cny) => {
    expect((await createUsdtRecharge(42, usd)).source).toBe('usdt');

    expect(mocks.createUsdtRechargeOrder).toHaveBeenCalledExactlyOnceWith('test-token', cny);
  });
});

vi.mock('../../src/modules/billing/pancake', () => ({
  checkoutAmounts: async () => new Map([['NL' + 'a'.repeat(30), 12.34]]),
}));

it('separates funding sources without relabeling admin adjustments', async () => {
  mocks.getUsdtRate.mockResolvedValue({ effective_rate: 7 });
  mocks.getTransactions.mockResolvedValue({ total: 3, items: [
    { type: 'cash_recharge', order_no: 'NL' + 'a'.repeat(30), amount: 80, balance: 80 },
    { type: 'cash_recharge', order_no: 'USDT20261215154000ABCDEF01', amount: 70, balance: 150 },
    { type: 'cash_recharge', remark: 'Manual', amount: 7, balance: 157 },
  ] });
  const { items } = await getTransactions(42, 1, 50);
  expect(items.map(t => [t.source, t.amount_usd])).toEqual([
    ['waffo', 12.34], ['usdt', 10], ['backend', 1],
  ]);
});
