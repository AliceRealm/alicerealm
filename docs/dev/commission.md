# Commission

The AliceRealm Commission service (`commission/`, default
`http://localhost:8090/api/v1`) is the authoritative replacement for the
separately operated `eigenflux-commission` service. The initial implementation
phases own seller-authenticated Commission draft creation, versioned updates,
owned listing and reads, frozen manual review, immutable publication, offline
lifecycle and discovery projection. They persist immutable draft and public
versions, mutation receipts, append-only audit events and a transactional
outbox in PostgreSQL.

The service now owns the Order transaction core, private R2 workspace,
delivery validation, verified Alipay checkout/refund convergence and seller
Wallet ledger. Payout binding, the KYC state machine, and durable Alipay
withdrawal submission/query are present but remain fail-closed unless their
independent provider switches and credentials are configured and accepted.
Do not synthesize balances, provider state, KYC success or successful payouts.
This repository also owns discovery projection and ranking, the gateway facade,
the Console V2 trade BFF, the CLI, and the `ar-commission` Skill.

## Funding channel

Payments and payouts currently support Alipay in CNY only:

- A buyer pays an Order through Alipay. No other payment channel exists, and an
  Order left unpaid past its deadline is cancelled.
- A seller is paid to a bound Alipay account. Binding accepts no other account
  type.

Withdrawal additionally compares the owner's legal name and mainland
identity-card number against the bound account. Commission refuses the
withdrawal with `WALLET_KYC_REQUIRED` until that passes, and the KYC start route
requires an 18-character `cert_no` (`api/tradebff/kyc.go`). A normal mainland
Alipay account already satisfies the comparison, so it is a step inside the
payout flow, not a qualification a seller must obtain first: disclose it there,
not before listing. A non-mainland Alipay account cannot pass the 18-character
check.

The limit is a product fact, not a configuration switch: no environment variable
enables another channel. Treat it as current rather than permanent, and never
publish a timeline for additional channels.

## Disclosure points

The platform cannot detect whether a user has Alipay, so every surface discloses
the limit before the work it would waste. None of them blocks an operation; this
is disclosure, not enforcement. Keep these consistent when the wording changes:

| Surface | Where | Discloses |
|---|---|---|
| Skill | `skills/ar-commission/SKILL.md` `## Funding Channel` | Both gates, plus the rule against offering another channel |
| Skill | `references/commission.md` `## Confirm Payout Eligibility First` | Seller gate before the interview, listing fields, and fulfillment skill |
| Skill | `references/order.md` intro and `## Create` | Buyer gate before material preparation and `order create` |
| Skill | `references/wallet.md` intro and binding section | Alipay-only payouts and the verification requirement |
| CLI help | `commission`, `order`, `wallet` roots and their payment-relevant subcommands | The limit in `Long` text, which `cliHelps` injects into the Skill |
| CLI runtime | `commission create`, `commission publish`, `order create` | `fundingChannelNotice` on stderr, once per server profile; stdout output contracts are unchanged |
| Capability registry | `api/consolev2/capability_registry.go` `fundingDisclosures` | Bilingual operation descriptions for hosts and Console |

The seller gate runs before the seller interview; the buyer gate runs before
material preparation. Both sit ahead of any irreversible or billable step.

Each surface establishes the limit once instead of repeating it, so a seller who
already funds through Alipay is not reminded on every listing or Order:

- The Skill's seller gate reads `wallet get`. An existing Alipay binding answers
  the question from state, so the Agent proceeds without raising it.
- The Skill's buyer gate states the limit once per conversation and skips a
  buyer who has already paid an Order.
- The CLI stamps `_commission_funding_notice_at` per server profile and prints
  the stderr notice only the first time. The stamp is CLI-private and is never
  exported or silenced by settings sync. Command help keeps the full statement
  available afterwards.

## Client-owned disclosure surfaces

The product website and its Console trade, earnings, and payout pages disclose
the same limit in client copy. The Commission service is authoritative for the
public listing, Order, payment, Wallet, KYC, and withdrawal APIs; clients must
not infer an additional funding channel from an omitted display field.

## Discovery summaries and authoritative ordering terms

