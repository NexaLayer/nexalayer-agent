#!/usr/bin/env node
import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const usage = `指定用户剩余赠金（USD）
  npm run trial:credit -- --agent ID --amount USD --reason '调整原因' [--apply]
  npm run trial:credit -- --agent ID --resume
默认只预览。--apply 需在终端再次输入账号和目标金额。--resume 仅恢复原操作。`;
class CliError extends Error {}
function requireThat(ok, message) {
  if (!ok) throw new CliError(message);
}

function parse(argv) {
  let options;
  try {
    const { values, tokens } = parseArgs({
      args: argv, tokens: true,
      options: {
        agent: { type: 'string' }, amount: { type: 'string' }, reason: { type: 'string' },
        apply: { type: 'boolean' }, resume: { type: 'boolean' }, help: { type: 'boolean' },
      },
    });
    if (tokens.length !== Object.keys(values).length) throw new Error();
    options = values;
  } catch {
    throw new CliError(usage);
  }
  if (options.help) return options;
  const { agent, amount, reason, apply, resume } = options;
  requireThat(/^[1-9]\d{0,9}$/.test(agent) && Number(agent) <= 2147483647, '请提供有效的账号 ID。');
  if (resume) {
    requireThat(!apply && amount === undefined && reason === undefined, usage);
    return { agent, resume };
  }
  requireThat(/^(0|[1-9]\d{0,3})(\.\d{1,2})?$/.test(amount), '目标金额为 0 至 9999.99 美元，最多两位小数。');
  const note = reason?.trim();
  requireThat(note && note.length >= 3 && note.length <= 160 && !/\p{Cc}/u.test(reason), '请提供 3 至 160 字的单行调整原因。');
  return { agent, apply, reason: note, amount: Number(amount).toFixed(2) };
}

