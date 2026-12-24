import { formatExitObservation } from '../session/exit-observation';
import type { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { prisma } from '../../app';
import { AppError } from '../../utils/response';
import {
  ERROR_CODES,
  RISK_LEVEL,
  HEALTH_RECOMMENDATION,
} from '../../config/constants';
import { ReportEventRequest } from './telemetry.schema';
import { recordFirstRealTraffic } from '../analytics/conversion-attribution.service';

const RISK_EVENTS = new Set([
  'http_error',
  'captcha',
  'block',
  'rate_limit',
  'timeout',
  'validation_failed',
]);

export async function reportEvent(
  agentId: number,
  sessionId: string,
  input: ReportEventRequest
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
  });

  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  const eventType = (input.event_type === 'custom' || input.event_type === 'success')
    && input.metadata?.validation_failed === true
    ? 'validation_failed'
    : input.event_type;
  const riskLevel = computeRiskLevel(eventType);
  const blockProbability = computeBlockProbability(
    input
  );

  const bytes = BigInt(reportedBytes(input));
  await prisma.$transaction(async (tx) => {
    // Serialize health updates for this session and commit the event with its counters.
    await tx.agentSession.update({
      where: { id: session.id },
      data: {
        requestsCount: { increment: 1 },
        bytesUsed: { increment: bytes },
      },
    });
    await tx.agentTelemetry.create({
      data: {
        agentId,
        sessionId,
        eventType,
        taskId: input.task_id,
        reportedBytes: bytes,
        reportedCostUsd: input.reported_cost_usd,
        statusCode: input.status_code,
        targetHost: input.target_host,
        latencyMs: input.latency_ms,
        errorMessage: input.error_message,
        riskLevel,
        blockProbability,
        metadata: (input.metadata ?? {}) as Record<
          string,
          string | number | boolean
        >,
      },
    });

    await updateSessionHealth(
      tx,
      session.id,
      eventType,
      riskLevel
    );
  });

  if (bytes > 0n) {
    void recordFirstRealTraffic({
      agentId,
      sessionId,
      reportedBytes: Number(bytes),
      source: 'telemetry',
    }).catch(() => undefined);
  }

  return {
    recorded: true,
    risk_level: riskLevel,
    block_probability: blockProbability,
  };
}

export async function batchReport(
  agentId: number,
  events: (ReportEventRequest & {
    session_id: string;
  })[]
) {
  const results = [];
  for (const event of events) {
    const { session_id, ...rest } = event;
    const result = await reportEvent(
      agentId,
      session_id,
      rest
    );
    results.push({ session_id, ...result });
  }
  return { processed: results.length, results };
}

export async function getSessionHealth(
  agentId: number,
  sessionId: string
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
    select: {
      riskLevel: true,
      healthScore: true,
      successRate: true,
      consecutiveFailures: true,
      lastErrorType: true,
      totalEvents: true,
      continuity: true,
      exitIp: true,
      exitChangeCount: true,
      exitChangedAt: true,
      exitCheckedAt: true,
      exitProbeError: true,
      exitContinuityLost: true,
    },
  });

  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  const windowHours = 24;
  const [recentEvents, grouped] = await Promise.all([
    prisma.agentTelemetry.findMany({
      where: { sessionId, agentId },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        eventType: true,
        targetHost: true,
        statusCode: true,
        latencyMs: true,
        riskLevel: true,
        createdAt: true,
      },
    }),
    prisma.agentTelemetry.groupBy({
      by: ['targetHost', 'eventType'],
      where: {
        sessionId,
        agentId,
        targetHost: { not: null },
        createdAt: { gte: new Date(Date.now() - windowHours * 60 * 60 * 1000) },
      },
      _count: { _all: true },
    }),
  ]);

  const targets = new Map<string, { total: number; success: number; captcha: number; block: number; timeout: number; validation_failed: number }>();
  for (const row of grouped) {
    const host = row.targetHost?.trim().toLowerCase().replace(/\.$/, '');
    if (!host) continue;
    const counts = targets.get(host) ?? {
      total: 0, success: 0, captcha: 0, block: 0, timeout: 0, validation_failed: 0,
    };
    const count = row._count._all;
    counts.total += count;
    if (!RISK_EVENTS.has(row.eventType)) counts.success += count;
    if (row.eventType === 'captcha' || row.eventType === 'block' ||
        row.eventType === 'timeout' || row.eventType === 'validation_failed') {
      counts[row.eventType] += count;
    }
    targets.set(host, counts);
  }

  const continuityLost = session.continuity === 'strict' && session.exitContinuityLost;
  const recommendation = continuityLost ? HEALTH_RECOMMENDATION.ROTATE_NOW : getRecommendation(
    session.healthScore,
    session.consecutiveFailures
  );

  return {
    session_id: sessionId,
    risk_level: session.riskLevel,
    health_score: session.healthScore,
    success_rate: Number(session.successRate),
    consecutive_failures: session.consecutiveFailures,
    last_error_type: session.lastErrorType,
    total_events: session.totalEvents,
    recommendation,
    exit_observation: formatExitObservation(session),
    ...(continuityLost ? { continuity_error: ERROR_CODES.EXIT_IP_CHANGED } : {}),
    target_window_hours: windowHours,
    targets: [...targets.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([host, counts]) => ({
      target_host: host,
      total_events: counts.total,
      success_rate: counts.success / counts.total,
      challenge_rate: counts.captcha / counts.total,
      block_rate: counts.block / counts.total,
      timeout_rate: counts.timeout / counts.total,
      validation_failure_rate: counts.validation_failed / counts.total,
    })),
    recent_events: recentEvents.map((e) => ({
      event_type: e.eventType,
      target_host: e.targetHost,
      status_code: e.statusCode,
      latency_ms: e.latencyMs,
      risk_level: e.riskLevel,
      timestamp: e.createdAt.toISOString(),
    })),
  };
}

