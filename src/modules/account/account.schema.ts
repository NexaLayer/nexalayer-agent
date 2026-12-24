import { z } from 'zod/v3';

// The account service rejects these special-use names. Fail before reserving
// an identity or a trial grant that can never be provisioned.
const signupEmail = z.string().max(200).email().refine(
  email => !/\.(?:arpa|invalid|local|localhost|onion|test)$/i.test(email),
  'Use a valid public email domain.'
);

export const registerSchema = z.object({
  name: z
    .string()
    .min(2)
    .max(100),
  contact_email: signupEmail.optional(),
  webhook_url: z
    .string()
    .url()
    .optional(),
  description: z
    .string()
    .max(500)
    .optional(),
  referral_code: z
    .string()
    .max(50)
    .optional(),
});

export type RegisterRequest = z.infer<
  typeof registerSchema
>;

const attrToken = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:/%+=-]+$/);

const attrTerm = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) => !/[\r\n\t\0]/.test(value),
    'Attribution term must be single-line text.'
  );

const attrPath = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^\/[a-zA-Z0-9._/%-]*$/);

export const attributionSchema = z
  .object({
    gclid: attrToken.optional(),
    gbraid: attrToken.optional(),
    wbraid: attrToken.optional(),
    utm_source: attrToken.optional(),
    utm_medium: attrToken.optional(),
    utm_campaign: attrToken.optional(),
    utm_term: attrTerm.optional(),
    utm_content: attrToken.optional(),
    landing_page: attrPath.optional(),
    ga_client_id: z
      .string()
      .trim()
      .regex(/^[0-9]{1,20}\.[0-9]{1,20}$/)
      .optional(),
  })
  .optional();

const emailLanguage = z.string().optional().transform(value =>
  /^zh(?:[-_][a-z0-9]+)*$/i.test(value?.trim() ?? '') ? 'zh' as const : 'en' as const
);

export const requestApiKeySchema = z.object({
  email_language: emailLanguage,
  email: signupEmail,
  acquisition_source: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .optional(),
  attribution: attributionSchema,
  referral_code: z
    .string()
    .max(50)
    .optional(),
});

export type RequestApiKeyRequest = z.infer<
  typeof requestApiKeySchema
>;

export const trialPreviewSchema = z.object({
  domain: z.string().trim().max(253).toLowerCase()
    .refine(domain => requestApiKeySchema.shape.email.safeParse(`check@${domain}`).success, 'Invalid email domain'),
}).strict();

export const requestEmailLoginCodeSchema = z.object({
  email_language: emailLanguage,
  email: z.string().email(),
});

export const verifyEmailLoginCodeSchema = z.object({
  email: z.string().email(),
  code: z.string().regex(/^\d{6}$/),
});

const accountPasswordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(72, 'Password must be at most 72 characters');

export const emailPasswordLoginSchema = z.union([
  z.object({
    identifier: z.string().trim().min(2).max(200),
    password: accountPasswordSchema,
  }),
  z.object({
    email: z.string().email(),
    password: accountPasswordSchema,
  }),
]).transform((value) => ({
  identifier: 'identifier' in value
    ? value.identifier
    : value.email,
  password: value.password,
}));

export const setEmailPasswordSchema = z.object({
  password: accountPasswordSchema,
});

export const updateBudgetSchema = z.object({
  key_limit_usd: z.number().positive().nullable().optional(),
  daily_limit_usd: z.number().positive().nullable().optional(),
  pause_on_exceed: z.boolean().default(true),
  alert_thresholds: z
    .array(z.number().int().min(1).max(100))
    .min(1)
    .max(10)
    .default([50, 80, 100]),
  paused: z.boolean().optional(),
});

export type UpdateBudgetRequest = z.infer<typeof updateBudgetSchema>;
