import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CONSOLE_BILLING_URL } from '../../src/modules/support/support-contact';

let app: FastifyInstance;

beforeAll(async () => {
  const { buildApp, prisma } = await import('../../src/app');
  vi.spyOn(prisma.agentApiLog, 'create').mockResolvedValue({} as never);
  app = await buildApp();
});

afterAll(async () => {
  await app?.close();
  vi.restoreAllMocks();
});

it.each([
  ['/v1/account/transactions', '/v1/billing/transactions'],
  ['/v1/orders', '/v1/billing/transactions'],
  ['/v1/billing/usage', '/v1/sessions/{session_id}/usage'],
  ['/v1/usage', '/v1/sessions/{session_id}/usage'],
  ['/v1/traffic', '/v1/sessions/{session_id}/usage'],
  ['/v1/usage/summary', '/v1/sessions/{session_id}/usage'],
  ['/v1/account/usage', '/v1/sessions/{session_id}/usage'],
  ['/sessions/ses_123/traffic', '/v1/sessions/ses_123/usage'],
  ['/v1/account', '/v1/account/info'],
  ['/v1/account/me', '/v1/account/info'],
  ['/v1/account/balance', '/v1/billing/balance'],
  ['/v1/balance', '/v1/billing/balance'],
  ['/billing/balance?unused=value', '/v1/billing/balance'],
])('returns the correct endpoint for %s', async (url, path) => {
  const response = await app.inject({ method: 'GET', url });
  expect(response.statusCode).toBe(404);
  const { error } = response.json();
  expect(error.code).toBe('ROUTE_NOT_FOUND');
  expect(error.message).toContain(`GET ${path}`);
  expect(error.details.suggested_endpoints).toContainEqual({ method: 'GET', path });
});

it('corrects the catalog method without changing existing routes', async () => {
  const wrong = await app.inject({ method: 'POST', url: '/v1/products', payload: {} });
  expect(wrong.statusCode).toBe(404);
  expect(wrong.json().error.details.suggested_endpoints).toEqual([{ method: 'GET', path: '/v1/products' }]);

  for (const url of ['/v1/products', '/v1/products/regions', '/v1/billing/balance']) {
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.details?.suggested_endpoints).toBeUndefined();
  }
});

it('provides the OpenAPI reference and keeps unrelated 404s generic', async () => {
  const reference = await app.inject('/v1/openapi.json');
  expect(reference.json().error.details.docs_url).toBe('https://docs.nexalayer.net/api-reference/openapi');
  const unrelated = await app.inject('/unrelated');
  expect(unrelated.statusCode).toBe(404);
  expect(unrelated.json().error.message).toBe('Route not found');
});

it('includes the Billing entry for both upstream errors and asynchronously failed sessions', async () => {
  const { mapBackendError } = await import('../../src/gateway/error-mapper');
  expect(mapBackendError(422, '用户余额不足')).toMatchObject({
    code: 'INSUFFICIENT_BALANCE',
    details: { billing_url: CONSOLE_BILLING_URL },
  });

  const { prisma } = await import('../../src/app');
  const lookup = vi.spyOn(prisma.agentSession, 'findFirst').mockResolvedValueOnce({
    sessionId: 'ses_no_funds',
    sessionType: 'static',
    status: 'failed',
    lastErrorType: 'INSUFFICIENT_BALANCE',
    bytesUsed: 0n,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as never);
  try {
    const { getSession } = await import('../../src/modules/session/session.service');
    const session = await getSession(7, 'ses_no_funds');
    expect(session.health).toMatchObject({
      last_error_type: 'INSUFFICIENT_BALANCE',
      billing_url: CONSOLE_BILLING_URL,
    });
    expect(session.health.message).toMatch(/Open Billing/);
  } finally {
    lookup.mockRestore();
  }
});
