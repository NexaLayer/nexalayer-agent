import { createHash, createHmac, randomInt } from 'crypto';
import { compare, hash } from 'bcryptjs';
import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../app';
import {
  generateApiKey,
  generateApiSecret,
  hashSecret,
  encrypt,
} from '../../utils/crypto';
import {
  generateBackendUsername,
  generateBackendPassword,
} from '../../utils/id-generator';
import { createBackendUser } from '../../gateway/backend-client';
import { AppError } from '../../utils/response';
import { ERROR_CODES } from '../../config/constants';
import {
  RegisterRequest,
  RequestApiKeyRequest,
} from './account.schema';
import {
  decodeReferralCode,
} from '../../utils/referral';
import { getBalance } from '../billing/billing.service';
import { sendApiKeyEmail } from './email.service';
import { sendLoginCodeEmail } from './email.service';
import { env } from '../../config/env';
import { checkTrialClaimSurge } from './trial-monitor.service';
import { blockedDomain, grantBlock, trialCreditExpired, creditMetadata } from './trial-policy';
import { sendOpsAlert, OPS_ALERT_EVENTS } from '../ops/ops-alert.service';
import { maskApiKey } from '../../utils/api-key';

const OPEN_AGENT_ID = 1474;
const NO_TRIAL_MESSAGE =
  'Your account has been created. No trial credit was granted. You can top up your balance in the dashboard.';
const MISSING_INSTALLATION_MESSAGE =
  'No trial credit was granted because the first key request lacked an installation ID. ' +
  'Resending the key does not reassess eligibility. For a review, file a support ticket with category usage_question.';
const RESEND_TRIAL_NOTICE =
  'Resending a key does not change trial eligibility. Check GET /v1/account/info with your key for the current trial status.';
const API_KEY_EMAIL_RESEND_COOLDOWN_MS = 10 * 60 * 1000;
const LOGIN_CODE_TTL_MINUTES = 10;
const LOGIN_CODE_RESEND_COOLDOWN_MS = 60 * 1000;
const LOGIN_CODE_MAX_ATTEMPTS = 5;

const DEFAULT_DISPOSABLE_EMAIL_DOMAINS = new Set([
  'euploading.com',
  '10minutemail.com',
  'dispostable.com',
  'guerrillamail.com',
  'guerrillamailblock.com',
  'maildrop.cc',
  'mailinator.com',
  'sharklasers.com',
  'temp-mail.org',
  'tempmail.com',
  'yopmail.com',
]);

type TrialRequestContext = {
  ip: string;
  installationId?: string;
};

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function hashEmail(email: string): string {
  return createHash('sha256')
    .update(email)
    .digest('hex');
}

function keyedHash(value: string): string {
  return createHmac('sha256', env.ENCRYPTION_KEY)
    .update(value)
    .digest('hex');
}

function disposableEmailDomains(): Set<string> {
  const configured = env.TRIAL_DISPOSABLE_EMAIL_DOMAINS
    .split(',')
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...DEFAULT_DISPOSABLE_EMAIL_DOMAINS, ...configured]);
}

// Only deterministic rules belong in the public preview. The transaction
// remains authoritative for device, IP, budget and recent grant limits.
export function trialDomainBlock(domain: string) {
  if (!env.TRIAL_ENABLED || !env.TRIAL_BALANCE) return 'disabled';
  if (blockedDomain(domain, disposableEmailDomains())) return 'disposable';
}

