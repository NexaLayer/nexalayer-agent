// Run offline. Credentials stay outside the API process and the JSON report.
import { Client } from 'pg';
import { PUBLIC_DYNAMIC_2_PRODUCT_NO, toBackendDynamicProductNo } from '../src/gateway/dynamic-product';

const DAY = 86_400_000;
export function singaporeDay(date: string, now = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid date');
  const day = Date.parse(date + 'T00:00:00Z');
  const from = day - 8 * 3_600_000;
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date || from + DAY > now)
    throw new Error('Expected a completed Singapore day');
  return [new Date(from), new Date(from + DAY)];
}

async function read<T>(url: string, operation: (db: Client) => Promise<T>) {
  const u = new URL(url);
  if (!['postgres:', 'postgresql:'].includes(u.protocol) || !u.hostname || !u.username || !u.password || u.pathname.length <= 1)
    throw new Error('Invalid report configuration');
  // Require TLS even if the supplied URL has sslmode=disable. Explicit "require"
  // matches libpq encryption-only mode for self-signed database endpoints.
  const db = new Client({
    host: u.hostname, port: Number(u.port || 5432), database: decodeURIComponent(u.pathname.slice(1)),
    user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    ssl: { rejectUnauthorized: u.searchParams.get('sslmode') !== 'require' },
    options: '-c default_transaction_read_only=on -c timezone=UTC',
    statement_timeout: 15_000, connectionTimeoutMillis: 10_000, query_timeout: 20_000,
  });
  db.on('error', () => { /* Subsequent queries reject. Do not log raw connection errors. */ });
  try {
    await db.connect();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      return await operation(db);
    } finally {
      await db.query('ROLLBACK');
    }
  } finally {
    await db.end();
  }
}

type Agent = {
  agent_id: number; uid: number | null; username: string | null; pending: boolean;
  registered_today: boolean; trial_expires_at: Date | null; active_sessions: number;
  api: { requests: number; failed: number; accepted: number; events: number; failed_events: number } | null;
};

// Include all accounts registered by day-end, even if the only activity was traffic.
const agentsSql = `
  WITH logs AS (
    SELECT agent_id, json_build_object(
      'requests', count(*) FILTER (WHERE method <> 'EVENT'),
      'failed', count(*) FILTER (WHERE method <> 'EVENT' AND status_code >= 400),
      'accepted', count(*) FILTER (WHERE status_code = 202),
      'events', count(*) FILTER (WHERE method = 'EVENT'),
      'failed_events', count(*) FILTER (WHERE method = 'EVENT' AND status_code >= 400)
    ) AS api
    FROM agent_api_logs WHERE created_at >= $1 AND created_at < $2 GROUP BY agent_id
  )
  SELECT a.id AS agent_id, a.backend_user_id AS uid, a.backend_username AS username,
    a.created_at >= $1 AS registered_today, w.trial_expires_at,
    coalesce(a.metadata->>'backend_sync_pending' = 'true',false) AS pending,
    (SELECT count(*)::int FROM agent_sessions s WHERE s.agent_id=a.id AND s.status='active') AS active_sessions,
    logs.api
  FROM agent_apps a LEFT JOIN agent_wallets w ON w.agent_id=a.id LEFT JOIN logs ON logs.agent_id=a.id
  WHERE a.created_at < $2 ORDER BY a.id`;

// Never join on user ID alone or attach the same resource identity twice.
const linked = `
  WITH matched AS (
    SELECT x.agent_id, u.id AS uid, count(*) OVER (PARTITION BY u.id) AS copies
    FROM jsonb_to_recordset($1::jsonb) AS x(agent_id int, uid int, username text)
    JOIN users u ON u.id=x.uid AND u.username=x.username
    WHERE NOT u.is_admin AND NOT u.is_agent
  ), linked AS (SELECT agent_id, uid FROM matched WHERE copies=1)`;

type Ledger = {
  day_cash_cny: string; day_consumption_cny: string;
  through_day_cash_cny: string; through_day_consumption_cny: string; current_cash_total_cny: string;
};

