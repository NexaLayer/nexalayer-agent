export const DAY = 86400000;
export function effectiveStatus(s: { status: string; expiresAt?: Date | null }, now = Date.now()) {
  return s.status === 'active' && s.expiresAt && s.expiresAt.getTime() <= now ? 'expired' : s.status;
}

// A single daily slot per lease. The last slot ends 24 hours after expiry.
export function reminderSlot(end: Date, now = Date.now()) {
  const days = Math.ceil((end.getTime() - now) / DAY);
  return days >= 0 && days <= 3 ? Math.max(0, days) : null;
}

export function instanceExpiry(items: unknown[], orderNo: string, host: string, port: number) {
  const order = items.find((o: any) => (o.order_no ?? o.orderNo) === orderNo) as any;
  if (!Array.isArray(order?.instances) || order.instances.length !== 1) return null;
  const i = order.instances[0];
  if (i.proxy_ip !== host || Number(i.proxy_port) !== port) return null;
  // IPProxy serializes naive timestamps in Asia/Shanghai.
  const time = String(i.expire_time ?? i.user_expired ?? '').replace(' ', 'T');
  const expiry = new Date(/(Z|[+-]\d\d:\d\d)$/.test(time) ? time : time + '+08:00');
  return Number.isFinite(expiry.getTime()) ? expiry : null;
}
