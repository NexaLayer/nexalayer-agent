import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod/v3';
import { prisma } from '../../app';
import { env } from '../../config/env';
import { ERROR_CODES } from '../../config/constants';
import * as backend from '../../gateway/backend-client';
import { AppError } from '../../utils/response';
import { dollars, settlementRate } from '../billing/usd';
import { creditMetadata, trialCreditExpired } from './trial-policy';

const Decimal = Prisma.Decimal;
const KIND = 'admin_trial_reset';
const PREVIEW_MS = 5 * 60 * 1000;
const id = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().int().max(2147483647));
const previewInput = z.object({
  amount_usd: z.union([z.string(), z.number()]).transform(String)
    .pipe(z.string().regex(/^(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?$/)),
  reason: z.string().trim().min(3).max(160).regex(/^[^\u0000-\u001f\u007f]+$/),
}).strict();
const confirmInput = z.object({ confirmation_token: z.string().min(10).max(4096) }).strict();
const positive = z.string().regex(/^\d{1,8}\.\d{2}$/);
const blockerSchema = z.object({
  reason: z.enum(['USDT_PENDING', 'USDT_REVIEW_REQUIRED']),
  order_id: z.number().int().positive(),
});
type Blocker = z.infer<typeof blockerSchema>;
function paymentConflict(blocker: Blocker, operation_id?: string) {
  const message = blocker.reason === 'USDT_REVIEW_REQUIRED'
    ? 'Overdue USDT recharge. Verify on-chain receipt before closing the order.'
    : 'A pending USDT recharge blocks this balance change.';
  return new AppError(ERROR_CODES.IDEMPOTENCY_CONFLICT, message,
    operation_id ? {...blocker, operation_id, status:'rejected'} : blocker);
}
const ledgerResult = z.object({
  blocker: blockerSchema.optional(),
  revision: z.string().regex(/^[0-9a-f]{64}$/), before_cny: positive, target_cny: positive,
  cash_cny: positive, delta_cny: z.string().regex(/^-?\d{1,8}\.\d{2}$/), replayed: z.boolean(),
});
type Receipt = z.infer<typeof ledgerResult>;
type Client = Prisma.TransactionClient;
const conflict = (message: string) => new AppError(ERROR_CODES.IDEMPOTENCY_CONFLICT, message);
const unavailable = () => new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE,
  'Credit adjustment unconfirmed. Retry confirmation with the same operation and token.');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sign = (text: string) => createHmac('sha256', env.ENCRYPTION_KEY)
  .update('nexa-trial-credit-v1:').update(text).digest();
const iso = (date: Date | null | undefined) => date?.toISOString() ?? null;

async function owner(db: Client, agentId: number) {
  const agent = await db.agentApp.findUnique({
    where: { id: agentId },
    select: { status: true, metadata: true, backendUserId: true, backendUsername: true,
      wallet: { select: { trialBalanceUsd: true, trialExpiresAt: true } } },
  });
  if (!agent || agent.status !== 'active' || env.TRIAL_PAUSED_AGENT_IDS.has(String(agentId)) ||
      env.DEMO_ACCOUNT_AGENT_ID === agentId) throw conflict('Account unavailable for trial changes.');
  const { backendUserId: uid, backendUsername: username, wallet } = agent;
  if (!uid || !username || !username.startsWith('ag_') || !username.endsWith(String(agentId)) ||
      await db.agentApp.count({ where: { OR: [{backendUserId: uid}, {backendUsername: username}] } }) !== 1)
    throw conflict('Cannot verify account ownership.');
  if (await db.agentSession.count({ where: { agentId, status: 'creating' } }))
    throw conflict('Wait for session creation to finish before adjusting the trial.');
  const metadata = creditMetadata(agent.metadata);
  const identity = { user_id: uid, username, agent_id: agentId };
  const expires = iso(wallet?.trialExpiresAt);
  const version = digest([identity, metadata.trial_credit_version, expires, wallet?.trialBalanceUsd.toString()]);
  return { identity, metadata, version, expires };
}

function validateReceipt(raw: unknown, target: string) {
  const check = ledgerResult.safeParse(raw);
  if (!check.success || check.data.target_cny !== target ||
      !new Decimal(check.data.before_cny).add(check.data.delta_cny).eq(target)) throw unavailable();
  return check.data;
}