function computeRiskLevel(eventType: string): string {
  if (eventType === 'block' || eventType === 'captcha') return RISK_LEVEL.HIGH;
  return RISK_EVENTS.has(eventType) ? RISK_LEVEL.MEDIUM : RISK_LEVEL.LOW;
}

function computeBlockProbability(
  input: ReportEventRequest
): number {
  const riskScores: Record<string, number> = {
    success: 0,
    http_error: 0.2,
    timeout: 0.1,
    rate_limit: 0.4,
    captcha: 0.6,
    block: 0.9,
    custom: 0.05,
  };
  return riskScores[input.event_type] ?? 0;
}

async function updateSessionHealth(
  tx: Prisma.TransactionClient,
  sessionDbId: number,
  eventType: string,
  riskLevel: string
): Promise<void> {
  const session = await tx.agentSession.findUnique({
    where: { id: sessionDbId },
    select: {
      healthScore: true,
      totalEvents: true,
      successRate: true,
      consecutiveFailures: true,
    },
  });

  if (!session) return;

  const isFailure = RISK_EVENTS.has(eventType);
  const newTotalEvents = session.totalEvents + 1;

  const currentSuccessCount = Math.round(
    Number(session.successRate) * session.totalEvents
  );
  const newSuccessCount = isFailure
    ? currentSuccessCount
    : currentSuccessCount + 1;
  const newSuccessRate =
    newTotalEvents > 0
      ? newSuccessCount / newTotalEvents
      : 1;

  const healthDelta = isFailure
    ? eventType === 'timeout'
      ? -5
      : -10
    : 2;
  const newHealthScore = Math.max(
    0,
    Math.min(100, session.healthScore + healthDelta)
  );

  const newConsecFailures = isFailure
    ? session.consecutiveFailures + 1
    : 0;

  await tx.agentSession.update({
    where: { id: sessionDbId },
    data: {
      totalEvents: newTotalEvents,
      successRate: new Decimal(
        newSuccessRate.toFixed(4)
      ),
      healthScore: newHealthScore,
      consecutiveFailures: newConsecFailures,
      riskLevel: riskLevel,
      lastErrorType: isFailure ? eventType : null,
    },
  });
}

function reportedBytes(input: ReportEventRequest): number {
  if (input.bytes_used !== undefined) return input.bytes_used;
  const metadata = input.metadata ?? {};
  const direct = Number(metadata.bytes_used ?? metadata.bytes);
  if (Number.isSafeInteger(direct) && direct >= 0) return direct;
  const requestBytes = Number(metadata.request_bytes ?? 0);
  const responseBytes = Number(metadata.response_bytes ?? 0);
  const total = requestBytes + responseBytes;
  return Number.isSafeInteger(total) && total >= 0 ? total : 0;
}

function getRecommendation(
  healthScore: number,
  consecutiveFailures: number
): string {
  if (
    consecutiveFailures >= 5 ||
    healthScore < 20
  ) {
    return HEALTH_RECOMMENDATION.PAUSE;
  }
  if (
    consecutiveFailures >= 3 ||
    healthScore < 50
  ) {
    return HEALTH_RECOMMENDATION.ROTATE_NOW;
  }
  if (healthScore < 70) {
    return HEALTH_RECOMMENDATION.CONSIDER_ROTATE;
  }
  return HEALTH_RECOMMENDATION.OK;
}