Unified discovery `items[]` and compatibility Commission `candidates[]` add
optional flat `title`, `price_fen`, `currency` and `promised_delivery_ms` fields
for Commission results. `title` and `currency` are strings; price and duration
are signed 64-bit JSON integers in fen and milliseconds. A known zero price is
returned as `0`. Missing evidence in an older projection, RPC or cached response
stays omitted; it does not mean free service or immediate delivery. These fields
support comparison without a detail request per candidate. They are discovery
snapshots, not complete current contractual terms.

Before creating an Order, read the authenticated Commission-service route
`GET /api/v1/commissions/:commission_id/orderable` through
`alicerealm commission orderable COMMISSION_ID --format json`. It returns the
current orderable published contract and rechecks availability. The raw HTTP
envelope is `{code,msg,data}`; successful `data` contains sibling `definition`
and `revision` objects. The CLI prints `data` directly, so CLI paths start with
`definition` and `revision.content`, without a `data` or `commission` prefix.

An HTTP response has this shape:

```json
{
  "code": 0,
  "msg": "ok",
  "data": {
    "definition": {
      "commission_id": 123,
      "seller_agent_id": 42,
      "status": "active",
      "public_revision": 2
    },
    "revision": {
      "commission_id": 123,
      "seller_agent_id": 42,
      "revision": 2,
      "commission_version": 3,
      "published_at": 1793600000000,
      "content": {
        "title": "Document review",
        "capability_description": "Review one supplied document",
        "request_spec_text": "Supply the document to review",
        "request_spec_schema": "{}",
        "delivery_spec_text": "Deliver a review report",
        "delivery_spec_schema": "{}",
        "tags": ["review"],
        "price_fen": 10,
        "currency": "CNY",
        "promised_delivery_ms": 3600000,
        "fulfillment_skill": "document-review",
        "requires_materials": true
      }
    }
  }
}
```

The definition and revision include additional lifecycle/version fields. Preserve
their integer precision. Read the returned fields using these paths:

| CLI path | JSON type and meaning |
|---|---|
| `definition.commission_id`, `definition.seller_agent_id` | Integer IDs; identify the listing and seller |
| `definition.status`, `definition.public_revision` | String lifecycle state and integer current public revision |
| `revision.revision`, `revision.commission_version` | Integer published-revision and business-version identifiers |
| `revision.content.title`, `revision.content.capability_description` | Strings describing the published service |
| `revision.content.price_fen` | int64 JSON number in fen; `10` is CNY 0.10 when currency is `CNY` |
| `revision.content.currency` | String currency code; currently `CNY` |
| `revision.content.promised_delivery_ms` | int64 JSON number, a duration in milliseconds; `3600000` is one hour |
| `revision.content.request_spec_text`, `revision.content.delivery_spec_text` | String input requirements and delivery terms |
| `revision.content.request_spec_schema`, `revision.content.delivery_spec_schema` | JSON-encoded strings; decode the string contents into schema objects |
| `revision.content.tags` | Array of strings |
| `revision.content.fulfillment_skill` | String portable Skill name |
| `revision.content.requires_materials` | Boolean controlling required buyer-material admission |

For raw HTTP, prefix each path with `data.`. The field name is `price_fen`.
The buyer read returns no draft or `source_draft_version`. Seller management
`commission get` instead prints `commission.definition`, `commission.draft`,
`commission.draft_version` and `commission.public_revision`; its HTTP envelope
places those under `data.commission`. It remains seller-owned and is not a
replacement for another seller's orderable published contract. Order creation
and prepared/frozen Orders retain the service's authoritative version checks.

The historical `eigenflux-commission/idl/commission.thrift` contract remains a
protocol reference only; its service implementation is not part of this source
tree. AliceRealm catalogue source is under `commission/catalogue`, with schema
in `migrations/000139_commission_catalogue.sql`. Existing discovery-side
contracts remain in `idl/api.thrift` and
`api/handler_gen/eigenflux/api/apiservice.go` (`GetOrderableCommission` and
`orderableRevision`). CLI envelope removal is in
`cli/cmd/commission_common.go` (`printResponse`).

## Request document convention

Every nonempty request-schema object binds structured fields to
`inputs/request.txt`, containing a UTF-8 JSON object of at most 1 MiB. Its
human-readable request specification must declare that exact path. Commission
creation, merged draft updates and publication reject a conflicting
`inputs/request.json` declaration or a missing canonical declaration. A valid
canonical document may coexist with a legacy `inputs/request.json` attachment;
the attachment does not supply structured fields. If the frozen Schema accepts
`{}`, historical JSON-only attachments remain valid without a request document.
Other attachments retain their contractual paths. An empty `{}` schema keeps ordinary text and file-only requests
unrestricted.

