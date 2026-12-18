# NexaLayer MCP Server

This directory contains the MCP server package and implementation. For the repository overview, installation options, complete 16-tool catalog, and backend relationship, see the [root README](../README.md).

Connect an MCP client to NexaLayer products, sessions, health, usage, and spend controls.

```json
{
  "mcpServers": {
    "nexalayer": {
      "command": "npx",
      "args": ["-y", "@nexalayer/mcp"],
      "env": { "NEXALAYER_API_KEY": "agk_your_key" }
    }
  }
}
```

The server writes protocol messages only to stdout. API errors go through MCP tool results. Tool annotations mark reads, paid writes, policy changes, and destructive cleanup so compatible clients can apply approval policies.

## Tools

- Read: products and exact prices, session detail, health, usage, budget, alerts, balance, and transactions.
- Paid write: create or rotate a Session. Use a unique `idempotency_key` and owner approval.
- Policy write: change API-Key and daily budget limits. Require owner approval.
- Cleanup: terminate a Session when the task ends. Early termination does not imply a refund. If the upstream is down, billing stops at the first terminate attempt and NexaLayer retries the release in the background.
- Support (no charge): `nexalayer_check_status`, `nexalayer_known_issues`, `nexalayer_report_issue`, and `nexalayer_get_ticket`.

`nexalayer_list_products` returns a compact, cursor-paginated catalog. It defaults to 20 currently available products, supports `type`, `country`, `in_stock`, `limit`, and `cursor`, and excludes internal pricing and supplier fields.

`nexalayer_create_session` incurs charges against the account balance for network proxy resource usage, not LLM tokens and not a fee for every MCP tool call. Read the current quote and budget, then obtain owner approval before calling it. `quantity` accepts fractional GB for dynamic sessions (for example `0.2`); static sessions still require an integer. `POST /sessions` does not honor `include_credentials` and omits proxy credentials. `PRICE_MISMATCH` (409): re-read prices, retry once. `BUDGET_EXCEEDED` and `INSUFFICIENT_BALANCE` (402): do not retry until the owner raises the cap or tops up, then retry with a new Idempotency-Key.

`nexalayer_get_session` and `nexalayer_rotate_session` accept optional `include_credentials` (default `false`) and pass it to the API. Credentials are omitted unless `include_credentials=true`; never log them.

Always read `nexalayer_list_products` before purchase because it returns the current live quote and availability. Current public prices follow the live API (`GET https://api.nexalayer.net/v1/public/products`). Reference figures (observed 2026-12-18): dynamic $0.37/GB; exclusive static **$2.62–$7.03/month** (dedicated residential consumer ISP ASN, 100 Mbps baseline bandwidth, expandable on request); shared static varies by stock on the live API. The live API is authoritative and inventory can change.

```text
nexalayer_list_products → nexalayer_get_budget → owner approval
→ nexalayer_create_session → nexalayer_get_session → health/usage → nexalayer_terminate_session
```

Common API error codes include `AUTH_INVALID_KEY`, `INSUFFICIENT_BALANCE`, `BUDGET_EXCEEDED`, `PRICE_MISMATCH`, `IDEMPOTENCY_CONFLICT`, and `RATE_LIMIT_EXCEEDED`.

`PRICE_MISMATCH` is HTTP 409: re-read prices, retry once. `BUDGET_EXCEEDED` and `INSUFFICIENT_BALANCE` are HTTP 402: do not retry until the owner raises the cap or tops up, then retry with a new Idempotency-Key.

## Errors and support

Failed API calls return an MCP tool error (`isError: true`) with a one-line summary and the full NexaLayer error object in `structuredContent.error`: `code`, `retryable`, `retry_after`, `suggested_action`, `side_effects`, `doc_url`, `known_issue_id`, and `request_id`. Branch on those fields, not on the message text.

When an error is not self-explanatory:

```text
follow error.suggested_action → nexalayer_check_status → nexalayer_known_issues(error_code)
→ nexalayer_report_issue → poll nexalayer_get_ticket after next_check_after_seconds
```

A minimal `nexalayer_report_issue` call needs only `category` and `summary`.

```json
{"category":"bug","summary":"Session status did not update"}
```

Keep `summary` to 1–200 characters after trimming. Add longer observations in `actual` and intended behavior in `expected`, up to 1000 characters each. The MCP tool sends those as `reproduction.actual` and `reproduction.expected` to `POST /v1/support/tickets`. Omit unknown fields. If a submitted request returns HTTP 400, read `error.details.issues`, correct the indicated fields and use a fresh idempotency key for the changed request.

The server keeps the last 20 request ids and error codes it saw and attaches them to `nexalayer_report_issue` automatically, along with the MCP client name and package version. Never put API keys, proxy passwords, or `full_url` in a ticket. Response targets are early-access targets, not guarantees: S1 4h, S2 24h, S3 3 business days, S4 best effort. Human contact: support@nexalayer.net (Telegram @LEWISMIN).

## Docker

Build the stdio MCP server from the repository root:

```bash
docker build -t nexalayer-mcp ./mcp
```

The container can start and expose its tool catalog without credentials, which allows MCP directories and clients to inspect it safely:

```bash
docker run -i --rm nexalayer-mcp
```

Pass the API Key only at runtime when calling NexaLayer tools:

```bash
docker run -i --rm \
  -e NEXALAYER_API_KEY="$NEXALAYER_API_KEY" \
  nexalayer-mcp
```

`NEXALAYER_BASE_URL` remains optional. The image uses stdio and does not expose a network port or contain credentials.

Request an API key at https://www.nexalayer.net/agents/?source=mcp-readme. Eligible new accounts may receive up to $1 in trial credit, subject to availability.

## Documentation & Runnable Examples

- Agent overview: https://www.nexalayer.net/agents/
- MCP server guide: https://docs.nexalayer.net/en/mcp
- Browser integration guides: [Playwright](https://docs.nexalayer.net/en/playwright) · [Puppeteer](https://docs.nexalayer.net/en/puppeteer) · [Browser Use](https://docs.nexalayer.net/en/browser-use) · [Stagehand](https://docs.nexalayer.net/en/stagehand) · [Rebrowser](https://docs.nexalayer.net/en/rebrowser) · [Camoufox](https://docs.nexalayer.net/en/camoufox)
- Proxy spend caps: https://docs.nexalayer.net/en/budgets
- Runnable examples: https://github.com/NexaLayer/nexalayer-examples



