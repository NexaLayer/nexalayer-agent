import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env';
import * as backend from '../../src/gateway/backend-client';
import { registerErrorHandler } from '../../src/middleware/error-handler';
import { registerIdempotencyPersistence } from '../../src/middleware/idempotency';
import { sessionRoutes } from '../../src/modules/session/session.routes';
import type { createFakePrisma } from './helpers/fake-prisma';

const state = vi.hoisted(() => ({
  db: {} as ReturnType<typeof createFakePrisma>['db'],
  claim: vi.fn(),
  policy: vi.fn(),
  lock: vi.fn(),
}));

vi.mock('../../src/app', async () => {
  const { createFakePrisma } = await import('./helpers/fake-prisma');
  const { db, prisma } = createFakePrisma();
  state.db = db;
  Object.assign(prisma, {
    $transaction: async (run: Function) => run(prisma),
    agentTelemetry: { aggregate: async () => ({ _sum: {}, _count: { _all: 0 } }) },
    sessionRenewal: {create: async () => ({id:1}), update: vi.fn(), findMany:async()=>[]},
    $executeRaw: state.lock,
    agentTrialClaim: { findFirst: state.claim },
    agentBudgetPolicy: { findUnique: state.policy },
  });
  Object.assign(prisma.agentSession, {
    updateMany: async () => ({count:1}),
    count: async () => 0,
    findMany: async () => [],
    findFirst: async ({ where }: any) =>
      db.agentSession.find(
        (s) => s.sessionId === where.sessionId && s.agentId === where.agentId
      ) ?? null,
    create: async ({ data }: any) => {
      const row = {
        id: db.agentSession.length + 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        bytesUsed: 0n,
        ...data,
      };
      db.agentSession.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const row = db.agentSession.find((s) => s.id === where.id) ?? db.agentSession[0];
      return Object.assign(
        row,
        Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined))
      );
    },
  });
  return { prisma };
});

vi.mock('../../src/config/env', () => ({
  env: {
    PRICING_AGENT_APP_ID: 139,
    PRICING_OWNER_AGENT_ID: 1474,
    PRODUCT_CACHE_TTL_SECONDS: 60,
    TRIAL_PAUSED_AGENT_IDS: new Set(),
    TRIAL_MAX_ACTIVE_SESSIONS: 1,
    TRIAL_MAX_SESSIONS_PER_DAY: 3,
    TRIAL_SESSION_COOLDOWN_SECONDS: 60,
    NEXALAYER_DYNAMIC_PRICE_CNY: 1.5,
    NEXALAYER_DYNAMIC_PROFIT: 0.15,
    NEXALAYER_STATIC_PROFIT: 1.5,
  },
}));

vi.mock('../../src/middleware/auth.middleware', () => ({
  authGuard: async (req: any) => {
    req.agentContext = { agentId: 7 };
  },
  rejectDemoMutation: async () => {},
}));

vi.mock('../../src/utils/crypto', () => ({ decrypt: () => 'test', encrypt: vi.fn(() => 'enc') }));
vi.mock('../../src/modules/session/proxy-probe', () => ({ probeProxyEndpoint: vi.fn() }));
vi.mock('../../src/gateway/backend-client', () => ({
  getUserToken: vi.fn(async () => 'test'),
  getUserIdentity: vi.fn(async () => ({ token: 'pricing-token', agentId: 1474 })),
  getBackendUserOwner: vi.fn(),
  checkDynamic2Attachment: vi.fn(async () => 'check_on_extract'),
  getDynamicResourceUsage: vi.fn(async () => ({ total_gb: 0, used_gb: 0, remaining_gb: 0 })),
  getBalance: vi.fn(),
  getUsdtRate: vi.fn(async () => ({ effective_rate: 7.5, rate: 7.5 })),
  getDynamicProducts: vi.fn(async () => [
    {
      id: 1,
      type: 'dynamic_2',
      name: 'Dynamic Proxy Pool 2',
      backendProductNo: 'dynamic_2',
      price: 2.25, // intentionally different from NEXALAYER_DYNAMIC_PRICE_CNY (1.5)
      proxyType: 104,
      flow: 0,
      stock: 0,
    },
  ]),
  getStaticProducts: vi.fn(async () => [
    {
      id: 10,
      productId: 'ids_jp_tokyo_1',
      name: 'Tokyo Static',
      proxyType: 103,
      productType: 1,
      price: 15, // $2.00 at 7.5 rate; + $1.50 profit = $3.50 (intentionally differs from AgentPrice 10)
      stock: 5,
      status: 1,
      country: 'JP',
      city: 'JPN000013',
      duration: 30,
      unit: 1,
    },
    {
      id: 11,
      productId: '静态IP资源_unassigned',
      name: 'Internal Unassigned',
      proxyType: 103,
      productType: 1,
      price: 15,
      stock: 5,
      status: 1,
      country: 'US',
      city: '-',
      duration: 30,
      unit: 1,
    },
  ]),
  getAgentProductPrices: vi.fn(async () => [
    { id: 10, type: 'ids_jp_tokyo_1', price: 10, costPrice: 0, globalPrice: 15 },
  ]),
  getTransactions: vi.fn(async () => ({ items: [] })),
  openDynamicProxy: vi.fn(async () => ({
    order_no: 'dyn-order-1',
    payload: { host: '1.2.3.4', port: 1080, protocol: 'socks5', username: 'u', password: 'p' },
  })),
  extractDynamicProxy: vi.fn(async () => ({
    host: '1.2.3.4',
    port: 1080,
    protocol: 'socks5',
    username: 'u',
    password: 'p',
  })),
  createStaticOrderV2: vi.fn(async () => ({
    order_no: 'static-order-1',
    payload: { host: '5.6.7.8', port: 1080, protocol: 'socks5', username: 'u', password: 'p' },
  })),
  getStaticOrders: vi.fn(async () => ({items:[{order_no:'static-order-1', instances:[{
    proxy_ip:'192.0.2.1',proxy_port:2333,expire_time:'2027-01-01 08:00:00'
  }]}]})),
  renewStaticOrder: vi.fn(async () => ({orderNo:'static-order-1',renewOrderNo:'r1'})),
  refundUserBalance: vi.fn(),
  debitUserProfit: vi.fn(async () => ({ id: 77, username: 'test', balance: 10 })),
}));