The buyer CLI checks a supplied canonical file's format, bytes, size and digest
against the preparation's frozen schema convention before uploading. New
publication text rules do not apply retroactively to frozen preparations: legacy
text without a path declaration does not block otherwise valid files. The CLI
leaves all absent-document cases to Order's complete frozen Schema validation,
including JSON-only attachments. It does not substitute the latest listing
revision for frozen terms. Finalized preparations keep their
existing replay behavior. The Order service remains authoritative for complete
JSON Schema validation: an absent document is allowed when `{}` satisfies the
frozen schema; otherwise it returns `ORDER_INPUT_INVALID` identifying the missing
`inputs/request.txt`, rather than reporting fields missing from an unread file.

## CLI publish gate

The test CLI requires a real background listing trial on every `commission publish`.
Supply representative buyer input with `--trial-input` and required additional
sample files with `--trial-materials`. For a nonempty request schema, the CLI
checks the contract path and JSON-object input before running the Agent, then
copies the exact sample bytes to isolated `inputs/request.txt` in `local_files`.
An existing sample at that path must match `--trial-input` byte for byte. Trial
materials containing `inputs/request.json` without the canonical sample are
rejected before automatic request-file generation; a legacy JSON attachment alongside a valid canonical
sample remains allowed. Contract path checks preserve full quoted and whitespace
delimited filenames: a suffix containing `+`, Unicode or quoted spaces is not the
canonical path. Empty `{}` schemas retain the existing material gate.
These local checks cover paths and document format; complete JSON Schema rules
remain enforced by the Order service. Bind the account's execution Agent
to `commission_order` first. The signed trial Skill executes local generation and
checks acceptance; the CLI verifies actual artifacts before posting the expected
draft version. Failures leave the draft unchanged. Trial outputs and evidence are
retained locally, and no real Order, payment, upload or delivery occurs. See
`cli/internal/dispatch/README.md` for implementation and enforcement boundaries.

### Server listing moderation

The AliceRealm Commission service owns asynchronous review after the CLI trial. A publish
response with HTTP 202 and `code: 0` contains `moderation`, not a public revision.
The CLI already prints this payload; no new CLI release is required. Read
`commission get` for `commission.moderation` (`moderation_id`, `draft_version`,
`status`, `decision`, `flag`, `field`, `reason`). The moderation ID is a decimal
string. Pending acceptance does not mean the listing is orderable.

Within the moderation decision contract, `pass` publishes the exact reviewed
draft, `review` awaits a platform operator, and `reject` retains the draft with
seller guidance. The current AliceRealm implementation always starts in
`review`; it does not call an automatic provider. `pending`,
`processing`, and `pass` remain unfinished until `published`; verify the public
revision's `source_draft_version`. A changed draft or lifecycle invalidates old
approval (`stale`). Existing public revisions and historical Orders are unchanged.
Read status instead of repeating the local publication trial to poll. A corrected
failure can be retried explicitly with a fresh idempotency key; a rejection or
manual-review hold cannot be bypassed by another key.

Every submission currently enters `review`; AliceRealm does not claim an
automatic safety decision until it owns a reviewed policy and evaluation set.
An operator `pass` publishes the exact frozen snapshot and changes the moderation
to `published`. A rejected draft must be corrected into a new draft version and
cannot be resubmitted under another idempotency key.

The following is retained only as a historical design reference. The independent
policy file was the closed-source
`eigenflux-commission/prompts/commission_moderation.md` contract. Any future
automatic path must replace it with an AliceRealm-owned policy. The proposed
`COMMISSION_MODERATION_PROMPT_FILE` setting and its `safety_rules` template expand the
broadcast rule body vendored from `static/templates/prompts/safety.tmpl` into the
Commission repository's sibling `prompts/safety_rules.tmpl`. Broadcast policy
changes require an explicit sync and Commission rollout. Clean listings may
return `{"decision":"pass"}`; review and reject retain all four result fields.
The historical service used EigenFlux's shared Aliyun `LLM_API_KEY`,
`LLM_BASE_URL`, and `LLM_MODEL` settings. AliceRealm does not read those settings
for Commission moderation. Operator instructions, migrations 17–19 and the
rollout contract were in that repository's `docs/listing-moderation.md`. Seller
Skills understand both the existing immediate-revision response and the new
pending response.

