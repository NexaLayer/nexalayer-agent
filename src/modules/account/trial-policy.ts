// Expiry applies to unused promotional credit. It does not revoke a resource
// that was already purchased or change the duration of that resource.
export function trialCreditExpired(expiresAt?: Date | null, now = new Date()) {
  return expiresAt != null && expiresAt.getTime() <= now.getTime();
}

export function blockedDomain(domain: string, blocked: Set<string>) {
  const labels = domain.toLowerCase().replace(/\.+$/, '').split('.');
  return labels.some((_, i) => blocked.has(labels.slice(i).join('.')));
}

export function confirmedPayment(items: Record<string, unknown>[], userId: number) {
  return items.some(row => Number(row.user_id) === userId &&
    row.type === 'cash_recharge' && ['completed', 'success'].includes(String(row.status)) &&
    Number(row.amount) > 0 && typeof row.order_no === 'string' &&
    !!row.order_no && !row.order_no.startsWith('INIT'));
}

export function trialLimitReason(input: {
  dynamic: boolean; quantity: number; amount: number; active: number;
  daily: number; elapsedMs: number; maxActive: number; maxDaily: number; cooldown: number;
}) {
  if (!input.dynamic || !(input.quantity > 0 && input.quantity <= 0.2) ||
      !(input.amount > 0 && input.amount <= 1))
    return 'Trial purchases support Dynamic Proxy Pool 2 only, up to 0.2 GB and $1 per session.';
  if (input.active >= input.maxActive) return 'Active trial session limit reached.';
  if (input.daily >= input.maxDaily) return 'Trial session limit reached for the past 24 hours.';
  if (input.elapsedMs < input.cooldown * 1000) return 'Please wait before creating another trial session.';
}

export function grantBlock(
  grants: {claimedAt: Date; claimedAmountUsd: unknown; normalizedEmail: string}[],
  now: number, domain: string, amount: number, hourlyLimit: number, dailyLimit: number
) {
  const hourly = grants.filter(g => now - g.claimedAt.getTime() <= 3600000);
  const sum = (rows: typeof grants) => rows.reduce((v, g) => v + Number(g.claimedAmountUsd), 0);
  if (sum(hourly) + amount > hourlyLimit || sum(grants) + amount > dailyLimit)
    return 'trial_budget_exhausted';
  const common = ['gmail.com','outlook.com','hotmail.com','yahoo.com','icloud.com','qq.com','163.com'];
  if (!common.includes(domain) && hourly.filter(g => g.normalizedEmail.endsWith('@' + domain)).length >= 3)
    return 'trial_domain_cluster';
}

// These two fields are server-owned. Original eligibility and claim records
// stay intact even when support grants credit after a manual review.
export function creditMetadata(value: unknown) {
  return (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as
    Record<string, import('@prisma/client').Prisma.JsonValue>;
}