// Resource timestamps are UTC without time zone. Consumption is gross and may
// include promotional funds. Only settled cash entries prove a real top-up.
const ledgerSql = linked + `
  SELECT l.agent_id,
    coalesce(sum(t.amount) FILTER (WHERE t.type='cash_recharge' AND t.created_at >= $2 AND t.created_at < $3),0) AS day_cash_cny,
    coalesce(sum(t.amount) FILTER (WHERE t.type IN ('consume','consumption') AND t.created_at >= $2 AND t.created_at < $3),0) AS day_consumption_cny,
    coalesce(sum(t.amount) FILTER (WHERE t.type='cash_recharge' AND t.created_at < $3),0) AS through_day_cash_cny,
    coalesce(sum(t.amount) FILTER (WHERE t.type IN ('consume','consumption') AND t.created_at < $3),0) AS through_day_consumption_cny,
    coalesce(sum(t.amount) FILTER (WHERE t.type='cash_recharge'),0) AS current_cash_total_cny
  FROM linked l LEFT JOIN transactions t ON t.user_id=l.uid
    AND t.status IN ('success','completed')
    AND (t.type IN ('consume','consumption') OR (t.type='cash_recharge' AND t.amount>0
      AND trim(t.order_no)<>'' AND trim(t.order_no) NOT ILIKE 'INIT%'))
  GROUP BY l.agent_id`;

type Channel = {
  status: string; used_bytes: string; entitlement: string | null;
  existed: boolean; before_bytes: string | null; after_bytes: string | null;
  today_bytes: string | null; next_bytes: string | null; next_today_bytes: string | null;
  measured: boolean | null; next_measured: boolean | null;
};

// Use purchased bytes, not mutable channel limits. Top-ups can share a channel.
const channelsSql = linked + `
  SELECT l.agent_id, a.status, a.used_bytes, a.created_at < $3 AS existed,
    prev.used_bytes AS before_bytes, cur.used_bytes AS after_bytes, cur.today_used_bytes AS today_bytes,
    nxt.used_bytes AS next_bytes, nxt.today_used_bytes AS next_today_bytes,
    (cur.created_at + interval '8 hours')::date = cur.record_date AS measured,
    (nxt.created_at + interval '8 hours')::date = nxt.record_date AS next_measured,
    (SELECT sum(CASE WHEN o.proxy_info->>'flowBytes' ~ '^[0-9]+$'
      THEN (o.proxy_info->>'flowBytes')::numeric ELSE o.traffic::numeric * 1000000000 END)
     FROM dynamic_orders o WHERE o.user_id=l.uid AND o.dynamic_account_id=a.id
       AND o.pool_type=$2 AND o.status IN ('active','completed','paid','success')) AS entitlement
  FROM linked l JOIN dynamic_provider_accounts a ON a.user_id=l.uid AND a.product_no=$2
  LEFT JOIN dynamic_provider_flow_snapshots prev ON prev.account_id=a.id AND prev.user_id=l.uid AND prev.record_date=$4::date - 1
  LEFT JOIN dynamic_provider_flow_snapshots cur ON cur.account_id=a.id AND cur.user_id=l.uid AND cur.record_date=$4::date
  LEFT JOIN dynamic_provider_flow_snapshots nxt ON nxt.account_id=a.id AND nxt.user_id=l.uid AND nxt.record_date=$4::date + 1`;

// Each daily row is overwritten during the day, not sampled exactly at midnight.
// The cumulative and today counters in one observation share a timestamp.
// Subtract them to infer the opening counter, then compare consecutive openings.
function dayUsage(c: Channel) {
  if (c.before_bytes == null || c.after_bytes == null || c.today_bytes == null ||
      c.next_bytes == null || c.next_today_bytes == null) return 'missing';
  // A zero opening baseline or a previous-day row seeded later isn't a reading for that date.
  if (!c.measured || !c.next_measured) return 'unverified';
  const previous = BigInt(c.before_bytes), current = BigInt(c.after_bytes), next = BigInt(c.next_bytes);
  if (previous < 0n || current < previous || next < current) return 'reset';
  const today = BigInt(c.today_bytes), tomorrow = BigInt(c.next_today_bytes);
  const opening = current - today, closing = next - tomorrow;
  if (today < 0n || tomorrow < 0n || opening < previous || closing < current) return 'unverified';
  return {
    bytes: closing - opening, snapshotDelta: current - previous,
    previousTail: opening - previous, currentTail: closing - current,
  };
}

