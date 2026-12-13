// Diagnostic only. SDK defaults and shared networks are not proof of abuse.
type Signup = {
  id: number; createdAt: Date; trialBalance: unknown; metadata: unknown;
  apiLogs: {createdAt: Date; ipAddress: string | null; userAgent: string | null}[];
  sessions: {createdAt: Date; estimatedChargeUsd: unknown}[];
};

export function trialSignals(accounts: Signup[], now: number) {
  const clients = new Map<string, number>();
  let fast = 0, rotating = 0, disposable = 0, burst = 0;
  for (const a of accounts) {
    const start = a.createdAt.getTime();
    if (now - start <= 600000) burst++;
    if ((a.metadata as Record<string, unknown> | null)?.trial_decision === 'disposable') disposable++;
    const early = a.apiLogs.filter(l => l.createdAt.getTime() - start <= 120000);
    const ips = new Set(early.map(l => l.ipAddress).filter(Boolean));
    const ua = early.find(l => l.userAgent)?.userAgent;
    if (ua) clients.set(ua, (clients.get(ua) ?? 0) + 1);
    if (ips.size >= 4) rotating++;
    const spend = a.sessions.filter(s => s.createdAt.getTime() - start <= 120000)
      .reduce((sum, s) => sum + Number(s.estimatedChargeUsd), 0);
    if (Number(a.trialBalance) > 0 && spend >= Number(a.trialBalance) * 0.9) fast++;
  }
  const sharedClient = Math.max(0, ...clients.values());
  if (burst >= 5 || disposable >= 3 || fast >= 2 || rotating >= 2 ||
      (sharedClient >= 3 && (rotating || fast || disposable))) {
    return { signups_10m: burst, disposable_1h: disposable, rapid_spend_1h: fast,
      rotating_ip_1h: rotating, largest_client_group_1h: sharedClient };
  }
}
