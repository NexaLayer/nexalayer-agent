import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import { createBackendUser } from '../../src/gateway/backend-client';
import { registerErrorHandler } from '../../src/middleware/error-handler';
import { accountRoutes } from '../../src/modules/account/account.routes';
import { getAgentInfo } from '../../src/modules/account/account.service';
import { getBalance } from '../../src/modules/billing/billing.service';

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $executeRaw: vi.fn(),
  agentApp: { create: vi.fn().mockResolvedValue({ id: 1, createdAt: new Date(), status: 'active' }), update: vi.fn(), findUnique: vi.fn() },
  agentEmailLoginCode: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  agentSession: { count: vi.fn().mockResolvedValue(0) },
  agentEmailIdentity: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  agentTrialClaim: {
    findUnique: vi.fn(), create: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0),
  },
  agentWallet: { create: vi.fn() },
  agentUsageRecord: { create: vi.fn() },
}));
vi.mock('../../src/app', () => ({ prisma: db }));
vi.mock('../../src/modules/billing/billing.service', () => ({ getBalance: vi.fn() }));
vi.mock('../../src/gateway/backend-client', () => ({
  createBackendUser: vi.fn().mockResolvedValue({ id: 42 }),
}));
vi.mock('../../src/config/env', () => ({
  env: {
    TRIAL_ENABLED: true, TRIAL_BALANCE: 1, TRIAL_DURATION_DAYS: 7, TRIAL_PAUSED_AGENT_IDS: new Set(['7']),
    TRIAL_DISPOSABLE_EMAIL_DOMAINS: ' other.example.net, Custom.EXAMPLE.NET ',
    TRIAL_MAX_CLAIMS_PER_IP_PER_DAY: 3, TRIAL_MAX_CLAIMS_PER_DEVICE: 1,
    TRIAL_HOURLY_BUDGET_USD: 20, TRIAL_DAILY_BUDGET_USD: 50,
    TRIAL_ALERT_WINDOW_MINUTES: 60, TRIAL_ALERT_CLAIM_THRESHOLD: 5,
    ENCRYPTION_KEY: 'test-only', RESEND_API_KEY: 'test-only', RESEND_FROM_EMAIL: 'test@example.org',
    NEXALAYER_DOCS_URL: 'https://docs.example.org', NEXALAYER_EXAMPLES_URL: 'https://example.org',
  },
}));

const app = Fastify();
const mail = vi.fn<typeof fetch>().mockResolvedValue(new Response());
const preview = (domain: string) =>
  app.inject({ method: 'POST', url: '/v1/account/trial-preview', payload: { domain } });
const register = (email: string, withInstallation = true) => app.inject({
  method: 'POST', url: '/v1/account/request-api-key', payload: { email },
  headers: withInstallation ? { 'x-client-installation-id': 'test-device' } : {},
});
function emailBodies(): string[] {
  expect(mail).toHaveBeenCalledTimes(1);
  const { subject, text, html } = JSON.parse(String(mail.mock.calls[0][1]?.body));
  expect(subject + text + html).not.toMatch(/\p{Script=Han}/u);
  return [text, html];
}