async function claimEligibility(
  tx: Prisma.TransactionClient,
  context: TrialRequestContext
): Promise<{ ipHash: string; deviceHash?: string } | undefined> {
  const ipHash = keyedHash(`ip:${context.ip}`);
  const deviceHash = context.installationId
    ? keyedHash(`device:${context.installationId.trim()}`)
    : undefined;
  const startOfUtcDay = new Date();
  startOfUtcDay.setUTCHours(0, 0, 0, 0);

  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${ipHash}, 0))`
  );
  if (deviceHash) {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${deviceHash}, 0))`
    );
  }

  const [ipClaims, deviceClaims] = await Promise.all([
    tx.agentTrialClaim.count({
      where: { ipHash, claimedAt: { gte: startOfUtcDay } },
    }),
    deviceHash
      ? tx.agentTrialClaim.count({ where: { deviceHash } })
      : Promise.resolve(0),
  ]);

  if (ipClaims >= env.TRIAL_MAX_CLAIMS_PER_IP_PER_DAY ||
      (deviceHash && deviceClaims >= env.TRIAL_MAX_CLAIMS_PER_DEVICE)) return undefined;
  return { ipHash, deviceHash };
}

function agentNameFromEmail(email: string): string {
  const local = email.split('@')[0] || 'developer';
  const cleaned = local
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return cleaned || 'developer';
}

function resolveBackendAgentId(referralCode?: string) {
  if (!referralCode) return OPEN_AGENT_ID;

  const decoded = decodeReferralCode(referralCode);
  if (!decoded) {
    throw new AppError(
      ERROR_CODES.INVALID_REFERRAL_CODE,
      `Invalid referral code: ${referralCode}`
    );
  }
  return decoded;
}

async function syncBackendUserForAgent(input: {
  agentId: number;
  agentName: string;
  email?: string | null;
  backendAgentId: number;
  trialBalanceUsd?: number;
  signupMetadata?: Prisma.JsonValue;
}) {
  const backendPassword = generateBackendPassword();
  const backendUsername = generateBackendUsername(
    input.agentName,
    input.agentId
  );

  let referralInfo: {
    agent_id?: number;
    agent_name?: string;
  } = {};
  let backendReady = false;
  let backendSyncError: string | undefined;

  try {
    const backendUser = await createBackendUser(
      backendUsername,
      backendPassword,
      input.email ?? undefined,
      input.backendAgentId,
      input.trialBalanceUsd ?? 0
    );

    referralInfo = {
      agent_id: backendUser.agent_id,
      agent_name: backendUser.agent_name,
    };

    await prisma.agentApp.update({
      where: { id: input.agentId },
      data: {
        backendUserId: backendUser.id,
        backendUsername,
        backendPasswordEnc: encrypt(backendPassword),
      },
    });
    backendReady = true;
  } catch {
    backendSyncError = 'Account setup is pending. Contact support if the issue persists.';
    console.error('[REGISTER] account sync pending', { agentId: input.agentId });
    await prisma.agentApp.update({
      where: { id: input.agentId },
      data: {
        metadata: {
          ...(input.signupMetadata && typeof input.signupMetadata === 'object'
            && !Array.isArray(input.signupMetadata) ? input.signupMetadata : {}),
          backend_sync_pending: true,
        },
      },
    });
  }

  return {
    backendReady,
    backendSyncError,
    referralInfo,
  };
}

export async function registerAgent(
  input: RegisterRequest
) {
  const backendAgentId = resolveBackendAgentId(
    input.referral_code
  );

  const apiKey = generateApiKey();
  const apiSecret = generateApiSecret();
  const apiSecretHash = await hashSecret(apiSecret);

  const agent = await prisma.agentApp.create({
    data: {
      name: input.name,
      description: input.description,
      apiKey,
      apiSecretHash,
      contactEmail: input.contact_email,
      webhookUrl: input.webhook_url,
      trialBalance: 0,
      isTrial: false,
    },
  });

  const {
    backendReady,
    backendSyncError,
    referralInfo,
  } = await syncBackendUserForAgent({
    agentId: agent.id,
    agentName: input.name,
    email: input.contact_email,
    backendAgentId,
    trialBalanceUsd: 0,
  });

  return {
    agent_id: agent.id,
    name: agent.name,
    api_key: apiKey,
    api_secret: apiSecret,
    status: agent.status,
    ...(backendReady && input.contact_email && trialDomainBlock(input.contact_email.split('@').pop()!)
      ? { message: NO_TRIAL_MESSAGE } : {}),
    backend_ready: backendReady,
    backend_sync_error: backendSyncError,
    referral: referralInfo.agent_name
      ? {
          agent_id: referralInfo.agent_id,
          agent_name: referralInfo.agent_name,
        }
      : undefined,
    created_at: agent.createdAt.toISOString(),
  };
}

