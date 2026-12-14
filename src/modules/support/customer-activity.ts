import { z } from 'zod/v3';
import { prisma } from '../../app';
import { HTTP_STATUS_FOR_ERROR, ERROR_CODES } from '../../config/constants';
import { AppError } from '../../utils/response';
import { activityReason, safeActivityParameters } from './activity-reason';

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
        select: { sessionId: true, sessionType: true, status: true, updatedAt: true },
      },
    },
  });
  const page = agents.slice(0, query.limit);
  const counts = await prisma.agentApiLog.groupBy({
    by: ['agentId', 'statusCode'],
    where: { agentId: { in: page.map((agent) => agent.id) }, createdAt: range },
    _count: { _all: true },
  });

  return {
    from, to,
    next_after: agents.length > query.limit ? page.at(-1)?.id : null,
    customers: page.map((agent) => {
      const totals = { succeeded: 0, failed: 0, accepted: 0 };
      for (const row of counts) {
        if (row.agentId !== agent.id || row.statusCode === null) continue;
        if (row.statusCode >= 400) totals.failed += row._count._all;
        else if (row.statusCode === 202) totals.accepted += row._count._all;
        else if (row.statusCode >= 200 && row.statusCode < 300) totals.succeeded += row._count._all;
      }
      return {
        agent_id: agent.id,
        username: agent.backendUsername ?? agent.name,
        client_name: agent.name,
        registered_at: agent.createdAt,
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
          status: session.status,
          updated_at: session.updatedAt,
        })),
      };
    }),
  };
}