async function ask(question) {
  requireThat(process.stdin.isTTY && process.stdout.isTTY, '写入需要交互终端。');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function verify(data, agent, amount, preview) {
  const amountField = value => typeof value === 'string' && /^\d{1,10}\.\d{2}$/.test(value);
  const cents = value => BigInt(value.replace('.', ''));
  const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  requireThat(data && data.agent_id === Number(agent) && data.target_usd === amount
    && typeof data.operation_id === 'string' && /^[\da-f]{32}$/i.test(data.operation_id)
    && [data.current_usd, data.target_usd, data.cash_usd].every(amountField)
    && Number(data.target_usd) <= 9999.99
    && typeof data.delta_usd === 'string' && /^-?\d{1,10}\.\d{2}$/.test(data.delta_usd)
    && cents(data.current_usd) + cents(data.delta_usd) === cents(data.target_usd)
    && (data.expires_at === null || validTime(data.expires_at))
    && (!preview || (validTime(data.preview_expires_at) && typeof data.confirmation_token === 'string'
      && data.confirmation_token.length >= 10 && data.confirmation_token.length <= 4096
      && (data.previous_expires_at === null || validTime(data.previous_expires_at)))),
  '服务端返回与请求不一致，已停止。');
}

function describe(data, log) {
  log(`账号 ${data.agent_id}，剩余赠金 ${data.current_usd} → ${data.target_usd} USD，变动 ${data.delta_usd} USD，现金 ${data.cash_usd} USD。`);
  log(`调整后到期时间 ${data.expires_at ? new Date(data.expires_at).toISOString() : '无'}`);
}

function privateDir(home) {
  const dir = join(home, '.nexalayer-trial-credit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  requireThat(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077), '恢复目录必须归本人所有且仅本人可访问。');
  return dir;
}

function loadPending(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    requireThat(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077)
      && st.size <= 65536, '恢复文件权限或格式不正确。');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function savePending(path, data) {
  // Exclusive creation prevents a second attempt from replacing a pending operation.
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// The executable fixes the API origin. The optional adapters are only used in unit tests.
export async function runTrialCredit(argv, {
  fetchImpl = fetch, prompt = ask, log = console.log, home = homedir(), env = process.env,
} = {}) {
  let recovery = '';
  try {
    const opts = parse(argv);
    if (opts.help) { log(usage); return 0; }
    const { agent, amount, reason, apply, resume } = opts;
    const token = env.OPS_ADMIN_TOKEN?.trim();
    requireThat(token?.length >= 32 && !/\s/.test(token), '请安全设置 OPS_ADMIN_TOKEN。');
    const url = `https://api.nexalayer.net/v1/admin/agents/${agent}/trial-credit/`;
    async function post(step, payload, key) {
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      if (key) headers['Idempotency-Key'] = key;
      const res = await fetchImpl(url + step, {
        method: 'POST', headers, body: JSON.stringify(payload),
        redirect: 'error', signal: AbortSignal.timeout(30000),
      });
      if (res.status === 409) {
        const reply = await res.json().catch(() => null);
        const details = reply?.error?.details;
        if (reply?.error?.code === 'IDEMPOTENCY_CONFLICT' &&
            Number.isSafeInteger(details?.order_id) && details.order_id > 0 &&
            ['USDT_REVIEW_REQUIRED', 'USDT_PENDING'].includes(details.reason)) {
          // Only clear recovery for a definitive rejection of this exact operation.
          if (step === 'confirm' && details.status === 'rejected' &&
              details.operation_id === key && loadPending(path).operation_id === key) {
            unlinkSync(path);
            recovery = '';
          }
          const action = details.reason === 'USDT_REVIEW_REQUIRED'
            ? '已过参考期限，须核对链上到账，确认未到账后再关单。'
            : '仍待支付，请先核实充值状态。';
          throw new CliError(`USDT 充值订单 ${details.order_id} ${action}处理后请重新预览。`);
        }
      }
      requireThat(res.ok, `未取得成功回执（HTTP ${res.status}）。`);
      const reply = await res.json();
      requireThat(reply?.success === true, '服务端未确认操作成功。');
      return reply.data;
    }

    const path = apply || resume ? join(privateDir(home), agent + '.json') : undefined;
    const retryHint = `请核对操作记录，只用 npm run trial:credit -- --agent ${agent} --resume 恢复原请求。`;
    if (resume) {
      requireThat(lstatSync(path, { throwIfNoEntry: false }), '未找到该账号的本地恢复文件。');
    } else if (apply) {
      requireThat(!lstatSync(path, { throwIfNoEntry: false }), '此账号已有待核实操作。' + retryHint);
    }
    const data = resume ? loadPending(path) : await post('preview', { amount_usd: amount, reason });
    verify(data, agent, resume ? data.target_usd : amount, true);
    log(resume ? '恢复原操作（以下是原预览）' : '预览');
    describe(data, log);
    log(`原到期时间 ${data.previous_expires_at ? new Date(data.previous_expires_at).toISOString() : '无'}`);
    log(`预览有效至 ${new Date(data.preview_expires_at).toISOString()}`);
    if (!apply && !resume) { log('仅预览，未提交。'); return 0; }

    const answer = `CONFIRM ${agent} ${data.target_usd}`;
    requireThat(await prompt(`请输入 ${answer} 以确认，其他输入取消 > `) === answer, '已取消，未提交。');
    if (!resume) {
      requireThat(Date.parse(data.preview_expires_at) > Date.now(), '预览已过期，请重新预览。');
      const { agent_id, current_usd, target_usd, delta_usd, cash_usd, previous_expires_at, expires_at,
        preview_expires_at, confirmation_token, operation_id } = data;
      savePending(path, { agent_id, current_usd, target_usd, delta_usd, cash_usd, previous_expires_at,
        expires_at, preview_expires_at, confirmation_token, operation_id });
    }
    recovery = retryHint;
    const result = await post('confirm', { confirmation_token: data.confirmation_token }, data.operation_id);
    verify(result, agent, data.target_usd, false);
    requireThat(result.operation_id === data.operation_id && typeof result.replayed === 'boolean'
      && result.current_usd === data.current_usd && result.cash_usd === data.cash_usd, '操作记录不匹配。');
    log(result.replayed ? '已确认原操作成功，未重复发放。' : '调整已生效。');
    describe(result, log);
    recovery = '已收到成功回执，请核对本地恢复文件，不要发起新操作。';
    if (loadPending(path).operation_id === data.operation_id) unlinkSync(path);
    return 0;
  } catch (error) {
    // Never print raw server bodies, exceptions, credentials or signed previews.
    log(error instanceof CliError ? error.message : '请求或本地文件处理失败。');
    if (recovery) log(recovery);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runTrialCredit(process.argv.slice(2));
}
