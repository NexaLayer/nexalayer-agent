import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import { createBackendUser } from '../../src/gateway/backend-client';
import { registerErrorHandler } from '../../src/middleware/error-handler';
import { accountRoutes } from '../../src/modules/account/account.routes';

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $executeRaw: vi.fn(),
  agentApp: { create: vi.fn().mockResolvedValue({ id: 1, createdAt: new Date(), status: 'active' }), update: vi.fn() },
  agentEmailIdentity: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  agentTrialClaim: {
    findUnique: vi.fn(), create: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0),
  },
  agentWallet: { create: vi.fn() },
  agentUsageRecord: { create: vi.fn() },
}));
vi.mock('../../src/app', () => ({ prisma: db }));
vi.mock('../../src/gateway/backend-client', () => ({
  createBackendUser: vi.fn().mockResolvedValue({ id: 42 }),
}));
vi.mock('../../src/config/env', () => ({
  env: {
    TRIAL_ENABLED: true, TRIAL_BALANCE: 1, TRIAL_DURATION_DAYS: 30,
    TRIAL_DISPOSABLE_EMAIL_DOMAINS: ' other.test, Custom.Test ',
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
  const { text, html } = JSON.parse(String(mail.mock.calls[0][1]?.body));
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

describe('trial preview without an account or installation ID', () => {
  it.each([
    ['euploading.com', true], ['Sub.Euploading.com', true],
    ['custom.test', true], ['sub.custom.test', true],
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
  it.each([
    ['new@sub.custom.test', 'disposable'],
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
    expect(db.agentApp.create.mock.calls[0][0].data).toMatchObject({
      isTrial: false, trialBalance: 0, metadata: { trial_decision: reason },
    });
    expect(db.agentEmailIdentity.create).toHaveBeenCalledTimes(1);
    expect(createBackendUser).toHaveBeenCalledWith(expect.anything(), expect.anything(), email, expect.any(Number), 0);
    expect(db.agentTrialClaim.create).not.toHaveBeenCalled();
    expect(db.agentWallet.create).not.toHaveBeenCalled();
    for (const body of emailBodies()) {
      expect(body).toContain('No trial credit');
      expect(body).toContain('充值');
      expect(body).not.toContain('$1');
    }
  });

  it('keeps a normal signup eligible for a grant', async () => {
    const res = await register('new@example.org');
    expect(res.json().data.trial).toMatchObject({ granted: true, amount_usd: 1 });
    expect(db.agentTrialClaim.create).toHaveBeenCalledTimes(1);
    for (const body of emailBodies()) expect(body).not.toContain('No trial credit');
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

  it('does not reinterpret an existing account on resend under a blocked domain', async () => {
    db.agentEmailIdentity.findUnique.mockResolvedValueOnce({
      agent: { id: 1, status: 'active', apiKey: 'test-key', backendUserId: 42,
        backendUsername: 'example', backendPasswordEnc: 'test' },
    });
    const res = await register('returning@euploading.com');
    expect(res.json().data.message).not.toContain('No trial credit');
    expect(res.json().data.trial).toBeUndefined();
    expect(db.$transaction).not.toHaveBeenCalled();
    for (const body of emailBodies()) expect(body).not.toContain('No trial credit');
  });
});
