import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import * as backend from '../../src/gateway/backend-client';
import { registerErrorHandler } from '../../src/middleware/error-handler';
import { registerIdempotencyPersistence } from '../../src/middleware/idempotency';
import { getBudget } from '../../src/modules/account/budget.service';
import { sessionRoutes } from '../../src/modules/session/session.routes';
import { AppError } from '../../src/utils/response';
import type { createFakePrisma } from './helpers/fake-prisma';

const state = vi.hoisted(() => ({
  db: {} as ReturnType<typeof createFakePrisma>['db'],
  claim: vi.fn(), policy: vi.fn(), lock: vi.fn(),
}));
vi.mock('../../src/app', async () => {
  const { createFakePrisma } = await import('./helpers/fake-prisma');
  const { db, prisma } = createFakePrisma();
  state.db = db;
  Object.assign(prisma, {
    $transaction: async (run: Function) => run(prisma),
    agentTelemetry: { aggregate: async () => ({ _sum: {}, _count: { _all: 0 } }) },
    $executeRaw: state.lock,
    agentTrialClaim: { findFirst: state.claim },
    agentBudgetPolicy: { findUnique: state.policy },
  });
  Object.assign(prisma.agentSession, {
    count: async () => 0, findMany: async () => [],
    create: async ({ data }: any) => {
      const row = { id: 1, createdAt: new Date(), updatedAt: new Date(), bytesUsed: 0n, ...data };
      db.agentSession.push(row);
      return row;
    },
    update: async ({ data }: any) => Object.assign(db.agentSession[0],
      Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined))),
  });
  return { prisma };
});
vi.mock('../../src/config/env', () => ({
  env: {
    TRIAL_PAUSED_AGENT_IDS: new Set(), TRIAL_MAX_ACTIVE_SESSIONS: 1,
    TRIAL_MAX_SESSIONS_PER_DAY: 3, TRIAL_SESSION_COOLDOWN_SECONDS: 60,
    NEXALAYER_DYNAMIC_PRICE_CNY: 1.5,
  },
}));
vi.mock('../../src/middleware/auth.middleware', () => ({
  authGuard: async (req: any) => { req.agentContext = { agentId: 7 }; },
  rejectDemoMutation: async () => {},
}));
vi.mock('../../src/utils/crypto', () => ({ decrypt: () => 'test', encrypt: vi.fn() }));
vi.mock('../../src/modules/session/proxy-probe', () => ({ probeProxyEndpoint: vi.fn() }));
vi.mock('../../src/gateway/backend-client', () => ({
  getUserToken: vi.fn(async () => 'test'),
  checkDynamic2Attachment: vi.fn(async () => 'check_on_extract'),
  getDynamicResourceUsage: vi.fn(async () => ({ total_gb: 0, used_gb: 0, remaining_gb: 0 })),
  getBalance: vi.fn(),
  getUsdtRate: vi.fn(async () => ({ rate: 7.5 })),
  getDynamicProducts: vi.fn(async () => [{
    type: 'dynamic_2', backendProductNo: 'dynamic_2', price: 1.5, proxyType: 104,
  }]),
  getTransactions: vi.fn(async () => ({ items: [{ order_no: 'order', amount: -0.3 }] })),
  openDynamicProxy: vi.fn(async () => ({ order_no: 'order', payload: { host: 'example.org', port: 1080 } })),
  extractDynamicProxy: vi.fn(async () => ({ host: 'example.org', port: 1080 })),
  refundUserBalance: vi.fn(),
}));

const app = Fastify();
const post = (params = {}, key = 'request-1') => app.inject({
  method: 'POST', url: '/v1/sessions', headers: { 'idempotency-key': key },
  payload: { session_type: 'dynamic', product_no: 'dynamic_2', quantity: 0.2, ...params },
});

beforeAll(async () => {
  registerErrorHandler(app);
  registerIdempotencyPersistence(app);
  await app.register(sessionRoutes, { prefix: '/v1/sessions' });
});
beforeEach(() => {
  for (const rows of Object.values(state.db)) rows.length = 0;
  state.db.agentApp.push({
    id: 7, backendUserId: 77, backendUsername: 'test', backendPasswordEnc: 'test',
    maxActiveSessions: 10, wallet: { trialExpiresAt: new Date(0) },
  });
  state.claim.mockResolvedValue(null);
  state.policy.mockResolvedValue(null);
  env.TRIAL_PAUSED_AGENT_IDS.clear();
  vi.mocked(backend.getBalance).mockResolvedValue(0);
});
afterAll(async () => app.close());

