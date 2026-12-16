import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDynamic2Attachment } from '../../src/gateway/backend-client';

vi.mock('../../src/config/env', () => ({ env: { BACKEND_BASE_URL: 'https://backend.example.test' } }));
afterEach(() => vi.unstubAllGlobals());

describe('account-scoped dynamic resource lookup', () => {
  const disabled = { productNo: 'dynamic_2', userId: 7, status: 'disabled' };
  it.each([
    [{code: 0, data: []}, 'not_opened'],
    [{code: 0, data: [disabled]}, 'disabled'],
    [{code: 0, data: [{...disabled, userId: 8}]}, 'check_on_extract'],
    [{code: 0, data: [{...disabled, productNo: 'dynamic_dyn3'}]}, 'check_on_extract'],
    [{code: 0, data: [disabled, {...disabled, status: 'paused'}]}, 'check_on_extract'],
    [{code: 0, data: [{...disabled, status: 'active', limitBytes: 0, usedBytes: 1}]}, 'check_on_extract'],
    [{code: 0, data: null}, 'check_on_extract'],
    [{data: []}, 'check_on_extract'],
    [{code: 500, data: []}, 'check_on_extract'],
  ] as const)('only interprets verified list results (%j)', async (body, expected) => {
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);
    await expect(checkDynamic2Attachment('test', 7)).resolves.toBe(expected);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://backend.example.test/api/business/dynamic-accounts',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test' }) }));
    expect(fetch.mock.calls[0][1].method ?? 'GET').toBe('GET');
  });
  it('leaves verification to extraction on a transport error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('lookup failed')));
    await expect(checkDynamic2Attachment('test', 7)).resolves.toBe('check_on_extract');
  });
});
