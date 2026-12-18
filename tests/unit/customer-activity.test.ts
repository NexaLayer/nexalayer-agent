import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionSchema } from '../../src/modules/session/session.schema';
import { activityReason } from '../../src/modules/support/activity-reason';
import { registerErrorHandler } from '../../src/middleware/error-handler';
import { newRequestId } from '../../src/utils/response';

const findMany = vi.fn();
const groupBy = vi.fn();
const clusters = vi.fn().mockResolvedValue([]);

vi.mock('../../src/app', () => ({
  prisma: {
    $queryRaw: clusters,
    agentApp: { findMany },
    agentApiLog: { groupBy, create: vi.fn() },
  },
}));

describe('activityReason observability', () => {
  it('summarizes Zod validation issues with field names and never leaks user values', () => {
    const parsed = createSessionSchema.safeParse({
      country_code: 'MEX',
      product_no: 'secret_value_should_not_appear',
      quantity: -5,
    });
    expect(parsed.success).toBe(false);
    const reason = activityReason('INVALID_REQUEST', {
      issues: parsed.success ? [] : parsed.error.issues,
    });
    expect(reason).toBe('Validation failed: session_type (missing), quantity (too_small).');
    expect(reason).not.toContain('secret_value_should_not_appear');
    expect(reason).not.toContain('MEX');
  });

  it('summarizes invalid enum and unrecognized keys safely', () => {
    const reason = activityReason('INVALID_REQUEST', {
      issues: [
        { code: 'invalid_enum_value', path: ['session_type'], received: 'secret_enum' },
        { code: 'unrecognized_keys', path: [], keys: ['evil_field', 'bad value!'] },
      ],
    });
    expect(reason).toBe('Validation failed: session_type (invalid_enum), unknown fields: evil_field.');
    expect(reason).not.toContain('secret_enum');
    expect(reason).not.toContain('bad value!');
  });

  it('summarizes Fastify validation, protocol mismatch, static location, and parse errors', () => {
    expect(
      activityReason('INVALID_REQUEST', {
        issues: [{ keyword: 'required', instancePath: '', params: { missingProperty: 'session_type' } }],
      })
    ).toBe('Validation failed: session_type (missing).');

    expect(
      activityReason('INVALID_REQUEST', { protocol: 'http', supported_protocols: ['socks5'] })
    ).toBe('Protocol is not supported for this session type.');

    expect(
      activityReason('INVALID_REQUEST', { reason: 'static_location_invalid' })
    ).toBe('Static region is missing or does not match the product.');

    expect(
      activityReason('INVALID_REQUEST', { fastify_code: 'FST_ERR_CTP_INVALID_JSON_BODY' })
    ).toBe('Request could not be parsed (FST_ERR_CTP_INVALID_JSON_BODY).');
  });

  it('preserves known static TRIAL_NOT_ELIGIBLE policy reasons while ignoring arbitrary messages', () => {
    expect(
      activityReason(
        'TRIAL_NOT_ELIGIBLE',
        undefined,
        'Trial purchases support Dynamic Proxy Pool 2 only, up to 0.2 GB and $1 per session.'
      )
    ).toBe('Trial purchases support Dynamic Proxy Pool 2 only, up to 0.2 GB and $1 per session.');

    expect(
      activityReason('TRIAL_NOT_ELIGIBLE', undefined, 'leaked arbitrary message with user@example.com')
    ).not.toContain('user@example.com');
  });

  it('populates request.activityReason from ZodError in the Fastify error handler', async () => {
    const app = Fastify({ genReqId: () => newRequestId() });
    let capturedReason: string | undefined;
    registerErrorHandler(app);
    app.addHook('onResponse', async (request) => {
      capturedReason = request.activityReason;
    });
    app.post('/test-sessions', async (request) => {
      createSessionSchema.parse(request.body);
      return { ok: true };
    });

    const res = await app.inject({
      method: 'POST',
      url: '/test-sessions',
      payload: { country_code: 'MEX' },
    });
    expect(res.statusCode).toBe(400);
    expect(capturedReason).toBe('Validation failed: session_type (missing), product_no (missing).');
    await app.close();
  });
});

