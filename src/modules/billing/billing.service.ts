import { z } from 'zod/v3';
import { settlementRate as effectiveRate, presentBackend, dollars } from './usd';
import { startCheckout, checkoutStatus, checkoutAmounts } from './pancake';
import { managedGrant, readManagedBalance } from '../account/trial-credit';
import { Prisma } from '@prisma/client';
import { prisma } from '../../app';
import { decrypt } from '../../utils/crypto';
import { AppError } from '../../utils/response';
import { ERROR_CODES } from '../../config/constants';
import * as backend from '../../gateway/backend-client';
import { BackendUsdtOrderResponse } from '../../gateway/types';
import { recordConfirmedPurchase } from '../analytics/conversion-attribution.service';

const CURRENCY = 'USD';
const DEFAULT_MIN_RECHARGE_USD = 10;

export type PricingSnapshot = {
  currency: 'USD';
  source: 'backend';
  exchange_rate: number;
  exchange_rate_pair: 'USDT/CNY';
  message: string;
};

async function getAgentBackendToken(agentId: number): Promise<string> {
  return userTokenFor(await prisma.agentApp.findUnique({ where: {id:agentId} }));
}

async function userTokenFor(agent: {backendUsername:string | null; backendPasswordEnc:string | null} | null) {

  if (
    !agent?.backendUsername ||
    !agent.backendPasswordEnc
  ) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Backend credentials not configured'
    );
  }

  const password = decrypt(agent.backendPasswordEnc);
  return backend.getUserToken(
    agent.backendUsername,
    password
  );
}

function toNumber(value: unknown): number {
  if (value instanceof Prisma.Decimal) {
    return Number(value.toString());
  }
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  return 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundCny(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function getPricing(
  agentId: number
): Promise<PricingSnapshot> {
  const userToken = await getAgentBackendToken(agentId);
  const exchangeRate = effectiveRate(
    await backend.getUsdtRate(userToken)
  );
  return {
    currency: 'USD',
    source: 'backend',
    exchange_rate: exchangeRate,
    exchange_rate_pair: 'USDT/CNY',
    message:
      'All displayed prices are in USD. Read GET /products for current prices.',
  };
}

export async function getBalance(agentId: number) {
  const agent = await prisma.agentApp.findUnique({
    where:{id:agentId},include:{wallet:{select:{trialExpiresAt:true}}},
  });
  const userToken = await userTokenFor(agent);
  const [balanceCny, rate] = await Promise.all([
    backend.getBalance(userToken),
    backend.getUsdtRate(userToken),
  ]);
  const exchangeRate = effectiveRate(rate);
  const balanceUsd = dollars(balanceCny,exchangeRate);
  // Reconcile only opted-in wallets. An ambiguous split must not make
  // account reads unavailable or present a cash top-up as new trial credit.
  const split = agent && managedGrant(agent) && balanceCny > 0
    ? await readManagedBalance(agent,exchangeRate).catch(() => ({trial_balance:0}))
    : undefined;

  return {
    cash_balance: balanceUsd,
    available_balance: balanceUsd,
    ...split,
    currency: 'USD',
    balance: split && 'available_balance' in split ? split.available_balance : balanceUsd,
    source: 'backend',
    exchange_rate: exchangeRate,
    exchange_rate_pair: 'USDT/CNY',
    updated_at: new Date().toISOString(),
  };
}

export async function createRecharge(
  agentId: number,
  amountUsd: number
) {
  if (amountUsd < DEFAULT_MIN_RECHARGE_USD) {
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      `Minimum recharge is ${DEFAULT_MIN_RECHARGE_USD} USD`,
      {
        minimum_recharge_usd: DEFAULT_MIN_RECHARGE_USD,
        currency: CURRENCY,
      }
    );
  }

  const userToken =
    await getAgentBackendToken(agentId);
  const exchangeRate = effectiveRate(
    await backend.getUsdtRate(userToken)
  );
  const uid=await billingUser(agentId);
  const checkout = await startCheckout(agentId,uid,amountUsd,exchangeRate);
  if (typeof prisma.agentUsageRecord?.create === 'function') {
    await prisma.agentUsageRecord.create({
      data: {
        agentId,
        action: 'recharge_created',
        resourceType: 'billing',
        details: {
          order_id: checkout.order_id,
          source: 'waffo',
          amount_usd: amountUsd,
          currency: CURRENCY,
        },
      },
    }).catch((error) => {
      console.error('[billing] could not record waffo recharge activity', { agentId, errorCode: error.code });
    });
  }
  return checkout;
}

async function billingUser(agentId:number) {
  const user=await prisma.agentApp.findUnique({where:{id:agentId},select:{backendUserId:true}});
  if (!user?.backendUserId) throw new AppError(ERROR_CODES.BACKEND_ERROR,'Billing account unavailable');
  return user.backendUserId;
}

const usdcId = /^USDC[0-9]{14}[A-F0-9]{8}$/;
// The billing gateway can serialize UTC timestamps without the ISO T/Z.
const usdcTimestamp = z.string().transform(value =>
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value
).pipe(z.string().datetime());
const usdcFields = z.object({
  order_id: z.string().regex(usdcId),
  amount_usdc: z.string().regex(/^\d+\.\d{2}$/).refine(v => Number(v) >= 10),
  expire_at: usdcTimestamp,
});
const usdcInvoice = usdcFields.extend({
  network: z.literal('Base'),
  currency: z.literal('USDC'),
  wallet_address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).refine(v => !/^0x0+$/.test(v)),
  usdc_rate: z.number().positive(),
  min_amount_usdc: z.number().positive(),
  created_at: usdcTimestamp,
});
const usdcStatus = usdcFields.extend({
  status: z.enum(['pending', 'detected', 'confirmed', 'cancelled', 'expired', 'manual_review']),
  transaction_hash: z.string().nullable(),
  confirmations: z.number().int().nonnegative(),
  scan_error: z.string().nullish(),
});

