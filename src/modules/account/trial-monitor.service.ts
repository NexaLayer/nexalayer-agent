import { trialSignals } from './trial-signals';
import { prisma } from '../../app';
import { env } from '../../config/env';
import { OPS_ALERT_EVENTS, sendOpsAlert } from '../ops/ops-alert.service';

type MonitorLogger = {
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
};

function windowKey(now: Date): string {
  const windowMs = env.TRIAL_ALERT_WINDOW_MINUTES * 60_000;
  return String(Math.floor(now.getTime() / windowMs));
}

export async function checkTrialClaimSurge(logger: MonitorLogger): Promise<void> {
  const now = new Date();
  const since = new Date(
    now.getTime() - env.TRIAL_ALERT_WINDOW_MINUTES * 60_000
  );
  const claimCount = await prisma.agentTrialClaim.count({
    where: { claimedAt: { gte: since } },
  });

  if (claimCount < env.TRIAL_ALERT_CLAIM_THRESHOLD) return;

  // One alert per alert window (same behavior as before the shared
  // sendOpsAlert helper existed).
  await sendOpsAlert(
    OPS_ALERT_EVENTS.TRIAL_CLAIM_SURGE,
    'warning',
    {
      claim_count: claimCount,
      threshold: env.TRIAL_ALERT_CLAIM_THRESHOLD,
      window_minutes: env.TRIAL_ALERT_WINDOW_MINUTES,
      runbook: 'docs/LAUNCH_48H_ONCALL.md',
    },
    {
      dedupeKey: windowKey(now),
      windowMinutes: env.TRIAL_ALERT_WINDOW_MINUTES,
      logger,
      now,
    }
  );
}

async function checkSignupBehavior(logger: MonitorLogger) {
  const now = Date.now();
  const accounts = await prisma.agentApp.findMany({
    where: { createdAt: { gte: new Date(now - 3600000) } },
    take: 200, orderBy: { createdAt: 'desc' },
    select: {
      id: true, createdAt: true, trialBalance: true, metadata: true,
      apiLogs: { take: 30, orderBy: { createdAt: 'asc' },
        select: { createdAt: true, ipAddress: true, userAgent: true } },
      sessions: { take: 10, orderBy: { createdAt: 'asc' },
        where: { status: { notIn: ['error','failed','cancelled','creating'] } },
        select: { createdAt: true, estimatedChargeUsd: true } },
    },
  });
  const signals = trialSignals(accounts, now);
  if (!signals) return;
  const delivery = await sendOpsAlert('TRIAL_SIGNUP_BEHAVIOR', 'warning', signals, { logger });
  if (!delivery.deduped) {
    await prisma.agentEvent.create({ data: {
      eventType: 'trial_behavior_alert',
      payload: { ...signals, channels: delivery.channels, failures: delivery.failures.length },
    } });
  }
}

export function startTrialClaimMonitor(logger: MonitorLogger): () => void {
  const check = () => {
    void Promise.all([checkSignupBehavior(logger), checkTrialClaimSurge(logger)]).catch((error) => {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Trial claim monitor failed'
      );
    });
  };
  check();
  const timer = setInterval(
    check,
    env.TRIAL_ALERT_CHECK_INTERVAL_SECONDS * 1_000
  );
  timer.unref();
  return () => clearInterval(timer);
}
