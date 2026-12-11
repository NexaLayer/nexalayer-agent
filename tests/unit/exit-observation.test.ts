import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { findMany, updateMany, create, request, destroy } = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  create: vi.fn(),
  request: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock('undici', () => ({
  ProxyAgent: class { destroy = destroy; },
  Socks5ProxyAgent: class { destroy = destroy; },
  request,
}));

vi.mock('../../src/app', () => ({
  prisma: {
    agentSession: { findMany },
    $transaction: (run: (tx: unknown) => Promise<void>) => run({
      agentSession: { updateMany },
      agentTelemetry: { create },
    }),
  },
}));

import { startExitObservation } from '../../src/modules/session/exit-observation';

const priorCheck = new Date('2026-12-11T00:00:00Z');
const session = {
  id: 1, agentId: 7, sessionId: 'ses_1', exitIp: '192.0.2.1',
  proxyHost: 'proxy.example', proxyPort: 1080, proxyProtocol: 'socks5',
  exitCheckedAt: priorCheck, lastRotatedAt: null,
};

beforeEach(() => {
  vi.stubEnv('SESSION_EXIT_OBSERVATION_ENABLED', 'true');
  findMany.mockReset().mockResolvedValueOnce([session]).mockResolvedValue([]);
  updateMany.mockResolvedValue({ count: 1 });
  request.mockResolvedValue({
    statusCode: 200,
    body: [Buffer.from('{"ip":"192.0.2.2"}')],
  });
});

afterEach(() => vi.unstubAllEnvs());

it('persists a changed exit and inserts one event for the winning update', async () => {
  const stop = startExitObservation({ warn: vi.fn() });
  try {
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith({
      data: {
        agentId: 7, sessionId: 'ses_1', eventType: 'exit_ip_changed',
        metadata: { previous_ip: '192.0.2.1', exit_ip: '192.0.2.2' },
      },
    }));
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 1, status: 'active', lastRotatedAt: null, exitCheckedAt: priorCheck },
      data: expect.objectContaining({
        exitIp: '192.0.2.2', exitChangeCount: { increment: 1 }, exitContinuityLost: true,
      }),
    }));
  } finally {
    stop();
  }
});

it('keeps the prior exit when the probe fails', async () => {
  request.mockRejectedValueOnce(new Error('timeout'));
  const stop = startExitObservation({ warn: vi.fn() });
  try {
    await vi.waitFor(() => expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { exitCheckedAt: expect.any(Date), exitProbeError: 'exit_unobservable' },
    })));
    expect(create).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('skips the change event when a concurrent update wins', async () => {
  updateMany.mockResolvedValueOnce({ count: 0 });
  const stop = startExitObservation({ warn: vi.fn() });
  try {
    await vi.waitFor(() => expect(findMany).toHaveBeenCalledTimes(2));
    expect(create).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});
