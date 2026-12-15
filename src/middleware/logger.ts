import { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../app';
import { safeActivityParameters } from '../modules/support/activity-reason';
import { recordRequestOutcome } from '../modules/support/status.service';

export function registerLogger(
  app: FastifyInstance
): void {
  app.addHook('onRequest', async (request) => {
    request.startTime = Date.now();
  });

  app.addHook(
    'onResponse',
    async (request, reply) => {
      recordRequestOutcome(request.url, reply.statusCode);
      if (shouldSkipLog(request)) return;

      const latencyMs = request.startTime
        ? Date.now() - request.startTime
        : 0;

      prisma.agentApiLog
        .create({
          data: {
            agentId: request.agentContext?.agentId ?? request.activityAgentId,
            method: request.method,
            path: request.routeOptions.url ?? (request.url.split('?')[0].startsWith('/v1/') ? '/v1/unknown' : 'unknown'),
            statusCode: reply.statusCode,
            requestBody: safeActivityParameters({
              ...(request.routeOptions.url === '/v1/sessions' && request.method === 'POST'
                ? request.body as Record<string, unknown> : {}),
              session_id: request.activitySessionId ?? (request.params as { session_id?: string } | undefined)?.session_id,
            }),
            responseSummary: request.activityReason ??
              (reply.statusCode === 202 ? 'Accepted for processing.' : undefined),
            latencyMs,
            ipAddress: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500),
            requestId: request.id,
            errorCode: request.errorCode,
          },
        })
        .catch((err) => {
          request.log.error(
            { err },
            'Failed to save API log'
          );
        });
    }
  );
}

function shouldSkipLog(request: FastifyRequest): boolean {
  if (request.routeOptions.url === '/v1/account/trial-preview') return true;
  const skipPaths = ['/v1/health', '/favicon.ico'];
  return skipPaths.some((p) =>
    request.url.startsWith(p)
  );
}
