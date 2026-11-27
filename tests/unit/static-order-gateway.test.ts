import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStaticOrderV2 } from '../../src/gateway/backend-client';

vi.mock('../../src/config/env', () => ({
  env: { BACKEND_BASE_URL: 'https://backend.example.test' },
}));

const params = {
  orderType: 'static_proxy',
  poolId: 'test-product',
  userId: 42,
  unitPrice: 27,
  totalAmount: 27,
  duration: 1,
  unit: 3,
};

afterEach(() => vi.unstubAllGlobals());

describe('static order gateway', () => {
  it.each([200, 202])('returns the accepted order after one POST (HTTP %i)', async (status) => {
    const data = { orderNo: 'test-order', status: 'processing' };
    const fetch = vi.fn().mockResolvedValue(Response.json({ code: 202, data }, { status }));
    vi.stubGlobal('fetch', fetch);

    await expect(createStaticOrderV2('test-token', params)).resolves.toEqual({
      order_no: 'test-order',
      payload: data,
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://backend.example.test/api/open/app/static/order/create-standard/v2',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('does not submit another POST when the first response is lost', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('connection closed'));
    vi.stubGlobal('fetch', fetch);

    await expect(createStaticOrderV2('test-token', params)).rejects.toThrow('connection closed');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