type TrialOwner = {
  id: number; metadata: unknown; backendUserId: number | null; backendUsername: string | null;
  wallet?: {trialExpiresAt: Date | null} | null;
};

// Only newly issued grants opt into ledger separation. Never backfill or
// automatically claw back historical grants with unknown payment provenance.
export function managedGrant(agent: TrialOwner) {
  const meta = creditMetadata(agent.metadata);
  return Boolean(meta.trial_expiry_managed || meta.trial_credit_version) &&
    meta.trial_retired_at !== iso(agent.wallet?.trialExpiresAt);
}

async function components(agent: TrialOwner) {
  if (!agent.backendUserId || !agent.backendUsername) throw unavailable();
  const identity = {user_id: agent.backendUserId, username: agent.backendUsername, agent_id: agent.id};
  const raw = await backend.requestTrialCredit({mode:'preview', ...identity, target_cny:'0.00'});
  return {identity, receipt:validateReceipt(raw,'0.00')};
}

export async function readManagedBalance(agent: TrialOwner, rate: number) {
  const {receipt} = await components(agent);
  const gift = trialCreditExpired(agent.wallet?.trialExpiresAt) ? '0.00' : receipt.before_cny;
  return {
    cash_balance:dollars(receipt.cash_cny,rate),
    available_balance:dollars(new Decimal(receipt.cash_cny).plus(gift).toString(),rate),
    trial_balance:dollars(gift,rate),
  };
}

async function markRetired(agent: TrialOwner) {
  // Stop consulting the historical ledger once the expiry is settled.
  // Serialize with an admin reissue and never overwrite its metadata.
  await locked(agent.id, async tx => {
    const current = await tx.agentApp.findUnique({where:{id:agent.id},
      select:{metadata:true,wallet:{select:{trialExpiresAt:true}}}});
    const meta = creditMetadata(current?.metadata);
    const expiry = iso(agent.wallet?.trialExpiresAt);
    if (current && expiry && !meta.trial_credit_pending && iso(current.wallet?.trialExpiresAt) === expiry &&
        meta.trial_credit_version === creditMetadata(agent.metadata).trial_credit_version)
      await tx.agentApp.update({where:{id:agent.id},data:{metadata:{...meta,trial_retired_at:expiry}}});
  });
}

// Before a paid order, retire only an expired, attributable remainder. A
// check against the full balance would otherwise let the same expired gift
// fund multiple orders. Existing resources never pass through this path.
export async function retireExpiredGrant(agent: TrialOwner) {
  const meta = creditMetadata(agent.metadata);
  if (meta.trial_credit_pending)
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, 'Trial credit adjustment in progress.');
  if (!managedGrant(agent) || !trialCreditExpired(agent.wallet?.trialExpiresAt)) return;
  try {
    const {identity,receipt} = await components(agent);
    if (Number(receipt.before_cny) === 0) return await markRetired(agent);
    // Re-read AFTER getting the ledger revision. A concurrent reissue either
    // changes this account version or invalidates the upstream revision.
    const current = await prisma.agentApp.findUnique({
      where:{id:agent.id}, select:{backendUserId:true,backendUsername:true,status:true,metadata:true,
        wallet:{select:{trialExpiresAt:true}}},
    });
    const latest = creditMetadata(current?.metadata);
    if (!current || current.status !== 'active' || latest.trial_credit_pending ||
        current.backendUserId !== identity.user_id || current.backendUsername !== identity.username ||
        latest.trial_credit_version !== meta.trial_credit_version ||
        iso(current.wallet?.trialExpiresAt) !== iso(agent.wallet?.trialExpiresAt)) throw unavailable();
    const op = sign('expiry:' + receipt.revision).toString('hex').slice(0,32);
    const raw = await backend.requestTrialCredit({...identity,mode:'apply',target_cny:'0.00',
      expected_revision:receipt.revision,operation_id:op});
    const result = validateReceipt(raw,'0.00');
    if (result.revision !== receipt.revision || result.cash_cny !== receipt.cash_cny ||
        result.before_cny !== receipt.before_cny) throw unavailable();
    await markRetired(agent);
    if (!result.replayed) await prisma.agentEvent.create({data:{
      agentId:agent.id, eventType:'trial_credit_expired',
      payload:{operation_id:op,expires_at:iso(agent.wallet?.trialExpiresAt),remaining_cny:receipt.before_cny},
    }});
  } catch {
    throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE,
      'Cannot verify available funds. No new order has been placed. Please retry or contact support.');
  }
}

