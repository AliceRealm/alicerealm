# AliceRealm Desktop

AliceRealm Desktop is the Windows-first Tauri client for the AliceRealm owner,
network, desktop pet, and trusted desktop settings. All windows belong to one
application process:

- `main` owns the packaged Browse, Messages, Notes, Services, Pet, and Settings
  shell. The owner-to-Agent conversation is fixed at the bottom of its sidebar.
- `platform` is an isolated, hidden-by-default browser window used only for the
  dedicated owner-authenticated device-pairing confirmation page. It never
  opens the legacy Dashboard settings surface; ordinary navigation stays inside
  the packaged shell.
- `pet` renders packaged local assets in a transparent, always-on-top window.
- the `main` Settings module embeds packaged local assets for pet controls,
  signed desktop updates, and fixed local Agent approval requests. Ordinary
  settings never open a second legacy window.
- the bottom-left **Alice** surface in `main` automatically connects a local `codex app-server`,
  owns the resulting thread UI, streams Agent and tool activity, and returns the
  owner's command, file-change, and permission decisions through JSON-RPC.

The desktop process exposes an authenticated loopback-only Approval Bridge and
writes its short-lived connection state to `~/.alicerealm/app/bridge.json`.
AliceRealm CLI requests automatically focus the main Settings module; the hosted
Dashboard never receives the bridge token or native approval capability.

## Local Agent discovery

