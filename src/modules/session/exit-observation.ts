import { isIP } from 'node:net';
import type { AgentSession } from '@prisma/client';
import { ProxyAgent, Socks5ProxyAgent, request } from 'undici';
import { prisma } from '../../app';
import { decrypt } from '../../utils/crypto';

const checkIntervalMs = 60_000;

export function exitObservationEnabled() {
  return process.env.SESSION_EXIT_OBSERVATION_ENABLED === 'true';
}

export type ExitState = Pick<AgentSession,
  'continuity' | 'exitIp' | 'exitChangeCount' | 'exitChangedAt' |
  'exitCheckedAt' | 'exitProbeError' | 'exitContinuityLost'>;

export function formatExitObservation(session: ExitState) {
  return {
    continuity: session.continuity,
    ip: session.exitIp,
    change_count: session.exitChangeCount,
    last_changed_at: session.exitChangedAt?.toISOString() ?? null,
    last_checked_at: session.exitCheckedAt?.toISOString() ?? null,
    probe_error: session.exitProbeError ?? (exitObservationEnabled() ? null : 'observation_disabled'),
    continuity_lost: session.exitContinuityLost,
  };
}

async function observeIp(session: AgentSession) {
  const { proxyHost, proxyPort, proxyProtocol, proxyUsername, proxyPasswordEnc } = session;
  if (!proxyHost || !proxyPort) throw new Error('Missing endpoint');
  if (!['http', 'https', 'socks5'].includes(proxyProtocol)) throw new Error('Unsupported protocol');
  const host = isIP(proxyHost) === 6 ? `[${proxyHost}]` : proxyHost;
  const endpoint = new URL(`${proxyProtocol}://${host}:${proxyPort}`);
  const password = proxyPasswordEnc ? decrypt(proxyPasswordEnc) : undefined;
  const dispatcher = proxyProtocol === 'socks5'
    ? new Socks5ProxyAgent(endpoint, {
        username: proxyUsername ?? undefined,
        password,
      })
    : new ProxyAgent({
        uri: endpoint.href,
        token: proxyUsername || password
          ? `Basic ${Buffer.from(`${proxyUsername ?? ''}:${password ?? ''}`).toString('base64')}`
          : undefined,
      });

  try {
    const response = await request('https://api64.ipify.org?format=json', {
      dispatcher,
      signal: AbortSignal.timeout(5000),
    });
    if (response.statusCode !== 200) throw new Error('Unexpected echo response');
    let body = '';
    for await (const chunk of response.body) {
      body += chunk.toString();
      if (body.length > 1024) throw new Error('Echo response too large');
    }
    const ip: unknown = JSON.parse(body).ip;
    if (typeof ip !== 'string' || !isIP(ip)) throw new Error('Invalid exit address');
    return isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip;
  } finally {
    await dispatcher.destroy();
  }
}

async function checkExit(session: AgentSession) {
  const exitCheckedAt = new Date();
  const ip = await observeIp(session).catch(() => null);
  const changed = ip !== null && session.exitIp !== null && ip !== session.exitIp;

  await prisma.$transaction(async (tx) => {
    const updated = await tx.agentSession.updateMany({
      where: {
        id: session.id,
        status: 'active',
        lastRotatedAt: session.lastRotatedAt,
        exitCheckedAt: session.exitCheckedAt,
      },
      data: {
        exitCheckedAt,
        exitProbeError: ip ? null : 'exit_unobservable',
        ...(ip ? { exitIp: ip } : {}),
        ...(changed ? {
          exitChangeCount: { increment: 1 },
          exitChangedAt: exitCheckedAt,
          exitContinuityLost: true,
        } : {}),
      },
    });
    if (changed && updated.count) {
      await tx.agentTelemetry.create({
        data: {
          agentId: session.agentId,
          sessionId: session.sessionId,
          eventType: 'exit_ip_changed',
          metadata: { previous_ip: session.exitIp, exit_ip: ip },
        },
      });
    }
  });
}

export function startExitObservation(log: { warn: (message: string) => void }) {
  if (!exitObservationEnabled()) return () => {};
  let running = false;
  let stopped = false;
  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const cutoff = new Date(Date.now() - checkIntervalMs);
      for (let cursor = 0; !stopped;) {
        const sessions = await prisma.agentSession.findMany({
          where: {
            id: { gt: cursor },
            status: 'active',
            AND:[{OR:[{expiresAt:null},{expiresAt:{gt:new Date()}}]}],
            OR: [{ exitCheckedAt: null }, { exitCheckedAt: { lt: cutoff } }],
          },
          orderBy: { id: 'asc' },
          take: 10,
        });
        if (!sessions.length) break;
        const results = await Promise.allSettled(sessions.map(checkExit));
        if (results.some((result) => result.status === 'rejected')) {
          log.warn('Could not persist one or more session exit observations');
        }
        cursor = sessions[sessions.length - 1].id;
      }
    } catch {
      log.warn('Session exit observation sweep failed');
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), checkIntervalMs);
  timer.unref();
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