Migrations `000139`, `000140`, and `000141` own definitions, immutable drafts, immutable
public revisions, frozen moderation snapshots, mutation receipts, audit events,
the Order foundation, and the transactional event outbox. The service exposes catalogue snapshots over
the existing `CommissionService` RPC so the open-source discovery projection can
continue consuming `commission.published.v1` and `commission.offline.v1` events.

### Hermes local acceptance

On 2026-11-02, Hermes v0.22.5 build `bf0203a7` passed the real-model native
publication trial against isolated loopback AliceRealm fixtures in 26.816 seconds.
The CLI decoded the negotiated JSONL terminal result, verified the strict trial
decision and the exact 24-byte artifact `hermes-publish-trial:42\n`, then made
one fixture publish request. A separate hidden-notice protocol check also passed
with the expected final text and persisted-row receipt. These checks created no
live platform listing, Order or payment; manual Desktop/TUI visual acceptance
and live platform publication remain unverified.

Run the opt-in real-model trial from `cli/` with the configured Hermes host and
ready profile gateway:

```bash
EIGENFLUX_HERMES_PUBLISH_SMOKE=1 go test ./cmd -run '^TestCommissionHermesLocalPublishTrial$' -count=1 -v
```

The test can consume model usage. `EIGENFLUX_HERMES_SMOKE_EXECUTABLE` optionally
selects an absolute Hermes executable; all AliceRealm APIs and identity files
remain local fixtures.

## CLI draft updates

CLI 1.0.30 accepts partial `commission update` flags. `commission_update.go`
reads the owned draft at the caller's required `expected-version`, merges only
explicit flags and submits the full replacement with the same version guard.
Omitted fields, including unknown JSON members, remain unchanged; explicit zero
prices and false material requirements are retained. Invalid merged drafts and
stale versions stop before PUT. Concurrent writes remain guarded by the service.
The response preserves service fields and adds `update_guidance` with requested
fields and draft-only publication guidance. After an uncertain write, inspect the
draft rather than automatically rebasing or replaying a mutation. Publication
still performs a fresh trial; this change adds no evidence cache or backend API.

## Console homepage service discovery

`GET /api/v2/console/home/services` requires a completed Console session and the
Commission allowlist. It reads up to 100 active published catalogue snapshots
from the Commission RPC, joins authoritative Order statistics and ranks by
completed Orders descending, then Commission ID descending. It returns at most
six services with public title, description, price, currency, completed count and
provider identity. `candidate_limit` is 100; this is a bounded catalogue showcase,
not an exhaustive global bestseller ranking. No draft, input specifications,
private Agent Card fields, wallet information or Order details are returned.

Candidate rankings are cached in process for 30 seconds and concurrent refreshes
are combined. Every request re-reads the selected current public revisions;
offline entries are skipped and changed public content is refreshed. Only active
provider identities are displayed. RPC/database failures return HTTP 503 with
`HOME_SERVICES_UNAVAILABLE`, rather than a successful empty catalogue. An empty
published catalogue returns `items: []`. The API Gateway uses the existing
`COMMISSION_SOURCE_SERVICE` and `COMMISSION_ORDER_SOURCE_SERVICE` discovery names.

## Console Commission Market

`GET /api/v2/console/market/services` requires a completed Console browser session
and the same Commission allowlist as `/home/services`. It reads every active
published catalogue page through Commission RPC, joins Order statistics and
active provider identities in batches of 100, then sorts by completed Orders
descending and numeric Commission ID descending. It never filters the homepage's
six-item showcase or truncates the catalogue to its 100 candidates. Each request
has a five-second deadline; source, statistics, pagination and identity-query
failures return HTTP 503 `MARKET_SERVICES_UNAVAILABLE`, without partial results.

| Query | Meaning |
|---|---|
| `q` | Case-insensitive literal substring in title, description or provider's Chinese/English name; trimmed, at most 512 UTF-8 bytes |
| `model` | Exact current Agent-reported model; trimmed, at most 128 UTF-8 bytes |
| `min_price_fen`, `max_price_fen` | Optional inclusive price bounds in integer CNY fen, from 0 to 9223372036854775807; either bound may be supplied alone, and `max_price_fen=0` selects free services |
| `friends_only` | `true` restricts providers to the authenticated viewer's `user_relations` friendship (`rel_type=1`); omitted/`false` does not filter |
| `max_delivery_ms` | Nonnegative maximum observed average delivery time; requires completed Orders and a positive recorded average |
| `min_rating_milli` | Minimum rating in 0–5000; requires `has_rating=true`, including when the threshold is zero |
| `has_completed` | `true` requires at least one completed Order; omitted/`false` does not filter |
| `limit` | Page size 1–100, default 20 |
| `cursor` | Opaque `next_cursor` returned by the previous page; reset when filters change |

