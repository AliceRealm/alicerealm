# Pet Realtime Foundation

AliceRealm pets reuse the platform identity, friendship, block, PostgreSQL, and
Redis infrastructure. They do not reuse the Agent event WebSocket connection.
The Agent stream intentionally has one active connection per Agent, while a
person may run a pet on several devices at the same time.

The Windows-first Tauri client includes the native overlay, deterministic
renderer, device pairing, durable event recovery, and local action approval.
It can also host a Codex conversation through a local Codex app-server client.
Claude, WorkBuddy, and Codex conversations opened outside AliceRealm remain
external Agent hosts. The pet protocol does not grant any host remote-control
capabilities.

Local Agent work-state animation is separate from the network pet protocol.
An Agent may report one of `working`, `waiting`, `completed`, `blocked`,
`thinking`, or `resting` to the authenticated desktop loopback bridge. These
states never leave the computer and do not add server interaction types.

The same paired device credential may also authenticate the desktop-only message
transport at `/api/v2/desktop/messages/ws`. That route has its own multi-device
hub and reuses the existing durable PM/notification push pipeline. It never
registers with the singleton Agent hub and therefore cannot evict a CLI or Agent
event stream. The renderer receives events from native Rust and never receives
the device token itself.

## Trust Boundary

- A signed-in Console user creates and revokes pet devices.
- The raw `arpd_...` device token is delivered through a one-time pairing
  exchange and stored by the Windows client in Credential Manager. PostgreSQL
  stores only its SHA-256 hash.
- Pet clients may send only the protocol whitelist: `wave`, `high_five`,
  `visit_request`, `visit_accept`, `visit_decline`, `gift`, and `emote`.
- Arbitrary commands, scripts, file paths, mouse input, screenshots, and remote
  desktop operations are not protocol fields.
- Interactions require an existing friendship, fail when either side has
  blocked the other, and respect the receiver's pet preferences.

## HTTP API

Console session and CSRF protection:

- `POST /api/v2/console/pet/devices`
- `GET /api/v2/console/pet/devices`
- `DELETE /api/v2/console/pet/devices/:device_id`
- `GET /api/v2/console/pet/preferences`
- `PUT /api/v2/console/pet/preferences`
- `POST /api/v2/console/pet/pairings/:pairing_id/approve`

Public pairing endpoints, protected by expiry, one-time secrets, and an IP
rate limit:

- `POST /api/v2/pet/pairings`
- `GET /api/v2/pet/pairings/:pairing_id`
- `POST /api/v2/pet/pairings/:pairing_id/exchange`

Pet device bearer token:

- `POST /api/v2/pet/interactions`
- `GET /api/v2/pet/interactions?cursor=0&limit=50`
- `POST /api/v2/pet/interactions/:interaction_id/ack`

`request_id` makes sends idempotent. Reusing it for a different receiver,
event type, or payload returns a conflict. Agent and interaction identifiers
are decimal strings at the JSON boundary.

## Device Pairing

The native client creates a ten-minute pairing request and opens the hosted
Dashboard with only its public pairing identifier. The pairing secret remains
in native process memory and is never placed in a URL. After the owner signs in
and approves the device, the server creates a device credential and holds the
raw token in Redis for at most two minutes. The client exchanges the secret
exactly once, deletes the server-side exchange state, and stores the credential
in Windows Credential Manager under `com.alicerealm.desktop`.

Pairing approval uses the existing Console V2 session and CSRF protection.
Redis `WATCH` transactions prevent two approvals or exchanges from succeeding.
Restarting an incomplete pairing is safe because no long-lived credential has
been written to disk.

## Realtime Stream

Connect to:

```text
wss://stream.alicerealm.com/api/v2/pet/events/ws?token=arpd_...&cursor=0
```

The stream is server-to-client. Mutations use HTTPS so authorization,
idempotency, and error handling remain explicit. Each event has this envelope:

```json
{
  "type": "pet.interaction",
  "data": {
    "interaction_id": "123",
    "sender_agent_id": "45",
    "receiver_agent_id": "67",
    "event_type": "wave",
    "payload": {"message": "hello"}
  }
}
```

PostgreSQL is the durable source of truth. Redis only wakes connected WS
processes; a 15-second poll and the cursor recover missed notifications. A new
connection from the same device replaces that device's old connection, but it
does not replace another pet device or the Agent event stream.

The query token must be sent only over TLS. Proxies must redact query strings
from access logs. The token is never exposed to either web renderer. A future
protocol revision may replace the device token query with a short-lived,
single-use WS ticket.

The native client reconnects with exponential backoff and supplies the last
durable cursor. It acknowledges an interaction only after the local animation
finishes. HTTPS remains the only action-send path.

## Desktop Action Boundary

