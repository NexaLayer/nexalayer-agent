# NexaLayer Agent

[![NexaLayer/nexalayer-agent MCP server](https://glama.ai/mcp/servers/NexaLayer/nexalayer-agent/badges/score.svg)](https://glama.ai/mcp/servers/NexaLayer/nexalayer-agent)

NexaLayer MCP Server — a Model Context Protocol (MCP) server that lets AI agents create and manage proxy sessions with budget guardrails.

The MCP implementation is in [`mcp/`](./mcp/), with its source entry point at [`mcp/src/index.ts`](./mcp/src/index.ts). The published package builds that file to the runtime entry path `mcp/dist/index.js`.

Current public prices follow the live API (`GET https://api.nexalayer.net/v1/public/products`).
Reference figures (observed 2026-12-18): dynamic **$0.37/GB**;
exclusive static **$2.62–$7.03/month** (dedicated residential consumer ISP ASN, 100 Mbps baseline bandwidth, expandable on request);
shared static varies by stock on the live API. The live API is authoritative and inventory can change. Query
`GET /v1/public/products` or the authenticated product catalog for the current,
authoritative quote and availability before creating a paid session.

Billed spend is network proxy resource usage (dynamic traffic and static session
charges), not LLM tokens and not a fee for every MCP tool call. Budget tools cap
that proxy spend.

## MCP Server

### Install

Run the published stdio server with npm:

```bash
npx -y @nexalayer/mcp
```

Or build and run the existing Docker image from the repository root:

```bash
docker build -t nexalayer-mcp ./mcp
docker run -i --rm \
  -e NEXALAYER_API_KEY="$NEXALAYER_API_KEY" \
  nexalayer-mcp
```

The Docker image uses stdio and does not expose a port.

### Configure

Set `NEXALAYER_API_KEY` for API-backed tool calls. The server can start and expose `initialize` and `tools/list` without a key so MCP clients and directories can discover its capabilities. `NEXALAYER_BASE_URL` is an optional override.

Claude Desktop and Cursor both accept an `mcpServers` configuration like this:

```json
{
  "mcpServers": {
    "nexalayer": {
      "command": "npx",
      "args": ["-y", "@nexalayer/mcp"],
      "env": {
        "NEXALAYER_API_KEY": "agk_your_key"
      }
    }
  }
}
```

### Tools

| Tool | Description | Charges |
| --- | --- | --- |
| `nexalayer_list_products` | List the compact, paginated catalog of available proxy products and current prices. | No |
| `nexalayer_create_session` | Create a dynamic or static proxy session with an idempotency key. The create API does not honor `include_credentials` and omits proxy credentials. `PRICE_MISMATCH` (409): re-read prices, retry once. `BUDGET_EXCEEDED` and `INSUFFICIENT_BALANCE` (402): ask the owner, don't retry. | **Yes — deducts from the account balance** |
| `nexalayer_get_session` | Read one session. Credentials are omitted unless `include_credentials=true`; never log them. | No |
| `nexalayer_rotate_session` | Rotate a dynamic session when health or telemetry recommends it. Credentials are omitted unless `include_credentials=true`; never log them. | May affect paid usage |
| `nexalayer_terminate_session` | Terminate a session and release its network resource; early termination does not imply a refund. | No new charge |
| `nexalayer_session_health` | Read a session health score and rotation recommendation. | No |
| `nexalayer_session_usage` | Read traffic and request usage for a session. | No |
| `nexalayer_get_budget` | Read spend limits, current spend, pause state, and daily reset. | No |
| `nexalayer_set_budget` | Set API-key and daily spend limits, alerts, and pause behavior. | No direct charge |
| `nexalayer_usage_alerts` | Read actionable budget-threshold alerts. | No |
| `nexalayer_get_balance` | Read the account balance and trial-credit state. | No |
| `nexalayer_list_transactions` | List billing transactions for audit and reconciliation. | No |
| `nexalayer_check_status` | Check component status and incidents before retrying or filing a ticket. | No |
| `nexalayer_known_issues` | List known issues with runnable workaround steps, filtered by error code. | No |
| `nexalayer_report_issue` | File a support ticket; recent request ids and error codes are attached automatically. | No |
| `nexalayer_get_ticket` | Read a ticket's status, severity, events, and workaround. | No |

**Transport:** stdio.

See the [`mcp/` package README](./mcp/README.md) for packaging, Docker, pricing, and approval-policy details.

### Documentation & Browser Guides

- Homepage & Agent entry: https://www.nexalayer.net/ · https://www.nexalayer.net/agents/
- MCP server docs: https://docs.nexalayer.net/en/mcp
- Browser integration guides: [Playwright](https://docs.nexalayer.net/en/playwright) · [Puppeteer](https://docs.nexalayer.net/en/puppeteer) · [Browser Use](https://docs.nexalayer.net/en/browser-use) · [Stagehand](https://docs.nexalayer.net/en/stagehand) · [Rebrowser](https://docs.nexalayer.net/en/rebrowser) · [Camoufox](https://docs.nexalayer.net/en/camoufox)
- Proxy spend caps: https://docs.nexalayer.net/en/budgets · https://docs.nexalayer.net/en/browser-agent-spend-cap
- Runnable examples: https://github.com/NexaLayer/nexalayer-examples

## Backend API

The repository also contains the Agent Layer backend for NexaLayer, the Network Execution Layer for AI Agents.

This service exposes API-first capabilities for AI Agent, Playwright, Puppeteer,
Browser-use, crawler, and automation workflows:

- Agent account registration and API key authentication
- Dynamic and static proxy session lifecycle management
- Session telemetry, health scoring, and rotation recommendations
- Billing, balance, recharge, transaction, and usage-facing endpoints
- Natural-language agent routes for controlled proxy network operations

## Local Development

```bash
npm install
cp .env.example .env
npm run db:generate
npm run dev
```

## Useful Commands

```bash
npm run build
npm run lint
npm run test:unit
npm test
npm run test:phase0
npm run test:phase0:real
npm run test:phase0:static
npm run test:smoke
```

`npm run test:phase0` is the safe profile. It validates registration,
API key auth, product listing, balance, and transactions without creating a
paid proxy session.

`npm run test:phase0:real` sets `PHASE0_ALLOW_PAID=1` and creates one low-volume
dynamic session, polls until active, explicitly requests credentials with
`include_credentials=true`, checks `proxy.full_url`, reports telemetry,
reads health and billing, then terminates the session in a cleanup step. Use
`NEXALAYER_PRODUCT_NO`, `PHASE0_QUANTITY`, and `PHASE0_PRINT_PROXY_URL=1` when
you need a specific product or need to inspect the returned proxy URL.

`npm run test:phase0:static` creates one minimal static session, polls for
proxy info, reports telemetry, reads health and billing, then terminates the
session and releases the static resource. It is a paid smoke profile and should
only be used in controlled environments.

The broader `npm run test:smoke` suite may create real Agent accounts, proxy
sessions, orders, or billing records depending on environment configuration.
Review `docs/agentTest.md` and the target environment before running it.

Session detail and rotation responses hide `proxy.full_url` by default. Send
`include_credentials=true` only when the caller needs to connect, and never log
the returned credentials. `nexalayer_get_session` and `nexalayer_rotate_session`
pass that flag through. `POST /sessions` does not honor it, so
`nexalayer_create_session` omits proxy credentials; read the session after it
is active. Read measured traffic from
`GET /v1/sessions/{session_id}/usage`. Unknown product numbers return HTTP 404
with `PRODUCT_NOT_FOUND`. `PRICE_MISMATCH` is HTTP 409: re-read prices, retry
once. `BUDGET_EXCEEDED` and `INSUFFICIENT_BALANCE` are HTTP 402: do not retry
until the owner raises the cap or tops up, then retry with a new Idempotency-Key.

## Support (machine-readable)

Check `GET /v1/account/info` before creating your first session. Resending
a key leaves trial eligibility unchanged. If you need a trial review, submit
a ticket with `category: "usage_question"` and a short `summary`.

For Dynamic Proxy Pool 2, `provisioning_mode: "existing"` requires a usable
resource on the same account. HTTP 409 `EXISTING_RESOURCE_UNAVAILABLE`
means there is no session to poll and no charge. Stop and check the account
and product. Contact support if you expected access. Only place a new
purchase with the owner's approval and a new Idempotency-Key.

API errors use an additive envelope: `code`, `message`, and `details` are
unchanged, plus `retryable`, `retry_after`, `suggested_action`,
`side_effects`, `doc_url`, `known_issue_id`, `request_id`, and a `support`
contact. MCP tools return the same object in `structuredContent` with
`isError: true`.

- `GET /v1/public/status`: components, current state, and incident history (no key)
- `GET /v1/public/known-issues`: known issues with workaround steps (no key)
- `GET /v1/public/errors` and `/v1/public/errors/{code}`: error catalog (no key)
- `GET /v1/public/sla`: early-access response targets, not guarantees (no key)
- `POST /v1/support/tickets`, `GET /v1/support/tickets/{ticket_id}`: tickets scoped to the API key

Human contact: **support@nexalayer.net** (Telegram **@LEWISMIN**). If the
upstream is down during terminate, billing stops at the first terminate
attempt. See [docs/SUPPORT.md](./docs/SUPPORT.md) for triage, response
targets, alerts, and environment variables.

## Chinese Docs and Examples

- 中文文档首页: [docs/zh/README.md](./docs/zh/README.md)
- 中文 Quick Start: [docs/zh/quick-start.md](./docs/zh/quick-start.md)
- Playwright 中文 Demo: [docs/zh/playwright-demo.md](./docs/zh/playwright-demo.md)
- Python 中文示例说明: [examples/python-quickstart/README.zh.md](./examples/python-quickstart/README.zh.md)
- Playwright 中文示例代码: [examples/playwright-zh](./examples/playwright-zh)

NexaLayer is not a raw proxy IP service. The Chinese MVP documentation presents
it as a session-based network execution layer for Playwright, Puppeteer,
Browser-use, AI browser agents, crawlers, and automation workflows.




### Static purchase location and duration

Call `GET /v1/products/regions` with your API key. Use the selected product's
`country_code` and optional `city_code` from `static_locations` when posting
to `/v1/sessions` with `session_type: "static"` in purchase mode. To use the
catalog term, omit `duration`. If provided, it must match the selected
product's advertised `duration` and `duration_unit`. An accepted session
returns HTTP 202. Poll `GET /v1/sessions/:id` only while the status is
`creating`. On `error`, stop and check `health.last_error_type`. Check the
existing order before placing another after a timeout. A synchronous HTTP
402 returns no session to poll. A usage request requires a nonempty session ID.

### Customer activity for operators

`GET /v1/admin/customer-activity?from=2026-12-09T00:00:00%2B08:00&to=2026-12-10T00:00:00%2B08:00`
uses the existing `OPS_ADMIN_TOKEN` bearer authentication. The time range
includes `from` and excludes `to`. Pass `next_after` as `after` to page through
customers. Counts cover the requested range. The response caps operation and
session detail per customer and flags truncation. A 202 counts as accepted,
and provisioning success or failure is recorded separately. Session status is
the current state of sessions created or updated within the range.

Use `http_requests` and `http_failures` for client requests. The separate
`provisioning_events` and `provisioning_failures` counters distinguish
asynchronous outcomes from HTTP responses. The original totals still include
both. The report includes the signup trial decision when recorded, the
original grant, account readiness and the current expiry and pause flags.
On the first page, `read_clusters` lists three or more account IDs with
successful paired account and session-list reads from the same observed
address and client in a five-minute window. Shared networks and intermediaries
can produce matches. Use them for review only.

### Reconcile a completed Singapore day

From an operator environment with dev dependencies installed, inject separate
read-only TLS connection strings as `NEXA_REPORT_DATABASE_URL` and
`RESOURCE_REPORT_DATABASE_URL` for the agent and resource databases.
Keep them outside the API service and shell history. Optionally inject
`TRIAL_PAUSED_AGENT_IDS` to include current operator pauses.

```sh
npx tsx scripts/customer-activity-daily.ts YYYY-MM-DD
```

The JSON contains all accounts registered by the end of the day, including
those with traffic and no API requests. Join by `agent_id`. For each completed
Singapore day, infer the opening counter from the cumulative and same-day
bytes in one observation. Subtract that opening from the following day's
opening to estimate `day_used_bytes`. This assumes the daily counters reset at
Singapore midnight. The final daily poll may precede midnight.
`snapshot_delta_bytes` minus `previous_day_tail_bytes` plus `current_day_tail_bytes`
reconciles the estimate with the old poll-to-poll delta. Missing, decreasing,
backfilled or inconsistent readings yield null. Remaining bytes come from purchased entitlements less
usage at report time. Disabled resources contribute no usable balance.
Settled cash excludes initial credits. Consumption is gross and can include
promotional funds. An unverified account link leaves the ledger and quota
unknown. The expired-credit review flag never changes account access.

### Exit continuity and target health

Set `SESSION_EXIT_OBSERVATION_ENABLED=true` on the API service to sample
active sessions through the HTTPS ipify echo endpoint, approximately once
per minute. The echo service sees the proxy exit IP. Apply the Prisma
migration before starting the updated API. A failed probe preserves the
last observed IP and reports `exit_unobservable`.

GET session, health, and usage expose `exit_observation`, including the
latest IP, change count, and last change time. Detected changes appear as
`exit_ip_changed` in health's recent events. An explicit dynamic rotation
starts a new baseline and keeps the historical change count.

Create a fixed session with `continuity: "strict"` to require an observed
baseline before reading credentials. Credential reads return
`EXIT_IP_UNVERIFIED` (503) when observation is unavailable and
`EXIT_IP_CHANGED` (409) after a detected change. Health exposes
`continuity_error` for a detected change. Restart the workflow after
explicitly rotating a dynamic session or replacing a static session.
Sampling measures the exit used for the echo endpoint at check time.
Traffic sent directly with previously issued credentials stays outside
the API's control.

Health also returns `targets` and `target_window_hours`. Each target row
uses reported events for that hostname in the previous 24 hours as its
denominator, and rates are fractions from 0 to 1. To count a response
that fails application validation, submit a single `custom` or `success`
event with `metadata: {"validation_failed": true}`, the actual status
code, and `target_host`. For a CAPTCHA challenge, report `captcha`
instead. MCP health returns the same API fields.

Run `npm run build`, `npm run test:unit`, and `npm --prefix mcp run check`
locally. For an end-to-end check, use a test database and controlled proxy
sessions. Enable observation, verify a baseline, then change the proxy's
exit and check health and strict credential reads after the next probe.
Report success and validation failure for one test host and a CAPTCHA
for another, then compare the two health rows.

### Session and task usage

Read `GET /v1/sessions/{session_id}/usage?scope=session` while a session
is active, or call `nexalayer_session_usage` with `session_only: true`.
This reads local telemetry without calling the upstream usage service.
The existing `traffic` field can still show account-and-product totals
when querying a dynamic session with no scope. Read `attribution` for
session-specific figures.

Report individual requests through `POST /v1/sessions/{session_id}/report-event`
or the existing batch endpoint. Include `bytes_used`, an optional opaque
`task_id`, and optionally `reported_cost_usd` as a USD decimal string
with up to six decimal places when your caller has a measured cost.
Read one task within the session with the `task_id` query parameter or
the matching MCP argument. Report each request attempt once.

Attribution distinguishes client-reported usage and cost from confirmed
initial provisioning charges. The provisioning value is available for
new purchases after the debit is confirmed. It excludes renewals and
refunds. Neither upstream account usage nor session provisioning costs
are apportioned to tasks. Null cost means unavailable. Proxy traffic
that never reaches telemetry, including browser background traffic,
may still count against upstream volume.

The usage response reports a spike when the last five minutes contain
at least 64 MiB and at least five times the average five-minute volume
from the preceding 55 minutes. This warning uses reported bytes and
does not send notifications.

Validate locally with `npm run build`, `npm run test:unit` and
`npm --prefix mcp run check`. In a test database, report traffic under
different task IDs in two sessions and compare the task and session
totals. Report a burst over the threshold and confirm the warning.
