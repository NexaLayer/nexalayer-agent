import { expect, it } from 'vitest';
import { DAY, effectiveStatus, instanceExpiry, reminderSlot } from '../../src/modules/session/expiry';
import { renewSessionSchema } from '../../src/modules/session/session.schema';
import { mapBackendError } from '../../src/gateway/error-mapper';
const end = new Date('2026-12-24T15:16:25Z');
it('never returns active at or after expiry', () => {
  expect(effectiveStatus({ status: 'active', expiresAt: end }, +end)).toBe('expired');
  expect(effectiveStatus({ status: 'terminated', expiresAt: end }, +end)).toBe('terminated');
});
it('covers three days before through the first expired day', () => {
  expect(
    [-73, -72, -49, -48, -24, -1, 0, 23, 24].map((h) => reminderSlot(end, +end + (h * DAY) / 24))
  ).toEqual([null, 3, 3, 2, 1, 1, 0, 0, null]);
});
it('requires the original endpoint, single instance and correct timezone', () => {
  const instance = { proxy_ip: '192.0.2.1', proxy_port: 2333, expire_time: '2026-12-24 23:16:25' };
  const check = (instances: unknown[]) =>
    instanceExpiry([{ order_no: 'o', instances }], 'o', instance.proxy_ip, 2333);
  expect(check([instance])).toEqual(end);
  expect(check([instance, instance])).toBeNull();
  expect(check([{ ...instance, proxy_port: 2334 }])).toBeNull();
});
it('never treats 30 days as 30 months', () => {
  expect(renewSessionSchema.parse({ duration_days: 30 })).toEqual({ duration: 1 });
  expect(renewSessionSchema.safeParse({ duration: 30 }).success).toBe(false);
  expect(renewSessionSchema.safeParse({ duration: 1, duration_days: 30 }).success).toBe(false);
});
it('reports a closed renewal window as expired', () => {
  expect(mapBackendError(422, '续费失败：IP已超过可续费期限，请重新购买').code).toBe('SESSION_EXPIRED');
});
