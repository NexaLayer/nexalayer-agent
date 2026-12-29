import { usageTaskIdSchema } from '../telemetry/telemetry.schema';
import { z } from 'zod/v3';
import { FastifyRequest, FastifyReply } from 'fastify';
import {
  createSessionSchema,
  usageParamsSchema,
  rotateSessionSchema,
  renewSessionSchema,
  listSessionsSchema,
  whitelistSchema,
  sessionCredentialsQuerySchema,
} from './session.schema';
import { REGIONS_ENDPOINT } from './session-policy';
import * as sessionService from './session.service';
import {
  sendSuccess,
  sendPaginated,
  AppError,
} from '../../utils/response';
import { ERROR_CODES } from '../../config/constants';

function getCtx(request: FastifyRequest) {
  const ctx = request.agentContext;
  if (!ctx) {
    throw new AppError(
      ERROR_CODES.AUTH_INVALID_KEY,
      'Not authenticated'
    );
  }
  return ctx;
}

export async function handleCreate(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply> {
  const ctx = getCtx(request);
  const parsed = createSessionSchema.safeParse(request.body);
  if (!parsed.success) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST,
      `Invalid session parameters. Set session_type to static or dynamic. For region codes, see ${REGIONS_ENDPOINT}.`,
      { issues: parsed.error.issues, regions_endpoint: REGIONS_ENDPOINT });
  }
  const body = parsed.data;
  const result = await sessionService.createSession(
    ctx.agentId,
    body,
    typeof request.headers['idempotency-key'] ===
      'string'
      ? request.headers['idempotency-key']
      : undefined
  );
  request.activitySessionId = result.session_id;
  return sendSuccess(reply, result, 202, request.startTime);
}

export async function handleGet(
  request: FastifyRequest<{
    Params: { session_id: string };
    Querystring: { include_credentials?: string };
  }>,
  reply: FastifyReply
): Promise<void> {
  const ctx = getCtx(request);
  const query = sessionCredentialsQuerySchema.parse(
    request.query ?? {}
  );
  const result = await sessionService.getSession(
    ctx.agentId,
    request.params.session_id,
    query.include_credentials
  );
  sendSuccess(reply, result, 200, request.startTime);
}

export async function handleList(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const ctx = getCtx(request);
  const query = listSessionsSchema.parse(
    request.query
  );
  const result = await sessionService.listSessions(
    ctx.agentId,
    query
  );
  sendPaginated(
    reply,
    result.items,
    result.total,
    result.page,
    result.page_size,
    request.startTime
  );
}

const usageQuerySchema = z.object({
  task_id: usageTaskIdSchema.optional(),
  scope: z.enum(['session']).optional(),
});

export async function handleUsage(
  request: FastifyRequest<{
    Params: { session_id: string };
  }>,
  reply: FastifyReply
): Promise<void> {
  const ctx = getCtx(request);
  const params = usageParamsSchema.safeParse(request.params);
  if (!params.success) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST,
      'session_id is required. Use an ID returned by GET /v1/sessions.',
      { issues: params.error.issues });
  }
  const query = usageQuerySchema.parse(request.query);
  const result = await sessionService.getSessionUsage(
    ctx.agentId,
    params.data.session_id,
    { taskId: query.task_id, sessionOnly: query.scope === 'session' }
  );
  sendSuccess(reply, result, 200, request.startTime);
}

export async function handleRotate(
  request: FastifyRequest<{
    Params: { session_id: string };
    Querystring: { include_credentials?: string };
  }>,
  reply: FastifyReply
): Promise<FastifyReply> {
  const ctx = getCtx(request);
  const body = rotateSessionSchema.parse(
    request.body ?? {}
  );
  const query = sessionCredentialsQuerySchema.parse(
    request.query ?? {}
  );
  const result = await sessionService.rotateSession(
    ctx.agentId,
    request.params.session_id,
    body.reason ?? 'manual',
    query.include_credentials
  );
  return sendSuccess(reply, result, 200, request.startTime);
}

export async function handleTerminate(
  request: FastifyRequest<{
    Params: { session_id: string };
  }>,
  reply: FastifyReply
): Promise<void> {
  const ctx = getCtx(request);
  const result = await sessionService.terminateSession(
    ctx.agentId,
    request.params.session_id
  );
  sendSuccess(reply, result, 200, request.startTime);
}

export async function handleRenew(
  request: FastifyRequest<{
    Params: { session_id: string };
  }>,
  reply: FastifyReply
): Promise<FastifyReply> {
  const ctx = getCtx(request);
  const body = renewSessionSchema.parse(request.body);
  const result = await sessionService.renewSession(
    ctx.agentId,
    request.params.session_id,
    body.duration,
    typeof request.headers['idempotency-key'] === 'string'
      ? request.headers['idempotency-key']
      : undefined,
    false,
    false,
    body.max_amount_usd
  );
  return sendSuccess(reply, result, 202, request.startTime);
}

export async function handlePreference(
  request: FastifyRequest<{ Params: { session_id: string } }>,
  reply: FastifyReply
) {
  const { auto_renew } = z.object({ auto_renew: z.boolean() }).strict().parse(request.body);
  const result = await sessionService.setAutoRenew(
    getCtx(request).agentId,
    request.params.session_id,
    auto_renew
  );
  return sendSuccess(reply, result, 200, request.startTime);
}

export async function handleWhitelist(
  request: FastifyRequest<{
    Params: { session_id: string };
  }>,
  reply: FastifyReply
): Promise<void> {
  const ctx = getCtx(request);
  const body = whitelistSchema.parse(request.body);
  const result = await sessionService.addWhitelist(ctx.agentId, request.params.session_id, body.ips);
  sendSuccess(reply, result, 200, request.startTime);
}

export async function handleRenewQuote(
  request: FastifyRequest<{ Params: { session_id: string } }>,
  reply: FastifyReply
) {
  const quote = await sessionService.renewSession(
    getCtx(request).agentId,
    request.params.session_id,
    1,
    undefined,
    false,
    true
  );
  return sendSuccess(reply, quote, 200, request.startTime);
}
