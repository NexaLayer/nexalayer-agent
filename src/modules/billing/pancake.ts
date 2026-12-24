import { randomBytes } from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { PrismaClient, Prisma } from '@prisma/client';
import { TaxCategory, verifyWebhook, WaffoPancake } from '@waffo/pancake-ts';
import { z } from 'zod/v3';
import { AppError } from '../../utils/response';
import { ERROR_CODES } from '../../config/constants';
import { lookupAgentIdForOrder, recordConfirmedPurchase } from '../analytics/conversion-attribution.service';

const config = z.object({
  WAFFO_RETURN_ORIGIN: z
    .string()
    .url()
    .startsWith('https://')
    .default('https://www.nexalayer.net'),
  WAFFO_MODE: z.enum(['prod', 'test']),
  WAFFO_STORE_ID: z.string().startsWith('STO_'),
  WAFFO_PRODUCT_ID: z.string().startsWith('PROD_'),
  WAFFO_MERCHANT_ID: z.string().startsWith('MER_'),
  WAFFO_PRIVATE_KEY: z.string().min(100),
  WAFFO_LEDGER_URL: z.string().regex(/^postgres(ql)?:\/\//),
});
let pool: PrismaClient | undefined;
function settings() {
  const result = config.safeParse(process.env);
  if (!result.success) throw new Error('Card payments unavailable');
  const c = result.data;
  pool ??= new PrismaClient({ datasourceUrl: c.WAFFO_LEDGER_URL, log: [] });
  return {
    origin: new URL(c.WAFFO_RETURN_ORIGIN).origin,
    db: pool,
    mode: c.WAFFO_MODE,
    store: c.WAFFO_STORE_ID,
    product: c.WAFFO_PRODUCT_ID,
    merchantId: c.WAFFO_MERCHANT_ID,
    privateKey: c.WAFFO_PRIVATE_KEY.replace(/\\n/g, '\n'),
  };
}

export async function startCheckout(
  agent: number,
  uid: number,
  usd: number,
  rate: number,
) {
  try {
    const c = settings();
    const ref = 'NL' + randomBytes(15).toString('hex');
    const cny = new Prisma.Decimal(usd).mul(rate).toFixed(2);
    const client = new WaffoPancake({
      merchantId: c.merchantId,
      privateKey: c.privateKey,
      environment: c.mode,
    });
    const session = await client.checkout.createSession({
      productId: c.product,
      currency: 'USD',
      orderMerchantExternalId: ref,
      priceSnapshot: { amount: usd.toFixed(2), taxCategory: TaxCategory.SaaS },
      metadata: { nlProduct: c.product, nlRef: ref },
      allowPromotionCodes: false,
      successUrl: c.origin + '/?topup=' + ref,
    });
    const url = new URL(session.checkoutUrl);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !['checkout.waffo.ai', 'pancake.waffo.ai', 'pay.waffo.ai'].includes(
        url.host,
      )
    )
      throw new Error();
    if (c.mode === 'test') url.searchParams.set('test', 'true');
    await c.db
      .$queryRaw`SELECT nl_pay.reserve(${ref},${c.mode},${agent}::int,${uid}::int,${usd}::numeric,${cny}::numeric,${session.sessionId})`;
    return {
      order_id: ref,
      source: 'waffo',
      amount_usd: usd,
      checkout_url: url.href,
      currency: 'USD',
      status: 'pending',
      expires_at: session.expiresAt,
    };
  } catch {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Card checkout unavailable. Please try again later.',
    );
  }
}

export async function checkoutStatus(agent: number, uid: number, ref: string) {
  try {
    const { db, mode } = settings();
    const [order] = await db.$queryRaw<
      { status: string; amount_usd: string }[]
    >`SELECT * FROM nl_pay.lookup(${ref},${mode},${agent}::int,${uid}::int)`;
    if (order)
      return {
        order_id: ref,
        source: 'waffo',
        status: order.status,
        amount_usd: Number(order.amount_usd),
        currency: 'USD',
      };
  } catch {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Unable to check payment status.',
    );
  }
  throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Order unavailable');
}

