import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import * as backend from '../../src/gateway/backend-client';
import { registerErrorHandler } from '../../src/middleware/error-handler';
import { readManagedBalance, retireExpiredGrant } from '../../src/modules/account/trial-credit';
import { supportAdminRoutes } from '../../src/modules/support/support.routes';

const state = vi.hoisted(() => ({
  user: {} as any, row: null as any, events: [] as any[], creating: 0, matches: 1,
}));

vi.mock('../../src/config/env', () => ({env: {
  ENCRYPTION_KEY: 'test'.repeat(8), OPS_ADMIN_TOKEN: 'ops'.repeat(12),
  TRIAL_PAUSED_AGENT_IDS: new Set(), TRIAL_DURATION_DAYS: 7,
}}));
vi.mock('../../src/gateway/backend-client', () => ({
  trialSettlementRate: vi.fn(async () => ({rate:7, effective_rate:6.68})),
  requestTrialCredit: vi.fn(),
}));
vi.mock('../../src/app', () => {
  const prisma = {
    $executeRaw: vi.fn(), $queryRaw: vi.fn(),
    $transaction: async (fn:Function) => fn(prisma),
    agentApp: {
      findUnique: async () => state.user, count: async () => state.matches,
      update: async ({data}:any) => Object.assign(state.user, data),
    },
    agentSession: {count: async () => state.creating},
    agentWallet: {upsert: async ({update}:any) => Object.assign(state.user.wallet,update)},
    agentEvent: {create: async ({data}:any) => state.events.push(data)},
    billingLedgerEntry: {
      findUnique: async ({where}:any) => state.row?.externalRef === where.externalRef ? state.row : null,
      findUniqueOrThrow: async () => state.row,
      create: async ({data}:any) => state.row = {...data, createdAt:new Date()},
      update: async ({data}:any) => Object.assign(state.row,data),
    },
  };
  return {prisma};
});

const app = Fastify();
const request = (path:string, payload:any, operation = '', agent = 12, token = env.OPS_ADMIN_TOKEN) =>
  app.inject({method:'POST', url:'/v1/admin/agents/'+agent+'/trial-credit/'+path,
    headers:{authorization:'Bearer '+token, 'idempotency-key':operation}, payload});
const preview = (amount_usd:unknown = '1.25') => request('preview', {amount_usd,reason:'manual review'});
const confirm = (q:any, agent = 12) =>
  request('confirm', {confirmation_token:q.confirmation_token}, q.operation_id,agent);
const receipt = (target = '8.35') => ({
  before_cny:'3.34', target_cny:target, delta_cny:(Number(target)-3.34).toFixed(2),
  cash_cny:'66.80', revision:'a'.repeat(64), replayed:false,
});
const ledger = vi.mocked(backend.requestTrialCredit);
beforeAll(async () => {
  registerErrorHandler(app);
  await app.register(supportAdminRoutes,{prefix:'/v1/admin'});
});
afterAll(async () => app.close());
beforeEach(() => {
  state.user = {id:12,status:'active',backendUserId:70,backendUsername:'ag_example12',
    metadata:{trial_decision:'granted'},wallet:{trialBalanceUsd:1,cashBalanceUsd:10,trialExpiresAt:new Date(0)}};
  state.row = null;
  state.creating = 0;
  state.matches = 1;
  state.events.length = 0;
  env.TRIAL_PAUSED_AGENT_IDS.clear();
  ledger.mockReset().mockImplementation(async input => receipt(input.target_cny));
});

