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
    expect(summarizeChannels([{ ...channel, after_bytes: '9007199254740993' }]).day_used_bytes)
      .toBe('9007199254740593');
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