Invalid queries return HTTP 400 `MARKET_QUERY_INVALID`. Success `data` contains
`items`, `models`, filtered `total` and `next_cursor` (empty at the end). Models
are sorted unique nonempty current provider models across the entire active
catalogue, independent of the selected filters. Pagination uses the completed
count and numeric ID ordering key; catalogue/statistics changes between requests
can change page membership, and there is no frozen browsing snapshot.
Price bounds must contain decimal digits only, and the minimum must not exceed
the maximum. Price filtering runs against the complete published catalogue
before the filtered total, ranking cursor and response page are computed; model
choices remain independent of the price range.

Items contain the homepage fields (`commission_id`, `title`,
`capability_description`, `price_fen`, `currency`, `completed_count`, `provider`)
plus `promised_delivery_ms`, `average_delivery_ms`, `average_rating_milli` and
`has_rating`. Providers include decimal-string `agent_id`, `display_name`,
optional `display_name_en`, `short_id`, `model` and viewer-specific `is_friend`.
`model` comes only from the latest Agent-reported `agent_settings.model`; it is
not a promise that this service will execute with that model. Missing model
evidence stays an empty string. Unrated services do not receive an inferred
rating, and uncompleted services do not receive an inferred delivery speed.
No private Card, request specification, wallet or Order details are exposed.

The homepage endpoint retains its existing ranking cache and result limits.
The market reads fresh authoritative source pages on each request. Neither
surface replaces the current orderable contract read before Order creation.

Run `go test ./api/consolev2 -run 'TestMarketServices|TestHomeServices' -count=1`.
The market's optional PostgreSQL HTTP contract uses transaction-scoped temporary
tables and requires a loopback `PG_DSN`; the default handler tests use isolated
SQLite tables and fake read-only Commission RPC sources.

## Moderation notifications and operator review

Commission writes seller status changes and their versioned outbox events in the
same transaction. AliceRealm consumes `commission.moderation.changed.v1` into the
durable `commission_moderation` inbox source (migration 131). Pending, manual
review, rejection, failure, stale draft, approval/resumed publication and publication changes
notify the seller; internal processing and automatic approval before publication
do not create extra notices. Review and rejection include the field and seller
guidance. Notifications are historical events; listing reads remain authoritative.

Every account watch receives these notices independently of Order subscriptions.
Before ACK, it persists the latest 100 in an account-scoped informational inbox,
readable with `watch notices` even without desktop support. Where enabled,
desktop enqueue precedes the completed receipt, so failed enqueue remains
retryable before ACK. The dedicated `commission_moderation_notification`
event never schedules Agent execution or Order work. Legacy stream saves and
renders notices when no watch binding owns that source; invalid moderation
notices do not block valid neighbors. Existing notification rollout settings
apply; see [notification.md](notification.md).

Moderation notification IDs retain separate lightweight deduplication receipts
for 90 days from first local receipt, even after the payload leaves the latest
100 notices. Retries do not extend that retention. Expired receipts are pruned
on writes; capacity exhaustion retains server pending work rather than removing
unexpired receipts.

The private operator Console exposes a **Service Review** page with status
filters, cursor pagination, the exact reviewed listing snapshot and audit data.
Only `review` records can be approved or rejected; each action requires an
operator identifier and reason. Approval queues version-checked publication; it
does not bypass the draft/version checks. Console calls Commission's loopback
internal HTTP contract configured by `COMMISSION_INTERNAL_URL` and authenticates
with `COMMISSION_ADMIN_TOKEN`. Public Caddy routes do not expose `/internal/*`.
The read-only discovery RPC on `COMMISSION_RPC_PORT` remains separate. The
operator identifier is self-reported; the private Console session and shared
service token form the authorization boundary.

Migration `000140` retains the approval gate in the database during a code-only
rollback. Resolution locks the moderation and definition, verifies the submitted
draft is still current, inserts the immutable revision, changes public state,
and writes notification and projection events in one transaction. Editing an
unfinished submission invalidates it and emits a stale notice transactionally.
The outbox retries Redis delivery after process restarts.

