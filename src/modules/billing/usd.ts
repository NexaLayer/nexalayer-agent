import { Prisma } from '@prisma/client';
import { AppError } from '../../utils/response';
import { ERROR_CODES } from '../../config/constants';

export function settlementRate(rate: {
  effective_rate?: number;
  rate: number;
}) {
  const value = Number(rate.effective_rate ?? rate.rate);
  if (!Number.isFinite(value) || value <= 0)
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Exchange rate unavailable');
  return value;
}

export function dollars(cny: number | string, rate: number) {
  return new Prisma.Decimal(cny)
    .div(settlementRate({ rate }))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber();
}

const moneyKey =
  /^(?:(?:available|cash|month|monthly|daily|today|total|yesterday|last_month|user|agent|global|cost|sell|unit|sale|original|current|remaining|used|account|initial|real|actual|order|sub)_)*(?:balance|recharge|consumption|consume|price|cost|amount|profit|revenue|income|spend|fee)$/;

// Only use on native backend records. Never pass already-denominated USD objects.
export function presentBackend(
  value: unknown,
  rate: number,
  key = '',
): unknown {
  if (Array.isArray(value))
    return value.map((v) => presentBackend(v, rate, key));
  if (
    value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, presentBackend(v, rate, k)]),
    );
  }
  if (key === 'currency' && value === 'CNY') return 'USD';
  if (
    moneyKey.test(key.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase())) &&
    (typeof value === 'number' ||
      (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)))
  )
    return dollars(value, rate);
  if (
    typeof value !== 'string' ||
    ![
      'message',
      'assistantMessage',
      'remark',
      'suggestions',
      'description',
      'text',
      'label',
    ].includes(key)
  )
    return value;
  const show = (n: string) =>
    '$' + dollars(n.replace(/,/g, ''), rate).toFixed(2);
  return value
    .replace(/(?:¥|￥|\bCNY\b)\s*(-?\d[\d,]*(?:\.\d+)?)/gi, (_, n) => show(n))
    .replace(/(-?\d[\d,]*(?:\.\d+)?)\s*(?:CNY\b|人民币|元(?!素))/gi, (_, n) =>
      show(n),
    );
}

// Existing NL handlers and confirmation records use native settlement units.
// Normalize only explicit USD amounts in monetary commands, never bare numbers.
export function settlementCommand(message: string, rate: number) {
  if (
    !/(?:assign|set.*price|set\s+\S+\s+to|分配|设置.*价格|初始额度)/i.test(
      message,
    )
  )
    return message;
  return message.replace(
    /(?:\$\s*(\d+(?:\.\d+)?)(?![\d.,])|(\d+(?:\.\d+)?)\s*(?:USD\b|美元))/gi,
    (_, prefix, suffix) =>
      new Prisma.Decimal(prefix ?? suffix)
        .mul(settlementRate({ rate }))
        .toFixed(2) + ' CNY',
  );
}