const app = Fastify();

beforeAll(async () => {
  registerErrorHandler(app);
  registerIdempotencyPersistence(app);
  await app.register(sessionRoutes, { prefix: '/v1/sessions' });
});

beforeEach(async () => {
  vi.clearAllMocks();
  for (const rows of Object.values(state.db)) rows.length = 0;
  state.db.agentApp.push(
    {
      id: 7,
      backendUserId: 77,
      backendUsername: 'test',
      backendPasswordEnc: 'test',
      maxActiveSessions: 10,
      wallet: { trialExpiresAt: new Date(0) },
    },
    {
      id: 139,
      backendUserId: 139,
      backendUsername: 'pricing',
      backendPasswordEnc: 'test',
      maxActiveSessions: 10,
    }
  );
  state.claim.mockResolvedValue(null);
  state.policy.mockResolvedValue(null);
  (env as any).NEXALAYER_DYNAMIC_PROFIT = 0.15;
  (env as any).NEXALAYER_STATIC_PROFIT = 1.5;
  const productService = await import('../../src/modules/product/product.service');
  productService.clearProductCacheForTests();
});

afterAll(async () => app.close());

describe('profit-based pricing (NEXALAYER_DYNAMIC_PROFIT & NEXALAYER_STATIC_PROFIT)', () => {
  it('prices catalog directly from upstream price + USD profit regardless of upstream price changes', async () => {
    const productService = await import('../../src/modules/product/product.service');
    const result = await productService.listPublicProducts({ type: 'all', in_stock: true, limit: 20 });

    // Dynamic: 2.25 CNY / 7.5 = $0.30 + $0.15 profit = $0.45
    // Static: 15 CNY / 7.5 = $2.00 + $1.50 profit = $3.50
    expect(result.items).toEqual([
      expect.objectContaining({ product_no: 'dynamic_2', price: 0.45 }),
      expect.objectContaining({
        product_no: 'ids_jp_tokyo_1',
        name: 'Tokyo, JP Dedicated Static Residential (ISP) Proxy',
        price: 3.5,
      }),
    ]);
    expect(result.items.some((item) => item.product_no.includes('静态IP资源'))).toBe(false);
  });

  it('checks upstream + profit balance on dynamic purchase and debits profit after upstream confirmation', async () => {
    // 0.2 GB: upstream = 2.25 * 0.2 = 0.45 CNY ($0.06), profit = $0.15 * 0.2 = $0.03 = 0.23 CNY -> total 0.68 CNY ($0.09)
    vi.mocked(backend.getBalance).mockResolvedValueOnce(0.5); // covers upstream 0.45 but NOT total 0.68
    const denied = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'idempotency-key': 'dyn-low-1' },
      payload: { session_type: 'dynamic', product_no: 'dynamic_2', quantity: 0.2 },
    });
    expect(denied.statusCode).toBe(402);
    expect(denied.json().error.code).toBe('INSUFFICIENT_BALANCE');
    expect(backend.openDynamicProxy).not.toHaveBeenCalled();
    expect(backend.debitUserProfit).not.toHaveBeenCalled();

    vi.mocked(backend.getBalance).mockResolvedValue(2.0);
    vi.mocked(backend.getTransactions).mockResolvedValueOnce({
      items: [{ order_no: 'dyn-order-1', amount: -0.45 }],
    });
    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'idempotency-key': 'dyn-ok-1' },
      payload: { session_type: 'dynamic', product_no: 'dynamic_2', quantity: 0.2 },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data.billing).toMatchObject({
      unit_price_usd: 0.45,
      estimated_charge_usd: 0.09,
    });

    await vi.waitFor(() => expect(state.db.agentSession[0].status).toBe('active'));
    expect(backend.openDynamicProxy).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({ unitPrice: 2.25, totalAmount: 0.45 })
    );
    expect(backend.debitUserProfit).toHaveBeenCalledWith(
      77,
      0.23,
      expect.stringContaining('order=dyn-order-1')
    );
    expect(state.db.agentSession[0].confirmedProvisioningUsd).toBe(0.09);
  });

  it('checks upstream + profit balance on static purchase and debits static profit after confirmation', async () => {
    // 1 IP x 1 month: upstream = 15 CNY ($2.00), profit = $1.50 = 11.25 CNY -> total 26.25 CNY ($3.50)
    vi.mocked(backend.getBalance).mockResolvedValueOnce(20);
    const denied = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'idempotency-key': 'static-low-1' },
      payload: {
        session_type: 'static',
        product_no: 'ids_jp_tokyo_1',
        country_code: 'JP',
        city_code: 'JPN000013',
      },
    });
    expect(denied.statusCode).toBe(402);
    expect(backend.createStaticOrderV2).not.toHaveBeenCalled();
    expect(backend.debitUserProfit).not.toHaveBeenCalled();

    vi.mocked(backend.getBalance).mockResolvedValue(30);
    vi.mocked(backend.getTransactions).mockResolvedValueOnce({
      items: [{ order_no: 'static-order-1', amount: -15 }],
    });
    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { 'idempotency-key': 'static-ok-1' },
      payload: {
        session_type: 'static',
        product_no: 'ids_jp_tokyo_1',
        country_code: 'JP',
        city_code: 'JPN000013',
      },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data.billing).toMatchObject({
      unit_price_usd: 3.5,
      estimated_charge_usd: 3.5,
    });

    await vi.waitFor(() => expect(state.db.agentSession[0].status).toBe('active'));
    expect(backend.createStaticOrderV2).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({ unitPrice: 15, totalAmount: 15 })
    );
    expect(backend.debitUserProfit).toHaveBeenCalledWith(
      77,
      11.25,
      expect.stringContaining('order=static-order-1')
    );
    expect(state.db.agentSession[0].confirmedProvisioningUsd).toBe(3.5);
  });

  it('checks balance and waits for confirmation before debiting renewal profit', async () => {
    state.db.agentSession.push({
      id: 1,
      sessionId: 'sess_renew_1',
      agent: {...state.db.agentApp[0],status:'active'},proxyHost:'192.0.2.1',proxyPort:2333,
      agentId: 7,
      sessionType: 'static',
      status: 'active',
      provisioningMode: 'purchase',
      backendOrderNo: 'static-order-1',
      backendProductNo: 'ids_jp_tokyo_1',
      countryCode: 'JP',
      cityCode: 'JPN000013',
      expiresAt: new Date('2027-01-01T00:00:00Z'),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 2 months: upstream = 30 CNY, profit = $3.00 = 22.50 CNY -> total 52.50 CNY
    vi.mocked(backend.getBalance).mockResolvedValueOnce(40);
    const denied = await app.inject({
      method: 'POST',
      url: '/v1/sessions/sess_renew_1/renew',
      headers: { 'idempotency-key': 'renew-low-1' },
      payload: { duration: 2 },
    });
    expect(denied.statusCode).toBe(402);
    expect(backend.renewStaticOrder).not.toHaveBeenCalled();

    vi.mocked(backend.getBalance).mockResolvedValueOnce(60);
    const ok = await app.inject({
      method: 'POST',
      url: '/v1/sessions/sess_renew_1/renew',
      headers: { 'idempotency-key': 'renew-ok-1' },
      payload: { duration: 2 },
    });
    expect(ok.statusCode).toBe(202);
    expect(ok.json().data).toMatchObject({renewal_status:'pending',estimated_charge_usd:7});
    expect(backend.renewStaticOrder).toHaveBeenCalledTimes(1);
    expect(backend.debitUserProfit).not.toHaveBeenCalled();
    expect(state.db.agentSession[0].expiresAt).toEqual(new Date('2027-01-01T00:00:00Z'));
  });
});
