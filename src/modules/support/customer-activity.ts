import { effectiveStatus } from '../session/expiry';
import { z } from 'zod/v3';
import { prisma } from '../../app';
import { env } from '../../config/env';
import { trialCreditExpired } from '../account/trial-policy';
import { HTTP_STATUS_FOR_ERROR, ERROR_CODES } from '../../config/constants';
import { AppError } from '../../utils/response';
import { activityReason, safeActivityParameters } from './activity-reason';
import {
  EVENT_CONVERSION_FIRST_TRAFFIC,
  EVENT_CONVERSION_PURCHASE,
} from '../analytics/conversion-attribution.service';

export function provisioningFailure(error: unknown) {
  const code = error instanceof AppError ? error.code : ERROR_CODES.BACKEND_ERROR;
  const reason = code === ERROR_CODES.BACKEND_TIMEOUT
    ? 'Upstream confirmation timed out. Check the existing order before retrying.'
    : activityReason(code);
  return { code, reason };
}

export async function recordProvisioningOutcome(
  agentId: number,
  sessionId: string,
  status: 'active' | 'error',
  failure?: ReturnType<typeof provisioningFailure>
): Promise<void> {
  await prisma.agentApiLog.create({
    data: {
      agentId,
      method: 'EVENT',
      path: '/v1/sessions/provisioning',
      statusCode: failure ? HTTP_STATUS_FOR_ERROR[failure.code] ?? 500 : 200,
      requestBody: { session_id: sessionId, status },
      errorCode: failure?.code,
      responseSummary: failure?.reason ?? 'Session provisioning completed.',
    },
  }).catch(() => console.error('[activity] could not record provisioning outcome', { agentId, sessionId, status }));
}

const activityQuery = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  after: z.coerce.number().int().nonnegative().max(2_147_483_647).default(0),
  limit: z.coerce.number().int().positive().max(100).default(25),
});

const decisions = new Set(['disabled', 'disposable', 'missing_installation', 'granted',
  'trial_budget_exhausted', 'trial_domain_cluster', 'network_or_device_limit']);

function signupDecision(metadata: unknown, hasClaim: boolean) {
  const value = (metadata as {trial_decision?: unknown} | null)?.trial_decision;
  return typeof value === 'string' && decisions.has(value) ? value : hasClaim ? 'granted' : null;
}

const ACQUISITION_KEYS = [
  'gclid',
  'gbraid',
  'wbraid',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'landing_page',
] as const;