export async function previewTrialCredit(agent: string, input: unknown) {
  const agentId = id.parse(agent);
  const { amount_usd, reason } = previewInput.parse(input);
  const account = await owner(prisma, agentId);
  if (account.metadata.trial_credit_pending) throw conflict('Resume the pending adjustment first.');
  let rate: number;
  let receipt: Receipt;
  const target = new Decimal(amount_usd).toFixed(2);
  try {
    rate = settlementRate(await backend.trialSettlementRate());
    const target_cny = new Decimal(target).times(rate).toFixed(2, Decimal.ROUND_HALF_UP);
    if (new Decimal(target_cny).gt('999999.99') || dollars(target_cny,rate) !== Number(target))
      throw new Error('Unrepresentable amount');
    const raw = await backend.requestTrialCredit({mode:'preview', ...account.identity, target_cny});
    if (raw === null) throw conflict('Cannot safely reconcile promotional and cash balances.');
    receipt = validateReceipt(raw, target_cny);
    if (receipt.blocker) throw paymentConflict(receipt.blocker);
  } catch (error) {
    if (error instanceof AppError && error.code === ERROR_CODES.IDEMPOTENCY_CONFLICT) throw error;
    throw new AppError(ERROR_CODES.UPSTREAM_UNAVAILABLE,'Trial preview unavailable. No changes have been made.');
  }
  const now = Date.now();
  const current = dollars(receipt.before_cny, rate).toFixed(2);
  const data = {
    agent_id: agentId, operation_id: randomBytes(16).toString('hex'),
    current_usd: current, target_usd: target, delta_usd: new Decimal(target).minus(current).toFixed(2),
    cash_usd: dollars(receipt.cash_cny,rate).toFixed(2),
    previous_expires_at: account.expires,
    expires_at: Number(target) ? new Date(now + env.TRIAL_DURATION_DAYS * 86400000).toISOString() : null,
    preview_expires_at: new Date(now + PREVIEW_MS).toISOString(),
  };
  // A signed preview pins the account version, exact conversion and ledger
  // revision. It has no database side effects and contains no customer secrets.
  const quote = { data, version: account.version, reason, rate, receipt, days: env.TRIAL_DURATION_DAYS };
  const encoded = Buffer.from(JSON.stringify(quote)).toString('base64url');
  return { ...data, confirmation_token: encoded + '.' + sign(encoded).toString('base64url') };
}

type Quote = {
  data: Omit<Awaited<ReturnType<typeof previewTrialCredit>>, 'confirmation_token'>;
  version: string; reason: string; rate: number; receipt: Receipt; days: number;
};

function readQuote(agentId: number, token: string, key: unknown): Quote {
  const [encoded,mac,more] = token.split('.');
  if (!encoded || !mac || more !== undefined || !/^[a-zA-Z0-9_-]{43}$/.test(mac) ||
      !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(encoded).toString('base64url'))))
    throw conflict('Invalid trial confirmation.');
  const q: Quote = JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'));
  if (q.data.agent_id !== agentId || key !== q.data.operation_id) throw conflict('Account or operation mismatch.');
  return q;
}

