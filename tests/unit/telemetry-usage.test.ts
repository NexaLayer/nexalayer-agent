import { beforeEach, describe, expect, it, vi } from 'vitest';

const findFirst = vi.fn();
const findUnique = vi.fn();
const update = vi.fn();
const create = vi.fn();
const findMany = vi.fn();
const groupBy = vi.fn();

vi.mock('../../src/app', () => ({
  prisma: {
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run({
      agentSession: { findUnique, update },
      agentTelemetry: { create },
    }),
    agentSession: { findFirst, findUnique, update },
    agentTelemetry: { create, findMany, groupBy },
  },
}));

describe('telemetry usage counters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findFirst.mockResolvedValue({ id: 9 });
    findUnique.mockResolvedValue({
      healthScore: 100,
      totalEvents: 0,
      successRate: 1,
      consecutiveFailures: 0,
    });
    create.mockResolvedValue({});
    update.mockResolvedValue({});
  });

  it('increments one request and the explicitly reported bytes', async () => {
    const service = await import('../../src/modules/telemetry/telemetry.service');
    await service.reportEvent(7, 'ses_1', {
      event_type: 'success',
      bytes_used: 1536,
      task_id: 'job-14',
      reported_cost_usd: '0.000123',
    });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        taskId: 'job-14', reportedBytes: 1536n, reportedCostUsd: '0.000123',
      }),
    }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 9 },
      data: expect.objectContaining({
        requestsCount: { increment: 1 },
        bytesUsed: { increment: 1536n },
      }),
    }));
  });

  it('accepts request and response byte counts in metadata', async () => {
    const service = await import('../../src/modules/telemetry/telemetry.service');
    await service.reportEvent(7, 'ses_1', {
      event_type: 'success',
      metadata: { request_bytes: 100, response_bytes: 250 },
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        bytesUsed: { increment: 350n },
      }),
    }));
  });
});

describe('target health', () => {
  it('separates target outcomes and surfaces a strict continuity failure', async () => {
    findFirst.mockResolvedValue({
      continuity: 'strict', exitContinuityLost: true, healthScore: 100,
      successRate: 1, consecutiveFailures: 0,
    });
    findMany.mockResolvedValue([{
      eventType: 'validation_failed', targetHost: 'one.example',
      statusCode: 200, createdAt: new Date(),
    }]);
    groupBy.mockResolvedValue([
      { targetHost: 'ONE.example.', eventType: 'success', _count: { _all: 1 } },
      { targetHost: 'one.example', eventType: 'validation_failed', _count: { _all: 1 } },
      { targetHost: 'two.example', eventType: 'captcha', _count: { _all: 2 } },
      { targetHost: 'two.example', eventType: 'block', _count: { _all: 1 } },
      { targetHost: 'two.example', eventType: 'timeout', _count: { _all: 1 } },
    ]);
    const { getSessionHealth } = await import('../../src/modules/telemetry/telemetry.service');
    const health = await getSessionHealth(7, 'ses_1');
    expect(health).toMatchObject({
      target_window_hours: 24,
      continuity_error: 'EXIT_IP_CHANGED',
      recommendation: 'rotate_now',
      recent_events: [{ target_host: 'one.example', status_code: 200 }],
      targets: [
        { target_host: 'one.example', success_rate: 0.5, validation_failure_rate: 0.5 },
        { target_host: 'two.example', success_rate: 0, challenge_rate: 0.5, block_rate: 0.25, timeout_rate: 0.25 },
      ],
    });
    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sessionId: 'ses_1', agentId: 7 }),
    }));
  });

  it('counts a reported HTTP 200 validation failure as a failure', async () => {
    findFirst.mockResolvedValue({ id: 9 });
    const { reportEvent } = await import('../../src/modules/telemetry/telemetry.service');
    await reportEvent(7, 'ses_1', {
      event_type: 'success', status_code: 200, metadata: { validation_failed: true },
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventType: 'validation_failed', statusCode: 200 }),
    }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        healthScore: 90, consecutiveFailures: 1, lastErrorType: 'validation_failed',
      }),
    }));
  });
});
