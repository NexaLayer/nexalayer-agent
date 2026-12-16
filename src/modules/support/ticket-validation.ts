import { z } from 'zod/v3';
import { createTicketSchema } from './ticket.schema';

export const TICKET_EXAMPLE = { category: 'bug', summary: 'Session status did not update' };
const shape = createTicketSchema.shape;
const fields = new Map<string, string[]>([
  ['body', Object.keys(shape)],
  ['reproduction', Object.keys(shape.reproduction.unwrap().shape)],
  ['client', Object.keys(shape.client.unwrap().shape)],
  ['notify', Object.keys(shape.notify.unwrap().shape)],
]);
const knownFields = new Set([...fields.values()].flat());

// Neither arbitrary property names nor enum values from the reporter are safe to return.
const corrections = new Map([
  ['title', 'Use summary for the title.'],
  ['subject', 'Use summary for the subject.'],
  ['description', 'Move description to reproduction.actual.'],
  ['details', 'Move details to reproduction.actual.'],
  ['type', 'Use category for the ticket type.'],
  ['message', 'Move message to reproduction.actual.'],
  ['actual', 'Move actual to reproduction.actual.'],
  ['expected', 'Move expected to reproduction.expected.'],
  ['request_id', 'Use request_ids as an array.'],
  ['error_code', 'Use error_codes as an array.'],
  ['severity', 'Use severity_claimed for the requested severity.'],
]);

function ticketIssue(issue: z.ZodIssue) {
  const path = issue.path.filter(part => typeof part === 'number' || knownFields.has(part));
  const field = path.join('.') || 'body';
  const base = { code: issue.code, path, field };
  switch (issue.code) {
    case 'unrecognized_keys': {
      const allowed = fields.get(field) ?? [];
      const hints = field === 'body'
        ? issue.keys.map(key => corrections.get(key)).filter(Boolean)
        : [];
      return {
        ...base, keys: issue.keys.filter(key => field === 'body' && corrections.has(key)),
        allowed_fields: allowed, unknown_count: issue.keys.length,
        message: ['Remove extra fields.', ...hints, 'Allowed fields are ' + allowed.join(', ') + '.'].join(' '),
      };
    }
    case 'invalid_type':
      return {
        ...base, expected: issue.expected, received: issue.received,
        message: issue.received === 'undefined'
          ? 'Required field. Provide ' + field + '.'
          : 'Use the expected type for ' + field + ' (' + issue.expected + ').',
      };
    case 'invalid_enum_value':
      return { ...base, options: issue.options, message: 'Choose one of ' + issue.options.join(', ') + '.' };
    case 'too_big':
      return {
        ...base, maximum: issue.maximum, type: issue.type, inclusive: issue.inclusive, exact: issue.exact,
        message: field === 'summary'
          ? 'Keep summary to 200 characters. Put longer details in reproduction.actual and reproduction.expected (up to 1000 characters each).'
          : 'Maximum ' + issue.maximum + (issue.type === 'array' ? ' items.' : issue.type === 'string' ? ' characters.' : '.'),
      };
    case 'too_small':
      return { ...base, minimum: issue.minimum, type: issue.type, inclusive: issue.inclusive, exact: issue.exact,
        message: issue.type === 'string' ? 'Provide nonempty text.' : 'Minimum ' + issue.minimum + '.' };
    case 'invalid_string':
      if (field.startsWith('request_ids.')) return { ...base, validation: 'regex', message: 'Use req_ followed by letters and digits.' };
      if (field.startsWith('error_codes.')) return { ...base, validation: 'regex', message: 'Use uppercase error codes such as SESSION_NOT_FOUND.' };
      return { ...base, validation: 'datetime', message: 'Use an ISO 8601 timestamp with a timezone.' };
    default:
      return { ...base, message: 'Check the value and format.' };
  }
}

export function ticketValidationError(error: z.ZodError) {
  // Keep malformed arrays from expanding a small request into an enormous response.
  const issues = error.issues.slice(0, 12).map(ticketIssue);
  return {
    message: 'Invalid ticket. ' + issues.slice(0, 3).map(i => i.field + ' — ' + i.message).join(' '),
    details: {
      issues,
      issue_count: error.issues.length,
      example: TICKET_EXAMPLE,
      required_fields: ['category', 'summary'],
      categories: shape.category.options,
      guidance: 'Send only the documented fields. Keep summary to 1–200 characters. Put details in reproduction.actual and reproduction.expected (up to 1000 characters each). Omit secrets. If you used an Idempotency-Key, choose a new one for the corrected request.',
    },
  };
}
