import { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { trialLimitReason, creditMetadata } from './trial-policy';
import { toPublicDynamicProductNo } from '../../gateway/dynamic-product';
import { prisma } from '../../app';
import { AppError } from '../../utils/response';
import { ERROR_CODES, SESSION_TYPE } from '../../config/constants';
import type { UpdateBudgetRequest } from './account.schema';

function number(value: Prisma.Decimal | number | null | undefined): number {
  return value == null ? 0 : Number(value);
}

function startOfUtcDay(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function spend(agentId: number, tx: Prisma.TransactionClient = prisma) {
  // DELETE used to make a rejected dynamic purchase count again by changing
  // error to terminated while preserving its estimate. Keep all reservations,
  // confirmed purchases and ambiguous historical rows, including NULL errors.
  const where: Prisma.AgentSessionWhereInput = {
    agentId,
    status: { notIn: ['error', 'failed', 'cancelled'] },
    OR: [
      { status: { not: 'terminated' } },
      { sessionType: { not: 'dynamic' } },
      { provisioningMode: { not: 'purchase' } },
      { lastErrorType: null },
      { lastErrorType: { not: ERROR_CODES.INSUFFICIENT_BALANCE } },
      { backendOrderNo: { not: null } },
      { confirmedProvisioningUsd: { not: null } },
    ],
  };
  const renewals = await tx.sessionRenewal?.findMany({
    where: {agentId, state:{not:'failed'}}, select:{createdAt:true, amountUsd:true}
  }) ?? [];
  const today=startOfUtcDay();
  const [lifetime, daily] = await Promise.all([
    tx.agentSession.aggregate({
      where,
      _sum: { estimatedChargeUsd: true },
    }),
    tx.agentSession.aggregate({
      where: { ...where, createdAt: { gte: startOfUtcDay() } },
      _sum: { estimatedChargeUsd: true },
    }),
  ]);
  return {
    key_spend_usd: number(lifetime._sum.estimatedChargeUsd) + renewals.reduce((a,r)=>a+Number(r.amountUsd),0),
    daily_spend_usd: number(daily._sum.estimatedChargeUsd) + renewals.reduce((a,r)=>a+(r.createdAt>=today ? Number(r.amountUsd):0),0),
  };
}

export async function getBudget(agentId: number) {
  const [policy, usage] = await Promise.all([
    prisma.agentBudgetPolicy.findUnique({ where: { agentId } }),
    spend(agentId),
  ]);
  return {
    key_limit_usd: policy?.keyLimitUsd == null ? null : number(policy.keyLimitUsd),
    daily_limit_usd: policy?.dailyLimitUsd == null ? null : number(policy.dailyLimitUsd),
    pause_on_exceed: policy?.pauseOnExceed ?? true,
    paused: Boolean(policy?.pausedAt),
    paused_at: policy?.pausedAt?.toISOString() ?? null,
    pause_reason: policy?.pauseReason ?? null,
    alert_thresholds: policy?.alertThresholds ?? [50, 80, 100],
    ...usage,
    resets_at: new Date(startOfUtcDay().getTime() + 86_400_000).toISOString(),
  };
}

export async function updateBudget(agentId: number, input: UpdateBudgetRequest) {
  await prisma.agentBudgetPolicy.upsert({
    where: { agentId },
    create: {
      agentId,
      keyLimitUsd: input.key_limit_usd,
      dailyLimitUsd: input.daily_limit_usd,
      pauseOnExceed: input.pause_on_exceed,
      alertThresholds: input.alert_thresholds,
      pausedAt: input.paused === true ? new Date() : null,
      pauseReason: input.paused === true ? 'manual' : null,
    },
    update: {
      keyLimitUsd: input.key_limit_usd,
      dailyLimitUsd: input.daily_limit_usd,
      pauseOnExceed: input.pause_on_exceed,
      alertThresholds: input.alert_thresholds,
      ...(input.paused === undefined ? {} : {
        pausedAt: input.paused ? new Date() : null,
        pauseReason: input.paused ? 'manual' : null,
      }),
    },
  });
  return getBudget(agentId);
}

export async function assertBudgetAllowsSpend(agentId: number, amountUsd: number, tx: Prisma.TransactionClient = prisma) {
  const policy = await tx.agentBudgetPolicy.findUnique({ where: { agentId } });
  if (!policy) return;
  if (policy.pausedAt) {
    throw new AppError(ERROR_CODES.BUDGET_EXCEEDED, 'API key spending is paused', {
      reason: policy.pauseReason,
    });
  }
  const usage = await spend(agentId,tx);
  const projectedKey = usage.key_spend_usd + amountUsd;
  const projectedDaily = usage.daily_spend_usd + amountUsd;
  const keyLimit = policy.keyLimitUsd == null ? null : number(policy.keyLimitUsd);
  const dailyLimit = policy.dailyLimitUsd == null ? null : number(policy.dailyLimitUsd);
  const reason = keyLimit !== null && projectedKey > keyLimit
    ? 'key_limit_exceeded'
    : dailyLimit !== null && projectedDaily > dailyLimit
      ? 'daily_limit_exceeded'
      : null;
  if (!reason) return;
  throw new AppError(ERROR_CODES.BUDGET_EXCEEDED, 'Spend limit would be exceeded', {
    reason,
    requested_usd: amountUsd,
    projected_key_spend_usd: projectedKey,
    projected_daily_spend_usd: projectedDaily,
    key_limit_usd: keyLimit,
    daily_limit_usd: dailyLimit,
    paused: false,
  });
}

export async function createBudgetedSession(
  agentId: number,
  amountUsd: number,
  data: Prisma.AgentSessionUncheckedCreateInput,
  trial?: { quantity: number },
  balanceCny?: number,
  creditVersion?: Prisma.JsonValue,
  requiredBalanceCny?: number,
  exchangeRate?: number
) {
  let blockedDetails: Record<string, unknown> | null = null;
  const session = await prisma.$transaction(async (tx) => {
    // Serialize spend reservations for one API Key so simultaneous agents
    // cannot each pass the same remaining-budget check.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${agentId})`;
    // Recheck the version read before pricing once we own the same lock as
    // the admin. A concurrent grant must not bypass the trial guardrails.
    const current = await tx.agentApp.findUnique({
      where: { id: agentId }, select: { metadata: true, status: true },
    });
    const meta = creditMetadata(current?.metadata);
    if (!current || (current.status && current.status !== 'active'))
      throw new AppError(ERROR_CODES.ACCOUNT_DISABLED, 'Account unavailable.');
    if (meta.trial_credit_pending || meta.trial_credit_version !== creditVersion)
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, 'Trial credit changed. Refresh your balance before creating a new session.');
    if (trial) {
      const now = Date.now();
      const active = await tx.agentSession.count({
        where: { agentId, status: { in: ['active','creating'] } },
      });
      const attempts = await tx.agentSession.findMany({
        where: { agentId, createdAt: { gte: new Date(now - 86400000) } },
        select: { createdAt: true }, orderBy: { createdAt: 'desc' },
        take: env.TRIAL_MAX_SESSIONS_PER_DAY,
      });
      const existing = data.provisioningMode === 'existing';
      const reason = trialLimitReason({
        dynamic: data.sessionType === 'dynamic' &&
          toPublicDynamicProductNo(data.backendProductNo ?? '') === 'dynamic_2',
        quantity: existing ? 0.2 : trial.quantity, amount: existing ? 1 : amountUsd,
        active, daily: attempts.length,
        elapsedMs: attempts.length ? now - attempts[0].createdAt.getTime() : Infinity,
        maxActive: env.TRIAL_MAX_ACTIVE_SESSIONS, maxDaily: env.TRIAL_MAX_SESSIONS_PER_DAY,
        cooldown: env.TRIAL_SESSION_COOLDOWN_SECONDS,
      });
      if (reason) throw new AppError(ERROR_CODES.TRIAL_NOT_ELIGIBLE, reason);
    }
    if (data.provisioningMode === 'existing') return tx.agentSession.create({ data });
    const policy = await tx.agentBudgetPolicy.findUnique({ where: { agentId } });
    if (policy?.pausedAt) {
      throw new AppError(ERROR_CODES.BUDGET_EXCEEDED, 'API key spending is paused', {
        reason: policy.pauseReason,
      });
    }
    if (policy) {
      const usage = await spend(agentId, tx);
      const projectedKey = usage.key_spend_usd + amountUsd;
      const projectedDaily = usage.daily_spend_usd + amountUsd;
      const keyLimit = policy.keyLimitUsd == null ? null : number(policy.keyLimitUsd);
      const dailyLimit = policy.dailyLimitUsd == null ? null : number(policy.dailyLimitUsd);
      const reason = keyLimit !== null && projectedKey > keyLimit
        ? 'key_limit_exceeded'
        : dailyLimit !== null && projectedDaily > dailyLimit
          ? 'daily_limit_exceeded'
          : null;
      if (reason) {
        blockedDetails = {
          reason,
          requested_usd: amountUsd,
          projected_key_spend_usd: projectedKey,
          projected_daily_spend_usd: projectedDaily,
          key_limit_usd: keyLimit,
          daily_limit_usd: dailyLimit,
          paused: false,
        };
        return null;
      }
    }
    if (requiredBalanceCny !== undefined && requiredBalanceCny > 0) {
      if (balanceCny === undefined || !Number.isFinite(balanceCny)) {
        throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Account balance is unavailable.');
      }
      if (balanceCny + 0.01 < requiredBalanceCny) {
        const availableUsd =
          exchangeRate && exchangeRate > 0
            ? Math.round((Math.max(0, balanceCny) / exchangeRate) * 100) / 100
            : 0;
        throw new AppError(ERROR_CODES.INSUFFICIENT_BALANCE, 'Insufficient balance. No session or order was created.', {
          estimated_charge_usd: amountUsd,
          available_usd: availableUsd,
          available_cny: balanceCny,
        });
      }
    } else if (data.sessionType === SESSION_TYPE.DYNAMIC) {
      if (balanceCny === undefined || !Number.isFinite(balanceCny)) {
        throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Account balance is unavailable.');
      }
      // The catalog does not expose tier discounts. A positive CNY balance
      // may cover the final price even when it is below the displayed estimate.
      if (balanceCny <= 0) {
        throw new AppError(ERROR_CODES.INSUFFICIENT_BALANCE, 'Insufficient balance. No session or order was created.', {
          estimated_charge_usd: amountUsd,
          available_usd: 0,
          available_cny: balanceCny,
        });
      }
    }
    return tx.agentSession.create({ data });
  });
  if (!session) {
    throw new AppError(
      ERROR_CODES.BUDGET_EXCEEDED,
      'Spend limit would be exceeded',
      blockedDetails ?? undefined
    );
  }
  return session;
}

export async function getUsageAlerts(agentId: number) {
  const budget = await getBudget(agentId);
  const thresholds = Array.isArray(budget.alert_thresholds)
    ? budget.alert_thresholds.map(Number).filter(Number.isFinite)
    : [50, 80, 100];
  const alerts: Record<string, unknown>[] = [];
  for (const [scope, spent, limit] of [
    ['key', budget.key_spend_usd, budget.key_limit_usd],
    ['daily', budget.daily_spend_usd, budget.daily_limit_usd],
  ] as const) {
    if (typeof limit !== 'number' || limit <= 0) continue;
    const percent = Math.round((spent / limit) * 10000) / 100;
    for (const threshold of thresholds) {
      if (percent >= threshold) alerts.push({ scope, threshold_percent: threshold, percent_used: percent, spend_usd: spent, limit_usd: limit });
    }
  }
  return { alerts, paused: budget.paused, generated_at: new Date().toISOString() };
}