export function summarizeChannels(channels: Channel[]) {
  let day = 0n, remaining = 0n, missing = 0, resets = 0, active = 0, paused = 0, disabled = 0;
  let unknownQuota = false, unverified = 0;
  let snapshotDelta = 0n, previousTail = 0n, currentTail = 0n;
  for (const c of channels) {
    if (c.existed) {
      const usage = dayUsage(c);
      if (usage === 'missing') missing++;
      else if (usage === 'reset') resets++;
      else if (usage === 'unverified') unverified++;
      else {
        day += usage.bytes;
        snapshotDelta += usage.snapshotDelta;
        previousTail += usage.previousTail;
        currentTail += usage.currentTail;
      }
    }
    if (c.status === 'disabled') { disabled++; continue; }
    if (c.status === 'active') active++;
    else if (c.status === 'paused') paused++;
    else { unknownQuota = true; continue; }
    if (c.entitlement == null) { unknownQuota = true; continue; }
    // Apply the zero floor after summing net quotas across active and paused channels.
    const bytes = BigInt(c.entitlement);
    remaining += (bytes > 0n ? bytes : 0n) - BigInt(c.used_bytes);
  }
  const complete = !missing && !resets && !unverified;
  return {
    day_used_bytes: complete ? day.toString() : null,
    snapshot_delta_bytes: complete ? snapshotDelta.toString() : null,
    previous_day_tail_bytes: complete ? previousTail.toString() : null,
    current_day_tail_bytes: complete ? currentTail.toString() : null,
    unverified_boundaries: unverified,
    missing_snapshots: missing, counter_resets: resets, active, paused, disabled,
    remaining_bytes: unknownQuota ? null : (active && remaining > 0n ? remaining : 0n).toString(),
  };
}

export function customer(agent: Agent, ledger: Ledger | undefined, channels: Channel[], paused: Set<number> | null, now: number) {
  const usage = ledger ? summarizeChannels(channels) : null;
  const expired = agent.trial_expires_at != null && agent.trial_expires_at.getTime() <= now;
  return {
    agent_id: agent.agent_id, registered_today: agent.registered_today,
    api: agent.api ?? { requests: 0, failed: 0, accepted: 0, events: 0, failed_events: 0 },
    active_sessions: agent.active_sessions, trial_expires_at: agent.trial_expires_at,
    trial_paused: paused?.has(agent.agent_id) ?? null,
    backend_sync: agent.pending ? 'pending' : ledger ? 'verified' : 'unverified',
    ledger: ledger ?? null, dynamic_2: usage,
    review_expired_unpaid: ledger && usage
      ? expired && Number(ledger.current_cash_total_cny) === 0 && (usage.active > 0 || agent.active_sessions > 0)
      : null,
  };
}

async function main(date: string) {
  const range = singaporeDay(date);
  const agents = await read(process.env.NEXA_REPORT_DATABASE_URL!, async db =>
    (await db.query<Agent>(agentsSql, range)).rows);
  const ids = JSON.stringify(agents.filter(a => a.uid && a.username).map(({ agent_id, uid, username }) => ({ agent_id, uid, username })));
  const product = toBackendDynamicProductNo(PUBLIC_DYNAMIC_2_PRODUCT_NO);
  const { ledgers, channels } = await read(process.env.RESOURCE_REPORT_DATABASE_URL!, async db => {
    const ledgers = new Map<number, Ledger>();
    const channels = new Map<number, Channel[]>();
    const utc = range.map(d => d.toISOString().slice(0, 23));
    for (const { agent_id, ...row } of (await db.query<Ledger & {agent_id: number}>(ledgerSql, [ids, ...utc])).rows)
      ledgers.set(agent_id, row);
    for (const row of (await db.query<Channel & {agent_id: number}>(channelsSql, [ids, product, utc[1], date])).rows) {
      if (!channels.has(row.agent_id)) channels.set(row.agent_id, []);
      channels.get(row.agent_id)!.push(row);
    }
    return { ledgers, channels };
  });
  const idsPaused = process.env.TRIAL_PAUSED_AGENT_IDS;
  const paused = idsPaused === undefined ? null : new Set(idsPaused.split(',').map(Number));
  const now = Date.now();
  const customers = agents.map(a => customer(a, ledgers.get(a.agent_id), channels.get(a.agent_id) ?? [], paused, now));
  console.log(JSON.stringify({date, time_zone: 'Asia/Singapore', generated_at: new Date(now), customers}));
}

if (require.main === module) main(process.argv[2]).catch(() => {
  console.error('Daily report failed. Check completed YYYY-MM-DD, read-only database access, TLS and schema.');
  process.exitCode = 1;
});
