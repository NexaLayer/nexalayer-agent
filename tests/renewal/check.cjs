const assert = require('node:assert/strict');
const { prisma } = require('../../dist/app');
const { renewalTick } = require('../../dist/modules/session/renewal-worker');
const { encrypt } = require('../../dist/utils/crypto');
const backend = require('../../dist/gateway/backend-client');
const { DAY } = require('../../dist/modules/session/expiry');
const { renewSession } = require('../../dist/modules/session/session.service');
const initial = new Date(Date.now() + DAY);
let expiry = initial,
  orders = 0,
  fees = 0,
  emails = 0;
const log = { error: console.error, warn: console.warn };
global.fetch = async (url, options) => {
  assert.equal(url, 'https://api.resend.com/emails');
  assert.match(options.headers['Idempotency-Key'], /^expiry-/);
  emails++;
  return new Response('{}', { status: 200 });
};
Object.assign(backend, {
  getUserToken: async () => 'fake',
  getUsdtRate: async () => ({ rate: 7 }),
  getBalance: async () => 100,
  getStaticProducts: async () => [{ productId: 'ids_mock', price: 14 }],
  getStaticOrders: async () => ({
    items: [
      {
        order_no: 'o',
        instances: [{ proxy_ip: '192.0.2.1', proxy_port: 2333, expire_time: expiry.toISOString() }],
      },
    ],
  }),
  renewStaticOrder: async (token, p) => {
    orders++;
    assert.equal(p.duration, 1);
    return { orderNo: 'o', renewOrderNo: 'r' };
  },
  renewalReceipt: async () => ({ orderNo: 'o', renewOrderNo: 'r', final: true, success: true }),
  debitUserProfit: async (uid, amount) => {
    assert.equal(amount, 8.4);
    fees++;
  },
});
(async () => {
  const a = await prisma.agentApp.create({
    data: {
      name: 'test',
      apiKey: 'fake',
      apiSecretHash: 'mock',
      contactEmail: 'test@example.org',
      backendUserId: 1,
      backendUsername: 'test',
      backendPasswordEnc: encrypt('test'),
    },
  });
  const row = {
    agentId: a.id,
    sessionType: 'static',
    status: 'active',
    proxyHost: '192.0.2.1',
    proxyPort: 2333,
    backendProductNo: 'ids_mock',
  };
  const session = await prisma.agentSession.create({
    data: { ...row, sessionId: 'optin', backendOrderNo: 'o', expiresAt: initial, autoRenew: true },
  });
  const read = () => prisma.agentSession.findUnique({ where: { id: session.id } });
  await Promise.all([renewalTick(log), renewalTick(log)]);
  assert.equal(orders, 1);
  await renewalTick(log);
  assert.equal(fees, 0);
  assert.equal((await read()).renewalState, 'pending');
  await assert.rejects(renewSession(a.id, 'optin', 1));
  assert.equal(orders, 1);
  expiry = new Date(+initial + 30 * DAY);
  await Promise.all([renewalTick(log), renewalTick(log)]);
  assert.equal(fees, 1);
  assert.deepEqual((await read()).expiresAt, expiry);
  assert.equal((await read()).renewalState, null);
  assert.equal(emails, 0);
  for (const days of [3, 2, 1, 0, -1]) {
    await prisma.agentSession.create({
      data: {
        ...row,
        sessionId: 'mail' + days,
        backendOrderNo: 'order' + days,
        expiresAt: new Date(Date.now() + days * DAY - 1000),
      },
    });
  }
  await renewalTick(log);
  await renewalTick(log);
  assert.equal(emails, 4);
  assert.equal(await prisma.agentSession.count({ where: { status: 'expired' } }), 2);
  const create = async (name) =>
    prisma.agentSession.create({
      data: { ...row, sessionId: name, backendOrderNo: 'o', expiresAt: expiry },
    });
  const other = await create('changed');
  await prisma.agentSession.update({ where: { id: other.id }, data: { proxyPort: 9999 } });
  await assert.rejects(renewSession(a.id, 'changed', 1), /original IP/);
  await create('insufficient');
  backend.getBalance = async () => 0;
  await assert.rejects(renewSession(a.id, 'insufficient', 1), /Insufficient balance/);
  assert.equal(orders, 1);
  backend.getBalance = async () => 100;
  backend.renewStaticOrder = async () => {
    orders++;
    throw Error('Timeout');
  };
  await create('unknown');
  await assert.rejects(renewSession(a.id, 'unknown', 1), /Timeout/);
  await assert.rejects(renewSession(a.id, 'unknown', 1), /already submitted/);
  assert.equal(orders, 2);
  assert.equal(fees, 1);
  console.log('Confirmed once. No duplicate charge after timeout. Reminder deliveries:', emails);
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  });