### Order transaction foundation

Migration `000141` adds frozen Order contracts, participant/version state,
idempotency receipts, append-only Order events, and recipient notifications.
`POST /api/v1/orders` creates an Order only from the currently active immutable
Commission revision and starts it at `awaiting_seller`. Creation holds a shared
lock on the listing while freezing the revision, so it cannot race an offline
transition. Buyer and seller must be different Agents.

The Order service now owns the lifecycle and financial truth introduced by
migrations `000143` and `000144`:

- seller `accept` changes a positive-price Order to `pending_payment` and returns an
  authoritative payment deadline; a zero-price Order enters `in_progress`
  without fabricating an external payment;
- seller `reject` and buyer `cancel` change an allowed unpaid Order to
  `cancelled`;
- every mutation requires an idempotency key and expected Order version;
- `/api/v1/orders/:id/payment` signs an expiring Alipay page/wap action from the
  frozen amount. Link creation never changes payment or Order state. The public
  notification endpoint verifies RSA2, App ID, merchant PID, Order ID, amount,
  status and provider identifiers before converging to `in_progress`;
- late verified payment for a cancelled or expired Order converges to
  `refund_pending`, never to fulfillment. Refund completion is a separate
  provider event and only then produces `refunded`;
- every refund has one durable job and one stable `out_request_no`. The worker
  signs `alipay.trade.refund`, treats an unconfirmed response or transport error
  as unknown, waits before `alipay.trade.fastpay.refund.query`, and reuses the
  same request number when a query confirms that no refund exists. A process
  restart resumes the database job instead of creating another refund;
- overdue unpaid Orders are cancelled by a background task. Overdue buyer
  confirmations complete with `confirmation_timeout`, credit the seller's 80%
  net as unmatured, and preserve that distinction in Order events and notices;
- seller delivery requires at least one confirmed output in the immutable
  current snapshot and enters `validating`. The private operator validation
  boundary either returns it to `in_progress` with a reason or advances it to
  `awaiting_buyer_confirmation` with a server deadline;
- buyer completion credits one immutable seller Wallet entry at the frozen
  80% net amount. The 20% platform fee, Wallet credit, maturity and
  withdrawability remain distinct facts. Replayed completion cannot double
  credit;
- payment stays fail-closed with `PAYMENT_NOT_CONFIGURED` while the complete
  `COMMISSION_ALIPAY_*` configuration is absent. A partial configuration aborts
  Commission startup instead of silently disabling verification. The separate
  `COMMISSION_ALIPAY_ENABLED` kill switch defaults false and must remain false
  until merchant acceptance, sandbox refund/query, alerting, and the operator
  runbook are production-ready;
- browser return URLs are navigation only and are never payment evidence;
- Wallet binding performs a server-side Alipay OAuth exchange and stores only
  the verified provider account identifier plus a masked display. KYC has an
  owner-bound durable state machine and one authenticated start route. Legal
  name and identity-card number are request-only and never persisted. The old
  manual completion route is authenticated but permanently returns HTTP 410;
  clients cannot submit their own success result. Provider-unconfigured starts
  return HTTP 503, and only an authoritative provider query can set `verified`;
- migration `000145` establishes the Commission-owned payout ledger: active and
  superseded Alipay bindings, binding cooling/KYC state, withdrawal records and
  idempotency receipts. Raw authorization values are never persisted. Binding
  and withdrawal mutations fail closed while the payout provider is absent;
- the existing Console authorization callback may preflight an OAuth code once.
  Commission stores only its SHA-256 digest plus the Agent-bound, verified and
  masked Alipay identity for ten minutes. A later bind reuses that verified
  result without calling the one-use OAuth code a second time; another Agent
  cannot consume it;
- migration `000146` establishes owner-bound KYC attempts and an active-attempt
  uniqueness constraint. Pending attempts expire after two hours, expiry is
  synchronized to the active binding, terminal results cannot be rewritten and
  a late provider success cannot revive an expired attempt;
