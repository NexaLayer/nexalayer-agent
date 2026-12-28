import { describe, expect, it } from 'vitest';
import { customer, singaporeDay, summarizeChannels } from '../../scripts/customer-activity-daily';

const now = Date.parse('2026-12-14T16:00:00Z');
const agent = {
  agent_id: 17, uid: 999, username: 'private', pending: false, registered_today: false,
  trial_expires_at: new Date(now - 1000), active_sessions: 0, api: null,
};
const ledger = {
  day_cash_cny: '0', day_consumption_cny: '0', through_day_cash_cny: '0',
  through_day_consumption_cny: '10.50', current_cash_total_cny: '0.00',
};
const channel = {
  status: 'active', existed: true, entitlement: '1500', used_bytes: '700',
  before_bytes: '400', after_bytes: '500',
  today_bytes: '100', next_bytes: '550', next_today_bytes: '50',
  measured: true, next_measured: true,
};

describe('offline operator report', () => {
  it('uses a closed Singapore day and excludes the next midnight', () => {
    expect(singaporeDay('2026-12-14', now).map(t => t.toISOString())).toEqual([
      '2026-12-13T16:00:00.000Z', '2026-12-14T16:00:00.000Z',
    ]);
    for (const invalid of ['2026-12-15', '2026-02-29', '2026-12-1', 'not a date'])
      expect(() => singaporeDay(invalid, now)).toThrow();
    expect(() => singaporeDay('2026-12-14', now - 1)).toThrow();
  });

  it('nets paused overage before flooring and counts historical usage on disabled channels', () => {
    const result = summarizeChannels([channel,
      { ...channel, status: 'paused', entitlement: '200' },
      { ...channel, status: 'disabled' },
    ]);
    expect(result).toMatchObject({ remaining_bytes: '300', day_used_bytes: '300', active: 1, disabled: 1, paused: 1 });
    expect(summarizeChannels([{ ...channel, status: 'disabled' }]).remaining_bytes).toBe('0');
    expect(summarizeChannels([{ ...channel, entitlement: null }]).remaining_bytes).toBeNull();
  });

  it('does not present partial or reset counts as zero and never loses integer precision', () => {
    expect(summarizeChannels([channel, { ...channel, before_bytes: null }]))
      .toMatchObject({ day_used_bytes: null, missing_snapshots: 1 });
    expect(summarizeChannels([{ ...channel, before_bytes: '501' }]))
      .toMatchObject({ day_used_bytes: null, counter_resets: 1 });
    expect(summarizeChannels([{ ...channel, existed: false, before_bytes: null }]).day_used_bytes).toBe('0');
    expect(summarizeChannels([{ ...channel, after_bytes: '9007199254740993', today_bytes: '9007199254740593',
      next_bytes: '9007199254741043' }]).day_used_bytes)
      .toBe('9007199254740593');
  });

  it.each([
    ['906471101', '906471101', '0', '969835898', '52825156', '10539641', '10539641'],
    ['643506567', '660219753', '16713186', '671466387', '5049553', '6197081', '22910267'],
  ])('assigns late bytes to the correct day, conserving usage across midnight (%s)',
    (prev, day, today, next, tomorrow, tail, expected) => {
      const first = summarizeChannels([{ ...channel, before_bytes: prev, after_bytes: day, today_bytes: today,
        next_bytes: next, next_today_bytes: tomorrow }]);
      const second = summarizeChannels([{ ...channel, before_bytes: day, after_bytes: next, today_bytes: tomorrow,
        next_bytes: (BigInt(next) + 23281n).toString(), next_today_bytes: '23281' }]);
      expect(first).toMatchObject({ day_used_bytes: expected, previous_day_tail_bytes: '0', current_day_tail_bytes: tail });
      expect(second).toMatchObject({ day_used_bytes: tomorrow, previous_day_tail_bytes: tail, current_day_tail_bytes: '0' });
      expect(BigInt(first.day_used_bytes!) + BigInt(second.day_used_bytes!)).toBe(BigInt(next) - BigInt(prev));
      expect(first.remaining_bytes).toBe(second.remaining_bytes);
    });

  it('keeps missing, synthetic, reset or contradictory boundaries unknown across the entire account', () => {
    for (const change of [
      { next_bytes: null }, { next_today_bytes: null }, { today_bytes: null }, { measured: false },
      { next_measured: false }, { today_bytes: '101' }, { next_today_bytes: '51' }, { today_bytes: '-1' },
      { next_bytes: '499' }, { next_today_bytes: '-1' }, { next_today_bytes: '999' },
    ]) {
      const result = summarizeChannels([channel, { ...channel, ...change }]);
      expect(result).toMatchObject({ day_used_bytes: null, snapshot_delta_bytes: null, remaining_bytes: '1600' });
      expect(result.missing_snapshots + result.counter_resets + result.unverified_boundaries).toBe(1);
    }
    expect(summarizeChannels([{ ...channel, status: 'disabled', next_bytes: null }]))
      .toMatchObject({ day_used_bytes: null, remaining_bytes: '0' });
  });

  it('reports traffic without API calls, without exposing identity fields or mistaking consumption for real payment', () => {
    const row = customer(agent, ledger, [channel], new Set([17]), now);
    expect(row).toMatchObject({ agent_id: 17, api: { requests: 0 }, trial_paused: true,
      backend_sync: 'verified', dynamic_2: { day_used_bytes: '100' }, review_expired_unpaid: true });
    expect(row).not.toHaveProperty('uid');
    expect(row).not.toHaveProperty('username');
    expect(customer(agent, { ...ledger, current_cash_total_cny: '1' }, [channel], null, now)
      .review_expired_unpaid).toBe(false);
    expect(customer(agent, ledger, [{ ...channel, status: 'disabled' }], null, now)
      .review_expired_unpaid).toBe(false);
    expect(customer({ ...agent, trial_expires_at: null }, ledger, [channel], null, now)
      .review_expired_unpaid).toBe(false);
  });

  it('never guesses account state or cash status without a verified mapping', () => {
    expect(customer(agent, undefined, [], null, now)).toMatchObject({
      backend_sync: 'unverified', ledger: null, dynamic_2: null, trial_paused: null, review_expired_unpaid: null,
    });
    expect(customer({ ...agent, pending: true }, undefined, [], null, now).backend_sync).toBe('pending');
  });
});
