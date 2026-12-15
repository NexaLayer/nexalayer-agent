# NexaLayer Credits Top-up

The account owner completes a one-time hosted payment. An agent spends only within the owner's budget. The default and minimum are USD 10. The displayed dynamic rate is USD 0.23/GB and the live product API controls pricing.

## Configuration

1. In Pancake Dashboard → API & Development → API Keys, create a **Test** RSA key first. Download it once and store it securely. Use a separate production key. Set `WAFFO_MERCHANT_ID` (MER_), `WAFFO_PRIVATE_KEY` (PEM, multiline or escaped newlines), `WAFFO_MODE` (test or prod), `WAFFO_STORE_ID` (STO_) and `WAFFO_PRODUCT_ID` (PROD_, one-time dynamic USD SaaS product) on the server only. Do not paste keys in tickets or use VITE prefixes for secrets.
2. Use an isolated test copy of the billing database with synthetic users. The Agent API database remains separate. Apply `psql -v ON_ERROR_STOP=1 -v mode=test -f ops/pancake-ledger.sql` to the billing DB as a dedicated migration owner with the required user and transaction permissions. Use mode=prod only after approval, backup and schema review. Test and production must never share a billing database. The schema binds to one environment.
3. Set `WAFFO_LEDGER_URL` to the private billing database connection of a dedicated runtime login. Grant only CONNECT, USAGE on schema nl_pay and EXECUTE on its three functions. Keep the schema and functions owned by the restricted migration owner. Never give the runtime login table write permissions. Review the parent recharge policy before production.
4. In Settings → Webhooks add an HTTP endpoint in the matching environment. Production URL is `https://api.nexalayer.net/v1/billing/waffo/webhook`. Use an isolated HTTPS test host for Test. Subscribe to order.completed, checkout.expired, refund.succeeded and refund.failed. The SDK verifies X-Waffo-Signature over the original body with the environment public key. No shared secret is needed. Keep SDK public-key override variables unset on deployed services. Use a test landing build with the matching API and WAFFO_RETURN_ORIGIN before making an external test.
5. Leave NL_USDT_BACKUP_ENABLED and the landing build flag VITE_USDT_BACKUP_ENABLED false. The separate POST /v1/billing/recharge/usdt accepts an amount_usd only when approved and enabled. Before enabling, confirm compliance and update Terms. Historical status lookup stays available.

## Acceptance

Run npm run build, npm run test:unit, then bash tests/pancake/run.sh with PostgreSQL tools installed. The test mocks outbound checkout, signs raw notifications with an ephemeral key and exercises the real local SQL. It never charges a card.

POST /v1/billing/recharge with amount_usd and an Idempotency-Key. Give checkout_url only to the human payer. The return link carries the opaque reference. Closing checkout has no cancellation redirect. Read GET /v1/billing/recharge/{order_id}/status before retrying. A failed attempt stays pending until expiry. Neither the return nor checkout.completed grants credit.

Confirm a successful order and the exact net credit in the user account and merchant console. Check the USD subtotal, taxes, CNY conversion locked at creation and one cash_recharge row. Every non-admin parent gets a separate sub_recharge per the existing accounting model. Redeliver order.completed and confirm unchanged balances. Record order ID, amount, currency, fees and statement descriptor. At first actual payout compare the settlement statement with the bank deposit currency, fees and net received. Never record PANs, bank details or signing material.

## Reconciliation

Investigate rejected notifications, non-200 responses and overdue pending orders in the Dashboard. Unexpected payloads, missing amounts and mismatches do not auto-credit. Use the original delivery retry after reconciliation. Do not credit manually while a retry is outstanding. Refund events are deduplicated by type and ID. Review refund_review orders against the original payment and all parent entries, including tax, prior partial refunds and spent credits. Manual ledger reversal requires approval. Failed refunds leave balances unchanged. For a checkout outage, stop new orders while preserving webhook processing, pending orders and audit records.

[Authentication](https://docs.waffo.ai/api-reference/authentication) · [Checkout](https://docs.waffo.ai/api-reference/endpoints/orders/create-checkout-session) · [Webhook contract](https://docs.waffo.ai/api-reference/webhooks)
