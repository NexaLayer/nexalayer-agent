import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const findManyEvents = vi.fn();
const findFirstEvent = vi.fn();
const createEvent = vi.fn();
const findUniqueAgent = vi.fn();
const findManyUsage = vi.fn();
const findManySessions = vi.fn();
const getUserToken = vi.fn();
const getDynamicResourceUsage = vi.fn();

vi.mock('../../src/app', () => ({
  prisma: {
    agentEvent: {
      findMany: findManyEvents,
      findFirst: findFirstEvent,
      create: createEvent,
    },
    agentApp: {
      findUnique: findUniqueAgent,
    },
    agentUsageRecord: {
      findMany: findManyUsage,
    },
    agentSession: {
      findMany: findManySessions,
    },
  },
}));

vi.mock('../../src/gateway/backend-client', () => ({
  getUserToken,
  getDynamicResourceUsage,
}));

vi.mock('../../src/utils/crypto', () => ({
  decrypt: (v: string) => v,
}));

describe('conversion-attribution.service', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.GA4_MEASUREMENT_ID;
    delete process.env.GA4_API_SECRET;
  });

  it('records first purchase, deduplicates by order_id, classifies repeat purchase, and sends GA4 MP with ga_client_id', async () => {
    process.env.GA4_MEASUREMENT_ID = 'G-GJW15TEGYN';
    process.env.GA4_API_SECRET = 'test_secret_12345';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    findUniqueAgent.mockResolvedValue({
      metadata: {
        acquisition_source: 'google',
        acquisition: {
          gclid: 'Cj0KCQtest123',
          utm_source: 'google',
          utm_campaign: 'search_us',
          ga_client_id: '123456789.1766560000',
        },
      },
    });
    createEvent.mockResolvedValue({ id: 1n });

    const mod = await import('../../src/modules/analytics/conversion-attribution.service');

    // 1. First purchase -> emits both purchase and first_purchase events
    findManyEvents.mockResolvedValueOnce([]);
    const r1 = await mod.recordConfirmedPurchase({
      agentId: 201,
      orderId: 'USDT20261224000001ABCDEF12',
      amountUsd: 10,
      paymentMethod: 'usdt_trc20',
    });
    expect(r1).toEqual({ recorded: true, isFirstPurchase: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('measurement_id=G-GJW15TEGYN');
    expect(String(url)).toContain('api_secret=test_secret_12345');
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body.client_id).toBe('123456789.1766560000');
    expect(body.user_id).toBe('201');
    expect(body.events.map((e: { name: string }) => e.name)).toEqual(['purchase', 'first_purchase']);
    expect(body.events[0].params.transaction_id).toBe('USDT20261224000001ABCDEF12');
    expect(body.events[0].params.is_first_purchase).toBe(true);
    expect(createEvent).toHaveBeenCalledTimes(1);
    expect(createEvent.mock.calls[0][0].data.payload.is_first_purchase).toBe(true);
    expect(createEvent.mock.calls[0][0].data.payload.ga4_sent).toBe(true);
    expect(createEvent.mock.calls[0][0].data.payload.acquisition.ga_client_id).toBeUndefined();

    // 2. Duplicate order_id -> skipped cleanly
    findManyEvents.mockResolvedValueOnce([
      { id: 1n, payload: { order_id: 'USDT20261224000001ABCDEF12', is_first_purchase: true } },
    ]);
    const rDup = await mod.recordConfirmedPurchase({
      agentId: 201,
      orderId: 'USDT20261224000001ABCDEF12',
      amountUsd: 10,
      paymentMethod: 'usdt_trc20',
    });
    expect(rDup).toEqual({ recorded: false, deduplicated: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Second distinct order_id -> repeat purchase (only purchase event, NOT first_purchase)
    findManyEvents.mockResolvedValueOnce([
      { id: 1n, payload: { order_id: 'USDT20261224000001ABCDEF12', is_first_purchase: true } },
    ]);
    const r2 = await mod.recordConfirmedPurchase({
      agentId: 201,
      orderId: 'NL0123456789abcdef0123456789abcd',
      amountUsd: 25,
      paymentMethod: 'waffo_card',
    });
    expect(r2).toEqual({ recorded: true, isFirstPurchase: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body2 = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(body2.events.map((e: { name: string }) => e.name)).toEqual(['purchase']);
    expect(body2.events[0].params.is_first_purchase).toBe(false);
  });

  it('records first real proxy traffic once per agent, sends proxy_session_id (not reserved session_id), and ignores zero-byte usage', async () => {
    process.env.GA4_MEASUREMENT_ID = 'G-GJW15TEGYN';
    process.env.GA4_API_SECRET = 'test_secret_12345';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const mod = await import('../../src/modules/analytics/conversion-attribution.service');

    const rZero = await mod.recordFirstRealTraffic({
      agentId: 202,
      sessionId: 'sess_zero',
      usedGb: 0,
      reportedBytes: 0,
      source: 'session_usage',
    });
    expect(rZero).toEqual({ recorded: false });
    expect(findFirstEvent).not.toHaveBeenCalled();

    findFirstEvent.mockResolvedValueOnce(null);
    findUniqueAgent.mockResolvedValueOnce({ metadata: { acquisition_source: 'google' } });
    createEvent.mockResolvedValueOnce({ id: 2n });

    const rFirst = await mod.recordFirstRealTraffic({
      agentId: 202,
      sessionId: 'sess_real',
      usedGb: 0.015,
      source: 'reconciler_upstream',
    });
    expect(rFirst).toEqual({ recorded: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const mpBody = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(mpBody.events[0].name).toBe('first_proxy_traffic');
    expect(mpBody.events[0].params.proxy_session_id).toBe('sess_real');
    expect(mpBody.events[0].params.session_id).toBeUndefined();
    expect(createEvent).toHaveBeenCalledTimes(1);
    expect(createEvent.mock.calls[0][0].data.eventType).toBe('conversion_first_traffic');
    expect(createEvent.mock.calls[0][0].data.payload.used_gb).toBe(0.015);

    // Second traffic check for same agent -> deduplicated
    findFirstEvent.mockResolvedValueOnce({ id: 2n });
    const rAgain = await mod.recordFirstRealTraffic({
      agentId: 202,
      sessionId: 'sess_real_2',
      usedGb: 0.25,
      source: 'reconciler_upstream',
    });
    expect(rAgain).toEqual({ recorded: false, deduplicated: true });
    expect(createEvent).toHaveBeenCalledTimes(1);
  });

  it('reconciles closed-tab crypto top-ups and upstream first real traffic in background', async () => {
    const mod = await import('../../src/modules/analytics/conversion-attribution.service');

    findManyUsage.mockResolvedValueOnce([
      {
        agentId: 301,
        details: { order_id: 'USDC20261224120000AABBCCDD', source: 'usdc', amount_usd: 15 },
        createdAt: new Date(),
      },
    ]);
    // Pass 1 existing purchases lookup + recordConfirmedPurchase lookup
    findManyEvents
      .mockResolvedValueOnce([]) // reconciler existing purchase check
      .mockResolvedValueOnce([]) // recordConfirmedPurchase existing check
      .mockResolvedValueOnce([]); // Pass 2 existing traffic check
    findUniqueAgent
      .mockResolvedValueOnce({ metadata: {} }) // purchase metadata
      .mockResolvedValueOnce({ backendUsername: 'ag_302', backendPasswordEnc: 'enc_pw' }) // upstream credentials
      .mockResolvedValueOnce({ metadata: {} }); // first traffic metadata
    findFirstEvent.mockResolvedValueOnce(null);
    createEvent.mockResolvedValue({ id: 10n });

    findManySessions.mockResolvedValueOnce([
      {
        agentId: 302,
        sessionId: 'sess_dyn_1',
        sessionType: 'dynamic',
        backendProductNo: 'dynamic_2',
        bytesUsed: 0n,
      },
    ]);
    getUserToken.mockResolvedValueOnce('tok_302');
    getDynamicResourceUsage.mockResolvedValueOnce({ total_gb: 0.2, used_gb: 0.0042, remaining_gb: 0.1958 });

    const checkRecharge = vi.fn().mockResolvedValueOnce({
      status: 'confirmed',
      source: 'usdc',
      amount_usd: 15,
    });

    const summary = await mod.reconcilePendingConversions(undefined, { checkRecharge });
    expect(summary).toEqual({
      checkedOrders: 1,
      recordedPurchases: 1,
      checkedAgents: 1,
      recordedTraffic: 1,
    });
    expect(checkRecharge).toHaveBeenCalledWith(301, 'USDC20261224120000AABBCCDD');
    expect(getDynamicResourceUsage).toHaveBeenCalledWith('tok_302', 'dynamic_2');
  });
});
