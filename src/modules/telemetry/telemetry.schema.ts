import { z } from 'zod/v3';

const eventTypes = [
  'success',
  'http_error',
  'captcha',
  'timeout',
  'block',
  'rate_limit',
  'custom',
] as const;

export const usageTaskIdSchema = z.string().trim().min(1).max(100);

export const reportEventSchema = z.object({
  event_type: z.enum(eventTypes),
  status_code: z.number().int().optional(),
  target_host: z.string().max(200).optional(),
  latency_ms: z.number().int().min(0).optional(),
  error_message: z.string().max(500).optional(),
  task_id: usageTaskIdSchema.optional(),
  reported_cost_usd: z.string().regex(/^\d{1,10}(?:\.\d{1,6})?$/).optional(),
  bytes_used: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const batchReportSchema = z.object({
  events: z
    .array(
      reportEventSchema.extend({
        session_id: z.string(),
      })
    )
    .min(1)
    .max(100),
});

export type ReportEventRequest = z.infer<
  typeof reportEventSchema
>;
export type BatchReportRequest = z.infer<
  typeof batchReportSchema
>;
