import { beforeEach, expect, it, vi } from 'vitest';
import { Decimal } from '@prisma/client/runtime/library';

const { aggregate } = vi.hoisted(() => ({ aggregate: vi.fn() }));
vi.mock('../../src/app', () => ({ prisma: { agentTelemetry: { aggregate } } }));
import { readUsageAttribution } from '../../src/modules/session/usage-attribution';

const mib = 1024n * 1024n;
const now = new Date('2026-12-14T03:00:00Z');
const session = {
  agentId: 7, sessionId: 'ses_1', bytesUsed: 256n * mib,
  requestsCount: 20, confirmedProvisioningUsd: new Decimal('2.15'),
};

beforeEach(() => aggregate.mockReset());

it('scopes all reads to the owning agent, session and optional task', async () => {
  aggregate
    .mockResolvedValueOnce({
      _sum: { reportedBytes: 128n * mib, reportedCostUsd: new Decimal('0.345678') },
      _count: { _all: 6 },
    })
    .mockResolvedValueOnce({ _sum: { reportedBytes: 100n * mib } })
    .mockResolvedValueOnce({ _sum: { reportedBytes: 110n * mib } });

  const result = await readUsageAttribution(session, 'task-a', now);
  expect(result).toMatchObject({
    scope: 'task', task_id: 'task-a', reported_bytes: (128n * mib).toString(),
    reported_requests: 6,
    costs: { confirmed_provisioning_usd: null, client_reported_usd: '0.345678' },
    warnings: [{ code: 'REPORTED_USAGE_SPIKE' }],
  });
  for (const [query] of aggregate.mock.calls) {
    expect(query.where).toMatchObject({ agentId: 7, sessionId: 'ses_1', taskId: 'task-a' });
  }
  expect(aggregate.mock.calls[1][0].where.createdAt).toEqual({
    gte: new Date('2026-12-14T02:55:00Z'), lte: now,
  });
});

it.each([
  ['small burst', 63n * mib, 0n],
  ['steady traffic', 100n * mib, 1100n * mib],
])('does not warn for %s and preserves legacy lifetime counters', async (_, recent, baseline) => {
  aggregate
    .mockResolvedValueOnce({ _sum: { reportedBytes: null, reportedCostUsd: null }, _count: { _all: 0 } })
    .mockResolvedValueOnce({ _sum: { reportedBytes: recent } })
    .mockResolvedValueOnce({ _sum: { reportedBytes: baseline } });

  expect(await readUsageAttribution(session, undefined, now)).toMatchObject({
    scope: 'session', reported_bytes: session.bytesUsed.toString(), reported_requests: 20,
    costs: { confirmed_provisioning_usd: '2.15', client_reported_usd: null },
    warnings: [],
  });
});