describe('admin trial credit', () => {
  it.each(['preview','confirm'])('requires the ops token before %s', async path => {
    expect((await request(path,{},'',12,'customer')).statusCode).toBe(403);
    expect(ledger).not.toHaveBeenCalled();
  });
  it.each(['-1','1.005','1e2',true,null,10000])('rejects invalid USD %s', async amount => {
    expect((await preview(amount)).statusCode).toBe(400);
    expect(ledger).not.toHaveBeenCalled();
  });
  it('previews remaining credit, not the original allocation, without writes', async () => {
    const res = await preview();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.json().data).toMatchObject({current_usd:'0.50',cash_usd:'10.00',target_usd:'1.25',delta_usd:'0.75'});
    expect(ledger).toHaveBeenCalledWith({mode:'preview',user_id:70,username:'ag_example12',agent_id:12,target_cny:'8.35'});
    expect(state.row).toBeNull();
    expect(state.events).toHaveLength(0);
  });
  it('reports only the unspent promotional part of a mixed balance', async () => {
    state.user.wallet.trialExpiresAt = new Date(Date.now() + 60_000);
    expect(await readManagedBalance(state.user,6.68)).toEqual({trial_balance:0.5,cash_balance:10,available_balance:10.5});
    state.user.wallet.trialExpiresAt = new Date(0);
    expect(await readManagedBalance(state.user,6.68)).toEqual({trial_balance:0,cash_balance:10,available_balance:10});
    expect(ledger.mock.calls.every(([req]) => req.mode === 'preview')).toBe(true);
  });
  it.each(['trial_credit_version','trial_expiry_managed'])('retires expired %s before a new paid purchase', async key => {
    state.user.metadata[key] = 'issued';
    await retireExpiredGrant(state.user);
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(ledger.mock.calls[1][0]).toMatchObject({
      mode:'apply',agent_id:12,target_cny:'0.00',expected_revision:'a'.repeat(64),
    });
    expect(state.events[0].eventType).toBe('trial_credit_expired');
    expect(state.user.wallet.cashBalanceUsd).toBe(10);
    expect(state.user.metadata.trial_retired_at).toBe(new Date(0).toISOString());
    await retireExpiredGrant(state.user);
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(state.events).toHaveLength(1);
  });
  it('retires a fully spent grant without writing to the cash ledger',async () => {
    state.user.metadata.trial_credit_version='spent';
    ledger.mockResolvedValueOnce({...receipt('0.00'),before_cny:'0.00',delta_cny:'0.00'});
    await retireExpiredGrant(state.user);
    expect(ledger).toHaveBeenCalledTimes(1);
    expect(state.user.metadata.trial_retired_at).toBe(new Date(0).toISOString());
    expect(state.events).toHaveLength(0);
  });
  it('leaves legacy or unexpired credit alone and cannot retire a concurrent reissue',async () => {
    await retireExpiredGrant(state.user);
    state.user.metadata.trial_credit_version = 'first';
    state.user.wallet.trialExpiresAt = new Date(Date.now() + 60_000);
    await retireExpiredGrant(state.user);
    expect(ledger).not.toHaveBeenCalled();
    state.user.wallet.trialExpiresAt = new Date(0);
    const old = structuredClone(state.user);
    state.user.metadata.trial_credit_version = 'second';
    await expect(retireExpiredGrant(old)).rejects.toMatchObject({code:'UPSTREAM_UNAVAILABLE'});
    expect(ledger).toHaveBeenCalledTimes(1);
    expect(state.events).toHaveLength(0);
  });
  it('rejects blocked, paused, ambiguous or provisioning accounts',async () => {
    state.user.status = 'disabled';
    expect((await preview()).statusCode).toBe(409);
    state.user.status = 'active';
    env.TRIAL_PAUSED_AGENT_IDS.add('12');
    expect((await preview()).statusCode).toBe(409);
    env.TRIAL_PAUSED_AGENT_IDS.clear();
    state.matches = 2;
    expect((await preview()).statusCode).toBe(409);
    state.matches = 1;
    state.creating = 1;
    expect((await preview()).statusCode).toBe(409);
    expect(ledger).not.toHaveBeenCalled();
  });
  it('rejects tampering, wrong account, wrong key and stale quotes',async () => {
    const q = (await preview()).json().data;
    expect((await confirm({...q, confirmation_token:'x'+q.confirmation_token})).statusCode).toBe(409);
    expect((await confirm(q,13)).statusCode).toBe(409);
    expect((await confirm({...q,operation_id:'other'})).statusCode).toBe(409);
    state.user.wallet.trialBalanceUsd = 2;
    expect((await confirm(q)).statusCode).toBe(409);
    state.user.wallet.trialBalanceUsd = 1;
    const time = vi.spyOn(Date,'now').mockReturnValue(Date.parse(q.preview_expires_at));
    try { expect((await confirm(q)).statusCode).toBe(409); } finally { time.mockRestore(); }
    expect(state.row).toBeNull();
    expect(ledger).toHaveBeenCalledTimes(1);
  });
  it.each(['0.00','1.25','0.50'])('sets the exact remaining balance to %s once, preserving cash',async amount => {
    const q = (await preview(amount)).json().data;
    const res = await confirm(q);
    expect(res.statusCode).toBe(200);
    const expiry = Number(amount) ? new Date(+state.row.createdAt + 7*86400000).toISOString() : null;
    expect(res.json().data).toMatchObject({target_usd:amount, expires_at:expiry,replayed:false});
    expect(state.user.wallet).toEqual({trialBalanceUsd:amount,trialExpiresAt:expiry,cashBalanceUsd:10});
    expect(state.row).toMatchObject({status:'success',cashDeltaUsd:0,trialDeltaUsd:q.delta_usd,metadata:{reason:'manual review'}});
    expect(state.user.metadata).toEqual({trial_decision:'granted',trial_credit_version:q.operation_id});
    expect((await confirm(q)).json().data).toMatchObject({replayed:true,expires_at:expiry});
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(state.events).toHaveLength(1);
  });
  it('releases the reservation after a definite ledger rejection',async () => {
    const q = (await preview()).json().data;
    ledger.mockResolvedValueOnce(null);
    expect((await confirm(q)).statusCode).toBe(409);
    expect(state.row.status).toBe('rejected');
    expect(state.user.metadata.trial_credit_pending).toBeUndefined();
    expect(state.user.wallet.trialBalanceUsd).toBe(1);
    expect(state.events).toHaveLength(0);
    expect((await preview()).statusCode).toBe(200);
  });
  it('resumes an uncertain write under the same operation, even after preview expiry',async () => {
    const q = (await preview()).json().data;
    ledger.mockRejectedValueOnce(new Error('sensitive'));
    const failed = await confirm(q);
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    expect(failed.body).not.toContain('sensitive');
    expect(state.row.status).toBe('pending');
    expect((await preview()).statusCode).toBe(409);
    const time = vi.spyOn(Date,'now').mockReturnValue(Date.parse(q.preview_expires_at)+1000);
    try {expect((await confirm(q)).statusCode).toBe(200);} finally { time.mockRestore(); }
    expect(ledger.mock.calls[2][0]).toEqual(ledger.mock.calls[1][0]);
    expect(state.events).toHaveLength(1);
  });
});