describe('dynamic session admission', () => {
  it('returns a replayable 402 before creating a row and accepts a fresh key after top-up', async () => {
    const response = await post();
    expect(response.statusCode).toBe(402);
    expect(response.json().error).toMatchObject({
      code: 'INSUFFICIENT_BALANCE', retryable: false,
      details: { available_usd: 0, available_cny: 0, estimated_charge_usd: 0.04 },
      side_effects: { charged: false, order_created: false, session_state_changed: false },
    });
    vi.mocked(backend.getBalance).mockResolvedValue(0.3);
    const replay = await post();
    expect(replay.statusCode).toBe(402);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(state.db.agentSession).toHaveLength(0);
    expect(state.db.agentApiLog).toHaveLength(0);
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
    expect(backend.getBalance).toHaveBeenCalledTimes(1);

    const accepted = await post({}, 'request-2');
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data.message).toContain('only while status is creating');
    await vi.waitFor(() => expect(state.db.agentSession[0].status).toBe('active'));
    expect(backend.openDynamicProxy).toHaveBeenCalledWith('test', expect.objectContaining({ totalAmount: 0.3 }));
    expect(backend.checkDynamic2Attachment).not.toHaveBeenCalled();
  });

  it('leaves final pricing to the purchase service for a positive balance below the estimate', async () => {
    vi.mocked(backend.getBalance).mockResolvedValue(0.01);
    vi.mocked(backend.openDynamicProxy).mockRejectedValueOnce(new AppError('INSUFFICIENT_BALANCE', 'Insufficient balance'));
    const accepted = await post({ quantity: 20 });
    expect(accepted.statusCode).toBe(202);
    await vi.waitFor(() => expect(state.db.agentSession[0]).toMatchObject({
      status: 'error', estimatedChargeUsd: 0, lastErrorType: 'INSUFFICIENT_BALANCE',
    }));
    expect(backend.refundUserBalance).not.toHaveBeenCalled();
    expect(backend.getBalance).toHaveBeenCalledTimes(2);
    const res = await app.inject({ method: 'DELETE', url: '/v1/sessions/' + accepted.json().data.session_id });
    expect(res.statusCode).toBe(200);
    expect(state.db.agentSession[0]).toMatchObject({ status: 'terminated', estimatedChargeUsd: 0 });
  });

  it('preserves an order reference if the error happened after purchase', async () => {
    vi.mocked(backend.getBalance).mockResolvedValue(2);
    vi.mocked(backend.openDynamicProxy).mockResolvedValueOnce({ order_no: 'created', payload: {} });
    vi.mocked(backend.extractDynamicProxy).mockRejectedValueOnce(new AppError('INSUFFICIENT_BALANCE', 'Insufficient balance'));
    const accepted = await post();
    await vi.waitFor(() => expect(state.db.agentSession[0]).toMatchObject({
      status: 'error', estimatedChargeUsd: 0.04, backendOrderNo: 'created',
    }));
    await app.inject({ method: 'DELETE', url: '/v1/sessions/' + accepted.json().data.session_id });
    await expect(getBudget(7)).resolves.toMatchObject({ key_spend_usd: 0.04 });
  });

  it('treats an unusable balance response as a service error', async () => {
    vi.mocked(backend.getBalance).mockResolvedValue(NaN);
    const response = await post();
    expect(response.json().error.code).toBe('BACKEND_ERROR');
    expect(state.db.agentSession).toHaveLength(0);
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
  });

  it('preserves the budget error for a paused key even at zero balance', async () => {
    state.policy.mockResolvedValue({ pausedAt: new Date() });
    expect((await post()).json().error.code).toBe('BUDGET_EXCEEDED');
    expect(state.db.agentSession).toHaveLength(0);
  });

  it.each([false, true])('rejects expired unpaid trial credit, checking pause first (paused=%s)', async paused => {
    state.claim.mockResolvedValue({ id: 1 });
    if (paused) env.TRIAL_PAUSED_AGENT_IDS.add('7');
    vi.mocked(backend.getTransactions).mockResolvedValueOnce({
      items: [{ type: 'cash_recharge', user_id: 77, order_no: 'INIT_1', amount: 1, status: 'success' }], total: 1,
    });
    const res = await post();
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatchObject({
      code: 'TRIAL_NOT_ELIGIBLE', message: paused ? expect.stringContaining('paused') : 'Trial credit has expired.',
    });
    expect(backend.getBalance).not.toHaveBeenCalled();
    expect(state.db.agentSession).toHaveLength(0);
  });

  it('enforces grant expiry after a manual review without an original claim',async () => {
    state.db.agentApp[0].metadata = {trial_credit_version:'reviewed'};
    const res = await post();
    expect(res.json().error.code).toBe('TRIAL_NOT_ELIGIBLE');
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
  });

  it('stops a new purchase during an unresolved adjustment', async () => {
    state.db.agentApp[0].metadata = {trial_credit_pending:'pending'};
    vi.mocked(backend.getBalance).mockResolvedValueOnce(100);
    expect((await post()).json().error.code).toBe('INVALID_STATE_TRANSITION');
    expect(state.db.agentSession).toHaveLength(0);
  });

  it('checks trial limits before rejecting for insufficient funds', async () => {
    state.claim.mockResolvedValue({ id: 1 });
    state.db.agentApp[0].wallet.trialExpiresAt = new Date(Date.now() + 60000);
    const response = await post({ quantity: 1 });
    expect(response.statusCode).toBe(429);
    expect(response.json().error.message).toContain('0.2 GB');
    expect(state.db.agentSession).toHaveLength(0);
  });

  it('allows a settled payer to buy after trial expiry', async () => {
    state.claim.mockResolvedValue({ id: 1 });
    vi.mocked(backend.getTransactions).mockResolvedValueOnce({
      items: [{ type: 'cash_recharge', user_id: 77, order_no: 'payment', amount: 10, status: 'completed' }], total: 1,
    });
    vi.mocked(backend.getBalance).mockResolvedValue(20);
    expect((await post()).statusCode).toBe(202);
    await vi.waitFor(() => expect(state.db.agentSession[0].status).toBe('active'));
  });

  it('does not charge or require a positive balance to attach an existing resource', async () => {
    state.claim.mockResolvedValue({ id: 1 });
    const res = await post({ provisioning_mode: 'existing' });
    expect(res.statusCode).toBe(202);
    expect(res.json().data.billing.estimated_charge_usd).toBe(0);
    await vi.waitFor(() => expect(state.db.agentSession[0].status).toBe('active'));
    expect(backend.getBalance).not.toHaveBeenCalled();
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
    expect(backend.checkDynamic2Attachment).toHaveBeenCalledWith('test', 77);
  });

  it.each(['not_opened', 'disabled'] as const)('stops an unusable attachment before creating a trial attempt (%s)', async reason => {
    state.claim.mockResolvedValue({ id: 1 });
    vi.mocked(backend.checkDynamic2Attachment).mockResolvedValueOnce(reason);
    const input = { provisioning_mode: 'existing' };
    const result = await post(input);
    expect(result.statusCode).toBe(409);
    expect(result.json().error).toMatchObject({
      code: 'EXISTING_RESOURCE_UNAVAILABLE', retryable: false, suggested_action: 'fix_request',
      details: { reason, product_no: 'dynamic_2', provisioning_mode: 'existing' },
      side_effects: { charged: false, order_created: false, session_state_changed: false },
    });
    expect((await post(input)).headers['x-idempotent-replay']).toBe('true');
    expect(backend.checkDynamic2Attachment).toHaveBeenCalledTimes(1);
    expect(state.lock).not.toHaveBeenCalled();
    expect(state.db.agentSession).toHaveLength(0);
    expect(backend.extractDynamicProxy).not.toHaveBeenCalled();
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
    expect(backend.refundUserBalance).not.toHaveBeenCalled();
  });

  it('keeps paused trial controls ahead of existing resource lookup', async () => {
    state.claim.mockResolvedValue({ id: 1 });
    env.TRIAL_PAUSED_AGENT_IDS.add('7');
    expect((await post({ provisioning_mode: 'existing' })).statusCode).toBe(429);
    expect(backend.checkDynamic2Attachment).not.toHaveBeenCalled();
  });

  it.each([
    ['请先开通动态IP池2', 'EXISTING_RESOURCE_UNAVAILABLE', 409],
    ['动态IP池2流量已用尽', 'EXISTING_RESOURCE_UNAVAILABLE', 409],
    ['unrelated error', 'BACKEND_ERROR', 502],
  ] as const)('handles extraction rejection after admission (%s)', async (message, code, status) => {
    vi.mocked(backend.extractDynamicProxy).mockRejectedValueOnce(new AppError('BACKEND_ERROR', message));
    const accepted = await post({ provisioning_mode: 'existing' });
    expect(accepted.statusCode).toBe(202);
    await vi.waitFor(() => expect(state.db.agentApiLog[0]).toMatchObject({ statusCode: status, errorCode: code }));
    const detail = await app.inject({ url: '/v1/sessions/' + accepted.json().data.session_id });
    expect(detail.json().data).toMatchObject({ status: 'error', health: { last_error_type: code } });
    expect(detail.body).not.toContain(message);
    if (status === 409) expect(detail.json().data.health).toMatchObject({retryable: false, suggested_action: 'fix_request'});
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
  });

  it('does not use Pool 2 state to evaluate Pool 3', async () => {
    vi.mocked(backend.getDynamicProducts).mockResolvedValueOnce([{
      type: 'dynamic_dyn3', backendProductNo: 'dynamic_dyn3', proxyType: 104,
      price: 5, unit: 1, flow: 1, duration: 1, id: 1, stock: 1, name: 'Pool 3',
      country: '', city: '', isGlobal: true,
    }]);
    const r = await post({ product_no: 'dynamic_dyn3', provisioning_mode: 'existing' });
    expect(r.statusCode).toBe(202);
    await vi.waitFor(() => expect(state.db.agentSession[0].status).toBe('active'));
    expect(backend.checkDynamic2Attachment).not.toHaveBeenCalled();
  });
});

