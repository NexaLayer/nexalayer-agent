import { API_PREFIX } from '../config/constants';

const balance = '/billing/balance';
const transactions = '/billing/transactions';
const usage = '/sessions/{session_id}/usage';
const apiReference = 'https://docs.nexalayer.net/api-reference/openapi';

const replacements = new Map<string, string[]>([
  ...[balance, '/account/balance', '/balance'].map((path): [string, string[]] => [path, [balance]]),
  ...[transactions, '/account/transactions', '/billing/orders', '/orders'].map(
    (path): [string, string[]] => [path, [transactions]],
  ),
  ...['/billing/usage', '/usage', '/traffic', '/usage/summary', '/account/usage'].map(
    (path): [string, string[]] => [path, [usage, '/sessions']],
  ),
  ['/account', ['/account/info', balance]],
  ['/account/me', ['/account/info', balance]],
  ['/account/info', ['/account/info']],
  ['/sessions', ['/sessions']],
  ['/products', ['/products']],
  ['/products/regions', ['/products/regions']],
  ['/public/products', ['/public/products']],
]);

export function routeCorrection(path: string) {
  const withoutPrefix = path.startsWith(`${API_PREFIX}/`) ? path.slice(API_PREFIX.length) : path;
  const normalizedPath = withoutPrefix.replace(/\/$/, '');
  const sessionUsage = /^\/sessions\/([\w-]+)\/(?:traffic|usage)$/.exec(normalizedPath);
  const paths = sessionUsage ? [`/sessions/${sessionUsage[1]}/usage`] : replacements.get(normalizedPath);
  if (paths) {
    const endpoints = paths.map((path) => ({ method: 'GET', path: `${API_PREFIX}${path}` }));
    const instructions = endpoints.map(({ method, path }) => `${method} ${path}`).join(' or ');
    return {
      message: `Use ${instructions}.`,
      details: { suggested_endpoints: endpoints },
    };
  }
  if (normalizedPath === '/openapi' || normalizedPath === '/openapi.json') {
    return {
      message: `See the OpenAPI reference at ${apiReference}.`,
      details: { docs_url: apiReference },
    };
  }
}