export async function createUsdcRecharge(agentId: number, amountUsd: number) {
  if (!Number.isFinite(amountUsd) || amountUsd < DEFAULT_MIN_RECHARGE_USD) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Minimum recharge is 10 USD');
  }
  const token = await getAgentBackendToken(agentId);
  const quote = await backend.getUsdcRate(token);
  if (quote.scanner_recent !== true) {
    throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE,
      'USDC confirmation is delayed. Please wait before creating a new order.');
  }
  const rate = effectiveRate({ rate: quote.effective_rate });
  const amountCny = Math.max(roundCny(amountUsd * rate), quote.min_amount_cny);
  if (!Number.isFinite(amountCny) || amountCny > 50000) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Amount outside USDC invoice limits');
  }
  const parsed = usdcInvoice.safeParse(await backend.createUsdcRechargeOrder(token, amountCny));
  if (!parsed.success) {
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Invalid Base USDC invoice');
  }
  const order = parsed.data;
  await prisma.agentUsageRecord.create({
    data: {
      agentId, action: 'recharge_created', resourceType: 'billing',
      details: {
        order_id: order.order_id, source: 'usdc', currency: 'USDC', network: 'Base',
        amount_usd: amountUsd, amount_cny: amountCny, amount_usdc: order.amount_usdc,
      },
    },
  }).catch(error => {
    console.error('[billing] could not record recharge activity', { agentId, errorCode: error.code });
  });
  return {
    order_id: order.order_id, source: 'usdc', amount_usd: amountUsd, amount: amountUsd,
    amount_usdc: order.amount_usdc, currency: CURRENCY, payment_currency: 'USDC',
    network: order.network, status: 'pending', exchange_rate: order.usdc_rate,
    exchange_rate_pair: 'USDC/CNY', wallet_address: order.wallet_address,
    min_amount_usdc: order.min_amount_usdc, created_at: order.created_at, expire_at: order.expire_at,
  };
}

export async function createUsdtRecharge(
  agentId: number,
  amountUsd: number
) {
  if (amountUsd < DEFAULT_MIN_RECHARGE_USD) {
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      `Minimum recharge is ${DEFAULT_MIN_RECHARGE_USD} USD`,
      {
        minimum_recharge_usd: DEFAULT_MIN_RECHARGE_USD,
        currency: CURRENCY,
      }
    );
  }

  const userToken =
    await getAgentBackendToken(agentId);
  const exchangeRate = effectiveRate(
    await backend.getUsdtRate(userToken)
  );
  // The backend checks the exact USDT minimum before allocating an invoice.
  const minimumCny = new Prisma.Decimal(exchangeRate)
    .times(DEFAULT_MIN_RECHARGE_USD)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_UP)
    .toNumber();
  const amountCny = Math.max(roundCny(amountUsd * exchangeRate), minimumCny);
  const order = await backend.createUsdtRechargeOrder(
    userToken,
    amountCny
  );

  await prisma.agentUsageRecord.create({
    data: {
      agentId,
      action: 'recharge_created',
      resourceType: 'billing',
      details: {
        order_id: order.order_id,
    source: 'usdt',
        amount_usd: amountUsd,
        amount_cny: amountCny,
        currency: 'USDT',
      },
    },
  }).catch((error) => {
    console.error('[billing] could not record recharge activity', { agentId, errorCode: error.code });
  });

  return {
    order_id: order.order_id,
    source: 'usdt',
    amount_usd: amountUsd,
    amount_usdt: order.amount_usdt,
    amount: amountUsd,
    currency: CURRENCY,
    payment_currency: 'USDT',
    exchange_rate: order.usdt_rate ?? exchangeRate,
    exchange_rate_pair: 'USDT/CNY',
    network: order.network,
    status: order.status ?? 'pending',
    pay_url: order.pay_url,
    wallet_address: order.wallet_address,
    wallet_explorer_url: order.wallet_explorer_url,
    min_amount_usdt: order.min_amount_usdt,
    created_at:
      order.created_at ?? new Date().toISOString(),
  };
}

function rechargeAmountCny(
  order: BackendUsdtOrderResponse
) {
  const raw =
    order.confirmed_amount ??
    order.amount_usdt ??
    order.amount_usd ??
    order.amount;
  return roundUsd(Number(raw ?? 0));
}