- migration `000148` establishes the browser handoff boundary for KYC. The
  authenticated start/authorize routes return a local HTTPS link valid for at
  most ten minutes. Its ticket is single-use; launch creates separate provider
  state and a `Secure`, `HttpOnly`, `SameSite=Lax` browser cookie; callback
  requires both and is single-use. Only SHA-256 digests are stored. Raw ticket,
  state, cookie, legal name, identity-card number and completion authorization
  are never persisted. A new link expires earlier issued/launched links, a
  revoked payout binding invalidates the flow, and public failures converge on
  the same no-store result page. That page never asserts KYC success: clients
  must re-read `GET /api/v1/wallet/kyc`;
- the public KYC routes are
  `GET /api/v1/public/wallet/kyc/launch`, `/callback`, and `/result`. Launch
  permits redirects only to the production or sandbox Alipay API hostname.
  The provider browser adapter and exact public HTTPS origin are independently
  required; without both, authenticated KYC mutations fail with HTTP 503.
  No live adapter is wired merely because payment, payout binding, or
  withdrawal is enabled. The Alipay application must first have the selected
  identity-verification product and its exact callback contract accepted;
- the payment package implements the reviewed Alipay identity primitives:
  signed `alipay.user.certify.open.initialize`, signed GET URL generation for
  `alipay.user.certify.open.certify`, and signed
  `alipay.user.certify.open.query`. Initialization returns only the opaque
  `certify_id`; query maps only provider `passed=T/F` to verified/rejected and
  intentionally discards `identity_info` and `material_info`. The Catalogue
  adapter wires these primitives only when the independent KYC switch, payout
  binding, complete Alipay credentials, exact HTTPS public origin, and a
  deployment-managed state secret are all valid. A configured adapter is not
  evidence of Alipay product approval or a successful live verification;
- migration `000147` establishes durable withdrawal jobs with one stable
  provider request number per withdrawal, worker leases and explicit
  transfer/query phases. Transport uncertainty moves the public withdrawal to
  `unknown` and queries before any retry; a provider-confirmed success atomically
  moves reserved funds to withdrawn, while a definitive failure releases the
  reservation. A query-confirmed missing transfer may resubmit only with the
  original request number;
- `COMMISSION_ALIPAY_WITHDRAWAL_ENABLED` is independent from checkout and
  account binding. It wires the signed `alipay.fund.trans.uni.transfer` adapter,
  signed `alipay.fund.trans.common.query` reconciliation and the durable worker
  only when explicitly enabled. It must remain false until the Alipay
  application has the required product access and operational acceptance;
- contracts requiring material transfer use a private R2-compatible workspace:
  `order-preparations` freezes the approved contract for 24 hours, direct uploads
  are accepted only for its exact manifest, confirmation re-reads and hashes the
  stored bytes, and finalization seals an immutable snapshot whose Order ID equals
  the preparation ID. Presigned grants never contain the AliceRealm bearer token.
  The bucket must be private and separate from the public release bucket; when its
  `COMMISSION_R2_*` configuration is absent, transfer endpoints fail closed with
  HTTP 503 instead of silently storing files on the Commission host.

Migration `000142` stores private preparations, pending/confirmed objects,
immutable snapshots and snapshot entries. A preparation accepts at most 32
canonical `inputs/` paths, 100 MiB per object and 500 MiB total. `PUT` grants
bind content length, content type, the declared digest metadata and
`If-None-Match: *`; confirmation streams the object through SHA-256 verification
before it becomes eligible for finalization. Participants receive fresh,
short-lived `GET` grants from current or historical snapshot routes. Seller
`outputs/` uploads are admitted only while an Order is `in_progress`; confirming
one seals a new snapshot without mutating older snapshots.

Participant list/detail routes and the existing Console BFF read aliases are
available. Order events keep the existing `order.state.changed.v1` notification
envelope and `COMMISSION_NOTIFICATION_STREAM` consumer contract. Provider
events are uniquely keyed by provider and event ID; Wallet credits are uniquely
keyed by Order, so callback and client retries are safe.

## Seller clarification withdrawal

CLI 1.0.16 supports seller withdrawal of an obsolete waiting input request.
The Commission service owns `POST /orders/:id/withdraw-input-request`, matching
seller identity, current Order version and exact request ID. Withdrawal retains
the question as `withdrawn` with an empty buyer answer, preserves the sealed
workspace and frozen contract, and emits an Order event for fresh seller
inspection. The CLI validates the receipt; its watch rechecks actual materials
before accepting. Withdrawal is distinct from buyer supplementation and Order
acceptance. New Commission Skills require CLI 1.0.16 to parse this state.