async function sendApiKeyForAgent(input: {
  language: 'en' | 'zh';
  agentId: number;
  email: string;
  apiKey: string;
  status: string;
  backendReady: boolean;
  trialBalanceUsd?: number;
}) {
  if (input.status !== 'active') {
    throw new AppError(
      ERROR_CODES.ACCOUNT_DISABLED,
      'Agent account is disabled'
    );
  }

  await sendApiKeyEmail({
    language: input.language,
    to: input.email,
    apiKey: input.apiKey,
    backendReady: input.backendReady,
    trialBalanceUsd: input.trialBalanceUsd,
  });

  await prisma.agentEmailIdentity.updateMany({
    where: { agentId: input.agentId },
    data: { lastSentAt: new Date() },
  });

  await prisma.agentUsageRecord.create({
    data: {
      agentId: input.agentId,
      action: 'api_key_email_sent',
      resourceType: 'account',
      details: {
        email_hash: hashEmail(input.email),
        delivery: 'api_key',
      },
    },
  });
}

async function resendExistingApiKey(input: {
  language: 'en' | 'zh';
  agent: {
    id: number;
    apiKey: string;
    status: string;
    backendUserId: number | null;
    backendUsername: string | null;
    backendPasswordEnc: string | null;
  };
  email: string;
}) {
  await sendApiKeyForAgent({
    language: input.language,
    agentId: input.agent.id,
    email: input.email,
    apiKey: input.agent.apiKey,
    status: input.agent.status,
    backendReady: Boolean(
      input.agent.backendUserId &&
        input.agent.backendUsername &&
        input.agent.backendPasswordEnc
    ),
  });

  return {
    status: 'email_sent',
    backend_ready: Boolean(
      input.agent.backendUserId &&
        input.agent.backendUsername &&
        input.agent.backendPasswordEnc
    ),
    message:
      'If the email address is valid, the API key has been sent. ' + RESEND_TRIAL_NOTICE,
  };
}