describe('listCustomerActivity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('includes client_name alongside username so reports can identify client apps like nxtest', async () => {
    const createdAt = new Date('2026-12-13T05:30:00Z');
    findMany.mockResolvedValueOnce([
      {
        id: 196,
        name: 'nxtest',
        backendUsername: 'ag_0xnn24hu196',
        backendUserId: 11,
        trialClaims: [{ claimedAmountUsd: 1 }],
        wallet: { trialExpiresAt: new Date(0) },
        _count: { sessions: 2 },
        createdAt,
        apiLogs: [
          {
            method: 'POST',
            path: '/v1/sessions',
            statusCode: 400,
            errorCode: 'INVALID_REQUEST',
            responseSummary: 'Validation failed: session_type (missing), product_no (missing).',
            requestBody: { country_code: 'MEX' },
            requestId: 'req_0123456789abcdef',
            createdAt,
          },
        ],
        sessions: [],
      },
    ]);
    groupBy.mockResolvedValueOnce([
      { agentId: 196, statusCode: 400, _count: { _all: 1 } },
    ]);

    const { listCustomerActivity } = await import('../../src/modules/support/customer-activity');
    const report = await listCustomerActivity({
      from: '2026-12-12T00:00:00Z',
      to: '2026-12-14T00:00:00Z',
    });

    expect(report.customers).toHaveLength(1);
    expect(report.customers[0]).toMatchObject({
      agent_id: 196,
      username: 'ag_0xnn24hu196',
      client_name: 'nxtest',
      failed: 1,
      backend_ready: true,
      signup_trial_decision: 'granted',
      trial_expired_now: true,
      active_or_creating_now: 2,
    });
    expect(report.customers[0].operations[0].reason).toBe(
      'Validation failed: session_type (missing), product_no (missing).'
    );
  });

  it('separates requests from provisioning and only exports safe trial decisions and group IDs', async () => {
    const createdAt = new Date('2026-12-13T05:30:00Z');
    const sample = {
      id: 205, createdAt, name: 'client', backendUsername: null, backendUserId: null,
      metadata: { trial_decision: 'missing_installation', error: 'private detail' },
      trialClaims: [], wallet: null, _count: { sessions: 0 }, apiLogs: [], sessions: [],
    };
    findMany.mockResolvedValueOnce([sample]).mockResolvedValueOnce([
      { ...sample, metadata: { trial_decision: 'private detail' } },
    ]);
    groupBy.mockResolvedValueOnce([
      { agentId: 205, method: 'POST', statusCode: 202, _count: { _all: 1 } },
      { agentId: 205, method: 'EVENT', statusCode: 402, _count: { _all: 1 } },
    ]).mockResolvedValueOnce([]);
    clusters.mockResolvedValueOnce([{ agent_ids: [101, 104, 205], first_at: createdAt, last_at: createdAt }]);
    const { listCustomerActivity } = await import('../../src/modules/support/customer-activity');
    const range = { from: '2026-12-12T00:00:00Z', to: '2026-12-14T00:00:00Z' };
    const first = await listCustomerActivity(range);
    expect(first.read_clusters?.[0].agent_ids).toEqual([101, 104, 205]);
    expect(first.customers[0]).toMatchObject({ signup_trial_decision: 'missing_installation',
      backend_ready: false, http_requests: 1, http_failures: 0, provisioning_failures: 1,
      provisioning_events: 1, accepted: 1, failed: 1 });
    const second = await listCustomerActivity({ ...range, after: 204 });
    expect(second.read_clusters).toBeUndefined();
    expect(second.customers[0].signup_trial_decision).toBeNull();
    expect(clusters).toHaveBeenCalledOnce();
    expect(JSON.stringify([first, second])).not.toContain('private detail');
  });

  it('surfaces persisted ad attribution (gclid, utm_*) and validates requestApiKeySchema attribution', async () => {
    const { requestApiKeySchema } = await import('../../src/modules/account/account.schema');
    const valid = requestApiKeySchema.safeParse({
      email: 'dev@example.com',
      attribution: {
        gclid: 'Cj0KCQiA_abc123-XYZ',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'playwright_socks5',
        utm_term: 'playwright socks5 proxy',
        landing_page: '/agents/',
      },
    });
    expect(valid.success).toBe(true);

    const invalid = requestApiKeySchema.safeParse({
      email: 'dev@example.com',
      attribution: {
        gclid: 'bad value with spaces',
        landing_page: 'https://evil.test/x',
      },
    });
    expect(invalid.success).toBe(false);

    const createdAt = new Date('2026-12-18T10:00:00Z');
    findMany.mockResolvedValueOnce([
      {
        id: 210,
        name: 'dev',
        backendUsername: 'ag_dev210',
        backendUserId: 22,
        metadata: {
          acquisition_source: 'google',
          acquisition: {
            gclid: 'Cj0KCQiA_abc123-XYZ',
            utm_source: 'google',
            utm_medium: 'cpc',
            utm_campaign: 'playwright_socks5',
            utm_term: 'playwright socks5 proxy',
            landing_page: '/',
            ignored_secret: 'do-not-export',
          },
        },
        trialClaims: [],
        wallet: null,
        _count: { sessions: 0 },
        createdAt,
        apiLogs: [],
        sessions: [],
      },
    ]);
    groupBy.mockResolvedValueOnce([]);
    const { listCustomerActivity } = await import('../../src/modules/support/customer-activity');
    const report = await listCustomerActivity({
      from: '2026-12-18T00:00:00Z',
      to: '2026-12-19T00:00:00Z',
      after: 209,
    });
    expect(report.customers[0].acquisition).toEqual({
      source: 'google',
      gclid: 'Cj0KCQiA_abc123-XYZ',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'playwright_socks5',
      utm_term: 'playwright socks5 proxy',
      landing_page: '/',
    });
    expect(JSON.stringify(report)).not.toContain('do-not-export');
  });
});
