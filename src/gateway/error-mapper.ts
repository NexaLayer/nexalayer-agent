import { ERROR_CODES } from '../config/constants';
import { AppError } from '../utils/response';
import { CONSOLE_BILLING_URL, INSUFFICIENT_BALANCE_MESSAGE } from '../modules/support/support-contact';

const BACKEND_ERROR_MAP: Record<number, string> = {
  401: ERROR_CODES.AUTH_INVALID_KEY,
  403: ERROR_CODES.AUTH_INSUFFICIENT_PERMISSION,
  404: ERROR_CODES.PRODUCT_NOT_FOUND,
  429: ERROR_CODES.RATE_LIMIT_EXCEEDED,
};

export function mapBackendError(
  statusCode: number,
  message: string
): AppError {
  if (/超过可续费期限|past renewal grace/i.test(message)) {
    return new AppError(ERROR_CODES.SESSION_EXPIRED, 'The renewal window has closed. Contact support for the original IP. No replacement was created.');
  }
  // A reseller funding failure cannot be resolved by the customer.
  if (/代理商余额不足|insufficient (?:agent|reseller) balance|(?:agent|reseller) balance (?:is )?insufficient/i.test(message)) {
    return new AppError(ERROR_CODES.BACKEND_ERROR, 'Provisioning is temporarily unavailable.');
  }
  if (statusCode < 500 && /余额不足|insufficient (?:user )?balance/i.test(message)) {
    return new AppError(
      ERROR_CODES.INSUFFICIENT_BALANCE,
      INSUFFICIENT_BALANCE_MESSAGE,
      { billing_url: CONSOLE_BILLING_URL }
    );
  }

  if (statusCode < 500 && /暂无新购库存|out of stock/i.test(message)) {
    return new AppError(
      ERROR_CODES.PRODUCT_OUT_OF_STOCK,
      'No upstream stock for new orders. Choose another product from GET /v1/public/products?in_stock=true.'
    );
  }

  if (statusCode === 0 || statusCode >= 500) {
    return new AppError(
      ERROR_CODES.BACKEND_ERROR,
      `Backend service error: ${message}`
    );
  }

  const code =
    BACKEND_ERROR_MAP[statusCode] ??
    ERROR_CODES.BACKEND_ERROR;

  return new AppError(code, message);
}

export function mapBackendTimeout(): AppError {
  return new AppError(
    ERROR_CODES.BACKEND_TIMEOUT,
    'Backend service timed out'
  );
}