async function locked<T>(agentId: number, fn: (tx: Client) => Promise<T>) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${agentId})`;
    await tx.$queryRaw`SELECT id FROM agent_apps WHERE id=${agentId} FOR UPDATE`;
    return fn(tx);
  });
}

export async function confirmTrialCredit(agent: string, input: unknown, key: unknown) {
  const agentId = id.parse(agent);
  const { confirmation_token } = confirmInput.parse(input);
  const q = readQuote(agentId,confirmation_token,key);
  const { data, receipt } = q;
  const op = data.operation_id;
  const where = { externalRef: 'trial:' + op };
  const signature = digest(confirmation_token);
  // The durable reservation and account flag commit BEFORE the remote call.
  // Never hold a DB lock while waiting for HTTP. An ambiguous result must be
  // resumed with this same operation, even after the original preview expires.
  const reservation = await locked(agentId, async tx => {
    const row = await tx.billingLedgerEntry.findUnique({ where });
    if (row && (row.agentId !== agentId || row.type !== KIND ||
        (row.metadata as { signature?: string }).signature !== signature))
      throw conflict('Operation mismatch.');
    if (row?.status === 'success') return { completed: true as const, issued: row.createdAt };
    if (row?.status === 'rejected') {
      const saved = blockerSchema.safeParse((row.metadata as Record<string, unknown>)?.blocker);
      if (saved.success) throw paymentConflict(saved.data, op);
    }
    if (row && row.status !== 'pending') throw conflict('Rejected adjustment. Start a new preview.');
    const account = await owner(tx,agentId);
    if (account.version !== q.version || (account.metadata.trial_credit_pending ?? null) !== (row ? op : null))
      throw conflict('Trial state changed. Verify the account and preview again.');
    if (!row) {
      if (Date.now() >= Date.parse(data.preview_expires_at) || env.TRIAL_DURATION_DAYS !== q.days)
        throw conflict('Trial preview expired. Preview again.');
      await tx.billingLedgerEntry.create({ data: {
        agentId, type: KIND, status: 'pending', ...where, idempotencyKey: op,
        amountUsd: new Decimal(data.delta_usd).abs(), trialDeltaUsd: data.delta_usd,
        trialBalanceAfterUsd: data.target_usd, cashDeltaUsd: 0, cashBalanceAfterUsd: data.cash_usd,
        priceSnapshot: { rate: q.rate, ...receipt },
        metadata: { signature, reason: q.reason, previous_expires_at: data.previous_expires_at, days:q.days },
      }});
      await tx.agentApp.update({ where: {id:agentId},
        data: {metadata:{ ...account.metadata, trial_credit_pending:op }} });
    }
    return { completed:false as const, identity:account.identity };
  });

  function result(issued: Date, replayed: boolean) {
    const expires = Number(data.target_usd) ? new Date(issued.getTime()+q.days*86400000) : null;
    return { ...data, expires_at:iso(expires), replayed };
  }
  if (reservation.completed) return result(reservation.issued,true);
  let remote: unknown;
  let blocker: Blocker | undefined;
  try {
    remote = await backend.requestTrialCredit({mode:'apply', ...reservation.identity,
      operation_id:op, expected_revision:receipt.revision, target_cny:receipt.target_cny}, raw => {
        const parsed = blockerSchema.safeParse(raw);
        if (parsed.success) blocker = parsed.data;
      });
    if (remote !== null) {
      const check = validateReceipt(remote,receipt.target_cny);
      if (check.revision !== receipt.revision || check.before_cny !== receipt.before_cny ||
          check.cash_cny !== receipt.cash_cny) throw unavailable();
    }
  } catch { throw unavailable(); }

  const outcome = await locked(agentId, async tx => {
    const row = await tx.billingLedgerEntry.findUniqueOrThrow({where});
    if (row.status === 'success') return result(row.createdAt,true);
    if (row.status === 'rejected') return null;
    const account = await owner(tx,agentId);
    if (account.version !== q.version || account.metadata.trial_credit_pending !== op) throw unavailable();
    const metadata = { ...account.metadata };
    delete metadata.trial_credit_pending;
    if (remote === null) {
      await tx.billingLedgerEntry.update({where,data:{
        status:'rejected',
        metadata:{...(row.metadata as Prisma.JsonObject), ...(blocker ? {blocker} : {}),
          rejection_reason:blocker?.reason ?? 'TRIAL_CREDIT_CONFLICT'},
      }});
      await tx.agentApp.update({where:{id:agentId},data:{metadata}});
      return null;
    }
    const final = result(row.createdAt,false);
    delete metadata.trial_retired_at;
    const wallet = {trialBalanceUsd:data.target_usd, trialExpiresAt:final.expires_at};
    await tx.agentWallet.upsert({where:{agentId}, create:{agentId,...wallet}, update:wallet});
    await tx.agentApp.update({where:{id:agentId},data:{
      trialBalance:data.target_usd,isTrial:Number(data.target_usd)>0,
      metadata:{...metadata,trial_credit_version:op},
    }});
    await tx.billingLedgerEntry.update({where,data:{status:'success'}});
    await tx.agentEvent.create({data:{agentId,eventType:'trial_credit_reset',
      payload:{...final,reason:q.reason,operator:'ops_admin'}}});
    return final;
  });
  if (!outcome && blocker) throw paymentConflict(blocker, op);
  if (!outcome) throw conflict('Balance changed or could not be reconciled. Preview again.');
  return outcome;
}