export async function requestApiKeyByEmail(
  input: RequestApiKeyRequest,
  context: TrialRequestContext,
  onAccountIdentified?: (agentId: number) => void
) {
  const normalizedEmail = normalizeEmail(input.email);
  const emailHash = hashEmail(normalizedEmail);

  const existingIdentity =
    await prisma.agentEmailIdentity.findUnique({
      where: { emailHash },
      include: { agent: true },
    });

  if (existingIdentity) {
    onAccountIdentified?.(existingIdentity.agent.id);
    const lastSentAt =
      existingIdentity.lastSentAt?.getTime() ?? 0;
    const now = Date.now();
    if (
      lastSentAt &&
      now - lastSentAt < API_KEY_EMAIL_RESEND_COOLDOWN_MS
    ) {
      return {
        status: 'email_recently_sent',
        backend_ready: Boolean(
          existingIdentity.agent.backendUserId &&
            existingIdentity.agent.backendUsername &&
            existingIdentity.agent.backendPasswordEnc
        ),
        message:
          'The API key was sent recently. Check your mailbox. ' + RESEND_TRIAL_NOTICE,
      };
    }

    return resendExistingApiKey({
      language: input.email_language,
      agent: existingIdentity.agent,
      email: normalizedEmail,
    });
  }

  const legacyClaim =
    await prisma.agentTrialClaim.findUnique({
      where: { emailHash },
      include: { agent: true },
    });

  if (legacyClaim) {
    onAccountIdentified?.(legacyClaim.agentId);
    await prisma.agentEmailIdentity.upsert({
      where: { emailHash },
      update: {
        agentId: legacyClaim.agentId,
      },
      create: {
        agentId: legacyClaim.agentId,
        normalizedEmail,
        emailHash,
      },
    });
    return resendExistingApiKey({
      language: input.email_language,
      agent: legacyClaim.agent,
      email: normalizedEmail,
    });
  }



  const backendAgentId = resolveBackendAgentId(
    input.referral_code
  );
  const name = agentNameFromEmail(normalizedEmail);
  const apiKey = generateApiKey();
  const apiSecret = generateApiSecret();
  const apiSecretHash = await hashSecret(apiSecret);
  const domain = normalizedEmail.split('@').pop()!;
  let trialBalanceUsd = env.TRIAL_BALANCE;
  let blocked: string | undefined = trialDomainBlock(domain);
  if (!blocked && !context.installationId?.trim()) blocked = 'missing_installation';
  if (blocked) trialBalanceUsd = 0;
  const trialExpiresAt = new Date(
    Date.now() + env.TRIAL_DURATION_DAYS * 86_400_000
  );

  let agent;
  try {
    agent = await prisma.$transaction(
      async (tx) => {
        if (trialBalanceUsd > 0) {
          // READ COMMITTED ensures fresh totals after waiting for another grant.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('nexalayer:trial-grant', 0))`;
          const now = Date.now();
          const grants = await tx.agentTrialClaim.findMany({
            where: { claimedAt: { gte: new Date(now - 86400000) } },
            select: { claimedAt: true, claimedAmountUsd: true, normalizedEmail: true },
          });
          blocked = grantBlock(grants, now, domain, trialBalanceUsd,
            env.TRIAL_HOURLY_BUDGET_USD, env.TRIAL_DAILY_BUDGET_USD);
          if (blocked) trialBalanceUsd = 0;
        }
        const claimContext = trialBalanceUsd > 0 ? await claimEligibility(tx, context) : undefined;
        if (!claimContext) trialBalanceUsd = 0;
        const attributionEntries = input.attribution
          ? Object.entries(input.attribution).filter(
              ([, v]) => typeof v === 'string' && v.length > 0
            )
          : [];
        const acquisition = attributionEntries.length
          ? Object.fromEntries(attributionEntries)
          : undefined;
        const resolvedAcquisitionSource =
          input.acquisition_source ??
          input.attribution?.utm_source?.slice(0, 64) ??
          (input.attribution?.gclid ||
          input.attribution?.gbraid ||
          input.attribution?.wbraid
            ? 'google'
            : 'direct');
        const created = await tx.agentApp.create({
          data: {
            name,
            description:
              'Created from email API key request',
            apiKey,
            apiSecretHash,
            contactEmail: normalizedEmail,
            trialBalance: trialBalanceUsd,
            isTrial: trialBalanceUsd > 0,
            metadata: {
              signup_source: 'email_api_key',
              ...(trialBalanceUsd > 0 ? {trial_expiry_managed:true} : {}),
              trial_decision: blocked ?? (claimContext ? 'granted' : 'network_or_device_limit'),
              acquisition_source: resolvedAcquisitionSource,
              ...(acquisition ? { acquisition } : {}),
            },
          },
        });

        await tx.agentEmailIdentity.create({
          data: {
            agentId: created.id,
            normalizedEmail,
            emailHash,
          },
        });

        if (trialBalanceUsd > 0) {
          await tx.agentWallet.create({
            data: {
              agentId: created.id,
              trialBalanceUsd,
              trialExpiresAt,
            },
          });
          await tx.agentTrialClaim.create({
            data: {
              agentId: created.id,
              normalizedEmail,
              emailHash,
              claimedAmountUsd: trialBalanceUsd,
              ipHash: claimContext?.ipHash,
              deviceHash: claimContext?.deviceHash,
            },
          });
        }

        return created;
      },
      {
        isolationLevel:
          Prisma.TransactionIsolationLevel.ReadCommitted,
      }
    );
  } catch (err) {
    const identity =
      await prisma.agentEmailIdentity.findUnique({
        where: { emailHash },
        include: { agent: true },
      });
    if (identity) {
      onAccountIdentified?.(identity.agent.id);
      return resendExistingApiKey({
        language: input.email_language,
        agent: identity.agent,
        email: normalizedEmail,
      });
    }
    throw err;
  }

  if (trialBalanceUsd > 0) {
    void checkTrialClaimSurge(console).catch(() => console.error('Trial surge check failed'));
  }
  if (blocked === 'trial_budget_exhausted' || blocked === 'trial_domain_cluster') {
    void sendOpsAlert(OPS_ALERT_EVENTS.TRIAL_CLAIM_SURGE, 'warning',
      { reason: blocked }, { dedupeKey: blocked }).catch(() => console.error('Trial alert failed'));
  }
  const { backendReady, backendSyncError } =
    await syncBackendUserForAgent({
      agentId: agent.id,
      agentName: name,
      email: normalizedEmail,
      backendAgentId,
      trialBalanceUsd,
      signupMetadata: agent.metadata,
    });

  onAccountIdentified?.(agent.id);
  await sendApiKeyForAgent({
    language: input.email_language,
    agentId: agent.id,
    email: normalizedEmail,
    apiKey,
    status: agent.status,
    backendReady,
    trialBalanceUsd,
  });

  return {
    status: 'email_sent',
    backend_ready: backendReady,
    backend_sync_error: backendSyncError,
    trial: {
      granted: trialBalanceUsd > 0 && backendReady,
      amount_usd: backendReady ? trialBalanceUsd : 0,
      ...(backendReady && trialBalanceUsd > 0 ? { expires_at: trialExpiresAt.toISOString() } : {}),
    },
    message: !backendReady ? backendSyncError : trialBalanceUsd === 0
      ? (blocked === 'missing_installation' ? MISSING_INSTALLATION_MESSAGE : NO_TRIAL_MESSAGE)
      : 'If the email address is valid, the API key has been sent.',
  };
}

