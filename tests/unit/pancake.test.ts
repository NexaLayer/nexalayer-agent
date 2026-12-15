import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseNotice } from '../../src/modules/billing/pancake';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pub = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const c = { mode: 'test' as const, store: 'STO_demo', product: 'PROD_demo' };
const ref = 'NL' + 'a'.repeat(30);
const data = {
  paymentId: 'PAY_test',
  orderId: 'ORD_test',
  currency: 'USD',
  paymentStatus: 'succeeded',
  orderStatus: 'completed',
  orderMerchantExternalId: ref,
  orderMetadata: { nlProduct: c.product, nlRef: ref },
  subtotal: '10.00',
  taxAmount: '1.00',
  total: '11.00',
  chargedAmount: '11.00',
};
const event = {
  mode: c.mode,
  storeId: c.store,
  eventId: data.paymentId,
  eventType: 'order.completed',
  data,
};
function signature(body: string, t = Date.now()) {
  return (
    't=' +
    t +
    ',v1=' +
    sign('RSA-SHA256', Buffer.from(t + '.' + body), keys.privateKey).toString(
      'base64',
    )
  );
}
function read(e: unknown) {
  const body = JSON.stringify(e, null, 2);
  return parseNotice(body, signature(body), c, pub);
}
it('uses raw signed bytes and credits the subtotal, excluding tax', () => {
  expect(read(event)).toMatchObject({ amount: '10.00', gross: '11.00' });
  const raw = JSON.stringify(event);
  expect(() => parseNotice(raw + ' ', signature(raw), c, pub)).toThrow();
  expect(() => parseNotice(raw, signature(raw, 1), c, pub)).toThrow();
});
it('rejects incorrect environments, stores, bindings and underpayments', () => {
  for (const change of [
    { storeId: 'other' },
    { mode: 'prod' },
    { eventId: 'unrelated' },
  ])
    expect(() => read({ ...event, ...change })).toThrow();
  for (const change of [
    { currency: 'EUR' },
    { orderMetadata: {} },
    { chargedAmount: '9.99' },
    { paymentStatus: 'failed' },
  ])
    expect(() => read({ ...event, data: { ...data, ...change } })).toThrow();
});
it('separates expiry and refunds from credit', () => {
  expect(
    read({
      ...event,
      eventType: 'checkout.expired',
      eventId: 'cs_test',
      data: { sessionId: 'cs_test' },
    })?.amount,
  ).toBeNull();
  expect(read({ ...event, eventType: 'checkout.completed' })).toBeNull();
  expect(
    read({
      ...event,
      eventType: 'refund.succeeded',
      eventId: 'REF_test',
      data: { ...data, refundStatus: 'succeeded', refundedAmount: '4.00' },
    })?.amount,
  ).toBe('4.00');
});
