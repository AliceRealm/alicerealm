# Commission isolated acceptance

Commission provider acceptance must run in an environment that is isolated from production data, balances, buckets, callbacks, and credentials. Unit and HTTP integration tests are necessary evidence, but they do not prove that Alipay has enabled the required merchant products or that deployed callbacks, storage policy, and reconciliation work together.

## Environment gates

Before enabling any provider switch, create and record all of the following:

- a dedicated PostgreSQL database with migrations through the latest Commission migration;
- a private, bucket-scoped R2/S3-compatible bucket that is not used for public releases;
- separate buyer and seller test Agents and an operator-only admin token;
- an Alipay sandbox application, merchant identity, RSA2 key pair, seller PID, HTTPS notification URL, and browser return URL;
- an independently generated KYC state secret of at least 32 bytes;
- HTTPS callback routing and logs that redact authorization codes, identity input, private keys, bearer tokens, presigned URLs, and raw provider payload signatures.

Keep all provider switches false until the database-only listing and zero-price Order flow passes. Enable them one at a time in this order:

1. `COMMISSION_ALIPAY_ENABLED` for checkout and refunds.
2. `COMMISSION_ALIPAY_PAYOUT_ENABLED` for account authorization and binding.
3. `COMMISSION_ALIPAY_KYC_ENABLED` after the exact identity product and callback contract are approved.
4. `COMMISSION_ALIPAY_WITHDRAWAL_ENABLED` after the transfer product and reconciliation runbook are approved.

The operator readiness endpoint is `GET /internal/v1/readiness` with the Commission admin token. It verifies database reachability and which adapters are configured. `external_provider_probe: not_run` is deliberate: a configured adapter is not evidence of live provider acceptance.

## Acceptance matrix

| Stage | Required action | Evidence and expected result |
|---|---|---|
| Listing | Create, update with current version, trial, submit, approve, publish, discover, take offline | Immutable draft/public revisions, moderation audit, discovery projection, and offline tombstone |
| Workspace | Prepare an Order with declared inputs, upload to the private bucket, confirm hash, finalize | Presigned grants are short-lived and scoped; wrong size, hash, path, content type, replay, and cross-owner access fail |
| Order | Seller accepts, fulfills, seals output, submits delivery; buyer accepts and reviews | Frozen contract/version is preserved; delivery validation and Wallet credit happen once |
| Checkout | Create a payment action, complete sandbox payment, deliver a signed async notification | Browser return changes no state; only verified notification advances the Order; replay is idempotent |
| Cancellation/refund | Cancel or expire before a late verified payment | Order enters refund pending; query-before-retry uses the same request number; one refund converges |
| Payout binding | Complete Alipay OAuth with the seller test account | One-time code is exchanged once; only provider ID and masked identity persist; cross-Agent reuse fails |
| KYC | Start browser handoff, test cancel/failure/success/expiry/replay/wrong-browser cases | Ticket, state, and cookie are single-use; raw legal identity is not persisted; status changes only after provider query |
| Withdrawal | Mature funds, request withdrawal, exercise success, definitive failure, timeout, and provider-not-found retry | Reservation, release, withdrawn balance, stable request number, and query-before-resubmit are correct |
| Recovery | Restart Commission during payment, refund, KYC, delivery validation, and withdrawal | Durable jobs resume without duplicate payment, refund, Wallet credit, delivery, or transfer |
| Observability | Trigger provider rejection, signature failure, callback replay, R2 denial, and database outage | Alerts identify the stage and correlation ID without logging secrets or identity data |

For every run, retain sanitized request IDs, Order/event/audit IDs, timestamps, service commit, migration version, provider environment, and log/metric links. Never retain private keys, bearer tokens, full identity data, OAuth codes, or presigned URLs in the acceptance report.

## Automated baseline

Run the provider-independent baseline before and after an isolated provider run:

```powershell
$env:APPDATA = '<writable-isolated-path>'
$env:LOCALAPPDATA = '<writable-isolated-path>'
go test ./commission/... ./api/commissionaccess ./api/commissiondiscovery ./api/commissionintegration ./api/tradebff
```

These tests cover RSA2 signing and notification tamper rejection, refund and withdrawal uncertainty, KYC state boundaries, workspace hash verification, publication, Order lifecycle, Wallet credit, and HTTP/BFF contracts. They intentionally use fakes and do not claim external provider acceptance.

After applying all migrations to a dedicated loopback PostgreSQL database, run the provider-independent database acceptance path as well:

```powershell
$env:COMMISSION_TEST_PG_DSN = '<migrated-isolated-loopback-postgres-dsn>'
go test -count=1 ./commission/catalogue -run '^TestPostgresZeroPriceLifecycle$'
```

This test runs listing approval, zero-price ordering, seller acceptance, delivery validation, buyer completion, and Wallet credit inside a transaction that is rolled back. It proves PostgreSQL schema/store compatibility; it does not replace the R2 or Alipay sandbox stages above.
