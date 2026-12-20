import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUsdtRecharge, createUsdcRecharge, checkRechargeStatus, getTransactions } from '../../src/modules/billing/billing.service';

const mocks = vi.hoisted(() => ({
  getUsdcRate: vi.fn(),
  createUsdcRechargeOrder: vi.fn(),
  checkUsdcOrderStatus: vi.fn(),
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
  mocks.getTransactions.mockResolvedValue({ total: 4, items: [
    { type: 'cash_recharge', order_no: 'NL' + 'a'.repeat(30), amount: 80, balance: 80 },
    { type: 'cash_recharge', order_no: 'USDT20261215154000ABCDEF01', amount: 70, balance: 150 },
    { type: 'cash_recharge', order_no: 'USDC20261215154000ABCDEF01', amount: 70, balance: 220 },
    { type: 'cash_recharge', remark: 'Manual', amount: 7, balance: 157 },
  ] });
  const { items } = await getTransactions(42, 1, 50);
  expect(items.map(t => [t.source, t.amount_usd])).toEqual([
    ['waffo', 12.34], ['usdt', 10], ['usdc', 10], ['backend', 1],
  ]);
});

describe('Base USDC top-up', () => {
  const invoice = {
    order_id: 'USDC20261220154000ABCDEF01',
    network: 'Base', currency: 'USDC', amount_usdc: '10.03',
    wallet_address: '0x' + 'a'.repeat(40), usdc_rate: 6.6154,
    created_at: '2026-12-20 15:40:00', expire_at: '2026-12-27T15:40:00.000000Z',
    min_amount_usdc: 10,
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUsdcRate.mockResolvedValue({ effective_rate: 6.6154, min_amount_cny: 66.16, scanner_recent: true });
    mocks.createUsdcRechargeOrder.mockResolvedValue(invoice);
  });
  it('uses the USDC minimum and preserves the exact transfer amount', async () => {
    expect(await createUsdcRecharge(42, 10)).toMatchObject({
      source: 'usdc', payment_currency: 'USDC', network: 'Base', status: 'pending',
      amount_usdc: '10.03', currency: 'USD', amount_usd: 10,
    });
    expect(mocks.createUsdcRechargeOrder).toHaveBeenCalledExactlyOnceWith('test-token', 66.16);
    expect(mocks.createUsdtRechargeOrder).not.toHaveBeenCalled();
  });
  it('normalizes legacy UTC timestamps on both create and status', async () => {
    const raw = { ...invoice, expire_at: '2026-12-27 01:20:45' };
    mocks.createUsdcRechargeOrder.mockResolvedValue(raw);
    mocks.checkUsdcOrderStatus.mockResolvedValue({
      ...raw, status: 'pending', confirmations: 0, transaction_hash: null,
    });
    expect(await createUsdcRecharge(42, 10)).toMatchObject({
      created_at: '2026-12-20T15:40:00Z', expire_at: '2026-12-27T01:20:45Z',
    });
    expect(await checkRechargeStatus(42, invoice.order_id)).toMatchObject({
      expire_at: '2026-12-27T01:20:45Z',
    });
  });
  it.each([false, undefined])('does not request payment without recent scan evidence (%s)', async recent => {
    mocks.getUsdcRate.mockResolvedValue({ effective_rate: 6.6154, min_amount_cny: 66.16, scanner_recent: recent });
    await expect(createUsdcRecharge(42, 10)).rejects.toThrow('confirmation is delayed');
    expect(mocks.createUsdcRechargeOrder).not.toHaveBeenCalled();
  });
  it('rejects underpayment before calling the backend', async () => {
    await expect(createUsdcRecharge(42, 9.99)).rejects.toThrow();
    expect(mocks.createUsdcRechargeOrder).not.toHaveBeenCalled();
  });
  it.each([{ network: 'TRON' }, { wallet_address: 'invalid' }, { amount_usdc: '0' }])(
    'never displays an invalid payment instruction %o', async invalid => {
      mocks.createUsdcRechargeOrder.mockResolvedValue({ ...invoice, ...invalid });
      await expect(createUsdcRecharge(42, 10)).rejects.toThrow('Invalid Base USDC invoice');
    });
  it.each(['pending', 'detected', 'confirmed', 'manual_review', 'cancelled'])(
    'returns %s without exposing internal diagnostics', async status => {
      mocks.checkUsdcOrderStatus.mockResolvedValue({
        order_id: invoice.order_id, status, amount_usdc: '10.03', confirmations: 2,
        expire_at: invoice.expire_at, transaction_hash: null, failure_reason: 'internal',
        scan_error: status === 'pending' ? 'RPC_TEMPORARILY_UNAVAILABLE' : null,
      });
      const result = await checkRechargeStatus(42, invoice.order_id);
      expect(mocks.checkUsdcOrderStatus).toHaveBeenCalledWith('test-token', invoice.order_id);
      expect(result).toMatchObject({ source: 'usdc', status, scan_pending: status === 'pending' });
      expect(result).not.toHaveProperty('failure_reason');
    });
  it('rejects unexpected status order IDs', async () => {
    mocks.checkUsdcOrderStatus.mockResolvedValue({
      ...invoice, order_id: 'USDC20261220154000FFFFFFFF', confirmations: 0, status: 'pending', transaction_hash: null,
    });
    await expect(checkRechargeStatus(42, invoice.order_id)).rejects.toThrow('Invalid USDC order status');
  });
});