function extractAcquisition(metadata: unknown): Record<string, string> | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const meta = metadata as Record<string, unknown>;
  const out: Record<string, string> = {};
  if (typeof meta.acquisition_source === 'string' && meta.acquisition_source.trim()) {
    out.source = meta.acquisition_source.trim();
  }
  const nested = meta.acquisition;
  if (nested && typeof nested === 'object') {
    const obj = nested as Record<string, unknown>;
    for (const key of ACQUISITION_KEYS) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) {
        out[key] = value.trim();
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

// Compare paired reads across the entire range, including adjacent result pages.
// The network and user-agent values stay inside the database. A shared client
// is a review signal only and cannot change anyone's access.
async function readClusters(from: Date, to: Date) {
  return prisma.$queryRaw<{ first_at: Date; last_at: Date; agent_ids: number[] }[]>`
    WITH paired AS (
      SELECT agent_id, ip_address, user_agent,
             floor(extract(epoch FROM created_at) / 300) AS bucket,
             min(created_at) AS first_at, max(created_at) AS last_at
      FROM agent_api_logs
      WHERE created_at >= ${from} AND created_at < ${to}
        AND method = 'GET' AND status_code = 200
        AND path IN ('/v1/account/info', '/v1/sessions')
        AND agent_id IS NOT NULL AND ip_address <> '' AND user_agent <> ''
      GROUP BY agent_id, ip_address, user_agent, bucket
      HAVING count(DISTINCT path) = 2
    )
    SELECT min(first_at) AS first_at, max(last_at) AS last_at,
           array_agg(agent_id ORDER BY agent_id) AS agent_ids
    FROM paired GROUP BY ip_address, user_agent, bucket
    HAVING count(*) >= 3 ORDER BY first_at, agent_ids`;
}

export async function listCustomerActivity(input: unknown) {
  const query = activityQuery.parse(input);
  const from = new Date(query.from);
  const to = new Date(query.to);
  if (to <= from || to.getTime() - from.getTime() > 31 * 86_400_000) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Specify an increasing time range of up to 31 days.');
  }
  const range = { gte: from, lt: to };
  const agents = await prisma.agentApp.findMany({
    where: {
      id: { gt: query.after },
      OR: [
        { createdAt: range },
        { apiLogs: { some: { createdAt: range } } },
        { sessions: { some: { OR: [{ createdAt: range }, { updatedAt: range }] } } },
      ],
    },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
    select: {
      id: true,
      name: true,
      backendUsername: true,
      backendUserId: true,
      metadata: true,
      wallet: { select: { trialExpiresAt: true } },
      trialClaims: { select: { claimedAmountUsd: true }, take: 1, orderBy: { claimedAt: 'asc' } },
      _count: { select: { sessions: { where: { status: { in: ['active','creating'] } } } } },
      createdAt: true,
      apiLogs: {
        where: { createdAt: range },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 501,
        select: {
          method: true, path: true, statusCode: true, errorCode: true,
          responseSummary: true, requestBody: true, requestId: true, createdAt: true,
        },
      },
      sessions: {
        where: { OR: [{ createdAt: range }, { updatedAt: range }] },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: 501,
        select: { sessionId: true, sessionType: true, status: true, expiresAt: true, updatedAt: true },
      },
    },
  });
  const page = agents.slice(0, query.limit);
  const pageIds = page.map((agent) => agent.id);
  const readGroups = query.after === 0 ? await readClusters(from, to) : undefined;
  const counts = await prisma.agentApiLog.groupBy({
    by: ['agentId', 'statusCode', 'method'],
    where: { agentId: { in: pageIds }, createdAt: range },
    _count: { _all: true },
  });
  const conversionEvents =
    pageIds.length > 0 && typeof prisma.agentEvent?.findMany === 'function'
      ? await prisma.agentEvent.findMany({
          where: {
            agentId: { in: pageIds },
            eventType: { in: [EVENT_CONVERSION_PURCHASE, EVENT_CONVERSION_FIRST_TRAFFIC] },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { agentId: true, eventType: true, payload: true, createdAt: true },
        })
      : [];
  const conversionsByAgent = new Map<
    number,
    {
      paid_orders_count: number;
      total_paid_usd: number;
      first_purchase_at: Date | null;
      first_purchase_usd: number | null;
      first_traffic_at: Date | null;
      first_traffic_gb: number | null;
      paid_orders: Array<{
        order_id: string;
        payment_method: string;
        amount_usd: number;
        is_first_purchase: boolean;
        ga4_sent: boolean;
        at: Date;
      }>;
    }
  >();
  for (const ev of conversionEvents) {
    if (ev.agentId === null) continue;
    let entry = conversionsByAgent.get(ev.agentId);
    if (!entry) {
      entry = {
        paid_orders_count: 0,
        total_paid_usd: 0,
        first_purchase_at: null,
        first_purchase_usd: null,
        first_traffic_at: null,
        first_traffic_gb: null,
        paid_orders: [],
      };
      conversionsByAgent.set(ev.agentId, entry);
    }
    const payload = (ev.payload ?? {}) as Record<string, unknown>;
    if (ev.eventType === EVENT_CONVERSION_PURCHASE) {
      const amt = Number(payload.amount_usd ?? 0);
      const isFirst = Boolean(payload.is_first_purchase);
      entry.paid_orders_count += 1;
      entry.total_paid_usd = Math.round((entry.total_paid_usd + amt) * 100) / 100;
      if (isFirst || entry.first_purchase_at === null) {
        entry.first_purchase_at = ev.createdAt;
        entry.first_purchase_usd = amt;
      }
      entry.paid_orders.push({
        order_id: String(payload.order_id ?? ''),
        payment_method: String(payload.payment_method ?? ''),
        amount_usd: amt,
        is_first_purchase: isFirst,
        ga4_sent: Boolean(payload.ga4_sent),
        at: ev.createdAt,
      });
    } else if (ev.eventType === EVENT_CONVERSION_FIRST_TRAFFIC && entry.first_traffic_at === null) {
      entry.first_traffic_at = ev.createdAt;
      entry.first_traffic_gb = Number(payload.used_gb ?? 0);
    }
  }

  return {
    from, to,
    read_clusters: readGroups,
    next_after: agents.length > query.limit ? page.at(-1)?.id : null,
    customers: page.map((agent) => {
      const totals = { succeeded: 0, failed: 0, accepted: 0, http_requests: 0, http_failures: 0,
        provisioning_events: 0, provisioning_failures: 0 };
      for (const row of counts) {
        if (row.agentId !== agent.id || row.statusCode === null) continue;
        const event = row.method === 'EVENT';
        totals[event ? 'provisioning_events' : 'http_requests'] += row._count._all;
        if (row.statusCode >= 400) totals[event ? 'provisioning_failures' : 'http_failures'] += row._count._all;
        if (row.statusCode >= 400) totals.failed += row._count._all;
        else if (row.statusCode === 202) totals.accepted += row._count._all;
        else if (row.statusCode >= 200 && row.statusCode < 300) totals.succeeded += row._count._all;
      }
      return {
        agent_id: agent.id,
        username: agent.backendUsername ?? agent.name,
        client_name: agent.name,
        registered_at: agent.createdAt,
        acquisition: extractAcquisition(agent.metadata),
        conversions: conversionsByAgent.get(agent.id) ?? {
          paid_orders_count: 0,
          total_paid_usd: 0,
          first_purchase_at: null,
          first_purchase_usd: null,
          first_traffic_at: null,
          first_traffic_gb: null,
          paid_orders: [],
        },
        backend_ready: Boolean(agent.backendUserId && agent.backendUsername),
        signup_trial_decision: signupDecision(agent.metadata, agent.trialClaims.length > 0),
        trial_grant_usd: agent.trialClaims.length ? Number(agent.trialClaims[0].claimedAmountUsd) : 0,
        trial_expires_at: agent.wallet?.trialExpiresAt ?? null,
        trial_expired_now: trialCreditExpired(agent.wallet?.trialExpiresAt),
        trial_paused_now: env.TRIAL_PAUSED_AGENT_IDS.has(String(agent.id)),
        active_or_creating_now: agent._count.sessions,
        ...totals,
        operations_truncated: agent.apiLogs.length > 500,
        sessions_truncated: agent.sessions.length > 500,
        operations: agent.apiLogs.slice(0, 500).map((log) => ({
          method: log.method,
          // Historical rows stored the raw URL. Never return query strings.
          operation: /^(?:\/v1\/(?:account|auth|billing|products|sessions|support|stats|profiles|telemetry|nl|fingerprints|proxies|browser|tasks|workspaces|workflows|system|proxy-pools)(?:\/[a-z_:-]+){0,4}\/?|\/v1\/public\/products)$/.test(log.path)
            ? log.path : 'other',
          status_code: log.statusCode,
          error_code: log.errorCode,
          reason: log.responseSummary ?? (log.errorCode ? activityReason(log.errorCode) : null),
          parameters: safeActivityParameters(log.requestBody),
          request_id: log.requestId,
          at: log.createdAt,
        })),
        sessions: agent.sessions.slice(0, 500).map((session) => ({
          session_id: session.sessionId,
          session_type: session.sessionType,
          status: effectiveStatus(session),
          updated_at: session.updatedAt,
        })),
      };
    }),
  };
}
