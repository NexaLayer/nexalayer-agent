import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runTrialCredit } from '../../scripts/trial-credit.mjs';

const base = 'https://api.nexalayer.net/v1/admin/agents/42/trial-credit/';
const args = ['--agent', '42', '--amount', '1.2', '--reason', '工单复核'];
const apply = [...args, '--apply'];
const resume = ['--agent', '42', '--resume'];
const token = 'mock-ops-admin-token-only-for-tests'.repeat(2);
const op = 'a0'.repeat(16);
const signed = 'do-not-print-this-preview';
const fields = {
  agent_id: 42, current_usd: '0.50', target_usd: '1.20', delta_usd: '0.70', cash_usd: '10.00',
  expires_at: '2070-01-08T00:00:00.000Z', operation_id: op,
};
const preview = {
  ...fields, previous_expires_at: null, preview_expires_at: '2070-01-01T00:05:00Z',
  confirmation_token: signed,
};
const reply = (data: unknown) => Response.json({ success: true, data });
const confirm = (replayed = false) => reply({ ...fields, replayed });

let home: string;
let file: string;
let logs: string[];
let fetchImpl: ReturnType<typeof vi.fn>;
let prompt: ReturnType<typeof vi.fn>;

const run = (argv: string[], secret = token) => runTrialCredit(argv, {
  home, env: { OPS_ADMIN_TOKEN: secret, BASE_URL: 'https://ignored.invalid' },
  fetchImpl, prompt, log: (line: string) => logs.push(line),
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'trial-credit-test-'));
  file = join(home, '.nexalayer-trial-credit', '42.json');
  logs = [];
  fetchImpl = vi.fn();
  prompt = vi.fn().mockResolvedValue('CONFIRM 42 1.20');
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  expect(logs.join(' ')).not.toContain(token);
  expect(logs.join(' ')).not.toContain(signed);
});

