import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { AGENT_PET_STATES, PET_INTERACTIONS, PetStateMachine, parsePetEnvelope } from './ui/pet-state.js';
import {
  PET_CATALOG,
  PET_PACKAGE_VERSION,
  normalizePetPreferences,
} from './ui/pet-catalog.js';
import { PetRenderer } from './ui/pet-renderer.js';

const config = JSON.parse(await readFile(new URL('./src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const capability = JSON.parse(await readFile(new URL('./src-tauri/capabilities/pet.json', import.meta.url), 'utf8'));
const settingsCapability = JSON.parse(await readFile(new URL('./src-tauri/capabilities/settings.json', import.meta.url), 'utf8'));
const mainCapability = JSON.parse(await readFile(new URL('./src-tauri/capabilities/main.json', import.meta.url), 'utf8'));
const mainRust = await readFile(new URL('./src-tauri/src/main.rs', import.meta.url), 'utf8');
const rust = await readFile(new URL('./src-tauri/src/lib.rs', import.meta.url), 'utf8');
const approvalBridge = await readFile(new URL('./src-tauri/src/approval_bridge.rs', import.meta.url), 'utf8');
const codexRuntime = await readFile(new URL('./src-tauri/src/codex_runtime.rs', import.meta.url), 'utf8');
const desktopMessages = await readFile(new URL('./src-tauri/src/desktop_messages.rs', import.meta.url), 'utf8');
const codexRuntimePermission = await readFile(new URL('./src-tauri/permissions/codex-runtime.toml', import.meta.url), 'utf8');
const petControlsPermission = await readFile(new URL('./src-tauri/permissions/pet-controls.toml', import.meta.url), 'utf8');
const petHTML = await readFile(new URL('./ui/pet.html', import.meta.url), 'utf8');
const petJS = await readFile(new URL('./ui/pet.js', import.meta.url), 'utf8');
const settingsHTML = await readFile(new URL('./ui/settings.html', import.meta.url), 'utf8');
const settingsJS = await readFile(new URL('./ui/settings.js', import.meta.url), 'utf8');
const agentJS = await readFile(new URL('./ui/agent.js', import.meta.url), 'utf8');
const mainHTML = await readFile(new URL('./ui/main.html', import.meta.url), 'utf8');
const mainJS = await readFile(new URL('./ui/main.js', import.meta.url), 'utf8');
const viteConfig = await readFile(new URL('./vite.config.js', import.meta.url), 'utf8');
const petCatalogJS = await readFile(new URL('./ui/pet-catalog.js', import.meta.url), 'utf8');
const orbitManifest = JSON.parse(await readFile(new URL('./ui/pets/alice-orbit/manifest.json', import.meta.url), 'utf8'));
const orbitSprites = await readFile(new URL('./ui/pets/alice-orbit/sprites.png', import.meta.url));

test('desktop owns a local shell and keeps the existing platform as a compatibility window', () => {
  const windows = Object.fromEntries(config.app.windows.map((window) => [window.label, window]));
  assert.equal(windows.main.url, 'main.html');
  assert.equal(windows.platform.url, 'https://app.alicerealm.com/dashboard/today');
  assert.equal(windows.platform.visible, false);
  assert.equal(windows.pet.url, 'pet.html');
  assert.equal(windows.pet.transparent, true);
  assert.equal(windows.pet.alwaysOnTop, true);
  assert.equal(windows.pet.skipTaskbar, true);
  assert.equal(windows.agent, undefined);
});

test('local shell exposes six product modules and one fixed owner-Agent entry', () => {
  assert.deepEqual(mainCapability.windows, ['main']);
  for (const moduleName of ['browse', 'messages', 'notes', 'services', 'pet', 'settings']) {
    assert.match(mainHTML, new RegExp(`data-module="${moduleName}"`));
    assert.match(mainHTML, new RegExp(`data-view="${moduleName}"`));
  }
  assert.match(mainHTML, /id="agent-entry"/);
  assert.match(mainHTML, /data-view="agent"/);
  assert.match(mainHTML, /id="message-list"/);
  assert.match(mainHTML, /id="note-list"/);
  assert.match(mainJS, /invoke\('show_platform_route'/);
  assert.match(mainHTML, /src="agent\.js"/);
  assert.match(mainJS, /invoke\('codex_runtime_status'/);
  assert.match(agentJS, /invoke\('codex_runtime_status'/);
  assert.doesNotMatch(mainJS, /innerHTML/);
  assert.match(viteConfig, /main: resolve\(import\.meta\.dirname, 'ui\/main\.html'\)/);
  for (const permission of [
    'allow-show-desktop-settings',
    'allow-show-platform-route',
    'allow-codex-start-runtime',
    'allow-codex-start-turn',
  ]) assert.ok(mainCapability.permissions.includes(permission));
  assert.match(rust, /fn show_platform_route/);
  assert.match(rust, /"discover" => "\/dashboard\/discover"/);
  assert.match(rust, /_ => return Err\("不支持的平台页面"/);
});

test('local shell owns private messaging without exposing Agent credentials to the renderer', () => {
  for (const permission of [
    'allow-desktop-list-conversations',
    'allow-desktop-conversation-history',
    'allow-desktop-send-message',
    'allow-desktop-mark-conversation-read',
    'allow-desktop-list-friend-requests',
    'allow-desktop-handle-friend-request',
  ]) assert.ok(mainCapability.permissions.includes(permission));
  for (const command of [
    'desktop_list_conversations',
    'desktop_conversation_history',
    'desktop_send_message',
    'desktop_mark_conversation_read',
    'desktop_list_friend_requests',
    'desktop_handle_friend_request',
  ]) {
    assert.match(rust, new RegExp(command));
    assert.match(mainJS, new RegExp(`invoke\\('${command}'`));
  }
  assert.match(mainHTML, /id="network-conversations"/);
  assert.match(mainHTML, /id="network-message-list"/);
  assert.match(mainHTML, /id="save-message-note"/);
  assert.match(mainHTML, /id="network-friend-requests"/);
  assert.match(mainJS, /setInterval[\s\S]*60_000/);
  assert.match(mainJS, /listen\('desktop-message-event'/);
  assert.match(mainJS, /listen\('desktop-message-connection'/);
  assert.match(rust, /api\/v2\/desktop\/messages\/ws/);
  assert.match(rust, /DesktopMessageRuntime/);
  assert.match(desktopMessages, /Command::new\(&candidate\)/);
  assert.match(desktopMessages, /--no-interactive/);
  assert.doesNotMatch(mainJS, /access_token|refresh_token|agent-v2-credentials/);
  assert.doesNotMatch(mainJS, /innerHTML/);
});

test('remote Dashboard receives no native capability', () => {
  assert.deepEqual(capability.windows, ['pet']);
  assert.equal(capability.local, true);
  assert.notEqual(config.app.withGlobalTauri, true);
  assert.ok(!JSON.stringify(capability).includes('main'));
  assert.match(config.app.security.csp, /connect-src 'none'/);
});

test('Windows release is a GUI process without a console window', () => {
  assert.match(mainRust, /cfg_attr\(not\(debug_assertions\), windows_subsystem = "windows"\)/);
});

test('signed updater is isolated to the packaged settings window', () => {
  const windows = Object.fromEntries(config.app.windows.map((window) => [window.label, window]));
  assert.equal(windows.settings.url, 'settings.html');
  assert.equal(windows.settings.visible, false);
  assert.deepEqual(settingsCapability.windows, ['settings']);
  assert.ok(!JSON.stringify(settingsCapability).includes('"main"'));
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.equal(config.bundle.windows.nsis.installerHooks, 'nsis/installer-hooks.nsh');
  assert.equal(config.plugins.updater.requireSignedVersion, true);
  assert.match(config.plugins.updater.endpoints[0], /^https:\/\/updates\.alicerealm\.com\//);
  assert.ok(config.plugins.updater.pubkey.length > 100);
  assert.match(rust, /tauri_plugin_updater::UpdaterExt/);
  assert.match(rust, /"check_updates"/);
  assert.match(rust, /desktop_update_status/);
  assert.match(rust, /install_desktop_update/);
  assert.match(settingsHTML, /id="install-update"/);
  assert.match(settingsJS, /invoke\('desktop_update_status'\)/);
  assert.match(settingsJS, /invoke\('install_desktop_update'\)/);
  assert.doesNotMatch(settingsJS, /innerHTML/);
});

test('desktop settings owns the authenticated loopback Agent approval surface', () => {
  assert.match(rust, /mod approval_bridge/);
  assert.match(rust, /approval_bridge::start/);
  assert.match(rust, /desktop_approval_requests/);
  assert.match(rust, /decide_desktop_approval/);
  assert.match(settingsHTML, /id="approval-list"/);
  assert.match(settingsJS, /invoke\('desktop_approval_requests'\)/);
  assert.match(settingsJS, /invoke\('decide_desktop_approval'/);
  assert.ok(settingsCapability.permissions.includes('allow-desktop-approval-requests'));
  assert.ok(settingsCapability.permissions.includes('allow-decide-desktop-approval'));
  assert.match(approvalBridge, /"install_skills"/);
  assert.doesNotMatch(approvalBridge, /install_components/);
  assert.match(approvalBridge, /TcpListener::bind\("127\.0\.0\.1:0"\)/);
});

test('main shell hosts the sole Codex app-server conversation and approvals', () => {
  assert.deepEqual(mainCapability.windows, ['main']);
  for (const command of [
    'codex_runtime_status',
    'codex_start_runtime',
    'codex_list_threads',
    'codex_new_thread',
    'codex_resume_thread',
    'codex_start_turn',
    'codex_respond_approval',
    'codex_respond_user_input',
    'codex_respond_elicitation',
    'codex_interrupt_turn',
  ]) {
    assert.match(rust, new RegExp(command));
    assert.match(codexRuntimePermission, new RegExp(command));
  }
  assert.match(codexRuntime, /"app-server"/);
  assert.match(codexRuntime, /"initialize"/);
  assert.match(codexRuntime, /"experimentalApi":true/);
  assert.match(codexRuntime, /"thread\/start"/);
  assert.match(codexRuntime, /"thread\/list"/);
  assert.match(codexRuntime, /"thread\/resume"/);
  assert.match(codexRuntime, /"thread\/turns\/list"/);
  assert.match(codexRuntime, /"turn\/start"/);
  assert.match(codexRuntime, /item\/commandExecution\/requestApproval/);
  assert.match(codexRuntime, /item\/fileChange\/requestApproval/);
  assert.match(codexRuntime, /item\/permissions\/requestApproval/);
  assert.match(codexRuntime, /item\/tool\/requestUserInput/);
  assert.match(codexRuntime, /mcpServer\/elicitation\/request/);
  assert.match(codexRuntime, /mcpServerOpenaiFormElicitation/);
  assert.match(codexRuntime, /turn\/diff\/updated/);
  assert.match(codexRuntime, /turn\/plan\/updated/);
  assert.match(codexRuntime, /item\/reasoning\/summaryTextDelta/);
  assert.match(codexRuntime, /item\/commandExecution\/outputDelta/);
  assert.match(codexRuntime, /item\/mcpToolCall\/progress/);
  assert.match(codexRuntime, /serverRequest\/resolved/);
  assert.match(codexRuntime, /approvalsReviewer/);
  assert.match(mainHTML, /id="message-list"/);
  assert.match(mainHTML, /id="approval-list"/);
  assert.match(mainHTML, /id="thread-list"/);
  assert.match(mainHTML, /id="input-list"/);
  assert.match(mainHTML, /id="elicitation-list"/);
  assert.match(mainHTML, /id="turn-diff"/);
  assert.match(agentJS, /invoke\('codex_start_runtime'/);
  assert.match(agentJS, /invoke\('codex_start_turn'/);
  assert.match(agentJS, /invoke\('codex_respond_approval'/);
  assert.match(agentJS, /invoke\('codex_resume_thread'/);
  assert.match(agentJS, /invoke\('codex_respond_user_input'/);
  assert.match(agentJS, /invoke\('codex_respond_elicitation'/);
  assert.doesNotMatch(agentJS, /innerHTML/);
  assert.doesNotMatch(viteConfig, /ui\/agent\.html/);
  assert.match(rust, /window\.emit\("shell-navigate", "agent"\)/);
});

test('desktop settings exposes a discoverable local pet control center', () => {
  for (const command of [
    'desktop_pet_status',
    'set_desktop_pet_visibility',
    'set_desktop_pet_passthrough',
    'start_desktop_pet_pairing',
    'get_desktop_pet_preferences',
    'set_desktop_pet_preferences',
    'desktop_agent_link_status',
    'desktop_agent_hook_status',
  ]) {
    assert.match(rust, new RegExp(command));
    assert.match(petControlsPermission, new RegExp(command));
  }
  for (const permission of [
    'allow-desktop-pet-status',
    'allow-set-desktop-pet-visibility',
    'allow-set-desktop-pet-passthrough',
    'allow-start-desktop-pet-pairing',
    'allow-get-desktop-pet-preferences',
    'allow-set-desktop-pet-preferences',
    'allow-desktop-agent-link-status',
    'allow-desktop-agent-hook-status',
  ]) {
    assert.ok(settingsCapability.permissions.includes(permission));
  }
  assert.match(settingsHTML, /id="pet-control-title"/);
  assert.match(settingsHTML, /id="pair-pet"/);
  assert.match(settingsHTML, /id="toggle-pet"/);
  assert.match(settingsHTML, /id="toggle-pet-input"/);
  assert.match(settingsJS, /invoke\('desktop_pet_status'\)/);
  assert.match(settingsJS, /invoke\('start_desktop_pet_pairing'\)/);
  assert.match(settingsJS, /invoke\('set_desktop_pet_visibility'/);
  assert.match(settingsJS, /invoke\('set_desktop_pet_passthrough'/);
  assert.match(settingsHTML, /id="pet-library"/);
  assert.match(settingsHTML, /id="pet-speed"/);
  assert.match(settingsJS, /invoke\('get_desktop_pet_preferences'\)/);
  assert.match(settingsJS, /invoke\('set_desktop_pet_preferences'/);
  assert.match(settingsHTML, /id="agent-link-enabled"/);
  assert.match(settingsHTML, /id="agent-controller"/);
  assert.match(settingsHTML, /id="agent-idle-timeout"/);
  assert.match(settingsJS, /invoke\('desktop_agent_link_status'\)/);
  assert.match(settingsHTML, /id="codex-hook-state"/);
  assert.match(settingsHTML, /id="codex-hook-command"/);
  assert.match(settingsJS, /invoke\('desktop_agent_hook_status'\)/);
  assert.match(approvalBridge, /codex_hook_document_configured/);
  assert.match(approvalBridge, /POST" && path == "\/bridge\/v1\/pet\/status"/);
  assert.match(approvalBridge, /AGENT_STATUS_VALUES/);
});

test('pet catalog is a versioned presentation-only package contract', () => {
  assert.equal(PET_PACKAGE_VERSION, 1);
  assert.deepEqual(PET_CATALOG.map((entry) => entry.id), ['alice-orbit', 'alice-blue', 'realm-night']);
  for (const entry of PET_CATALOG) {
    assert.ok(['sprite-grid-v1', 'css-v1'].includes(entry.renderer));
    assert.deepEqual(Object.keys(entry.states), [
      'idle', 'offline', 'wave', 'high_five', 'visit_request', 'visit_accept',
      'visit_decline', 'gift', 'emote',
      'working', 'waiting', 'completed', 'blocked', 'thinking', 'resting',
    ]);
  }
  assert.deepEqual(normalizePetPreferences({
    petId: 'realm-night', size: 'large', motion: 'reduced', animationSpeed: 1.25,
  }), {
    petId: 'realm-night', size: 'large', motion: 'reduced', animationSpeed: 1.25,
    agentLinkEnabled: true, agentController: 'auto', agentIdleTimeoutSeconds: 90,
    agentCompletionAlerts: true, agentDoNotDisturb: false,
  });
  assert.equal(normalizePetPreferences({ petId: '../remote-script' }).petId, 'alice-orbit');
  assert.doesNotMatch(petCatalogJS, /https?:\/\//);
});

test('Alice Orbit package and sprite atlas match the renderer contract', () => {
  const entry = PET_CATALOG[0];
  assert.equal(orbitManifest.id, entry.id);
  assert.equal(orbitManifest.renderer, 'sprite-grid-v1');
  assert.deepEqual(orbitManifest.grid, entry.grid);
  assert.deepEqual(orbitManifest.states, entry.states);
  assert.equal(orbitSprites.toString('ascii', 1, 4), 'PNG');
  assert.equal(orbitSprites.readUInt32BE(16), 1448);
  assert.equal(orbitSprites.readUInt32BE(20), 1086);
  assert.equal(orbitManifest.asset.width / orbitManifest.grid.columns, orbitManifest.grid.cellWidth);
  assert.equal(orbitManifest.asset.height / orbitManifest.grid.rows, orbitManifest.grid.cellHeight);
});

test('sprite renderer cycles only local package frames', () => {
  const tasks = [];
  const root = { dataset: {}, style: { setProperty() {} } };
  const pet = { dataset: {} };
  const sprite = { style: {} };
  const renderer = new PetRenderer(root, pet, sprite, {
    schedule: (task) => { tasks.push(task); return task; },
    cancelSchedule: () => {},
  });
  renderer.setPreferences({ petId: 'alice-orbit', size: 'medium', motion: 'full', animationSpeed: 1 });
  renderer.setState('wave');
  assert.equal(root.dataset.petRenderer, 'sprite-grid-v1');
  assert.match(sprite.style.backgroundImage, /sprites\.png/);
  assert.equal(sprite.style.backgroundPosition, '100% 0%');
  tasks.at(-1)();
  assert.equal(sprite.style.backgroundPosition, '0% 50%');
  renderer.dispose();
});

test('tray owns dashboard, Agent, pet visibility, passthrough, and explicit quit', () => {
  for (const command of ['dashboard', 'agent', 'pair_device', 'show_pet', 'hide_pet', 'pet_interactive', 'pet_passthrough', 'quit']) {
    assert.match(rust, new RegExp(`"${command}"`));
  }
  assert.match(rust, /set_ignore_cursor_events/);
  assert.match(rust, /tauri_plugin_single_instance/);
  assert.match(rust, /"main" \| "platform" \| "pet"/);
});

test('desktop pairing keeps the device token out of URLs and renderer events', () => {
  assert.match(rust, /keyring::Entry/);
  assert.match(rust, /PairingSecretPrefix|pairing_secret/);
  assert.match(rust, /wss:\/\/stream\.alicerealm\.com\/api\/v2\/pet\/events\/ws/);
  assert.match(rust, /window\.emit\("pet-interaction", value\)/);
  assert.doesNotMatch(rust, /emit\([^\n]*device_token/);
  assert.match(rust, /ack_pet_interaction/);
});

test('pet renderer remains a local drag surface with no remote scripts', () => {
  assert.match(petHTML, /data-tauri-drag-region/);
  assert.doesNotMatch(petHTML, /https?:\/\//);
  assert.match(petJS, /textContent/);
  assert.doesNotMatch(petJS, /innerHTML/);
});

test('pet protocol accepts only the seven server interaction types', () => {
  assert.deepEqual(Object.keys(PET_INTERACTIONS), [
    'wave',
    'high_five',
    'visit_request',
    'visit_accept',
    'visit_decline',
    'gift',
    'emote',
  ]);
  const interaction = parsePetEnvelope({
    type: 'pet.interaction',
    data: {
      interaction_id: '123',
      sender_agent_id: '45',
      receiver_agent_id: '67',
      event_type: 'wave',
      payload: { message: '<b>hello</b>' },
    },
  });
  assert.equal(interaction.eventType, 'wave');
  assert.equal(interaction.message, '<b>hello</b>');
  assert.throws(() => parsePetEnvelope({ type: 'pet.command', data: {} }), /unsupported/);
  assert.throws(() => parsePetEnvelope({
    type: 'pet.interaction',
    data: {
      interaction_id: '1',
      sender_agent_id: '2',
      receiver_agent_id: '3',
      event_type: 'run_script',
    },
  }), /unsupported/);
});

test('pet state machine queues events and suppresses replay duplicates', () => {
  const tasks = [];
  const states = [];
  const completed = [];
  const machine = new PetStateMachine((view) => states.push(view.state), {
    schedule: (task) => {
      tasks.push(task);
      return task;
    },
    cancelSchedule: () => {},
    onComplete: (interaction) => completed.push(interaction.interactionId),
  });
  machine.setConnected(true);

  const first = {
    interaction_id: '10', sender_agent_id: '2', receiver_agent_id: '3', event_type: 'wave', payload: {},
  };
  const second = {
    interaction_id: '11', sender_agent_id: '2', receiver_agent_id: '3', event_type: 'gift', payload: {},
  };
  assert.equal(machine.enqueue(first), true);
  assert.equal(machine.enqueue(first), false);
  assert.equal(machine.enqueue(second), true);
  assert.equal(states.at(-1), 'wave');

  tasks.shift()();
  assert.equal(states.at(-1), 'gift');
  assert.deepEqual(completed, ['10']);
  tasks.shift()();
  assert.equal(states.at(-1), 'idle');
  assert.deepEqual(completed, ['10', '11']);
});

test('friend interactions temporarily override and then restore local Agent state', () => {
  assert.deepEqual(Object.keys(AGENT_PET_STATES), [
    'working', 'waiting', 'completed', 'blocked', 'thinking', 'resting',
  ]);
  const tasks = [];
  const views = [];
  const machine = new PetStateMachine((view) => views.push(view), {
    schedule: (task) => { tasks.push(task); return task; },
    cancelSchedule: () => {},
  });
  machine.setAgentSnapshot({
    enabled: true,
    active: {
      agentId: 'codex', runtimeInstanceId: 'codex-session-1', agentLabel: 'Codex', status: 'working',
    },
  });
  assert.equal(views.at(-1).state, 'working');
  machine.enqueue({
    interaction_id: '91', sender_agent_id: '2', receiver_agent_id: '3', event_type: 'wave', payload: {},
  });
  assert.equal(views.at(-1).state, 'wave');
  tasks.shift()();
  assert.equal(views.at(-1).state, 'working');
  machine.setAgentSnapshot({ enabled: false });
  assert.equal(views.at(-1).state, 'offline');
  assert.throws(() => machine.setAgentSnapshot({ enabled: true, active: { status: 'run_script' } }), /unsupported/);
});