beforeAll(async () => {
  vi.stubGlobal('fetch', mail);
  db.$transaction.mockImplementation(run => run(db));
  registerErrorHandler(app);
  await app.register(accountRoutes, { prefix: '/v1/account' });
});
beforeEach(() => {
  vi.clearAllMocks();
  env.TRIAL_ENABLED = true;
  env.TRIAL_BALANCE = 1;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

describe('account trial status', () => {
  const agent = { id: 1, apiKey: 'test-only', backendUserId: 11, backendUsername: 'test',
    backendPasswordEnc: 'test', createdAt: new Date(0), _count: { sessions: 0 } };
  it.each([
    [1, 0, 1, 'expired', 0],
    [1, 3600000, 0, 'exhausted', 0],
    [1, 3600000, 0.25, 'available', 0.25],
    [7, 3600000, 5, 'paused', 0],
  ] as const)('shows the usable trial status for %s, expiry offset %s, balance %s', async (id, offset, amount, status, credit) => {
    db.agentApp.findUnique.mockResolvedValueOnce({ ...agent, id,
      wallet: { trialBalanceUsd: 1, trialExpiresAt: new Date(Date.now() + offset) } });
    vi.mocked(getBalance).mockResolvedValueOnce({ available_balance: amount } as Awaited<ReturnType<typeof getBalance>>);
    expect((await getAgentInfo(id)).trial).toMatchObject({ status, trial_balance: credit, is_trial: credit > 0 });
  });
  it('returns pending with no invented balance or backend login', async () => {
    db.agentApp.findUnique.mockResolvedValueOnce({ ...agent, backendUserId: null });
    expect(await getAgentInfo(1)).toMatchObject({ backend_ready: false, available_balance: null, trial: {status:'pending'} });
    expect(getBalance).not.toHaveBeenCalled();
  });
  it('never counts a cash top-up as remaining promotional credit', async () => {
    db.agentApp.findUnique.mockResolvedValueOnce({...agent,metadata:{trial_credit_version:'review'},
      wallet:{trialBalanceUsd:1,trialExpiresAt:new Date(Date.now()+86400000)}});
    vi.mocked(getBalance).mockResolvedValueOnce({available_balance:10,cash_balance:10,trial_balance:0} as any);
    expect((await getAgentInfo(1)).trial).toMatchObject({status:'exhausted',trial_balance:0});
  });

  it('explains missing installation only for the authenticated owner without exposing other trial rules', async () => {
    for (const reason of ['missing_installation', 'network_or_device_limit', 'disposable']) {
      db.agentApp.findUnique.mockResolvedValueOnce({ ...agent, metadata: { trial_decision: reason } });
      vi.mocked(getBalance).mockResolvedValueOnce({ available_balance: 0 } as Awaited<ReturnType<typeof getBalance>>);
      const info = await getAgentInfo(1);
      expect(info.trial.status).toBe('not_granted');
      if (reason === 'missing_installation') {
        expect(info.trial.message).toContain('installation ID');
        expect(info.trial.review_endpoint).toBe('/v1/support/tickets');
      } else {
        expect(info.trial.message).toBeUndefined();
      }
      expect(JSON.stringify(info)).not.toContain(reason);
    }
  });
});

describe('trial preview without an account or installation ID', () => {
  it.each([
    ['euploading.com', true], ['Sub.Euploading.com', true],
    ['custom.example.net', true], ['sub.custom.example.net', true],
    ['noteuploading.com', false], ['example.org', false],
    ['bmail.bg', false],
  ] as const)('returns only the notice flag for %s', async (domain, unavailable) => {
    const res = await preview(domain);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().data).toEqual({ trial_unavailable: unavailable });
    expect(db.agentEmailIdentity.findUnique).not.toHaveBeenCalled();
    expect(db.agentTrialClaim.findUnique).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(createBackendUser).not.toHaveBeenCalled();
    expect(mail).not.toHaveBeenCalled();
  });

  it.each([{ TRIAL_ENABLED: false }, { TRIAL_BALANCE: 0 }])('respects %o', async settings => {
    Object.assign(env, settings);
    expect((await preview('example.org')).json().data).toEqual({ trial_unavailable: true });
  });

  it.each(['person@example.org', '', 'invalid..test', 'https://example.org'])('rejects %s', async domain => {
    expect((await preview(domain)).statusCode).toBe(400);
  });
});

describe('signup and API key delivery', () => {
  it.each(['invalid', 'TEST', 'local', 'localhost', 'onion', 'arpa'])('rejects .%s before creating a partial account', async suffix => {
    const domain = 'probe.' + suffix;
    expect((await preview(domain)).statusCode).toBe(400);
    expect((await register('probe@' + domain)).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/account/register',
      payload: { name: 'probe', contact_email: 'probe@' + domain } })).statusCode).toBe(400);
    expect(db.agentApp.create).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(createBackendUser).not.toHaveBeenCalled();
    expect(mail).not.toHaveBeenCalled();
  });

  it('does not announce a grant or expose upstream errors while setup is pending', async () => {
    vi.mocked(createBackendUser).mockRejectedValueOnce(new Error('private-backend-value'));
    db.agentApp.create.mockResolvedValueOnce({id: 2, status: 'active',
      metadata: { signup_source: 'email_api_key', trial_decision: 'granted' }});
    const res = await register('pending@example.org');
    expect(res.json().data).toMatchObject({ backend_ready: false, trial: { granted: false, amount_usd: 0 } });
    expect(res.body).not.toContain('private-backend-value');
    expect(db.agentApp.update.mock.calls[0][0].data.metadata).toMatchObject({
      backend_sync_pending: true, trial_decision: 'granted', signup_source: 'email_api_key',
    });
    for (const body of emailBodies()) {
      expect(body).toContain('still setting up');
      expect(body).not.toContain('is ready');
    }
  });
  it.each([
    ['new@sub.custom.example.net', 'disposable'],
    ['shared-ip@example.org', 'network_or_device_limit'],
    ['test@bmail.bg', 'missing_installation'],
  ])('creates and syncs a paid-only account for %s (%s)', async (email, reason) => {
    if (reason === 'network_or_device_limit') db.agentTrialClaim.count.mockResolvedValueOnce(3);
    const res = await register(email, reason !== 'missing_installation');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      backend_ready: true, trial: { granted: false, amount_usd: 0 },
      message: expect.stringContaining('No trial credit'),
    });
    expect(res.json().data.message.includes('installation ID')).toBe(reason === 'missing_installation');
    expect(db.agentApp.create.mock.calls[0][0].data).toMatchObject({
      isTrial: false, trialBalance: 0, metadata: { trial_decision: reason },
    });
    expect(db.agentEmailIdentity.create).toHaveBeenCalledTimes(1);
    expect(createBackendUser).toHaveBeenCalledWith(expect.anything(), expect.anything(), email, expect.any(Number), 0);
    expect(db.agentTrialClaim.create).not.toHaveBeenCalled();
    expect(db.agentWallet.create).not.toHaveBeenCalled();
    for (const body of emailBodies()) {
      expect(body).toContain('No trial credit');
      expect(body).toContain('top up');
      expect(body).not.toContain('$1');
    }
  });

  it('grants seven full days from signup and states the same period in both formats', async () => {
    const start = Date.now();
    const res = await register('new@example.org');
    expect(res.json().data.trial).toMatchObject({ granted: true, amount_usd: 1 });
    expect(db.agentTrialClaim.create).toHaveBeenCalledTimes(1);
    const issued = Date.parse(res.json().data.trial.expires_at) - 7 * 86_400_000;
    expect(issued).toBeGreaterThanOrEqual(start);
    expect(issued).toBeLessThanOrEqual(Date.now());
    for (const body of emailBodies()) {
      expect(body).toContain('You received $1');
      expect(body).toContain('valid for 7 days');
      expect(body).toContain('0.2 GB');
    }
  });

  it('also explains the no-trial policy on direct registration without emailing a key', async () => {
    const res = await app.inject({
      method: 'POST', url: '/v1/account/register',
      payload: { name: 'test', contact_email: 'user@euploading.com' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.message).toContain('No trial credit');
    expect(mail).not.toHaveBeenCalled();
  });

  it('explains cooldown without leaking trial decisions or sending another key', async () => {
    db.agentEmailIdentity.findUnique.mockResolvedValueOnce({
      lastSentAt: new Date(), agent: { id: 1, metadata: { trial_decision: 'missing_installation' } },
    });
    const res = await register('returning@example.org');
    expect(res.json().data.status).toBe('email_recently_sent');
    expect(res.json().data.message).toContain('GET /v1/account/info');
    expect(res.body).not.toContain('installation');
    expect(res.json().data.trial).toBeUndefined();
    expect(mail).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('does not reinterpret an existing account on resend under a blocked domain', async () => {
    db.agentEmailIdentity.findUnique.mockResolvedValueOnce({
      agent: { id: 1, status: 'active', apiKey: 'test-key', backendUserId: 42,
        backendUsername: 'example', backendPasswordEnc: 'test' },
    });
    const res = await register('returning@euploading.com');
    expect(res.json().data.message).not.toContain('No trial credit');
    expect(res.json().data.message).toContain('does not change trial eligibility');
    expect(res.json().data.trial).toBeUndefined();
    expect(db.$transaction).not.toHaveBeenCalled();
    for (const body of emailBodies()) expect(body).not.toContain('No trial credit');
  });
});

describe('customer email language', () => {
  it.each([undefined, 'en', 'fr-FR', 'zh-CN'])('sends one sign-in language for %s', async email_language => {
    db.agentEmailIdentity.findUnique.mockResolvedValueOnce({ agentId: 1, agent: { status: 'active' } });
    db.$transaction.mockResolvedValueOnce([]);
    const res = await app.inject({
      method: 'POST', url: '/v1/account/login/email/request-code',
      payload: { email: 'customer@example.org', email_language },
    });
    expect(res.statusCode).toBe(200);
    expect(mail).toHaveBeenCalledTimes(1);
    const { subject, text, html } = JSON.parse(String(mail.mock.calls[0][1]?.body));
    for (const part of [subject, text, html]) {
      if (email_language === 'zh-CN') {
        expect(part).toContain('登录验证码');
        expect(part).not.toContain('sign-in');
      } else {
        expect(part).toContain('sign-in code');
        expect(part).not.toMatch(/\p{Script=Han}/u);
      }
    }
    const code = text.match(/\d{6}/)?.[0];
    expect(code).toBeDefined();
    expect(html).toContain(code);
  });

  it('sends only Chinese copy for a Chinese signup', async () => {
    const res = await app.inject({
      method: 'POST', url: '/v1/account/request-api-key',
      payload: { email: 'customer@example.org', email_language: 'zh' },
      headers: { 'x-client-installation-id': 'test-device' },
    });
    expect(res.json().data.trial.granted).toBe(true);
    const { subject, text, html } = JSON.parse(String(mail.mock.calls[0][1]?.body));
    expect(subject).toContain('已就绪');
    for (const body of [text, html]) {
      expect(body).toContain('7 天内有效');
      expect(body).not.toMatch(/Your NexaLayer|trial credit|Quick start|Use this key/);
    }
  });
});
