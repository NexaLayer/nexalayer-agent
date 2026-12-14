import type { AgentSession } from '@prisma/client';
import { prisma } from '../../app';

const minute = 60_000;
const minimumSpikeBytes = 64n * 1024n * 1024n;
const spikeMultiplier = 5n;
const baselineWindows = 11n;

export async function readUsageAttribution(
  session: Pick<AgentSession, 'agentId' | 'sessionId' | 'bytesUsed' | 'requestsCount' | 'confirmedProvisioningUsd'>,
  taskId?: string,
  now = new Date()
) {
  const recentStart = new Date(now.getTime() - 5 * minute);
  const baselineStart = new Date(now.getTime() - 60 * minute);
  const where = {
    agentId: session.agentId,
    sessionId: session.sessionId,
    taskId,
    reportedBytes: { not: null },
  };
  const [totals, recent, baseline] = await Promise.all([
    prisma.agentTelemetry.aggregate({
      where,
      _sum: { reportedBytes: true, reportedCostUsd: true },
      _count: { _all: true },
    }),
    prisma.agentTelemetry.aggregate({
      where: { ...where, createdAt: { gte: recentStart, lte: now } },
      _sum: { reportedBytes: true },
    }),
    prisma.agentTelemetry.aggregate({
      where: { ...where, createdAt: { gte: baselineStart, lt: recentStart } },
      _sum: { reportedBytes: true },
    }),
  ]);
  const recentBytes = recent._sum.reportedBytes ?? 0n;
  const baselineBytes = baseline._sum.reportedBytes ?? 0n;
  const spike = recentBytes >= minimumSpikeBytes
    && recentBytes * baselineWindows >= baselineBytes * spikeMultiplier;

  return {
    scope: taskId === undefined ? 'session' : 'task',
    task_id: taskId ?? null,
    traffic_source: 'client_telemetry',
    reported_bytes: (taskId === undefined ? session.bytesUsed : totals._sum.reportedBytes ?? 0n).toString(),
    reported_requests: taskId === undefined ? session.requestsCount : totals._count._all,
    costs: {
      currency: 'USD',
      confirmed_provisioning_usd: taskId === undefined
        ? session.confirmedProvisioningUsd?.toFixed(2) ?? null
        : null,
      client_reported_usd: totals._sum.reportedCostUsd?.toFixed(6) ?? null,
    },
    warnings: spike ? [{
      code: 'REPORTED_USAGE_SPIKE',
      window_minutes: 5,
      reported_bytes: recentBytes.toString(),
      baseline_window_minutes: 55,
      baseline_reported_bytes: baselineBytes.toString(),
    }] : [],
  };
}