export async function checkRechargeStatus(
  agentId: number,
  orderId: string
) {
  if (/^NL[a-f0-9]{30}$/.test(orderId)) {
    const status = await checkoutStatus(agentId,await billingUser(agentId),orderId);
    if (status.status === 'paid' && status.amount_usd > 0) {
      void recordConfirmedPurchase({
        agentId,
        orderId,
        amountUsd: status.amount_usd,
        paymentMethod: 'waffo_card',
      }).catch(() => undefined);
    }
    return status;
  }
  const userToken =
    await getAgentBackendToken(agentId);
  if (/^usdc/i.test(orderId)) {
    if (!usdcId.test(orderId)) throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Invalid USDC order ID');
    const result = usdcStatus.safeParse(await backend.checkUsdcOrderStatus(userToken, orderId));
    if (!result.success || result.data.order_id !== orderId) {
      throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Invalid USDC order status');
    }
    const order = result.data;
    const amountUsd = roundUsd(Number(order.amount_usdc));
    if (order.status === 'confirmed' && amountUsd > 0) {
      void recordConfirmedPurchase({
        agentId,
        orderId,
        amountUsd,
        paymentMethod: 'usdc_base',
      }).catch(() => undefined);
    }
    return {
      order_id: orderId, source: 'usdc', network: 'Base', currency: CURRENCY,
      payment_currency: 'USDC', amount_usd: amountUsd, amount_usdc: order.amount_usdc, status: order.status,
      tx_hash: order.transaction_hash, confirmations: order.confirmations,
      expire_at: order.expire_at, scan_pending: Boolean(order.scan_error),
    };
  }
  const order = await backend.checkUsdtOrderStatus(
    userToken,
    orderId
  );

  const amountCny = Number(
    order.amount_cny ?? rechargeAmountCny(order)
  );
  const exchangeRate = Number(order.usdt_rate ?? 0);
  const resolvedUsd =
    exchangeRate > 0
      ? roundUsd(amountCny / exchangeRate)
      : Number(order.amount_usdt ?? 0) > 0
        ? roundUsd(Number(order.amount_usdt))
        : undefined;
  const normalizedStatus = order.status ?? 'pending';
  if (normalizedStatus === 'confirmed' && resolvedUsd && resolvedUsd > 0) {
    void recordConfirmedPurchase({
      agentId,
      orderId: order.order_id || orderId,
      amountUsd: resolvedUsd,
      paymentMethod: 'usdt_trc20',
    }).catch(() => undefined);
  }
  return {
    order_id: order.order_id,
    source: 'usdt',
    amount_usd: resolvedUsd,
    amount_usdt: order.amount_usdt,
    currency: CURRENCY,
    payment_currency: 'USDT',
    exchange_rate: order.usdt_rate,
    exchange_rate_pair: 'USDT/CNY',
    network: order.network,
    wallet_address: order.wallet_address,
    wallet_explorer_url: order.wallet_explorer_url,
    status: normalizedStatus,
    tx_hash: order.transaction_id,
  };
}

export async function getTransactions(
  agentId: number,
  page: number,
  pageSize: number
) {
  const userToken = await getAgentBackendToken(agentId);
  const [result, rate] = await Promise.all([
    backend.getTransactions(userToken, {
      page,
      page_size: pageSize,
    }),
    backend.getUsdtRate(userToken),
  ]);
  const exchangeRate = effectiveRate(rate);

  // Card principal was locked at checkout. The account balance is a live valuation.
  const refs = [...new Set(result.items.filter(i=>i.type==='cash_recharge' &&
    /^NL[a-f0-9]{30}$/.test(String(i.order_no))).map(i=>String(i.order_no)))];
  const original = refs.length ? await checkoutAmounts(agentId,await billingUser(agentId),refs) : new Map<string,number>();
  return {
    items: result.items.map((item) => {
      const {
        amount,
        balance,
        supplier_balance: _supplierBalance,
        ...rest
      } = item;
      const originalUsd = original.get(String(item.order_no));
      const amountUsd = originalUsd ?? dollars(toNumber(amount),exchangeRate);
      return {
        ...rest,
        remark: originalUsd === undefined ? presentBackend(rest.remark,exchangeRate,'remark') :
          'NexaLayer Credits Top-up · Waffo Pancake · USD ' + originalUsd.toFixed(2),
        amount: amountUsd,
        amount_usd: amountUsd,
        balance: dollars(toNumber(balance),exchangeRate),
        currency: 'USD',
        source: originalUsd !== undefined ? 'waffo' :
          item.type === 'cash_recharge' && usdcId.test(String(item.order_no)) ? 'usdc' :
          item.type === 'cash_recharge' && /^USDT[0-9]{14}[A-F0-9]{8}$/.test(String(item.order_no))
            ? 'usdt' : 'backend',
        exchange_rate: exchangeRate,
        exchange_rate_pair: 'USDT/CNY',
      };
    }),
    total: result.total,
    page,
    page_size: pageSize,
  };
}
