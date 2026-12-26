import type { Prisma } from '@prisma/client';
import { prisma } from '../../app';
import { env } from '../../config/env';
import * as backend from '../../gateway/backend-client';
import { decrypt } from '../../utils/crypto';
import { SESSION_TYPE } from '../../config/constants';

export type PaymentMethod = 'waffo_card' | 'usdt_trc20' | 'usdc_base';

export interface ConfirmedPurchaseInput {
  agentId: number;
  orderId: string;
  amountUsd: number;
  paymentMethod: PaymentMethod;
  occurredAt?: Date;
}

export interface FirstTrafficInput {
  agentId: number;
  sessionId?: string;
  usedGb?: number;
  reportedBytes?: number;
  source: 'telemetry' | 'session_usage' | 'reconciler_local' | 'reconciler_upstream';
}

interface AcquisitionSnapshot {
  source?: string;
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  landing_page?: string;
  ga_client_id?: string;
}

export const EVENT_CONVERSION_PURCHASE = 'conversion_purchase';
export const EVENT_CONVERSION_FIRST_TRAFFIC = 'conversion_first_traffic';

const inFlightOrders = new Set<string>();
const inFlightTrafficAgents = new Set<number>();

const ACQ_KEYS = [
  'gclid',
  'gbraid',
  'wbraid',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'landing_page',
  'ga_client_id',
] as const;

export function readAcquisitionSnapshot(metadata: unknown): AcquisitionSnapshot {
  if (!metadata || typeof metadata !== 'object') return {};
  const meta = metadata as Record<string, unknown>;
  const out: AcquisitionSnapshot = {};
  if (typeof meta.acquisition_source === 'string' && meta.acquisition_source.trim()) {
    out.source = meta.acquisition_source.trim();
  }
  const nested = meta.acquisition;
  if (nested && typeof nested === 'object') {
    const obj = nested as Record<string, unknown>;
    for (const key of ACQ_KEYS) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) {
        out[key] = value.trim();
      }
    }
  }
  return out;
}