describe('USDT blockers', () => {
  const blocker = {reason:'USDT_REVIEW_REQUIRED',order_id:1189};
  it('reports overdue orders without a reservation and still supports balance reads', async () => {
    ledger.mockImplementation(async input => ({...receipt(input.target_cny),blocker}));
    const res = await preview();
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toEqual(blocker);
    expect(state.row).toBeNull();
    expect((await readManagedBalance(state.user,6.68)).cash_balance).toBe(10);
  });
  it('records a payment created after preview and reports it on replay', async () => {
    const q = (await preview()).json().data;
    const payment = {...blocker,reason:'USDT_PENDING'};
    ledger.mockImplementationOnce(async (_,onConflict) => { onConflict?.(payment); return null; });
    for (let i=0;i<2;i++) {
      const response = await confirm(q);
      expect(response.statusCode).toBe(409);
      expect(response.json().error.details).toEqual({...payment,status:'rejected',operation_id:q.operation_id});
    }
    expect(ledger).toHaveBeenCalledTimes(2);
    expect(state.row.metadata).toMatchObject({blocker:payment,rejection_reason:'USDT_PENDING',reason:'manual review'});
    expect(state.user.metadata.trial_credit_pending).toBeUndefined();
    expect(state.user.wallet.trialBalanceUsd).toBe(1);
  });
});
