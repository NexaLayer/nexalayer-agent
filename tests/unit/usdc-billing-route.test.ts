import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { billingRoutes } from '../../src/modules/billing/billing.routes';
import { registerIdempotencyPersistence } from '../../src/middleware/idempotency';

const state = vi.hoisted(() => ({
  invoice: vi.fn(),
  status: vi.fn(),
  records: new Map<string, Record<string, unknown>>(),
}));
vi.mock('../../src/app', () => ({
  prisma: {
    agentIdempotencyKey: {
      findUnique: async ({ where }: any) => state.records.get(where.uq_agent_idempotency.idempotencyKey),
      create: async ({ data }: any) => {
        state.records.set(data.idempotencyKey, data);
        return { id: data.idempotencyKey };
      },
      update: async ({ where, data }: any) =>
        state.records.set(where.id, { ...state.records.get(where.id), ...data }),
    },
  },
}));
vi.mock('../../src/middleware/auth.middleware', () => ({
  authGuard: async (req: any) => { req.agentContext = { agentId: 42 }; },
  rejectDemoMutation: async (req: any, reply: any) => {
    if (req.headers.demo) return reply.code(403).send({});
  },
}));
vi.mock('../../src/modules/billing/billing.service', () => ({
  createUsdcRecharge: state.invoice,
  checkRechargeStatus: state.status,
}));

it('guards Base checkout, replays a matching request, and forwards the owner on status reads', async () => {
  const app = Fastify();
  registerIdempotencyPersistence(app);
  await app.register(billingRoutes, { prefix: '/v1/billing' });
  const url = '/v1/billing/recharge/usdc';
  const headers = { 'idempotency-key': 'invoice-01' };
  const payload = { amount_usd: 10 };
  const order_id = 'USDC20261220154000ABCDEF01';
  state.invoice.mockResolvedValue({ order_id, amount_usdc: '10.02' });
  state.status.mockResolvedValue({ order_id, status: 'detected' });
  try {
    const demo = await app.inject({ method: 'POST', url, payload, headers: { ...headers, demo: 'true' } });
    expect(demo.statusCode).toBe(403);
    const invoice = await app.inject({ method: 'POST', url, payload, headers });
    expect(invoice.statusCode).toBe(201);
    const replay = await app.inject({ method: 'POST', url, payload, headers });
    expect(replay.json()).toEqual(invoice.json());
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(state.invoice).toHaveBeenCalledExactlyOnceWith(42, 10);
    const check = await app.inject({ method: 'GET', url: '/v1/billing/recharge/' + order_id + '/status' });
    expect(check.json().data.status).toBe('detected');
    expect(state.status).toHaveBeenCalledExactlyOnceWith(42, order_id);
  } finally {
    await app.close();
  }
});
