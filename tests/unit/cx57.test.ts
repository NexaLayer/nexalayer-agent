import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { safeActivityParameters } from '../../src/modules/support/activity-reason';
import { assertStaticOrderTerms } from '../../src/modules/session/session-policy';

const { createRecharge, records } = vi.hoisted(() => ({
  createRecharge: vi.fn(async () => ({ order_id: 'mock-order', status: 'pending' })),
  records: new Map<string, { id: bigint; idempotencyKey: string; responseStatus?: number; responseBody?: unknown }>(),
}));
vi.mock('../../src/modules/billing/billing.service', () => ({ createRecharge }));
vi.mock('../../src/app', () => ({
  prisma: {
    agentIdempotencyKey: {
      findUnique: async ({ where }: any) => records.get(where.uq_agent_idempotency.idempotencyKey),
      create: async ({ data }: any) => {
        if (records.has(data.idempotencyKey)) throw new Error('duplicate key');
        const record = { ...data, id: 1n };
        records.set(data.idempotencyKey, record);
        return record;
      },
      update: async ({ data }: any) => {
        Object.assign([...records.values()][0], data);
      },
    },
  },
}));

describe('CX-57 customer regressions', () => {
  it('sends one recharge response and does not call upstream again for an idempotent replay', async () => {
    const { handleRecharge } = await import('../../src/modules/billing/billing.controller');
    const { idempotencyGuard, registerIdempotencyPersistence } = await import('../../src/middleware/idempotency');
    const { registerErrorHandler } = await import('../../src/middleware/error-handler');
    const app = Fastify();
    const sent = vi.fn();
    const errors = vi.fn();
    registerErrorHandler(app);
    registerIdempotencyPersistence(app);
    app.addHook('onRequest', async (request) => {
      request.agentContext = { agentId: 1, apiKey: 'mock-key', permissions: [] };
    });
    app.addHook('onError', async (_request, _reply, error) => { errors(error); });
    app.addHook('onSend', async (_request, _reply, payload) => { sent(); return payload; });
    app.post('/v1/billing/recharge', { preHandler: idempotencyGuard }, handleRecharge);
    const request = {
      method: 'POST' as const,
      url: '/v1/billing/recharge',
      headers: { 'idempotency-key': 'mock-idempotency-key' },
      payload: { amount_usd: 20 },
    };
    try {
      const first = await app.inject(request);
      const replay = await app.inject(request);
      expect(first.statusCode).toBe(201);
      expect(replay.statusCode).toBe(201);
      expect(replay.headers['x-idempotent-replay']).toBe('true');
      expect(replay.json()).toEqual(first.json());
      expect(createRecharge).toHaveBeenCalledTimes(1);
      expect(sent).toHaveBeenCalledTimes(2);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects missing or incompatible locations and terms, and accepts the catalog term', () => {
    const product = { country: 'JP', city: 'TOKYO', duration: 1, unit: 3 };
    for (const input of [
      {},
      { country_code: 'US' },
      { country_code: 'JP', city_code: 'OSAKA' },
      { country_code: 'JP', duration: 90 },
    ]) {
      expect(() => assertStaticOrderTerms(input, product)).toThrow('GET /v1/products/regions');
    }
    expect(() => assertStaticOrderTerms({ country_code: 'jp', duration: 30 }, product)).not.toThrow();
  });

  it('projects activity fields without retaining credentials or arbitrary content', () => {
    expect(safeActivityParameters({
      session_type: 'static', country_code: 'jp', duration: 30,
      session_id: 'sess_a914fb8e-f22f-11f1-bb22-d63e88bdbce1',
      password: 'secret', api_key: 'secret', proxy_password: 'secret', city_code: 'scheme://credential',
    })).toEqual({
      session_type: 'static', country_code: 'JP', duration: 30,
      session_id: 'sess_a914fb8e-f22f-11f1-bb22-d63e88bdbce1',
    });
  });
});
