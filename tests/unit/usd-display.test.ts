import { it, expect } from 'vitest';
import {
  settlementRate,
  dollars,
  presentBackend,
  settlementCommand,
} from '../../src/modules/billing/usd';

it('uses the configured effective settlement rate, and rejects invalid rates', () => {
  const rate = settlementRate({ rate: 6.693, effective_rate: 6.673 });
  expect(dollars(66.73, rate)).toBe(10);
  expect(dollars(-66.73, rate)).toBe(-10);
  expect(() => settlementRate({ rate: 7, effective_rate: 0 })).toThrow();
});
it('converts native amounts once and leaves IDs, counts and prepaid USD unchanged', () => {
  expect(
    presentBackend(
      {
        currency: 'CNY',
        balance: '66.73',
        amount_usd: 10,
        total_sessions: 7,
        users: [{ id: 99, sellPrice: 6.673, total_recharge: 66.73 }],
        message: '余额 ¥66.73，费用 6.673 元。',
        username: '100元',
      },
      6.673,
    ),
  ).toEqual({
    currency: 'USD',
    balance: 10,
    amount_usd: 10,
    total_sessions: 7,
    users: [{ id: 99, sellPrice: 1, total_recharge: 10 }],
    message: '余额 $10.00，费用 $1.00。',
    username: '100元',
  });
});
it('preserves native commands and converts explicit dollar examples for the existing parser', () => {
  expect(settlementCommand('Assign 10 USD to user01', 6.673)).toBe(
    'Assign 66.73 CNY to user01',
  );
  expect(settlementCommand('设置产品 PRD001 价格为 10 美元', 6.673)).toBe(
    '设置产品 PRD001 价格为 66.73 CNY',
  );
  expect(settlementCommand('Assign 10 CNY to user01', 6.673)).toBe(
    'Assign 10 CNY to user01',
  );
  expect(settlementCommand('balance $10', 6.673)).toBe('balance $10');
});