describe('trial:credit', () => {
  it('defaults to one read-only preview at the fixed production origin', async () => {
    fetchImpl.mockResolvedValueOnce(reply(preview));
    expect(await run(args)).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(base + 'preview');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe('Bearer ' + token);
    expect(JSON.parse(init.body)).toEqual({ amount_usd: '1.20', reason: '工单复核' });
    expect(logs.join(' ')).toContain('0.50 → 1.20 USD');
    expect(prompt).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  });

  it.each(['-1', '01', '1.200', 'NaN', '1e2', '10000', '1.2.3', '+2'])('rejects %s', async amount => {
    expect(await run(['--agent', '42', '--amount', amount, '--reason', '工单复核'])).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects bad inputs and missing authorization before any HTTP call', async () => {
    for (const bad of [
      [...args, '--agent', '99'], [...args, '--url', 'https://wrong.invalid'],
      ['--agent', '0', ...args.slice(2)], ['--agent', '4/2', ...args.slice(2)],
      [...args.slice(0, -1), '短'], [...args.slice(0, -1), 'a'.repeat(161)],
      [...resume, '--apply'], [...resume, '--amount', '1'], [...args, '--token', token],
    ]) expect(await run(bad)).toBe(1);
    expect(await run(args, '')).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('supports clearing and the upper limit', async () => {
    for (const [amount, target, delta] of [['0', '0.00', '-0.50'], ['9999.99', '9999.99', '9999.49']]) {
      const current = { ...preview, target_usd: target, delta_usd: delta, expires_at: amount === '0' ? null : fields.expires_at };
      fetchImpl.mockResolvedValueOnce(reply(current)).mockResolvedValueOnce(reply({ ...current, replayed: false }));
      prompt.mockResolvedValueOnce('CONFIRM 42 ' + target);
      expect(await run(['--agent', '42', '--amount', amount, '--reason', '额度调整', '--apply'])).toBe(0);
      expect(existsSync(file)).toBe(false);
    }
  });

  it('requires retyping the exact agent and amount', async () => {
    for (const text of ['yes', 'CONFIRM 24 1.20', 'CONFIRM 42 1.21']) {
      fetchImpl.mockResolvedValueOnce(reply(preview));
      prompt.mockResolvedValueOnce(text);
      expect(await run(apply)).toBe(1);
      expect(existsSync(file)).toBe(false);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not submit a stale or mismatched preview', async () => {
    for (const diff of [{ preview_expires_at: '2000-01-01T00:00:00Z' }, { agent_id: 43 }, { target_usd: '9.99' }, { operation_id: 'bad' }]) {
      fetchImpl.mockResolvedValueOnce(reply({ ...preview, ...diff }));
      expect(await run(apply)).toBe(1);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('saves a private receipt before sending and resumes the same request after uncertainty', async () => {
    let savedAtDispatch = '';
    fetchImpl.mockResolvedValueOnce(reply(preview)).mockImplementationOnce(async () => {
      savedAtDispatch = readFileSync(file, 'utf8');
      throw new Error(signed + token);
    });
    expect(await run(apply)).toBe(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(savedAtDispatch).operation_id).toBe(op);
    expect(savedAtDispatch).not.toContain(token);
    expect(logs.join(' ')).toContain('--resume');
    expect(existsSync(file)).toBe(true);
    expect(await run(apply)).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    fetchImpl.mockResolvedValueOnce(confirm(true));
    expect(await run(resume)).toBe(0);
    for (const [url, init] of fetchImpl.mock.calls.slice(1)) {
      expect(url).toBe(base + 'confirm');
      expect(init.headers['Idempotency-Key']).toBe(op);
      expect(init.headers.Authorization).toBe('Bearer ' + token);
      expect(JSON.parse(init.body)).toEqual({ confirmation_token: signed });
    }
    expect(logs.join(' ')).toContain('未重复发放');
    expect(existsSync(file)).toBe(false);
    expect(await run(resume)).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('keeps the receipt on ambiguous responses, refuses unsafe or wrong-account state', async () => {
    fetchImpl.mockResolvedValueOnce(reply(preview)).mockResolvedValueOnce(reply({ ...fields, replayed: false, operation_id: 'b'.repeat(32) }));
    expect(await run(apply)).toBe(1);
    expect(existsSync(file)).toBe(true);
    chmodSync(file, 0o644);
    expect(await run(resume)).toBe(1);
    chmodSync(file, 0o600);
    writeFileSync(file, JSON.stringify({ ...preview, agent_id: 99 }));
    expect(await run(resume)).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects a corrupt delta and keeps state if the reported cash balance differs', async () => {
    fetchImpl.mockResolvedValueOnce(reply({ ...preview, delta_usd: '0.90' }));
    expect(await run(apply)).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockResolvedValueOnce(reply(preview)).mockResolvedValueOnce(reply({ ...fields, replayed: false, cash_usd: '9.00' }));
    expect(await run(apply)).toBe(1);
    expect(existsSync(file)).toBe(true);
  });

  it('never echoes error responses or raw transport failures', async () => {
    fetchImpl.mockResolvedValueOnce(new Response(signed + token, { status: 403 }));
    expect(await run(args)).toBe(1);
    expect(logs.join(' ')).toContain('403');
    fetchImpl.mockRejectedValueOnce(new Error(signed + token));
    expect(await run(args)).toBe(1);
  });
});

it.each(['preview','confirm','mismatch'])('handles a USDT blocker during %s',async stage => {
  if (stage !== 'preview') fetchImpl.mockResolvedValueOnce(reply(preview));
  fetchImpl.mockResolvedValueOnce(Response.json({error:{code:'IDEMPOTENCY_CONFLICT',message:signed,
    details:{reason:'USDT_REVIEW_REQUIRED',order_id:1189,status:'rejected',operation_id:stage==='mismatch'?'other':op}}},
    {status:409}));
  expect(await run(apply)).toBe(1);
  expect(logs.join(' ')).toContain('1189');
  expect(existsSync(file)).toBe(stage==='mismatch');
  if (stage==='preview') expect(prompt).not.toHaveBeenCalled();
});
