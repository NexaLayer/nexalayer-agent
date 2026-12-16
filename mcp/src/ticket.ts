import { z } from 'zod/v3';

const example = '{"category":"bug","summary":"Session status did not update"}';
const summaryHelp = 'Use a summary of 1–200 characters. Put details in actual and expected (up to 1000 characters each).';
const categories = ['usage_question', 'bug', 'outage', 'billing', 'refund_request', 'feature_request', 'sales_pricing', 'abuse_report', 'security'] as const;
export const ticketHelp = summaryHelp + ' Minimal example ' + example;

// The SDK prints Zod issue messages. Never interpolate an untrusted field name or enum value.
export const reportIssueSchema = z.object({
  category: z.enum(categories, {
    errorMap: () => ({ message: 'Choose a category from ' + categories.join(', ') + '. Example ' + example }),
  }),
  summary: z.string({ required_error: ticketHelp, invalid_type_error: ticketHelp })
    .trim().min(1, ticketHelp).max(200, ticketHelp).describe(summaryHelp),
  severity_claimed: z.enum(['S1', 'S2', 'S3', 'S4'], {
    errorMap: () => ({ message: 'Use S1, S2, S3 or S4.' }),
  }).optional(),
  session_id: z.string().max(50).optional(),
  error_codes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Use uppercase codes such as SESSION_NOT_FOUND.').max(64)).max(10).optional(),
  request_ids: z.array(z.string().regex(/^req_[A-Za-z0-9]+$/, 'Use req_ followed by letters and digits.')).max(20).optional(),
  known_issue_id: z.string().max(40).optional(),
  tool: z.string().max(200).optional().describe('The NexaLayer tool that failed, e.g. nexalayer_terminate_session'),
  expected: z.string().max(1000).optional().describe('Expected behavior, up to 1000 characters.'),
  actual: z.string().max(1000).optional().describe('Observed behavior, up to 1000 characters. Omit secrets.'),
  desired_outcome: z.enum(['fix', 'workaround', 'refund_review', 'explanation', 'feature'], {
    errorMap: () => ({ message: 'Use fix, workaround, refund_review, explanation or feature.' }),
  }).optional(),
  idempotency_key: z.string().min(1).max(64).regex(/^[\t\x20-\x7e\x80-\xff]+$/, 'Use a valid HTTP header value.').optional()
    .describe('Reuse the same key only for an unchanged request.'),
}).strict('Remove extra fields. MCP accepts actual, expected and tool directly. ' + ticketHelp);