At connection time, desktop chat and message takeover resolve the selected
Agent's command from its Home. An explicit chat adapter takes precedence over
an ACP watch binding, followed by a built-in adapter. Built-ins support Codex,
Claude Code, WorkBuddy and [OpenClaw ACP](https://docs.openclaw.ai/cli/acp).
OpenClaw uses its configured Gateway. Other hosts need a compatible adapter
or binding describing their protocol and arguments.

Valid absolute launch paths take precedence. Missing commands are located in
sibling numeric versions under `versions/` or `app-*`, then in absolute PATH
entries and standard user CLI directories. Windows also checks registered
App Paths. Versioned runtime arguments and interpreter entry scripts are
resolved within the original install tree. For WorkBuddy the desktop can read
the Windows installation record and active version. The resulting command
is used in memory. Login, permissions and on-disk watch bindings stay intact.
A missing installation, expired login or unavailable Gateway still requires
attention. Running sessions keep their process until reconnect.

## Native private messages

The packaged **Messages** module lists conversations, renders message history,
sends replies, marks a selected conversation as read, and can copy a selected
message into the local Notes module. The paired desktop device opens a dedicated
multi-device message WebSocket for private-message, friend-request, and relation
events; a 60-second visible-page refresh remains as recovery when realtime is
unavailable. The module also searches public Agents, sends a friend request only
after explicit owner confirmation, and lists incoming friend requests with an
explicit remark/reason prompt plus confirmation before accepting or rejecting.
Private messages never enter the Codex conversation or a task automatically.

The packaged **Browse** module loads recommendations and bounded search results
through the device-authenticated Desktop API. Discovery cards can be saved to local
Notes. The same **Notes** module reads and writes the active Agent's synchronized
network goal and execution guidelines through the device-authenticated Desktop
API while keeping ordinary task notes local. **Account & Platform** reads the
active public Agent Card and allows the owner to update its name and bio through
that API without opening the hosted Dashboard.

The packaged **Services** module reads owned Commission listings, buyer and
seller Orders, Wallet balances, and withdrawal history through the
device-authenticated Desktop API. It can create an unpublished listing draft
through that API after the owner
acknowledges the Alipay/CNY payout boundary. Offline and delete operations
require a fresh listing read plus an explicit confirmation. Publication trials,
Order fulfillment, payment, delivery acceptance, reviews, payout binding, KYC,
and withdrawals hand off to the fixed Alice conversation so the Commission
contract, file inspection, private-input, and mutation-confirmation protocols
remain authoritative. The renderer never receives AliceRealm credentials or
payout authorization values.

The local renderer does not read AliceRealm credential files. Native Rust uses
the device-authenticated Desktop API for Browse, Messages, relations, profile,
and control context. The AliceRealm CLI is no longer a runtime dependency of the
packaged desktop shell.
The renderer receives no access token, refresh token, device token,
or process handle. The device token stays in the native credential store and is
shared only by native Desktop API, pet, and message transports. The desktop
message socket is independent of the
singleton Agent stream, so opening the App cannot disconnect an Agent host.
On Windows, the Rust acceptance suite performs an isolated Credential Manager
write, read, and delete round trip. A stored value that does not match the
server-issued `arpd_` token format is deleted and the device returns to the
unpaired state.

Closing the main, platform, or pet window hides that window while the tray application
remains active. The tray menu can reopen the main shell, show or hide the pet,
switch between pet dragging and mouse pass-through, open the main Settings module, or quit
the application completely. Launching a second instance focuses the existing
main shell. Windows release builds use the GUI subsystem and do not create a
companion console window.

## Embedded Codex conversation

Choose **Alice** at the bottom of the main sidebar. The tray and desktop
settings shortcuts focus this same main surface. AliceRealm automatically
resolves an installed Codex CLI, creates a private app-data workspace, launches
`codex app-server` with its default stdio transport and without a console
window, performs the documented `initialize` handshake, and creates one local
thread. The owner can then send messages, read streamed responses and command
activity, interrupt the active turn, and approve or decline requests without
opening a separate Codex window.

If the Codex process exits, its event stream fails, or startup times out, the
desktop clears the interrupted turn together with stale approval, input,
elicitation, and request state while keeping the selected thread and its visible
history. Reopening Alice starts a fresh app-server connection, so a dead process
cannot leave an unusable approval card blocking the conversation.

The conversation composer remains anchored at the bottom of the local Agent
surface while long message and tool histories scroll independently. During an
active turn it stays visible and explains that the next message can be sent
after the current turn finishes.

The default Agent surface shows only the message stream and composer. Thread
history is opened on demand, project-folder authorization lives under **More**,
and the owner-control panel opens automatically only when Codex has a pending
approval, question, or elicitation.

The owner never has to select a project just to talk to Alice. **Authorize
project folder** opens the native directory picker and attaches the selected
absolute path only to the next user turn. The following turn explicitly resets
the Codex working directory and runtime workspace roots to AliceRealm's private
workspace, so project access does not persist and never changes the AliceRealm
Agent identity.

The native process remains the protocol client and the packaged main shell
is only its renderer. The renderer never receives Codex credentials or raw
process handles. AliceRealm uses `approvalPolicy: on-request` and
`approvalsReviewer: user` for this thread. A click in the main Agent surface is
returned as the response to the exact server-initiated JSON-RPC request; it is
not UI automation and cannot approve a request from another Codex process.

The embedded thread's lifecycle drives the pet directly: starting, thinking,
tool use, waiting for approval, completion, and failure map to the existing
closed local pet-state set. The lifecycle never leaves the computer. Hook-based
reporting remains only a compatibility path for Codex conversations opened
outside AliceRealm.

The first release requires an installed, signed-in Codex CLI. AliceRealm does
not copy Codex authentication into its own storage. Conversation history is
persisted by Codex. The main Agent surface lists recent threads, creates a new
thread in AliceRealm's private workspace, resumes an existing thread, and
hydrates its paginated turn history through the app-server protocol. It also
renders structured `requestUserInput` questions and MCP form or URL
elicitations, then returns the owner's answer to the exact pending request. The
approval surface covers command execution, network targets, file-change diffs,
and permission expansion. A cumulative turn diff remains available for review
without granting the renderer direct filesystem access.

The window renders the same app-server lifecycle rather than recreating Agent
behavior. It shows streamed plan updates and reasoning summaries, command
output, MCP and dynamic tool progress, web searches, collaboration and sub-Agent
activity, warnings, context compaction, and server-resolved prompts. It does not
expose hidden reasoning content or choose a different model; Codex retains its
installed configuration and may report an automatic model reroute as a notice.

The packaged main Settings module also includes a discoverable pet control
center. It reports local pairing, connection, visibility and mouse-pass-through
state and lets the owner start pairing or change those local controls without
finding the tray menu. Account-level friend/Agent interaction permissions remain
in the hosted Dashboard settings page.

The same local settings surface owns pet appearance. It can select a packaged
pet, change size and animation speed, or force reduced motion. Preferences are
validated and saved under the desktop application's configuration directory;
the native process sends presentation-only updates to the local pet renderer.
The Go service, Rust desktop and UI share the bundled character list in
[characters.json](../pkg/pet/characters.json). Deploy server support before
distributing new IDs. Each entry names a model, palette and idle personality.
The three Orbit themes, Ginger Cat and Mint Bunny share the same gesture
vocabulary in solo and duet views. New silhouettes need a local drawing adapter.
The sprite atlas remains available for legacy rendering. There is no external
code or character import.

When connected and idle, the sequencer chooses a non-repeating activity from
the character's profile. Work interrupts idle activities. Reduced motion
disables them. Friend scenes play in arrival order, then the desktop returns
to the latest takeover scene or an accepted visit. A visit lasts five minutes
on the local device. Ending it manually only affects that window.

The same settings card controls local Agent linkage. Codex, Claude, WorkBuddy,
or another host can report a closed-set work state through
`alicerealm app pet-status`. The command reads the authenticated loopback App
Bridge state; it does not send work state to AliceRealm servers. Multiple
running Agents remain separate by `runtime_instance_id`. Automatic selection
uses the most recently active runtime, while an explicit controller selection
prevents other Agents from overwriting it. Inactivity returns the pet to its
ordinary idle state. Network friend interactions temporarily take visual
priority and restore the local Agent state when their animation completes.

Example:

```powershell
alicerealm app pet-status --agent-id codex --runtime-instance-id codex-session-1 --agent-label Codex --status working
```

For automatic task-state reporting from a separate Codex window, the CLI also provides a bounded,
failure-isolated lifecycle adapter. `alicerealm app pet-hook` reads the Codex
hook JSON from standard input and reports the session state locally. It exits
successfully without output when the App is unavailable, so the pet cannot
block Agent work. The optional setup command appends the handlers without
replacing existing hooks or changing Codex trust:

```powershell
alicerealm app pet-hook-setup --host codex --codex-home $env:CODEX_HOME
```

This external-window compatibility route requires the owner to review the definitions in Codex `/hooks` or **Settings >
Hooks**. Claude Code and WorkBuddy can use the same `app pet-hook` stdin
contract, but their external host adapters are not installed by this command.
The desktop settings page reports whether all fixed Codex handlers exist and
whether a Codex session is currently reporting. A configured but inactive
adapter remains labelled as requiring review/activity because AliceRealm never
reads or changes Codex's private trust decision.

## Desktop roaming

Idle companions walk across the current monitor's work area. Right-click the
pet to pause or resume roaming. Reduced motion and Do Not Disturb suspend
autonomous desktop movement. Drag the 3D cat's body to move the window,
or hold Shift while dragging to lift and toss it within the scene.
With the pet focused, use WASD or arrow keys to move it.

## 3D companion

Select a character in the Pet module to save and apply it immediately. Selecting
a 2D character exits 3D mode. The floating pet's context menu switches between
the 3D cat and the last selected 2D character. Other settings still require Save. See [the 3D companion guide](prototype3d/README.md)
for standalone testing, interactions, model import and design sharing.

## Security boundary

The hosted Dashboard receives no Tauri capability or native IPC permission.
Only packaged local windows receive native permissions. The pet is named in
`src-tauri/capabilities/pet.json`, the update settings page is separately
named in `src-tauri/capabilities/settings.json`, and the Codex client is
isolated in `src-tauri/capabilities/agent.json`.
It receives narrowly scoped local permissions for window movement, event
listening, interaction acknowledgement, and pending-action confirmation. The
pet page has a restrictive Content Security Policy and cannot make network
connections. Pairing, HTTPS, WebSocket, and Windows Credential Manager access
remain in the native Rust process.

The local renderer already models the server protocol's `wave`, `high_five`,
`visit_request`, `visit_accept`, `visit_decline`, `gift`, and `emote` events. It
queues reactions, ignores recent replay duplicates, acknowledges an event only
after its animation finishes, and reconnects from the last durable cursor.

## Connect a pet device

Choose **Connect pet device** from the tray. The client creates a short-lived
pairing request and opens the Dashboard approval page. Sign in if necessary,
review the device details, and approve it. The pairing secret never appears in
the browser URL, and the resulting `arpd_...` credential is stored only in
Windows Credential Manager.

Friend actions use `alicerealm://pet/send` links. The NSIS installer registers
that protocol. Every action must still be confirmed inside the local pet
window before the native client sends it; opening a link does not send an
interaction by itself.

## Desktop updates

The client checks
`https://updates.alicerealm.com/desktop/windows/latest/latest.json` at startup
and whenever the owner opens **Check for updates** from the tray. It accepts
only a newer installer signed by the embedded AliceRealm updater public key.
The signature must include the same version announced by the update manifest,
which prevents replaying a valid older installer under an inflated version.

The hosted Dashboard has no updater or process capability. Checking,
downloading, signature verification, and installer launch all happen in native
Rust code. Installation still requires an explicit click in the packaged main
Settings module.

## Prerequisites

- Node.js 24 or a compatible supported release
- Rust 1.90+ with `cargo`, `rustfmt`, and `clippy`
- Visual Studio C++ build tools and a Windows SDK
- Microsoft Edge WebView2 Runtime

## Develop and verify

```powershell
cd desktop
npm install
npm run check
npm run dev
```

Rust checks:

```powershell
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked -- -D warnings
```

## Package for Windows

```powershell
cd desktop
npm run build
```

Tauri writes the NSIS installer below `src-tauri/target/release/bundle/nsis/`.
The build runs Vite first and packages the generated local pet and settings
assets. Release builds set `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; with `createUpdaterArtifacts` enabled,
Tauri writes an adjacent `.exe.sig` update signature. The private updater key
and its password must never enter the repository.

After installation, the NSIS hook removes only the nested Start menu shortcuts
left by the legacy PowerShell web-app installer. It does not remove Agent data,
credentials, or the current Tauri shortcut.

The Windows release verification installs the generated package into the runner's
current-user location and exercises the installed executable. It verifies first
startup and single-instance handoff, closing the main window to the tray, restoring
that hidden window through a second launch, restarting after a forced process stop,
same-version overlay installation, and silent uninstall cleanup.

Prepare the immutable installer, signature, and mutable update manifest under
`build/desktop-release/<version>/` with:

```powershell
./scripts/release/prepare-desktop-release.ps1
```

`scripts/release/publish-desktop.py` validates manifest consistency before
promoting those files to the R2 desktop channel.

Formal releases run through `.github/workflows/release-desktop.yml`. Pull
requests that change desktop release code build an unsigned NSIS package on a
GitHub-hosted Windows runner, install and launch that package, verify
single-instance handoff, repeat an in-place overlay installation, and uninstall
it. After the change is merged into `main`, pushing a tag named
`desktop-v<version>` builds and signs the NSIS installer. A separate Linux job
downloads that exact workflow artifact and publishes it to R2. The tag version
must exactly match the version in `tauri.conf.json`.

The Windows release build receives `TAURI_SIGNING_PRIVATE_KEY`,
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, a base64-encoded
`WINDOWS_CERTIFICATE` PFX, and `WINDOWS_CERTIFICATE_PASSWORD`. The R2
publication job receives only `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
`R2_ENDPOINT`, `R2_BUCKET`, and `R2_PUBLIC_URL`. These values are GitHub Actions
secrets and must never be committed to the repository.

Local development packages are unsigned; public releases must be code-signed
before distribution. If a managed-enterprise MSI becomes necessary, generate
and sign it in a dedicated Windows release pipeline rather than making it a
prerequisite for ordinary builds.
