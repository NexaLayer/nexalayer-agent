import { it, expect } from 'vitest';
import { blockedDomain, confirmedPayment, grantBlock, trialCreditExpired, trialLimitReason } from '../../src/modules/account/trial-policy';
import { mapBackendError } from '../../src/gateway/error-mapper';
import { activityReason } from '../../src/modules/support/activity-reason';

it('handles the exact expiry boundary and preserves the public reason', () => {
  expect(trialCreditExpired(new Date(10), new Date(9))).toBe(false);
  expect(trialCreditExpired(new Date(10), new Date(10))).toBe(true);
  expect(trialCreditExpired(null)).toBe(false);
  expect(activityReason('TRIAL_NOT_ELIGIBLE', undefined, 'Trial credit has expired.')).toBe('Trial credit has expired.');
});

it('does not tell the customer to pay for an upstream funding error', () => {
  expect(mapBackendError(422, '用户余额不足').code).toBe('INSUFFICIENT_BALANCE');
  const err = mapBackendError(422, '一级代理商余额不足，需要 100元');
  expect(err.code).toBe('BACKEND_ERROR');
  expect(err.message).not.toContain('代理商');
});

it('matches domain boundaries', () => {
  const blocked = new Set(['euploading.com']);
  expect(blockedDomain('sub.Euploading.com.', blocked)).toBe(true);
  expect(blockedDomain('noteuploading.com', blocked)).toBe(false);
});
it('excludes INIT, pending and unrelated credits', () => {
  const row = {user_id: 1, type:'cash_recharge',status:'completed',amount:10,order_no:'USDT123'};
  expect(confirmedPayment([row],1)).toBe(true);
  for (const change of [{user_id:2},{status:'pending'},{amount:0},{order_no:'INIT1'},{type:'recharge'}])
    expect(confirmedPayment([{...row,...change}],1)).toBe(false);
});
it('applies rolling limits and cross-IP domain clustering', () => {
  const now = Date.now();
  const rows = Array.from({length:3}, () => ({claimedAt:new Date(now),claimedAmountUsd:1,normalizedEmail:'a@example.org'}));
  expect(grantBlock(rows,now,'example.org',1,20,50)).toBe('trial_domain_cluster');
  expect(grantBlock(rows,now,'gmail.com',1,4,50)).toBeUndefined();
  expect(grantBlock(rows,now,'gmail.com',1,3,50)).toBe('trial_budget_exhausted');
  expect(grantBlock(rows,now+3600001,'gmail.com',1,3,3)).toBe('trial_budget_exhausted');
  expect(grantBlock(rows,now+3600001,'gmail.com',1,3,4)).toBeUndefined();
});
it('enforces active, rolling, cooldown and product limits', () => {
  const ok = {dynamic:true,quantity:0.2,amount:0.05,active:0,daily:2,elapsedMs:60000,maxActive:1,maxDaily:3,cooldown:60};
  expect(trialLimitReason(ok)).toBeUndefined();
  for (const diff of [{dynamic:false},{quantity:1},{amount:2},{active:1},{daily:3},{elapsedMs:59999}])
    expect(trialLimitReason({...ok,...diff})).toBeTruthy();
});

import { trialSignals } from '../../src/modules/account/trial-signals';
it('alerts on clusters without exporting raw identifiers or alerting on an SDK alone', () => {
  const now = Date.now();
  const createdAt = new Date(now - 900000);
  const accounts = [1,2,3].map(id => ({id, createdAt, metadata:{}, trialBalance:1,
    apiLogs:[{createdAt,ipAddress:'private-ip',userAgent:'private-ua'}],sessions:[]}));
  expect(trialSignals(accounts, now)).toBeUndefined();
  const result = trialSignals(accounts.map(a => ({...a,
    sessions:[{createdAt,estimatedChargeUsd:0.91}]})), now);
  expect(result?.rapid_spend_1h).toBe(3);
  expect(JSON.stringify(result)).not.toContain('private');
  expect(trialSignals(accounts.map(a => ({...a,metadata:{trial_decision:'disposable'}})), now)?.disposable_1h).toBe(3);
});
