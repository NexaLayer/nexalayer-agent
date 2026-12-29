import type { AgentSession, SessionRenewal } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../../app';
import { env } from '../../config/env';
import { decrypt } from '../../utils/crypto';
import * as backend from '../../gateway/backend-client';
import { renewSession } from './session.service';
import { DAY, instanceExpiry, reminderSlot } from './expiry';

async function reconcile(job: SessionRenewal) {
  const session = await prisma.agentSession.findUnique({
    where: { id: job.sessionId },
    include: { agent: true },
  });
  if (!session?.backendOrderNo || !job.receipt || !session.proxyHost || !session.proxyPort) return;
  const { backendOrderNo: order, agent } = session;
  const result = await backend.renewalReceipt(order, job.receipt);
  if (result.orderNo !== order || result.renewOrderNo !== job.receipt || !result.final) return;
  if (!result.success) {
    const state = ['failed', 'refunded', 'cancelled', 'canceled'].includes(result.status)
      ? 'failed'
      : 'review';
    await prisma.$transaction(async (tx) => {
      const claim = await tx.sessionRenewal.updateMany({
        where: { id: job.id, state: 'pending' },
        data: { state },
      });
      if (claim.count)
        await tx.agentSession.update({ where: { id: session.id }, data: { renewalState: state } });
    });
    return;
  }
  if (result.networkSync || !agent.backendUsername || !agent.backendPasswordEnc || !agent.backendUserId)
    return;
  const token = await backend.getUserToken(agent.backendUsername, decrypt(agent.backendPasswordEnc));
  const orders = await backend.getStaticOrders(token, { search: order, page_size: 10 });
  const end = instanceExpiry(orders.items, order, session.proxyHost, session.proxyPort);
  if (!end || end <= job.periodEnd || end.getTime() <= Date.now()) return;
  // Reserve the fee exactly once. A lost response requires manual reconciliation.
  const claimed = await prisma.sessionRenewal.updateMany({
    where: { id: job.id, state: 'pending' },
    data: { state: 'settling' },
  });
  if (!claimed.count) return;
  let state = 'paid';
  try {
    if (Number(job.feeCny) > 0)
      await backend.debitUserProfit(
        agent.backendUserId,
        Number(job.feeCny),
        'NexaLayer renewal ' + job.id + ' ' + order
      );
  } catch {
    state = 'review';
  }
  await prisma.$transaction([
    prisma.sessionRenewal.update({ where: { id: job.id }, data: { state } }),
    prisma.agentSession.updateMany({
      where: { id: session.id, expiresAt: job.periodEnd, status: { in: ['active', 'expired'] } },
      data: {
        expiresAt: end,
        status: 'active',
        renewalState: state === 'paid' ? null : 'review',
        reminderKey: null,
      },
    }),
  ]);
}

async function notify(s: AgentSession, slot: number, review: boolean) {
  const end = s.expiresAt!;
  const key = 'expiry-' + s.id + '-' + end.getTime() + '-' + slot;
  if (s.reminderKey === key) return;
  const fresh = await prisma.agentSession.findFirst({
    where: {
      id: s.id,
      expiresAt: end,
      status: { in: ['active', 'expired'] },
      autoRenew: s.autoRenew,
      agent: { status: 'active' },
    },
    include: { agent: { select: { contactEmail: true } } },
  });
  if (
    !fresh?.agent.contactEmail ||
    fresh.reminderKey === key ||
    fresh.renewalState === 'pending' ||
    reminderSlot(end) !== slot ||
    end.getTime() !== fresh.expiresAt?.getTime()
  )
    return;
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) throw Error('Mail unavailable');
  const endpoint = s.proxyHost + ':' + s.proxyPort;
  const label = slot === 0 ? 'has expired' : 'expires in ' + slot + ' day' + (slot === 1 ? '' : 's');
  const action = review
    ? 'We could not confirm renewal. Check the original session and contact support before retrying.'
    : 'Renew the original session if it is still eligible. Availability after expiry is not guaranteed.';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Bearer ' + env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      from: 'NexaLayer <' + env.RESEND_FROM_EMAIL + '>',
      to: fresh.agent.contactEmail,
      subject: 'NexaLayer static proxy ' + label,
      text: [
        'Your static proxy ' + endpoint + ' ' + label + '.',
        'Expiry (UTC): ' + end.toISOString(),
        'Session: ' + s.sessionId,
        action,
        'Open Sessions at https://www.nexalayer.net/',
        'Support: support@nexalayer.net',
      ].join('\n'),
    }),
  });
  if (!response.ok) throw Error('Reminder rejected');
  await prisma.agentSession.updateMany({
    where: { id: s.id, expiresAt: end },
    data: { reminderKey: key },
  });
}

export async function renewalTick(log: FastifyBaseLogger) {
  const now = new Date();
  await prisma.agentSession.updateMany({
    where: { status: 'active', expiresAt: { lte: now } },
    data: { status: 'expired' },
  });
  const jobs = await prisma.sessionRenewal.findMany({
    where: { state: { in: ['pending', 'submitting', 'settling'] } },
  });
  for (const job of jobs) {
    try {
      if (job.state === 'pending')
        await reconcile(job).catch(() => log.error({ job: job.id }, 'Could not verify renewal receipt'));
      if (now.getTime() - job.createdAt.getTime() > 30 * 60000) {
        await prisma.$transaction(async (tx) => {
          const stale = await tx.sessionRenewal.updateMany({
            where: { id: job.id, state: job.state },
            data: { state: 'review' },
          });
          if (stale.count) {
            await tx.agentSession.update({
              where: { id: job.sessionId },
              data: { renewalState: 'review' },
            });
            log.error({ job: job.id }, 'Review unresolved renewal');
          }
        });
      }
    } catch {
      log.error({ job: job.id }, 'Renewal verification failed');
    }
  }
  const rows = await prisma.agentSession.findMany({
    where: {
      sessionType: 'static',
      provisioningMode: 'purchase',
      status: { in: ['active', 'expired'] },
      agent: { status: 'active' },
      backendOrderNo: { not: null },
      expiresAt: { gt: new Date(+now - DAY), lte: new Date(+now + 3 * DAY) },
    },
  });
  for (const s of rows) {
    if (s.agentId === env.DEMO_ACCOUNT_AGENT_ID || !s.expiresAt || s.renewalState === 'pending')
      continue;
    const slot = reminderSlot(s.expiresAt);
    if (slot === null) continue;
    if (s.autoRenew && !s.renewalState && slot > 0) {
      if (s.reminderKey === 'expiry-' + s.id + '-' + s.expiresAt.getTime() + '-' + slot) continue;
      try {
        await renewSession(s.agentId, s.sessionId, 1, undefined, true);
        continue;
      } catch {
        const current = await prisma.agentSession.findUnique({ where: { id: s.id } });
        if (
          !current ||
          !current.autoRenew ||
          current.renewalState === 'pending' ||
          current.expiresAt?.getTime() !== s.expiresAt.getTime()
        )
          continue;
        log.warn({ session: s.id }, 'Auto-renewal could not complete');
      }
    }
    try {
      await notify(s, slot, s.autoRenew || !!s.renewalState);
    } catch {
      log.error({ session: s.id }, 'Expiry email failed');
    }
  }
}

export function startRenewals(log: FastifyBaseLogger) {
  let busy = false;
  async function run() {
    if (busy) return;
    busy = true;
    try {
      await renewalTick(log);
    } catch {
      log.error('Session expiry scan failed');
    } finally {
      busy = false;
    }
  }
  void run();
  const timer = setInterval(run, 60000);
  return () => clearInterval(timer);
}