export async function getAgentInfo(agentId: number) {
  const agent = await prisma.agentApp.findUnique({
    where: { id: agentId },
    include: {
      wallet: true,
      _count: {
        select: {
          sessions: true,
        },
      },
    },
  });

  if (!agent) {
    throw new AppError(
      ERROR_CODES.AUTH_INVALID_KEY,
      'Agent not found'
    );
  }

  const activeSessions = await prisma.agentSession.count({
    where: {
      agentId: agent.id,
      status: { in: ['active', 'creating'] },
      OR:[{expiresAt:null},{expiresAt:{gt:new Date()}}],
    },
  });

  const backendReady = Boolean(agent.backendUserId && agent.backendUsername && agent.backendPasswordEnc);
  const balance = backendReady ? await getBalance(agent.id) : null;
  const granted = Number(agent.wallet?.trialBalanceUsd ?? 0);
  const remaining = balance?.trial_balance ?? Math.min(granted, balance?.available_balance ?? 0);
  const trialStatus = !backendReady ? 'pending'
    : env.TRIAL_PAUSED_AGENT_IDS.has(String(agent.id)) ? 'paused'
    : granted <= 0 ? 'not_granted'
    : trialCreditExpired(agent.wallet?.trialExpiresAt) ? 'expired'
    : remaining <= 0 ? 'exhausted' : 'available';

  return {
    agent_id: agent.id,
    api_key_prefix: maskApiKey(agent.apiKey),
    name: agent.name,
    status: agent.status,
    balance: balance?.balance ?? null,
    cash_balance: balance?.cash_balance ?? null,
    available_balance: balance?.available_balance ?? null,
    currency: balance?.currency ?? 'USD',
    exchange_rate: balance?.exchange_rate ?? null,
    exchange_rate_pair: balance?.exchange_rate_pair ?? null,
    total_sessions: agent._count.sessions,
    active_sessions: activeSessions,
    max_active_sessions: agent.maxActiveSessions,
    permissions: agent.permissions,
    rate_limit: {
      per_minute: agent.rateLimitPerMin,
      per_day: agent.rateLimitPerDay,
    },
    auth_mode: agent.authMode,
    trial: {
      status: trialStatus,
      ...(trialStatus === 'not_granted' && !creditMetadata(agent.metadata).trial_credit_version &&
        (agent.metadata as { trial_decision?: string } | null)?.trial_decision === 'missing_installation'
        ? { message: MISSING_INSTALLATION_MESSAGE, review_endpoint: '/v1/support/tickets' }
        : {}),
      is_trial: trialStatus === 'available',
      trial_balance: trialStatus === 'available' ? remaining : 0,
      trial_expires_at: agent.wallet?.trialExpiresAt?.toISOString() ?? null,
    },
    backend_ready: backendReady,
    contact_email: agent.contactEmail,
    webhook_url: agent.webhookUrl,
    last_active_at: agent.lastActiveAt?.toISOString(),
    created_at: agent.createdAt.toISOString(),
  };
}