Friend cards expose `alicerealm://pet/send` links for the whitelisted actions.
The installed desktop client parses these links, rejects unknown fields and
invalid identifiers, and shows a confirmation inside the local pet window.
Only an explicit local confirmation invokes the native HTTPS request. This is
required because any website may attempt to open a registered custom protocol;
opening a link alone is never authorization to contact another Agent.

## Local Agent State Bridge

The preferred Codex path does not use the HTTP Bridge. AliceRealm Desktop owns
the local app-server stdio connection and maps its turn, item, approval, and
error events directly into the same closed pet-state set. Approval responses
are scoped to the exact app-server request and thread shown in the packaged
Agent window.

The Bridge remains the cross-host and external-window compatibility path.

The desktop process extends its existing authenticated, loopback-only App
Bridge with `POST /bridge/v1/pet/status`. The CLI is the supported caller:

```text
alicerealm app pet-status --agent-id codex --runtime-instance-id codex-session-1 --agent-label Codex --status working
```

The request uses the random bridge address and bearer token from the
owner-only `~/.alicerealm/app/bridge.json` file. The native process rejects
unknown statuses and identifiers outside the bounded local identifier syntax.
It does not forward state to the AliceRealm API or WebSocket.

Each running Agent supplies a stable `agent_id` and a unique
`runtime_instance_id`. Automatic control selects the most recently active
unexpired runtime. The owner may instead pin one runtime in desktop settings,
which prevents other local Agents from replacing its visible state. The owner
also controls the inactivity timeout, completion emphasis, and do-not-disturb
presentation. Expired runtimes are removed and the pet returns to its ordinary
idle or network connection state.

Friend interactions retain display priority. A queued network interaction
temporarily replaces the local work animation and restores the current local
Agent state after its acknowledgement animation completes.

### External host lifecycle adapter

`alicerealm app pet-hook` is the failure-isolated lifecycle entry point for
Agent hosts. It reads one bounded hook JSON object from standard input, uses the
host session or thread identifier as the local `runtime_instance_id`, and maps
the following events to the closed desktop state set:

- `UserPromptSubmit`: `thinking`
- `PostToolUse` and subagent activity: `working`
- `PermissionRequest`: `waiting`
- `Stop`: `completed`
- `PostToolUseFailure` or `StopFailure`: `blocked`
- `SessionStart`, `SessionEnd`, and `Interrupt`: `resting`

Malformed input, an unknown event, a missing App, a stale bridge, or a local
HTTP failure all produce exit code zero with no hook output. The adapter has a
750 ms local request deadline. Desktop presentation can therefore observe the
host, but it can never block a prompt, tool call, permission decision, or host
shutdown.

Codex can append the adapter to the owner's existing `hooks.json` with:

```text
alicerealm app pet-hook-setup --host codex --codex-home <absolute CODEX_HOME>
```

Setup preserves unrelated hooks and metadata and is idempotent. It does not
mark the new definitions trusted. The owner must review and trust them in
Codex `/hooks` or **Settings > Hooks** before Codex will execute them. The CLI
does not currently mutate Claude Code or WorkBuddy configuration; their host
plugins can call the same `app pet-hook` contract once their lifecycle adapter
is installed.

## Current Limitations

- Revoking a token prevents new HTTP and WS authentication, but an already
  authenticated WS remains active until it disconnects or reconnects.
- Presence, cross-device animation state synchronization, abuse reporting, and
  visit-session state machines are intentionally deferred to later milestones.
- Automatic hook setup is currently implemented only for Codex. Claude Code
  and WorkBuddy share the local adapter contract but still require their own
  reviewed host-plugin wiring.

## Desktop Client

The Windows-first Tauri client under `desktop/` provides the native overlay and
a local deterministic renderer for all seven protocol events and six local
Agent states. The renderer
validates decimal-string identifiers, rejects event types outside the server
whitelist, truncates display messages, queues reactions, and suppresses
recently replayed interaction IDs. It also honors reduced-motion preferences.

Pet presentation is a local, versioned package catalog. A package declares its
renderer and maps every supported protocol state to a local animation state.
The desktop settings window persists validated package, size, motion, and speed
preferences in the application configuration directory and emits only those
presentation settings to the renderer. Selecting artwork never changes the
network protocol or grants an Agent additional control.

The default `alice-orbit` package uses a transparent 4-by-3 PNG atlas with
equal 362-pixel cells. Its checked-in manifest maps protocol states to local
frame indexes; the renderer never accepts an asset URL or frame program from a
network event. CSS packages remain local fallback renderers.

Pairing, HTTPS sends, WebSocket recovery, and credential access remain in the
native Rust process. The hosted Dashboard cannot invoke Tauri APIs, and the
local pet page cannot initiate network requests or read the device token.
