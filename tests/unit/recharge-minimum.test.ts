import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRecharge } from '../../src/modules/billing/billing.service';

const mocks = vi.hoisted(() => ({
  getUsdtRate: vi.fn(),
  createUsdtRechargeOrder: vi.fn(),
}));

vi.mock('../../src/app', () => ({
  prisma: {
    agentApp: {
      findUnique: vi.fn().mockResolvedValue({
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
  beforeEach(() => {
    mocks.getUsdtRate.mockResolvedValue({ effective_rate: 6.6354 });
    mocks.createUsdtRechargeOrder.mockResolvedValue({ order_id: 'test-order' });
  });

  it.each([
    [10, 66.36],
    [20, 132.71],
  ])('converts $%i without going below the minimum', async (usd, cny) => {
    await createRecharge(42, usd);

    expect(mocks.createUsdtRechargeOrder).toHaveBeenCalledExactlyOnceWith('test-token', cny);
  });
});
