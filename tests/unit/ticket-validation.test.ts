import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(async () => ({ data: { ticket_id: 'tkt_demo' }, statusCode: 201 })) }));
vi.mock('../../src/app', async () => {
  const { createFakePrisma } = await import('./helpers/fake-prisma');
  const { db, prisma } = createFakePrisma();
  db.agentApp.push({ id: 1, apiKey: 'ak_ticket_fixture', status: 'active', permissions: [] });
  return { prisma };
});
vi.mock('../../src/config/env', () => ({ env: {} }));
vi.mock('../../src/modules/support/ticket.service', () => ({ createTicket: h.create }));
vi.mock('../../src/modules/ops/ops-alert.service', () => ({ OPS_ALERT_EVENTS: {} }));

const app = Fastify();
const post = (payload: object, key?: string) => app.inject({
  method: 'POST',
  url: '/v1/support/tickets',
  headers: { 'x-api-key': 'ak_ticket_fixture', ...(key ? { 'idempotency-key': key } : {}) },
  payload,
});

beforeAll(async () => {
  const { registerErrorHandler } = await import('../../src/middleware/error-handler');
  const { registerIdempotencyPersistence } = await import('../../src/middleware/idempotency');
  const { supportTicketRoutes } = await import('../../src/modules/support/support.routes');
  registerErrorHandler(app);
  registerIdempotencyPersistence(app);
  await app.register(supportTicketRoutes, { prefix: '/v1/support' });
});
afterAll(async () => { await app.close(); });

describe('ticket field corrections', () => {
  it('returns a working minimal example, safe missing-field errors and corrections for common aliases', async () => {
    const res = await post({ title: 'hidden title', description: 'hidden details' });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('hidden');
    const { error, meta } = res.json();
    expect(error).toMatchObject({ code: 'INVALID_REQUEST', status: 400, retryable: false, request_id: meta.request_id });
    expect(error.details.issues).toMatchObject([
      { path: ['category'], code: 'invalid_type', received: 'undefined' },
      { path: ['summary'], code: 'invalid_type', received: 'undefined' },
      { path: [], code: 'unrecognized_keys', keys: ['title', 'description'] },
    ]);
    expect(error.message).toContain('reproduction.actual');
    expect(error.details.categories).toContain('bug');
    expect(h.create).not.toHaveBeenCalled();
    const fixed = await post(error.details.example);
    expect(fixed.statusCode).toBe(201);
  });

  it('rejects 201 characters and accepts 200 with additional detail using a fresh key', async () => {
    const input = { category: 'bug', summary: 'x'.repeat(201) };
    const failed = await post(input, 'before-edit');
    expect(failed.statusCode).toBe(400);
    const { message, details } = failed.json().error;
    expect(message).toMatch(/200.*reproduction.actual.*reproduction.expected.*1000/);
    expect(details.issues[0]).toMatchObject({ code: 'too_big', path: ['summary'], maximum: 200 });
    expect(details.guidance).toMatch(/Idempotency-Key/);
    const valid = { category: 'bug', summary: 'x'.repeat(200), reproduction: { actual: 'a'.repeat(1000) } };
    expect((await post(valid, 'after-edit')).statusCode).toBe(201);
    expect(h.create).toHaveBeenLastCalledWith(1, valid);
    expect((await post({ ...valid, summary: '  ' })).statusCode).toBe(400);
  });

  it('never reflects arbitrary extra field names, enum values, sensitive data or request bodies', async () => {
    const secret = 'ak_1234567890sensitive';
    const res = await post({
      category: secret, summary: 'hidden body', [secret]: true,
      reproduction: { [secret]: secret, method: secret, actual: 'a'.repeat(1001) },
      client: { via: secret }, notify: { [secret]: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toMatch(/sensitive|hidden body/);
    const issues = res.json().error.details.issues;
    expect(issues).toContainEqual(expect.objectContaining({ field: 'reproduction.actual', maximum: 1000 }));
    expect(issues).toContainEqual(expect.objectContaining({
      field: 'reproduction', unknown_count: 1, keys: [], allowed_fields: expect.arrayContaining(['actual', 'expected']),
    }));
  });

  it('bounds diagnostics for large invalid arrays while preserving the index and remedy', async () => {
    const res = await post({ category: 'bug', summary: 'test', request_ids: Array(80).fill('bad') });
    expect(res.statusCode).toBe(400);
    const { issues, issue_count } = res.json().error.details;
    expect(issues.length).toBeLessThanOrEqual(12);
    expect(issue_count).toBeGreaterThan(12);
    expect(issues).toContainEqual(expect.objectContaining({ path: ['request_ids', 0], message: expect.stringContaining('req_') }));
  });
});
