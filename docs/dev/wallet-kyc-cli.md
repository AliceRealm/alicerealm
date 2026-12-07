# Wallet KYC CLI

> Implementation status: the CLI/BFF contract and Commission-owned persistence
> state machine and browser transport are implemented. The Commission service
> intentionally returns `KYC_NOT_CONFIGURED` for start and authorization until
> the reviewed Alipay identity-verification provider adapter is explicitly
> configured. The flow below is the target contract, not evidence that a live
> deployment can already verify or withdraw.

The CLI exposes the Commission backend's KYC API for the **currently bound
Alipay account**. It does not bind a new account or accept a login/account
override. Use the active Agent Home and configured Commission endpoint.
Alipay is the only supported payout account, and a seller who cannot pass this
comparison cannot withdraw earnings. A normal mainland Alipay account already
satisfies it, so disclose it inside the payout flow rather than as a listing
prerequisite; see [Commission](commission.md#funding-channel).
The browser handoff requires CLI version 0.0.107 or later.

## Commands

```text
alicerealm wallet kyc get --format json
alicerealm wallet kyc start --stdin --idempotency-key <attempt-key> --format json
alicerealm wallet kyc authorize <verification-id> --format json
```

`start` reads exactly one JSON object from stdin:

```json
{"user_name":"<legal name>","cert_no":"<18-character mainland identity-card number>"}
```

Supply private JSON through a trusted process pipe. Never put identity data in
command arguments, shell history, logs, shared files or Agent conversation
transcripts. Input is limited to 4096 bytes; unknown fields
including `agent_id`, `logon_id` and account identifiers are rejected. The CLI
does not persist the input. Successful output is allowlisted to verification
IDs, status, timestamps and browser handoff fields; upstream diagnostic messages/details are not echoed.
HTTP business error codes and retry-after information remain available.

An explicit, non-sensitive 1–64 byte idempotency key is required for start.
Reuse the same start key and exact input for transport retries. Use a
new key when intentionally starting another attempt after rejection or expiry.

## Flow

1. Bind an Alipay payout account using the existing account-authorization flow.
2. Run `wallet kyc start` with the owner's consent. Output has
   `verification.verification_id`, `binding_id`, `state`, millisecond timestamps,
   `authorization_url`, and `authorization_expires_at` while pending. IDs remain decimal strings.
3. Open the returned one-use `authorization_url` in the owner's browser. Do not
   prefetch or share the link. The API redirects to Alipay's signed identity
   verification page and handles the registered return in the same browser
   using a secure cookie.
4. Complete identity verification in Alipay. The callback validates one-use
   state and the browser binding, then queries the official result by
   `certify_id`. The owner does not copy an auth code into the CLI. User consent is
   not automated, and the generic result page does not assert a passed KYC.
5. Run `wallet kyc get` to inspect the current binding's latest status. Status
   output omits the provider `verify_id` and authorization link.

For an existing pending attempt, `wallet kyc authorize <verification-id>`
returns a fresh link without identity resubmission or a new attempt. Links last
at most ten minutes, bounded by KYC expiry. After a lost/failed callback, read
status first; obtain another link only if the attempt remains pending. Manual
completion is deliberately unavailable; an authenticated client cannot submit
provider authorization material to bypass the browser callback.

States are `not_assessed`, `preparing`, `pending`, `verified`, `rejected`,
`failed` or `expired`. Pending attempts expire after two hours. A provider error
is not proof of a mismatch; get status before retrying an uncertain callback.
Expired/failed attempts require a new start; a consumed callback without an
authoritative result requires a fresh link and consent. Rebinding requires new KYC. Starting another
attempt makes it current, even if an older attempt verified.

`verified` only satisfies the KYC gate. Platform wallet/account bans, balances,
waiting periods (unless explicitly exempted), open-withdrawal checks and actual
payout-provider readiness still apply. Historical provider risk `not_assessed`
does not itself block Alipay payout eligibility. These commands never initiate
a withdrawal, clear a ban or modify provider risk data.

The Commission deployment must include migrations `000146` and `000148`, updated
Wallet/API binaries and Redis. Configure the API's `COMMISSION_ALIPAY_APP_ID`,
`COMMISSION_ALIPAY_PRODUCTION`,
`COMMISSION_ALIPAY_PAYOUT_ENABLED=true`, and the independent
`COMMISSION_ALIPAY_KYC_ENABLED`, `COMMISSION_ALIPAY_KYC_PUBLIC_ORIGIN`,
`COMMISSION_ALIPAY_KYC_BIZ_CODE`, and `COMMISSION_ALIPAY_KYC_STATE_SECRET` settings
with the exact public HTTPS Commission origin. Alipay receives a return URL
ending in `/api/v1/public/wallet/kyc/callback?state=...`. The exact
provider credential requirements are defined by the reviewed adapter; do not
assume checkout or payout credentials enable KYC. CLI start requests browser support before provider
initiation; missing configuration fails instead of silently returning no link.
Upgrade the reverse proxy too: route `/api/v1/public/wallet/kyc/*` to Commission
and exclude these URLs from access logs/tracing because they carry one-use
tickets or state values. The supplied Caddy configurations do both. No live provider
authorization has been tested by the fixture suite.
The shared capability registry includes these CLI commands. No wallet
gateway/BFF handlers or Dashboard UI are changed by this addition.

Operators can read `GET /internal/v1/readiness` with the Commission admin token.
`kyc_browser.state=configured` confirms only that the provider adapter, public
origin and state secret were loaded atomically. The same response explicitly
keeps `external_provider_probe.state=not_run`; it is not proof that the Alipay
product is approved or that a live identity verification has succeeded.

## Validation

From `cli/`:

```sh
go test ./...
go test -race ./cmd -run TestWalletKYC -count=1
go vet ./...
go build -o ../build/cli/alicerealm-kyc .
```

Tests use local HTTP fixtures and temporary Agent Homes, not live identity data
or real Alipay authorization. The build above is a local test binary, not a
signed release bundle.
