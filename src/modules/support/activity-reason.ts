import { ERROR_CATALOG } from './error-catalog';

export function activityReason(code: string | undefined, reason?: unknown): string {
  if (reason === 'static_location_invalid') return 'Static region is missing or does not match the product.';
  if (reason === 'static_period_invalid') return 'Static duration does not match the catalog period.';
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