const money = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/);
const fields = z.object({
  orderId: z.string().startsWith('ORD_'),
  paymentId: z.string().startsWith('PAY_'),
  orderMerchantExternalId: z.string().regex(/^NL[a-f0-9]{30}$/),
  orderMetadata: z.object({ nlProduct: z.string(), nlRef: z.string() }),
  currency: z.literal('USD'),
});
export function parseNotice(
  raw: string,
  signature: string,
  c: { mode: 'test' | 'prod'; store: string; product: string },
  publicKey?: string,
) {
  const event = verifyWebhook(
    raw,
    signature,
    publicKey ? { publicKey } : { environment: c.mode },
  );
  if (event.storeId !== c.store || event.mode !== c.mode || !event.eventId)
    throw new Error();
  const { eventType: kind, eventId: id, data } = event;
  if (kind === 'checkout.expired') {
    if (!id.startsWith('cs_') || data.sessionId !== id) throw new Error();
    return {
      kind,
      id,
      ref: null,
      payment: null,
      order: null,
      amount: null,
      gross: null,
    };
  }
  if (!['order.completed', 'refund.succeeded', 'refund.failed'].includes(kind))
    return null;
  const d = fields.parse(data);
  const ref = d.orderMerchantExternalId;
  if (d.orderMetadata.nlProduct !== c.product || d.orderMetadata.nlRef !== ref)
    throw new Error();
  const base = { kind, id, ref, payment: d.paymentId, order: d.orderId };
  if (kind === 'order.completed') {
    if (
      id !== d.paymentId ||
      data.paymentStatus !== 'succeeded' ||
      data.orderStatus !== 'completed'
    )
      throw new Error();
    const amount = money.parse(data.subtotal),
      gross = money.parse(data.chargedAmount);
    if (
      !new Prisma.Decimal(gross).equals(money.parse(data.total)) ||
      !new Prisma.Decimal(amount)
        .plus(money.parse(data.taxAmount))
        .equals(gross)
    )
      throw new Error();
    return { ...base, amount, gross };
  }
  if (!id.startsWith('REF_') || data.refundStatus !== kind.split('.')[1])
    throw new Error();
  return {
    ...base,
    amount:
      kind === 'refund.succeeded' ? money.parse(data.refundedAmount) : null,
    gross: null,
  };
}

export async function pancakeRoutes(app: FastifyInstance) {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: 262144 },
    (_, body, done) => done(null, body),
  );
  app.post('/webhook', async (req, reply) => {
    const sig = req.headers['x-waffo-signature'];
    if (typeof sig !== 'string' || typeof req.body !== 'string')
      return reply.code(400).send();
    let c;
    try {
      c = settings();
    } catch {
      return reply.code(503).send();
    }
    let n;
    try {
      n = parseNotice(req.body, sig, c);
    } catch {
      req.log.warn('Rejected card notification');
      return reply.code(400).send();
    }
    if (!n) return reply.code(200).send({ ok: true });
    try {
      const [row] = await c.db.$queryRaw<
        { result: string }[]
      >`SELECT nl_pay.apply_event(${n.kind},${n.id},${c.mode},${n.ref}::text,${n.payment}::text,${n.order}::text,${n.amount}::numeric,${n.gross}::numeric) AS result`;
      if (row.result === 'unknown' && n.kind !== 'checkout.expired')
        throw new Error();
      const log = { event: n.kind, order: n.ref, result: row.result };
      if (n.kind.startsWith('refund.') && row.result === 'recorded')
        req.log.warn(log, 'Review card refund');
      else if (n.kind === 'checkout.expired')
        req.log.warn(log, 'Card checkout expired without payment');
      else {
        req.log.info(log, 'Card notification');
        if (n.kind === 'order.completed' && n.ref && n.amount && row.result !== 'duplicate') {
          const orderRef = n.ref;
          const amountUsd = Number(n.amount);
          void lookupAgentIdForOrder(orderRef)
            .then((agentId) => {
              if (!agentId) return;
              return recordConfirmedPurchase({
                agentId,
                orderId: orderRef,
                amountUsd,
                paymentMethod: 'waffo_card',
              });
            })
            .catch(() => undefined);
        }
      }
      return reply.code(200).send({ ok: true });
    } catch {
      req.log.error(
        { event: n.kind, order: n.ref },
        'Card reconciliation failed',
      );
      return reply.code(503).send();
    }
  });
  app.addHook('onClose', async () => {
    await pool?.$disconnect();
    pool = undefined;
  });
}

// Scope lookups by both identities and environment, including for historic charges.
export async function checkoutAmounts(
  agent: number,
  uid: number,
  refs: string[],
) {
  try {
    const { db, mode } = settings();
    const rows = await db.$queryRaw<{ ref: string; amount_usd: string }[]>`
      SELECT refs.ref, x.amount_usd
      FROM unnest(${refs}::text[]) AS refs(ref)
      CROSS JOIN LATERAL nl_pay.lookup(refs.ref,${mode},${agent}::int,${uid}::int) x
      WHERE x.status IN ('paid','refund_review')`;
    if (rows.length !== refs.length) throw new Error();
    return new Map(rows.map((row) => [row.ref, Number(row.amount_usd)]));
  } catch {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Unable to verify original top-up amounts.',
    );
  }
}
