// Use only the disposable PostgreSQL cluster started by run.sh.
if (!process.env.NL_TEST_PORT || !/^\d+$/.test(process.env.NL_TEST_PORT))
  process.exit(2);
const crypto = require('crypto'),
  assert = require('assert/strict');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
Object.assign(process.env, {
  WAFFO_LEDGER_URL:
    'postgresql://localtest@127.0.0.1:' +
    process.env.NL_TEST_PORT +
    '/postgres',
  WAFFO_MODE: 'test',
  WAFFO_MERCHANT_ID: 'MER_aaaaaaaaaaaaaaaaaaaaaa',
  WAFFO_PRODUCT_ID: 'PROD_aaaaaaaaaaaaaaaaaaaaaa',
  WAFFO_STORE_ID: 'STO_aaaaaaaaaaaaaaaaaaaaaa',
  WAFFO_PRIVATE_KEY: privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString(),
  WAFFO_WEBHOOK_TEST_PUBLIC_KEY: publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString(),
});
const from = require('module').createRequire(process.cwd() + '/package.json');
const api = from('./dist/modules/billing/pancake');
const app = from('fastify')();
let params;
const suffix = crypto.randomBytes(6).toString('hex');
global.fetch = async (url, init) => {
  params = JSON.parse(init.body);
  return new Response(
    JSON.stringify({
      data: {
        checkoutUrl: 'https://checkout.waffo.ai/check',
        sessionId: 'cs_' + suffix,
        expiresAt: new Date().toISOString(),
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};
(async () => {
  from('./dist/middleware/json-parser').registerTolerantJsonParser(app);
  await app.register(api.pancakeRoutes, { prefix: '/v1/billing/waffo' });
  const order = await api.startCheckout(8, 3, 10, 7);
  assert.equal(params.priceSnapshot.amount, '10.00');
  assert.equal(params.orderMerchantExternalId, order.order_id);
  const status = async () =>
    (await api.checkoutStatus(8, 3, order.order_id)).status;
  await assert.rejects(api.checkoutStatus(7, 3, order.order_id));
  assert.equal(await status(), 'pending');
  const event = {
    mode: 'test',
    storeId: 'STO_aaaaaaaaaaaaaaaaaaaaaa',
    eventId: 'PAY_' + suffix,
    eventType: 'order.completed',
    data: {
      orderMerchantExternalId: order.order_id,
      orderMetadata: params.metadata,
      paymentStatus: 'succeeded',
      orderStatus: 'completed',
      paymentId: 'PAY_' + suffix,
      orderId: 'ORD_' + suffix,
      currency: 'USD',
      subtotal: '10.00',
      taxAmount: '1.00',
      total: '11.00',
      chargedAmount: '11.00',
    },
  };
  async function send(e) {
    const payload = JSON.stringify(e, null, 2) + '\n',
      t = Date.now();
    const signature =
      't=' +
      t +
      ',v1=' +
      crypto
        .sign('RSA-SHA256', Buffer.from(t + '.' + payload), privateKey)
        .toString('base64');
    return (
      await app.inject({
        url: '/v1/billing/waffo/webhook',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-waffo-signature': signature,
        },
        payload,
      })
    ).statusCode;
  }
  assert.equal(
    await send({
      ...event,
      data: { ...event.data, subtotal: '9.00', taxAmount: '2.00' },
    }),
    503,
  );
  assert.equal(await status(), 'pending');
  const codes = await Promise.all(
    Array.from({ length: 10 }, () => send(event)),
  );
  console.log('concurrent', codes);
  assert.ok(codes.every((x) => x === 200));
  assert.equal(await status(), 'paid');
  assert.equal(
    await send({
      ...event,
      eventType: 'checkout.expired',
      eventId: 'cs_' + suffix,
      data: { sessionId: 'cs_' + suffix },
    }),
    200,
  );
  assert.equal(await status(), 'paid');
  const failed = {
    ...event,
    eventId: 'REF_' + suffix,
    eventType: 'refund.failed',
    data: { ...event.data, refundStatus: 'failed' },
  };
  assert.equal(await send(failed), 200);
  assert.equal(await status(), 'paid');
  const refund = {
    ...event,
    eventId: 'REF_' + suffix,
    eventType: 'refund.succeeded',
    data: { ...event.data, refundStatus: 'succeeded', refundedAmount: '4.00' },
  };
  assert.equal(await send(refund), 200);
  assert.equal(await send(refund), 200);
  assert.equal(
    (await api.checkoutAmounts(8, 3, [order.order_id])).get(order.order_id),
    10,
  );
  await assert.rejects(api.checkoutAmounts(7, 3, [order.order_id]));
  assert.equal(await status(), 'refund_review');
  console.log('fixture', order.order_id, 'ok');
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => app.close());
