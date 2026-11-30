import { describe, expect, it } from 'vitest';
import {
  acceptedProductNos,
  matchesPublicOrUpstream,
  toPublicProductNo,
} from '../../src/modules/product/public-product-no';

describe('public product_no aliases', () => {
  it('keeps already-published ZT_ numbers unchanged', () => {
    expect(toPublicProductNo('ZT_JP_Asagaya-minami_1')).toBe(
      'ZT_JP_Asagaya-minami_1'
    );
    expect(toPublicProductNo('ZT_US_Englewood_5')).toBe('ZT_US_Englewood_5');
    expect(toPublicProductNo('ZT_DE_Frankfurt am Main_1')).toBe(
      'ZT_DE_Frankfurt am Main_1'
    );
    expect(toPublicProductNo('ZT_US_New York City_1')).toBe(
      'ZT_US_New York City_1'
    );
  });

  it('aliases a newly seen ZT_ number to NL_', () => {
    expect(toPublicProductNo('ZT_JP_Shibuya_1')).toBe('NL_JP_Shibuya_1');
  });

  it('leaves non-ZT numbers unchanged', () => {
    expect(toPublicProductNo('dynamic_2')).toBe('dynamic_2');
    expect(toPublicProductNo('ids_us_1')).toBe('ids_us_1');
  });

  it('accepts both the public alias and the upstream id when ordering', () => {
    expect(acceptedProductNos('ZT_JP_Shibuya_1')).toEqual([
      'ZT_JP_Shibuya_1',
      'NL_JP_Shibuya_1',
    ]);
    expect(matchesPublicOrUpstream('NL_JP_Shibuya_1', 'ZT_JP_Shibuya_1')).toBe(
      true
    );
    expect(matchesPublicOrUpstream('ZT_JP_Shibuya_1', 'ZT_JP_Shibuya_1')).toBe(
      true
    );
    expect(matchesPublicOrUpstream('NL_JP_Shibuya_2', 'ZT_JP_Shibuya_1')).toBe(
      false
    );
  });
});
