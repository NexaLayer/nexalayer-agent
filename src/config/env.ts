import { z } from 'zod/v3';
import dotenv from 'dotenv';

dotenv.config();

const logLevels = [
  'fatal', 'error', 'warn', 'info', 'debug', 'trace',
] as const;

function optionalTrimmed<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined,
    schema.optional()
  );
}

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z
    .string()
    .transform((v) => v.toLowerCase())
    .pipe(
      z.enum(['development', 'production', 'test'])
    )
    .default('development'),
  LOG_LEVEL: z
    .string()
    .transform((v) => v.toLowerCase())
    .pipe(z.enum(logLevels))
    .default('info'),

  DATABASE_URL: z.string().min(1),

  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.coerce.number().default(3600),

  BACKEND_BASE_URL: z.string().min(1),
  BACKEND_ADMIN_USERNAME: z.string().min(1),
  BACKEND_ADMIN_PASSWORD: z.string().min(1),
  PRICING_AGENT_APP_ID: z.coerce.number().int().positive().default(139),
  PRICING_OWNER_AGENT_ID: z.coerce.number().int().positive().default(1474),
  // IPProxy resolves dynamic products to its global tier price even when an
  // AgentPrice exists. Keep NexaLayer's reseller sale price explicit until a
  // read-only AgentPrice endpoint is available.
  NEXALAYER_DYNAMIC_PRICE_CNY: z.coerce.number().positive().default(1.5),
  // Optional fixed USD markup added on top of upstream unit prices
  // (USD per GB for dynamic, USD per IP per month for static). When set,
  // NexaLayer prices directly from upstream price + profit without requiring
  // upstream reseller price overrides.
  NEXALAYER_DYNAMIC_PROFIT: z.preprocess(
    (v) => (v === '' || v === undefined ? undefined : v),
    z.coerce.number().finite().min(0).optional()
  ),
  NEXALAYER_STATIC_PROFIT: z.preprocess(
    (v) => (v === '' || v === undefined ? undefined : v),
    z.coerce.number().finite().min(0).optional()
  ),
  PRODUCT_CACHE_TTL_SECONDS: z.coerce.number().int().positive().max(60).default(60),

  ENCRYPTION_KEY: z.string().min(32),

  RATE_LIMIT_PER_MIN: z.coerce.number().default(60),
  RATE_LIMIT_PER_DAY: z.coerce.number().default(10000),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),

  // Keep the default trial amount aligned with scripts/calibrate-trial-credit.mjs
  // and validate it against the live public product catalog before changing it.
  TRIAL_PAUSED_AGENT_IDS: z.string().default('').transform(value =>
    new Set(value.split(',').map(v => v.trim()).filter(Boolean))),
  TRIAL_ENABLED: z.enum(['true', 'false']).default('true').transform(v => v === 'true'),
  TRIAL_BALANCE: z.coerce.number().nonnegative().max(1).default(1),
  TRIAL_HOURLY_BUDGET_USD: z.coerce.number().nonnegative().default(20),
  TRIAL_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(50),
  TRIAL_MAX_ACTIVE_SESSIONS: z.coerce.number().int().positive().default(1),
  TRIAL_MAX_SESSIONS_PER_DAY: z.coerce.number().int().positive().default(3),
  TRIAL_SESSION_COOLDOWN_SECONDS: z.coerce.number().int().positive().default(60),
  TRIAL_DURATION_DAYS: z.coerce.number().int().positive().default(7),
  TRIAL_MAX_CLAIMS_PER_IP_PER_DAY: z.coerce.number().int().positive().default(3),
  TRIAL_MAX_CLAIMS_PER_DEVICE: z.coerce.number().int().positive().default(1),
  TRIAL_DISPOSABLE_EMAIL_DOMAINS: z.string().default(''),
  TRIAL_ALERT_WINDOW_MINUTES: z.coerce.number().int().positive().default(60),
  TRIAL_ALERT_CLAIM_THRESHOLD: z.coerce.number().int().positive().default(5),
  TRIAL_ALERT_CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(60).default(300),
  TRIAL_ALERT_WEBHOOK_URL: z.preprocess(
    (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined,
    z.string().url().optional()
  ),
  TRIAL_ALERT_TELEGRAM_BOT_TOKEN: z.preprocess(
    (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined,
    z.string().min(20).optional()
  ),
  TRIAL_ALERT_TELEGRAM_CHAT_ID: z.preprocess(
    (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined,
    z.string().regex(/^-?\d+$/).optional()
  ),

  // Shared owner/ops alert channel. Falls back to TRIAL_ALERT_* when unset.
  OPS_ALERT_TELEGRAM_BOT_TOKEN: optionalTrimmed(z.string().min(20)),
  OPS_ALERT_TELEGRAM_CHAT_ID: optionalTrimmed(z.string().regex(/^-?\d+$/)),
  OPS_ALERT_WEBHOOK_URL: optionalTrimmed(z.string().url()),
  OPS_ALERT_DEDUPE_MINUTES: z.coerce.number().int().positive().default(30),
  // Bearer token for /v1/admin/* (component status overrides, ticket
  // transitions). Admin routes are disabled when unset.
  OPS_ADMIN_TOKEN: optionalTrimmed(z.string().min(32)),
  GA4_MEASUREMENT_ID: optionalTrimmed(z.string().regex(/^G-[A-Z0-9]+$/i)),
  GA4_API_SECRET: optionalTrimmed(z.string().min(8)),
  CONVERSION_RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().min(60).default(300),
  STATUS_CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(15).default(60),
  UPSTREAM_CLEANUP_INTERVAL_SECONDS: z.coerce.number().int().min(15).default(60),
  SUPPORT_EMAIL: z.string().email().default('support@nexalayer.net'),
  SUPPORT_TELEGRAM: z.string().min(1).default('@LEWISMIN'),
  PUBLIC_API_BASE_URL: z.string().url().default('https://api.nexalayer.net'),

  RESEND_API_KEY: z.preprocess(
    (v) =>
      typeof v === 'string' && v.trim()
        ? v.trim()
        : undefined,
    z.string().optional()
  ),
  RESEND_FROM_EMAIL: z.preprocess(
    (v) =>
      typeof v === 'string' && v.trim()
        ? v.trim()
        : undefined,
    z.string().email().optional()
  ),
  NEXALAYER_DOCS_URL: z
    .string()
    .url()
    .default('https://docs.nexalayer.net'),
  NEXALAYER_EXAMPLES_URL: z
    .string()
    .url()
    .default(
      'https://github.com/NexaLayer/nexalayer-examples'
    ),

  OPENAI_API_KEY: z.preprocess(
    (v) =>
      typeof v === 'string'
        ? v.trim().replace(/^=+/, '').trim() || undefined
        : undefined,
    z.string().optional()
  ),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  OPENAI_BASE_URL: z
    .string()
    .default('https://api.openai.com/v1'),

  DEEPSEEK_API_KEY: z.preprocess(
    (v) =>
      typeof v === 'string'
        ? v.trim().replace(/^=+/, '').trim() || undefined
        : undefined,
    z.string().optional()
  ),
  DEEPSEEK_MODEL: z.string().default('deepseek-chat'),
  DEEPSEEK_BASE_URL: z
    .string()
    .default('https://api.deepseek.com/v1'),

  DEMO_ACCOUNT_USERNAME: optionalTrimmed(z.string().min(2).max(50)),
  DEMO_ACCOUNT_PASSWORD_HASH: optionalTrimmed(z.string().min(20)),
  DEMO_ACCOUNT_AGENT_ID: z.preprocess(
    (v) => typeof v === 'string' && v.trim() ? v : undefined,
    z.coerce.number().int().positive().optional()
  ),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(
    'Invalid environment variables:',
    parsed.error.flatten().fieldErrors
  );
  process.exit(1);
}

export const env = parsed.data;