export async function requestEmailLoginCode(email: string, language: 'en' | 'zh' = 'en') {
  const normalizedEmail = normalizeEmail(email);
  const identity = await prisma.agentEmailIdentity.findUnique({
    where: { emailHash: hashEmail(normalizedEmail) },
    include: { agent: true },
  });

  // Always return the same shape so this endpoint cannot enumerate accounts.
  if (!identity || identity.agent.status !== 'active') {
    return {
      status: 'code_sent',
      message: 'If the email is registered, a login code has been sent.',
    };
  }

  const latest = await prisma.agentEmailLoginCode.findFirst({
    where: { agentId: identity.agentId },
    orderBy: { createdAt: 'desc' },
  });
  if (
    latest &&
    Date.now() - latest.createdAt.getTime() < LOGIN_CODE_RESEND_COOLDOWN_MS
  ) {
    return {
      status: 'code_recently_sent',
      message: 'A login code was sent recently. Please check your mailbox.',
    };
  }

  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const codeHash = await hash(code, 10);
  await prisma.$transaction([
    prisma.agentEmailLoginCode.updateMany({
      where: { agentId: identity.agentId, usedAt: null },
      data: { usedAt: new Date() },
    }),
    prisma.agentEmailLoginCode.create({
      data: {
        agentId: identity.agentId,
        codeHash,
        expiresAt: new Date(Date.now() + LOGIN_CODE_TTL_MINUTES * 60_000),
      },
    }),
  ]);

  try {
    await sendLoginCodeEmail({
      language,
      to: normalizedEmail,
      code,
      expiresInMinutes: LOGIN_CODE_TTL_MINUTES,
    });
  } catch (error) {
    await prisma.agentEmailLoginCode.updateMany({
      where: { agentId: identity.agentId, codeHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    throw error;
  }

  return {
    status: 'code_sent',
    message: 'If the email is registered, a login code has been sent.',
  };
}

export async function verifyEmailLoginCode(
  app: FastifyInstance,
  email: string,
  code: string
) {
  const normalizedEmail = normalizeEmail(email);
  const identity = await prisma.agentEmailIdentity.findUnique({
    where: { emailHash: hashEmail(normalizedEmail) },
    include: { agent: true },
  });
  if (!identity || identity.agent.status !== 'active') {
    throw new AppError(ERROR_CODES.AUTH_INVALID_KEY, 'Invalid or expired login code');
  }

  const loginCode = await prisma.agentEmailLoginCode.findFirst({
    where: { agentId: identity.agentId, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (
    !loginCode ||
    loginCode.expiresAt.getTime() <= Date.now() ||
    loginCode.attempts >= LOGIN_CODE_MAX_ATTEMPTS
  ) {
    throw new AppError(ERROR_CODES.AUTH_INVALID_KEY, 'Invalid or expired login code');
  }

  const valid = await compare(code, loginCode.codeHash);
  if (!valid) {
    await prisma.agentEmailLoginCode.update({
      where: { id: loginCode.id },
      data: { attempts: { increment: 1 } },
    });
    throw new AppError(ERROR_CODES.AUTH_INVALID_KEY, 'Invalid or expired login code');
  }

  await prisma.agentEmailLoginCode.update({
    where: { id: loginCode.id },
    data: { usedAt: new Date() },
  });
  const permissions = identity.agent.permissions as string[];
  const accessToken = app.jwt.sign(
    { agentId: identity.agent.id, apiKey: identity.agent.apiKey, permissions },
    { expiresIn: env.JWT_EXPIRES_IN }
  );
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: env.JWT_EXPIRES_IN,
    account: {
      agent_id: identity.agent.id,
      name: identity.agent.name,
      email: normalizedEmail,
    },
  };
}

export async function regenerateApiKey(agentId: number) {
  const apiKey = generateApiKey();
  const agent = await prisma.agentApp.update({
    where: { id: agentId },
    data: { apiKey },
    select: { apiKey: true },
  });
  return { api_key: agent.apiKey, regenerated_at: new Date().toISOString() };
}

function issueEmailAccessToken(app: FastifyInstance, agent: {
  id: number;
  apiKey: string;
  permissions: unknown;
  name: string;
}, email: string) {
  const permissions = agent.permissions as string[];
  return {
    access_token: app.jwt.sign(
      { agentId: agent.id, apiKey: agent.apiKey, permissions },
      { expiresIn: env.JWT_EXPIRES_IN }
    ),
    token_type: 'Bearer',
    expires_in: env.JWT_EXPIRES_IN,
    account: { agent_id: agent.id, name: agent.name, email },
  };
}

export async function loginWithEmailPassword(
  app: FastifyInstance,
  identifier: string,
  password: string
) {
  const normalizedIdentifier = identifier.trim().toLowerCase();
  if (
    env.DEMO_ACCOUNT_USERNAME &&
    env.DEMO_ACCOUNT_PASSWORD_HASH &&
    env.DEMO_ACCOUNT_AGENT_ID &&
    normalizedIdentifier === env.DEMO_ACCOUNT_USERNAME.toLowerCase() &&
    await compare(password, env.DEMO_ACCOUNT_PASSWORD_HASH)
  ) {
    const agent = await prisma.agentApp.findUnique({
      where: { id: env.DEMO_ACCOUNT_AGENT_ID },
    });
    if (!agent || agent.status !== 'active') {
      throw new AppError(ERROR_CODES.AUTH_INVALID_KEY, 'Demo account unavailable');
    }
    return {
      access_token: app.jwt.sign(
        {
          agentId: agent.id,
          apiKey: agent.apiKey,
          permissions: ['proxy:read', 'billing:read'],
          isDemo: true,
        },
        { expiresIn: env.JWT_EXPIRES_IN }
      ),
      token_type: 'Bearer',
      expires_in: env.JWT_EXPIRES_IN,
      account: {
        agent_id: agent.id,
        name: agent.name,
        username: env.DEMO_ACCOUNT_USERNAME,
        is_demo: true,
      },
    };
  }

  if (!normalizedIdentifier.includes('@')) {
    throw new AppError(ERROR_CODES.AUTH_INVALID_KEY, 'Invalid username/email or password');
  }
  const normalizedEmail = normalizeEmail(normalizedIdentifier);
  const identity = await prisma.agentEmailIdentity.findUnique({
    where: { emailHash: hashEmail(normalizedEmail) },
    include: { agent: true },
  });
  if (
    !identity?.passwordHash ||
    identity.agent.status !== 'active' ||
    !(await compare(password, identity.passwordHash))
  ) {
    throw new AppError(ERROR_CODES.AUTH_INVALID_KEY, 'Invalid email or password');
  }
  return issueEmailAccessToken(app, identity.agent, normalizedEmail);
}

export async function setEmailPassword(agentId: number, password: string) {
  const passwordHash = await hash(password, 12);
  const result = await prisma.agentEmailIdentity.updateMany({
    where: { agentId },
    data: { passwordHash },
  });
  if (!result.count) {
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Email identity not found');
  }
  return { status: 'password_set', updated_at: new Date().toISOString() };
}