export async function sendGa4MeasurementProtocol(
  agentId: number,
  gaClientId: string | undefined,
  events: Array<{ name: string; params: Record<string, string | number | boolean> }>
): Promise<{ sent: boolean; status?: number; reason?: string }> {
  const measurementId = env.GA4_MEASUREMENT_ID;
  const apiSecret = env.GA4_API_SECRET;
  if (!measurementId || !apiSecret) {
    return { sent: false, reason: 'ga4_mp_unconfigured' };
  }
  const clientId = gaClientId && /^[0-9]{1,20}\.[0-9]{1,20}$/.test(gaClientId)
    ? gaClientId
    : `agent.${agentId}`;

  const url =
    `https://www.google-analytics.com/mp/collect` +
    `?measurement_id=${encodeURIComponent(measurementId)}` +
    `&api_secret=${encodeURIComponent(apiSecret)}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          user_id: String(agentId),
          events,
        }),
        signal: controller.signal,
      });
      return { sent: res.ok, status: res.status };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      sent: false,
      reason: error instanceof Error ? error.name : 'fetch_failed',
    };
  }
}

export async function recordConfirmedPurchase(
  input: ConfirmedPurchaseInput
): Promise<{ recorded: boolean; deduplicated?: boolean; isFirstPurchase?: boolean }> {
  const orderId = input.orderId.trim();
  if (!orderId || !Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
    return { recorded: false };
  }
  if (typeof prisma.agentEvent?.findMany !== 'function') {
    return { recorded: false };
  }
  if (inFlightOrders.has(orderId)) {
    return { recorded: false, deduplicated: true };
  }

  inFlightOrders.add(orderId);
  try {
    const existingEvents = await prisma.agentEvent.findMany({
      where: {
        agentId: input.agentId,
        eventType: EVENT_CONVERSION_PURCHASE,
      },
      select: { id: true, payload: true },
    });

    const alreadyRecorded = existingEvents.some((ev) => {
      const p = ev.payload as Record<string, unknown> | null;
      return p?.order_id === orderId;
    });
    if (alreadyRecorded) {
      return { recorded: false, deduplicated: true };
    }

    const isFirstPurchase = existingEvents.length === 0;
    const agent = typeof prisma.agentApp?.findUnique === 'function'
      ? await prisma.agentApp.findUnique({
          where: { id: input.agentId },
          select: { metadata: true },
        })
      : null;
    const acquisition = readAcquisitionSnapshot(agent?.metadata);
    const amountRounded = Math.round(input.amountUsd * 100) / 100;
    const occurredAt = (input.occurredAt ?? new Date()).toISOString();

    const gaEvents: Array<{ name: string; params: Record<string, string | number | boolean> }> = [
      {
        name: 'purchase',
        params: {
          transaction_id: orderId,
          currency: 'USD',
          value: amountRounded,
          payment_method: input.paymentMethod,
          is_first_purchase: isFirstPurchase,
          ...(acquisition.source ? { acquisition_source: acquisition.source } : {}),
          ...(acquisition.gclid ? { gclid_present: true } : {}),
        },
      },
    ];

    if (isFirstPurchase) {
      gaEvents.push({
        name: 'first_purchase',
        params: {
          transaction_id: orderId,
          currency: 'USD',
          value: amountRounded,
          payment_method: input.paymentMethod,
          ...(acquisition.source ? { acquisition_source: acquisition.source } : {}),
        },
      });
    }

    const gaResult = await sendGa4MeasurementProtocol(
      input.agentId,
      acquisition.ga_client_id,
      gaEvents
    );

    const { ga_client_id: _gaCid, ...publicAcquisition } = acquisition;
    const payload = {
      order_id: orderId,
      payment_method: input.paymentMethod,
      amount_usd: amountRounded,
      currency: 'USD',
      is_first_purchase: isFirstPurchase,
      occurred_at: occurredAt,
      ga4_sent: gaResult.sent,
      ...(gaResult.status !== undefined ? { ga4_status: gaResult.status } : {}),
      ...(gaResult.reason ? { ga4_reason: gaResult.reason } : {}),
      ...(Object.keys(publicAcquisition).length ? { acquisition: publicAcquisition } : {}),
    } as Prisma.InputJsonObject;

    await prisma.agentEvent.create({
      data: {
        agentId: input.agentId,
        eventType: EVENT_CONVERSION_PURCHASE,
        payload,
      },
    });

    return { recorded: true, isFirstPurchase };
  } finally {
    inFlightOrders.delete(orderId);
  }
}

export async function recordFirstRealTraffic(
  input: FirstTrafficInput
): Promise<{ recorded: boolean; deduplicated?: boolean }> {
  const usedGb = Number(input.usedGb ?? 0);
  const reportedBytes = Number(input.reportedBytes ?? 0);
  if (!(usedGb > 0 || reportedBytes > 0)) {
    return { recorded: false };
  }
  if (typeof prisma.agentEvent?.findFirst !== 'function') {
    return { recorded: false };
  }
  if (inFlightTrafficAgents.has(input.agentId)) {
    return { recorded: false, deduplicated: true };
  }

  inFlightTrafficAgents.add(input.agentId);
  try {
    const existing = await prisma.agentEvent.findFirst({
      where: {
        agentId: input.agentId,
        eventType: EVENT_CONVERSION_FIRST_TRAFFIC,
      },
      select: { id: true },
    });
    if (existing) {
      return { recorded: false, deduplicated: true };
    }

    const agent = typeof prisma.agentApp?.findUnique === 'function'
      ? await prisma.agentApp.findUnique({
          where: { id: input.agentId },
          select: { metadata: true },
        })
      : null;
    const acquisition = readAcquisitionSnapshot(agent?.metadata);
    const normalizedGb = usedGb > 0
      ? Math.round(usedGb * 1_000_000) / 1_000_000
      : Math.round((reportedBytes / 1024 ** 3) * 1_000_000) / 1_000_000;

    const gaResult = await sendGa4MeasurementProtocol(
      input.agentId,
      acquisition.ga_client_id,
      [
        {
          name: 'first_proxy_traffic',
          params: {
            source: input.source,
            used_gb: normalizedGb,
            reported_bytes: Math.max(0, Math.round(reportedBytes)),
            ...(input.sessionId ? { proxy_session_id: input.sessionId } : {}),
            ...(acquisition.source ? { acquisition_source: acquisition.source } : {}),
          },
        },
      ]
    );

    const { ga_client_id: _gaCid, ...publicAcquisition } = acquisition;
    const payload = {
      source: input.source,
      used_gb: normalizedGb,
      reported_bytes: Math.max(0, Math.round(reportedBytes)),
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      ga4_sent: gaResult.sent,
      ...(gaResult.status !== undefined ? { ga4_status: gaResult.status } : {}),
      ...(gaResult.reason ? { ga4_reason: gaResult.reason } : {}),
      ...(Object.keys(publicAcquisition).length ? { acquisition: publicAcquisition } : {}),
    } as Prisma.InputJsonObject;

    await prisma.agentEvent.create({
      data: {
        agentId: input.agentId,
        sessionId: input.sessionId ?? null,
        eventType: EVENT_CONVERSION_FIRST_TRAFFIC,
        payload,
      },
    });

    return { recorded: true };
  } finally {
    inFlightTrafficAgents.delete(input.agentId);
  }
}

export async function lookupAgentIdForOrder(orderId: string): Promise<number | null> {
  if (!orderId || typeof prisma.agentUsageRecord?.findMany !== 'function') {
    return null;
  }
  const since = new Date(Date.now() - 14 * 86_400_000);
  const recent = await prisma.agentUsageRecord.findMany({
    where: {
      action: 'recharge_created',
      createdAt: { gte: since },
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: { agentId: true, details: true },
  });
  for (const row of recent) {
    const details = row.details as Record<string, unknown> | null;
    if (details?.order_id === orderId) {
      return row.agentId;
    }
  }
  return null;
}

interface ReconcilerLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

export async function reconcilePendingConversions(
  log?: ReconcilerLogger,
  deps?: {
    checkRecharge?: (agentId: number, orderId: string) => Promise<{
      status?: string;
      source?: string;
      amount_usd?: number;
      amount_usdc?: string;
      amount_usdt?: string | number;
    }>;
  }
): Promise<{ checkedOrders: number; recordedPurchases: number; checkedAgents: number; recordedTraffic: number }> {
  let checkedOrders = 0;
  let recordedPurchases = 0;
  let checkedAgents = 0;
  let recordedTraffic = 0;

  const checkRecharge = deps?.checkRecharge
    ?? (await import('../billing/billing.service')).checkRechargeStatus;

  // Pass 1: Reconcile recent pending/closed-tab USDT, USDC, and Waffo top-ups (last 48h).
  const rechargeSince = new Date(Date.now() - 48 * 3600 * 1000);
  const createdRecharges = await prisma.agentUsageRecord.findMany({
    where: {
      action: 'recharge_created',
      createdAt: { gte: rechargeSince },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { agentId: true, details: true, createdAt: true },
  });

  if (createdRecharges.length > 0) {
    const candidateAgentIds = [...new Set(createdRecharges.map((r) => r.agentId))];
    const existingPurchases = await prisma.agentEvent.findMany({
      where: {
        agentId: { in: candidateAgentIds },
        eventType: EVENT_CONVERSION_PURCHASE,
      },
      select: { payload: true },
    });
    const recordedOrderIds = new Set<string>();
    for (const ev of existingPurchases) {
      const p = ev.payload as Record<string, unknown> | null;
      if (typeof p?.order_id === 'string') recordedOrderIds.add(p.order_id);
    }

    const seenOrders = new Set<string>();
    for (const row of createdRecharges) {
      if (checkedOrders >= 25) break;
      const details = row.details as Record<string, unknown> | null;
      const orderId = typeof details?.order_id === 'string' ? details.order_id : '';
      if (!orderId || recordedOrderIds.has(orderId) || seenOrders.has(orderId)) continue;
      seenOrders.add(orderId);
      checkedOrders += 1;

      try {
        const statusRes = await checkRecharge(row.agentId, orderId);
        const st = String(statusRes?.status ?? '').toLowerCase();
        if (st === 'confirmed' || st === 'paid') {
          const src = String(statusRes?.source ?? details?.source ?? '').toLowerCase();
          const paymentMethod: PaymentMethod =
            src === 'waffo' ? 'waffo_card' : src === 'usdc' ? 'usdc_base' : 'usdt_trc20';
          const rawStatus = statusRes as Record<string, unknown> | undefined;
          const fallbackUsd = Number(details?.amount_usd ?? rawStatus?.amount_usdc ?? rawStatus?.amount_usdt ?? 0);
          const amountUsd = Number(rawStatus?.amount_usd ?? fallbackUsd);
          if (amountUsd > 0) {
            const res = await recordConfirmedPurchase({
              agentId: row.agentId,
              orderId,
              amountUsd,
              paymentMethod,
            });
            if (res.recorded) recordedPurchases += 1;
          }
        }
      } catch (error) {
        log?.warn(
          { agentId: row.agentId, orderId, err: error instanceof Error ? error.message : String(error) },
          'Conversion reconciler failed to check recharge order'
        );
      }
    }
  }

  // Pass 2: Detect first real proxy traffic (> 0 B) for agents active in the last 14 days.
  const trafficSince = new Date(Date.now() - 14 * 86_400_000);
  const recentSessions = await prisma.agentSession.findMany({
    where: {
      createdAt: { gte: trafficSince },
      status: { in: ['active', 'expired', 'terminated'] },
    },
    orderBy: { updatedAt: 'desc' },
    take: 200,
    select: {
      agentId: true,
      sessionId: true,
      sessionType: true,
      backendProductNo: true,
      bytesUsed: true,
    },
  });

  if (recentSessions.length > 0) {
    const agentIds = [...new Set(recentSessions.map((s) => s.agentId))];
    const existingTraffic = await prisma.agentEvent.findMany({
      where: {
        agentId: { in: agentIds },
        eventType: EVENT_CONVERSION_FIRST_TRAFFIC,
      },
      select: { agentId: true },
    });
    const alreadyTracked = new Set(existingTraffic.map((e) => e.agentId).filter((id): id is number => id !== null));

    const byAgent = new Map<number, typeof recentSessions>();
    for (const s of recentSessions) {
      if (alreadyTracked.has(s.agentId)) continue;
      const list = byAgent.get(s.agentId) ?? [];
      list.push(s);
      byAgent.set(s.agentId, list);
    }

    for (const [agentId, sessions] of byAgent.entries()) {
      if (checkedAgents >= 20) break;
      checkedAgents += 1;

      const localHit = sessions.find((s) => s.bytesUsed > 0n);
      if (localHit) {
        const res = await recordFirstRealTraffic({
          agentId,
          sessionId: localHit.sessionId,
          reportedBytes: Number(localHit.bytesUsed),
          source: 'reconciler_local',
        });
        if (res.recorded) recordedTraffic += 1;
        continue;
      }

      const dynamicSession = sessions.find(
        (s) => s.sessionType === SESSION_TYPE.DYNAMIC && s.backendProductNo
      );
      if (!dynamicSession?.backendProductNo) continue;

      try {
        const agent = await prisma.agentApp.findUnique({
          where: { id: agentId },
          select: { backendUsername: true, backendPasswordEnc: true },
        });
        if (!agent?.backendUsername || !agent.backendPasswordEnc) continue;
        const userToken = await backend.getUserToken(
          agent.backendUsername,
          decrypt(agent.backendPasswordEnc)
        );
        const upstream = await backend.getDynamicResourceUsage(
          userToken,
          dynamicSession.backendProductNo
        );
        if (upstream.used_gb > 0) {
          const res = await recordFirstRealTraffic({
            agentId,
            sessionId: dynamicSession.sessionId,
            usedGb: upstream.used_gb,
            source: 'reconciler_upstream',
          });
          if (res.recorded) recordedTraffic += 1;
        }
      } catch (error) {
        log?.warn(
          { agentId, err: error instanceof Error ? error.message : String(error) },
          'Conversion reconciler failed to check upstream dynamic traffic'
        );
      }
    }
  }

  if (recordedPurchases > 0 || recordedTraffic > 0) {
    log?.info(
      { checkedOrders, recordedPurchases, checkedAgents, recordedTraffic },
      'Conversion reconciler recorded server-side conversion events'
    );
  }

  return { checkedOrders, recordedPurchases, checkedAgents, recordedTraffic };
}

export function startConversionReconciler(log: ReconcilerLogger): () => void {
  if (env.NODE_ENV === 'test') {
    return () => {};
  }
  const intervalMs = env.CONVERSION_RECONCILE_INTERVAL_SECONDS * 1000;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await reconcilePendingConversions(log);
    } catch (error) {
      log.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Conversion reconciler tick failed'
      );
    } finally {
      running = false;
    }
  };
  const initialTimer = setTimeout(() => void run(), 30_000);
  initialTimer.unref?.();
  const interval = setInterval(() => void run(), intervalMs);
  interval.unref?.();
  return () => {
    clearTimeout(initialTimer);
    clearInterval(interval);
  };
}
