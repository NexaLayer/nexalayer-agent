import { ERROR_CATALOG } from './error-catalog';

const SAFE_IDENT = /^[a-zA-Z0-9_.-]{1,40}$/;

const SAFE_TRIAL_REASONS = new Set([
  'Trial purchases support Dynamic Proxy Pool 2 only, up to 0.2 GB and $1 per session.',
  'Active trial session limit reached.',
  'Trial session limit reached for the past 24 hours.',
  'Please wait before creating another trial session.',
  'Trial access is paused. Contact support for review.',
  'Trial credit has expired.',
]);

function safeFieldPath(path: unknown): string {
  if (!Array.isArray(path) || path.length === 0) return 'body';
  const parts = path
    .map((segment) => String(segment))
    .filter((segment) => SAFE_IDENT.test(segment));
  return parts.length ? parts.join('.') : 'body';
}

function summarizeValidationIssues(issues: unknown): string | undefined {
  if (!Array.isArray(issues) || issues.length === 0) return undefined;
  const parts: string[] = [];
  for (const raw of issues.slice(0, 5)) {
    if (!raw || typeof raw !== 'object') continue;
    const issue = raw as Record<string, unknown>;
    // Zod v3 issue shape: { code, path, received?, keys? }
    if (typeof issue.code === 'string') {
      if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
        const keys = issue.keys
          .map((k) => String(k))
          .filter((k) => SAFE_IDENT.test(k))
          .slice(0, 5);
        parts.push(keys.length ? `unknown fields: ${keys.join(', ')}` : 'unknown fields');
        continue;
      }
      const field = safeFieldPath(issue.path);
      let kind = SAFE_IDENT.test(issue.code) ? issue.code : 'invalid';
      if (issue.code === 'invalid_type' && issue.received === 'undefined') {
        kind = 'missing';
      } else if (issue.code === 'invalid_enum_value') {
        kind = 'invalid_enum';
      }
      parts.push(`${field} (${kind})`);
      continue;
    }
    // Fastify Ajv validation issue shape: { instancePath, keyword, params }
    if (typeof issue.keyword === 'string') {
      const params = issue.params && typeof issue.params === 'object'
        ? (issue.params as Record<string, unknown>)
        : undefined;
      if (issue.keyword === 'required' && typeof params?.missingProperty === 'string' && SAFE_IDENT.test(params.missingProperty)) {
        parts.push(`${params.missingProperty} (missing)`);
        continue;
      }
      const rawPath = typeof issue.instancePath === 'string'
        ? issue.instancePath.replace(/^\//, '').replace(/\//g, '.')
        : '';
      const field = rawPath && SAFE_IDENT.test(rawPath) ? rawPath : 'body';
      const kind = SAFE_IDENT.test(issue.keyword) ? issue.keyword : 'invalid';
      parts.push(`${field} (${kind})`);
    }
  }
  if (!parts.length) return undefined;
  const suffix = issues.length > 5 ? ` (+${issues.length - 5} more)` : '';
  return `Validation failed: ${parts.join(', ')}${suffix}.`.slice(0, 200);
}

export function activityReason(
  code: string | undefined,
  detailsOrReason?: unknown,
  message?: string
): string {
  const details = detailsOrReason && typeof detailsOrReason === 'object'
    ? (detailsOrReason as Record<string, unknown>)
    : undefined;
  const reason = typeof detailsOrReason === 'string' ? detailsOrReason : details?.reason;
  if (reason === 'static_location_invalid') return 'Static region is missing or does not match the product.';
  if (reason === 'static_period_invalid') return 'Static duration does not match the catalog period.';

  if (code === 'INVALID_REQUEST' && details) {
    const validationSummary = summarizeValidationIssues(details.issues);
    if (validationSummary) return validationSummary;
    if (details.protocol !== undefined && Array.isArray(details.supported_protocols)) {
      return 'Protocol is not supported for this session type.';
    }
    if (typeof details.fastify_code === 'string' && SAFE_IDENT.test(details.fastify_code)) {
      return `Request could not be parsed (${details.fastify_code}).`;
    }
  }

  if (code === 'TRIAL_NOT_ELIGIBLE' && message && SAFE_TRIAL_REASONS.has(message)) {
    return message;
  }

  return code && Object.hasOwn(ERROR_CATALOG, code)
    ? ERROR_CATALOG[code].description
    : 'The operation failed.';
}


/** Persist only recognized session fields. Never serialize request or response payloads. */
export function safeActivityParameters(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const input = value as Record<string, unknown>;
  const data: Record<string, string | number> = {};
  if (input.session_type === 'static' || input.session_type === 'dynamic') data.session_type = input.session_type;
  if (input.status === 'active' || input.status === 'error') data.status = input.status;
  if (input.provisioning_mode === 'purchase' || input.provisioning_mode === 'existing') {
    data.provisioning_mode = input.provisioning_mode;
  }
  if (typeof input.quantity === 'number' && Number.isFinite(input.quantity) && input.quantity > 0) {
    data.quantity = input.quantity;
  }
  if (typeof input.duration === 'number' && Number.isSafeInteger(input.duration) && input.duration > 0) {
    data.duration = input.duration;
  }
  if (typeof input.session_id === 'string' && /^sess_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.session_id)) data.session_id = input.session_id;
  for (const key of ['country_code', 'city_code']) {
    const code = input[key];
    if (typeof code === 'string' && /^[A-Z0-9][A-Z0-9_-]{0,15}$/i.test(code)) data[key] = code.toUpperCase();
  }
  return Object.keys(data).length ? data : undefined;
}