describe('session usage and budget history', () => {
  it('shows the outcome of an individually reconciled creation without reserving any budget', async () => {
    state.db.agentSession.push({
      agentId: 7, sessionId: 'reconciled', status: 'error', sessionType: 'dynamic',
      provisioningMode: 'purchase', lastErrorType: 'PROVISIONING_INCOMPLETE',
      createdAt: new Date(0), updatedAt: new Date(), estimatedChargeUsd: 0, bytesUsed: 0n,
    });
    const response = await app.inject({ url: '/v1/sessions/reconciled' });
    expect(response.json().data.health).toMatchObject({
      last_error_type: 'PROVISIONING_INCOMPLETE', retryable: false,
      message: expect.stringContaining('no order or charge'),
    });
    await expect(getBudget(7)).resolves.toMatchObject({ key_spend_usd: 0, daily_spend_usd: 0 });
  });

  it.each(['', '%20'])('rejects blank session ID %j with 400', async id => {
    const res = await app.inject({ url: '/v1/sessions/' + id + '/usage' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('session_id') });
  });

  it('still hides non-owned sessions behind a 404', async () => {
    state.db.agentSession.push({ sessionId: 'other', agentId: 8 });
    const res = await app.inject({ url: '/v1/sessions/other/usage' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('SESSION_NOT_FOUND');
  });

  it('excludes historical rejected purchases after DELETE but retains successful and uncertain charges', async () => {
    const rejected = {
      agentId: 7, status: 'terminated', sessionType: 'dynamic', provisioningMode: 'purchase',
      lastErrorType: 'INSUFFICIENT_BALANCE', backendOrderNo: null, confirmedProvisioningUsd: null,
      estimatedChargeUsd: 1, createdAt: new Date(),
    };
    state.db.agentSession.push(rejected, { ...rejected, status: 'error' });
    await expect(getBudget(7)).resolves.toMatchObject({ key_spend_usd: 0, daily_spend_usd: 0 });
    state.db.agentSession.push(
      { ...rejected, lastErrorType: null },
      { ...rejected, backendOrderNo: 'order' },
      { ...rejected, confirmedProvisioningUsd: 1 },
      { ...rejected, lastErrorType: 'BACKEND_TIMEOUT' },
      { ...rejected, status: 'creating', lastErrorType: null },
      { ...rejected, status: 'active', lastErrorType: null, createdAt: new Date(0) },
    );
    await expect(getBudget(7)).resolves.toMatchObject({ key_spend_usd: 6, daily_spend_usd: 5 });
  });
});
