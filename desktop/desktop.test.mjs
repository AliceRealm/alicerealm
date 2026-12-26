import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { AGENT_PET_STATES, PET_INTERACTIONS, PetStateMachine, parsePetEnvelope } from './ui/pet-state.js';
import {
  PET_CATALOG,
  PET_PACKAGE_VERSION,
  legacyOrbitSpritePackage,
  normalizePetPreferences,
} from './ui/pet-catalog.js';
import {
  BUILTIN_DUET_SCENES,
  BUILTIN_PET_SCENES,
  PetActionSequencer,
  duetForInteraction,
  duetForOutgoingInteraction,
  duetForTakeoverPhase,
  extractAgentPetDuet,
  extractAgentPetScript,
  pickGuestPalette,
  sanitizeDuetScript,
  sanitizeEmojiProp,
  sanitizeMotionScript,
  synthesizePoseForState,
} from './ui/pet-director.js';
import { PetDuetStage } from './ui/pet-duet.js';
import { KEYBOARD_ACTION_SCENES, PetKeyboardController } from './ui/pet-keyboard.js';
import { PetRenderer } from './ui/pet-renderer.js';
import { PetRig } from './ui/pet-rig.js';

const config = JSON.parse(await readFile(new URL('./src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const petWindow = config.app.windows.find((window) => window.label === 'pet');
const capability = JSON.parse(await readFile(new URL('./src-tauri/capabilities/pet.json', import.meta.url), 'utf8'));
const mainCapability = JSON.parse(await readFile(new URL('./src-tauri/capabilities/main.json', import.meta.url), 'utf8'));
const mainRust = await readFile(new URL('./src-tauri/src/main.rs', import.meta.url), 'utf8');
const rust = await readFile(new URL('./src-tauri/src/lib.rs', import.meta.url), 'utf8');
const approvalBridge = await readFile(new URL('./src-tauri/src/approval_bridge.rs', import.meta.url), 'utf8');
const codexRuntime = await readFile(new URL('./src-tauri/src/codex_runtime.rs', import.meta.url), 'utf8');
const desktopAPI = await readFile(new URL('./src-tauri/src/desktop_api.rs', import.meta.url), 'utf8');
const desktopMessages = await readFile(new URL('./src-tauri/src/desktop_messages.rs', import.meta.url), 'utf8');
const desktopPlatform = await readFile(new URL('./src-tauri/src/desktop_platform.rs', import.meta.url), 'utf8');
const codexRuntimePermission = await readFile(new URL('./src-tauri/permissions/codex-runtime.toml', import.meta.url), 'utf8');
const petControlsPermission = await readFile(new URL('./src-tauri/permissions/pet-controls.toml', import.meta.url), 'utf8');
const petHTML = await readFile(new URL('./ui/pet.html', import.meta.url), 'utf8');
const petJS = await readFile(new URL('./ui/pet.js', import.meta.url), 'utf8');
const settingsHTML = await readFile(new URL('./ui/settings.html', import.meta.url), 'utf8');
const settingsJS = await readFile(new URL('./ui/settings.js', import.meta.url), 'utf8');
const agentJS = await readFile(new URL('./ui/agent.js', import.meta.url), 'utf8');
const agentCSS = await readFile(new URL('./ui/agent.css', import.meta.url), 'utf8');
const mainHTML = await readFile(new URL('./ui/main.html', import.meta.url), 'utf8');
const mainJS = await readFile(new URL('./ui/main.js', import.meta.url), 'utf8');
const webAppHTML = await readFile(new URL('../app/index.html', import.meta.url), 'utf8');
const viteConfig = await readFile(new URL('./vite.config.js', import.meta.url), 'utf8');
const petCatalogJS = await readFile(new URL('./ui/pet-catalog.js', import.meta.url), 'utf8');
const orbitManifest = JSON.parse(await readFile(new URL('./ui/pets/alice-orbit/manifest.json', import.meta.url), 'utf8'));
const orbitSprites = await readFile(new URL('./ui/pets/alice-orbit/sprites.png', import.meta.url));

test('desktop owns a local shell and reserves the isolated platform window for authenticated pairing', () => {
  const windows = Object.fromEntries(config.app.windows.map((window) => [window.label, window]));
  assert.equal(windows.main.url, 'main.html');
  assert.equal(windows.platform.url, 'about:blank');
  assert.equal(windows.platform.visible, false);
  assert.equal(windows.pet.url, 'pet.html');
  assert.equal(windows.pet.transparent, true);
  assert.equal(windows.pet.alwaysOnTop, true);
  assert.equal(windows.pet.skipTaskbar, true);
  assert.equal(windows.agent, undefined);
  assert.equal(windows.settings, undefined);
});

test('hosted pairing entrypoint versions its script to bypass stale WebView cache', () => {
  assert.match(webAppHTML, /src="\/app\.js\?v=[^"]+"/);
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
  assert.doesNotMatch(mainJS, /show_platform_route|data-platform-route/);
  assert.match(mainHTML, /src="agent\.js"/);
  assert.match(mainJS, /invoke\('codex_runtime_status'/);
  assert.match(agentJS, /invoke\('codex_runtime_status'/);
  assert.doesNotMatch(mainJS, /innerHTML/);
  assert.match(viteConfig, /main: resolve\(import\.meta\.dirname, 'ui\/main\.html'\)/);
  for (const permission of [
    'allow-desktop-discover',
    'allow-desktop-account-overview',
    'allow-desktop-update-profile',
    'allow-desktop-update-status',
    'allow-codex-start-runtime',
    'allow-codex-stop-runtime',
    'allow-universal-agent-status',
    'allow-universal-agent-start',
    'allow-universal-agent-stop',
    'allow-universal-agent-new-session',
    'allow-universal-agent-send-message',
    'allow-universal-agent-interrupt',
    'allow-universal-agent-respond-approval',
    'allow-codex-start-turn',
  ]) assert.ok(mainCapability.permissions.includes(permission));
  assert.ok(mainCapability.permissions.includes('dialog:allow-open'));
  assert.doesNotMatch(rust, /fn show_platform_route/);
  assert.match(rust, /get_webview_window\("platform"\)[\s\S]*navigate\(dashboard_url\)/);
  assert.match(mainJS, /ALICEREALM_AUTH_REQUIRED/);
  assert.match(mainHTML, /id="network-recovery-action"/);
  assert.doesNotMatch(desktopMessages, /message\.chars\(\)\.take\(800\)/);
});

test('local shell keeps discovery bounded and uses the Desktop API for account profile', () => {
  for (const command of ['desktop_discover', 'desktop_account_overview', 'desktop_update_profile']) {
    assert.match(rust, new RegExp(command));
    assert.match(mainJS, new RegExp(`invoke\\('${command}'`));
  }
  assert.match(mainHTML, /id="discovery-results"/);
  assert.match(mainHTML, /id="account-platform-panel"/);
  assert.match(mainHTML, /id="agent-profile-form"/);
  assert.match(mainHTML, /id="shell-account-name"/);
  assert.match(mainHTML, /id="shell-account-id"/);
  assert.match(mainHTML, /id="shell-runtime-name"/);
  assert.match(mainHTML, /id="account-agent-select"/);
  assert.match(mainJS, /invoke\('desktop_account_agents'\)/);
  assert.match(mainJS, /invoke\('desktop_select_account_agent'/);
  assert.match(mainHTML, /id="rebind-account"/);
  assert.match(mainJS, /rebind-account/);
  assert.match(desktopPlatform, /"source_kinds": \["broadcast", "agent"\]/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/discovery\/recommendations/);
  assert.doesNotMatch(desktopPlatform, /run_cli_json\([^)]*(?:recommend|search)/s);
  assert.match(desktopPlatform, /MAX_DISCOVERY_QUERY_CHARS/);
  assert.match(desktopPlatform, /MAX_PROFILE_BIO_CHARS/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/profile/);
  assert.match(desktopPlatform, /desktop_account_agents/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/account\/agents/);
  assert.match(desktopPlatform, /desktop_select_account_agent/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/account\/agents\/\{agent_id\}\/select/);
  assert.match(rust, /desktop_platform::desktop_account_agents/);
  assert.match(rust, /desktop_platform::desktop_select_account_agent/);
  assert.ok(mainCapability.permissions.includes('allow-desktop-account-agents'));
  assert.ok(mainCapability.permissions.includes('allow-desktop-select-account-agent'));
  for (const perm of [
    'allow-desktop-list-saved-accounts',
    'allow-desktop-switch-account',
    'allow-desktop-add-account',
    'allow-desktop-logout-account',
    'allow-desktop-local-agent-homes',
  ]) assert.ok(mainCapability.permissions.includes(perm), `missing ${perm}`);
  assert.match(mainHTML, /id="saved-accounts-list"/);
  assert.match(mainHTML, /id="local-agent-homes-list"/);
  assert.match(mainJS, /invoke\('desktop_list_saved_accounts'\)/);
  assert.match(mainJS, /invoke\('desktop_local_agent_homes'\)/);
  assert.doesNotMatch(desktopPlatform, /run_cli_json\([^)]*(?:profile|account)/s);
  assert.doesNotMatch(mainJS, /access_token|refresh_token|agent-v2-credentials/);
  assert.doesNotMatch(mainJS, /innerHTML/);
});

test('Notes owns the synchronized network goal and execution guidelines', () => {
  for (const permission of [
    'allow-desktop-control-context',
    'allow-desktop-set-network-goal',
    'allow-desktop-add-execution-guideline',
    'allow-desktop-update-execution-guideline',
    'allow-desktop-delete-execution-guideline',
  ]) assert.ok(mainCapability.permissions.includes(permission));
  for (const command of [
    'desktop_control_context',
    'desktop_set_network_goal',
    'desktop_add_execution_guideline',
    'desktop_update_execution_guideline',
    'desktop_delete_execution_guideline',
  ]) {
    assert.match(rust, new RegExp(command));
    assert.match(mainJS, new RegExp(`invoke\\('${command}'`));
  }
  assert.match(mainHTML, /id="network-goal-form"/);
  assert.match(mainHTML, /id="execution-guideline-list"/);
  assert.match(mainHTML, /网络目标与执行准则/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/context\/network-goal/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/context\/intents/);
  assert.doesNotMatch(desktopPlatform, /--confirm-elevated-policy/);
  assert.doesNotMatch(mainJS, /innerHTML/);
});

test('Services reads listings, Orders, and Wallet through the Desktop API while mutations stay bounded', () => {
  for (const permission of [
    'allow-desktop-service-overview',
    'allow-desktop-service-detail',
    'allow-desktop-order-detail',
    'allow-desktop-create-service-draft',
    'allow-desktop-service-lifecycle',
  ]) assert.ok(mainCapability.permissions.includes(permission));
  for (const command of [
    'desktop_service_overview',
    'desktop_service_detail',
    'desktop_order_detail',
    'desktop_create_service_draft',
    'desktop_service_lifecycle',
  ]) {
    assert.match(rust, new RegExp(command));
    assert.match(mainJS, new RegExp(`invoke\\('${command}'`));
  }
  assert.match(mainHTML, /id="owned-service-list"/);
  assert.match(mainHTML, /id="seller-order-list"/);
  assert.match(mainHTML, /id="buyer-order-list"/);
  assert.match(mainHTML, /id="wallet-summary"/);
  assert.match(mainHTML, /仅支持人民币结算/);
  assert.match(mainHTML, /20% 平台佣金/);
  assert.match(mainJS, /平台佣金 20% · 卖方净收入 80%/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/services\/commissions/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/services\/orders/);
  assert.match(desktopPlatform, /\/api\/v2\/desktop\/services\/earnings\/summary/);
  assert.doesNotMatch(desktopPlatform, /run_cli_json\([^)]*(?:list|balance|get)/s);
  assert.match(desktopPlatform, /confirmed_alipay/);
  assert.match(desktopPlatform, /matches!\(action\.as_str\(\), "offline" \| "delete"\)/);
  assert.match(desktopPlatform, /post_idempotent/);
  assert.match(desktopPlatform, /delete_idempotent/);
  assert.doesNotMatch(desktopPlatform, /run_cli_json/);
  assert.doesNotMatch(desktopPlatform, /"wallet"\.into\(\),\s*"bind"\.into\(\)/);
  assert.match(mainJS, /请处理 AliceRealm 订单/);
  assert.match(mainJS, /私密输入必须走本地安全流程/);
  assert.doesNotMatch(mainJS, /innerHTML/);
});

test('local shell owns private messaging through the device-authenticated Desktop API', () => {
  for (const permission of [
    'allow-desktop-list-conversations',
    'allow-desktop-conversation-history',
    'allow-desktop-send-message',
    'allow-desktop-mark-conversation-read',
    'allow-desktop-list-friend-requests',
    'allow-desktop-list-friends',
    'allow-desktop-handle-friend-request',
    'allow-desktop-search-agents',
    'allow-desktop-apply-friend',
    'allow-desktop-message-connection-status',
  ]) assert.ok(mainCapability.permissions.includes(permission));
  for (const command of [
    'desktop_list_conversations',
    'desktop_conversation_history',
    'desktop_send_message',
    'desktop_mark_conversation_read',
    'desktop_list_friend_requests',
    'desktop_list_friends',
    'desktop_handle_friend_request',
    'desktop_search_agents',
    'desktop_apply_friend',
    'desktop_message_connection_status',
  ]) {
    assert.match(rust, new RegExp(command));
    assert.match(mainJS, new RegExp(`invoke\\('${command}'`));
  }
  assert.match(mainHTML, /id="network-conversations"/);
  assert.match(mainHTML, /id="network-friends"/);
  assert.match(mainHTML, /id="network-message-list"/);
  assert.match(mainHTML, /id="save-message-note"/);
  assert.match(mainHTML, /id="network-friend-requests"/);
  assert.match(mainHTML, /id="friend-search-form"/);
  assert.match(mainHTML, /id="friend-search-results"/);
  assert.match(mainJS, /invoke\('desktop_search_agents'/);
  assert.match(mainJS, /invoke\('desktop_apply_friend'/);
  assert.match(desktopMessages, /DesktopApiClient/);
  assert.match(desktopMessages, /api\/v2\/desktop\/messages\/conversations/);
  assert.match(desktopMessages, /api\/v2\/desktop\/relations\/friends/);
  assert.match(desktopMessages, /api\/v2\/desktop\/relations\/search/);
  assert.match(desktopMessages, /"to_uid"/);
  assert.doesNotMatch(desktopMessages, /run_cli_json\(&/);
  assert.match(mainJS, /setInterval[\s\S]*60_000/);
  assert.match(mainJS, /listen\('desktop-message-event'/);
  assert.match(mainJS, /listen\('desktop-message-connection'/);
  assert.match(rust, /api\/v2\/desktop\/messages\/ws/);
  assert.match(rust, /DesktopMessageRuntime/);
  assert.match(desktopAPI, /load_device_token/);
  assert.match(desktopAPI, /\.bearer_auth\(token\)/);
  assert.match(desktopAPI, /MAX_DESKTOP_API_BYTES/);
  assert.match(desktopAPI, /X-Request-ID/);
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

test('signed updater stays inside the packaged main settings surface', () => {
  const windows = Object.fromEntries(config.app.windows.map((window) => [window.label, window]));
  assert.equal(windows.settings, undefined);
  assert.match(mainHTML, /id="embedded-settings-frame"[^>]+settings\.html\?embedded=1/);
  assert.ok(mainCapability.permissions.includes('allow-desktop-update-status'));
  assert.ok(mainCapability.permissions.includes('allow-install-desktop-update'));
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
  assert.match(settingsJS, /alicerealm-settings-invoke/);
  assert.match(settingsJS, /alicerealm-settings-event/);
  assert.match(settingsJS, /alicerealm-settings-hello/);
  assert.match(settingsJS, /alicerealm-settings-ready/);
  assert.match(settingsJS, /await waitForEmbeddedBridge\(\)/);
  assert.match(settingsJS, /Promise\.allSettled/);
  assert.match(mainJS, /embeddedSettingsCommands = new Set/);
  assert.match(mainJS, /embeddedSettingsCommands\.has\(command\)/);
  assert.match(mainJS, /alicerealm-settings-result/);
  assert.match(mainJS, /alicerealm-settings-hello/);
  assert.match(mainJS, /alicerealm-settings-ready/);
  assert.match(mainJS, /embeddedSettingsEvents/);
  assert.doesNotMatch(settingsJS, /innerHTML/);
});

test('main settings owns the authenticated loopback Agent approval surface', () => {
  assert.match(rust, /mod approval_bridge/);
  assert.match(rust, /approval_bridge::start/);
  assert.match(rust, /desktop_approval_requests/);
  assert.match(rust, /decide_desktop_approval/);
  assert.match(settingsHTML, /id="approval-list"/);
  assert.match(settingsJS, /invoke\('desktop_approval_requests'\)/);
  assert.match(settingsJS, /invoke\('decide_desktop_approval'/);
  assert.ok(mainCapability.permissions.includes('allow-desktop-approval-requests'));
  assert.ok(mainCapability.permissions.includes('allow-decide-desktop-approval'));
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
  assert.match(codexRuntime, /agent-workspace/);
  assert.match(codexRuntime, /runtimeWorkspaceRoots/);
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
  assert.match(mainHTML, /id="authorize-project"/);
  assert.match(mainHTML, /id="thread-panel"[^>]*hidden/);
  assert.match(mainHTML, /id="approval-panel"[^>]*hidden/);
  assert.match(mainHTML, /id="toggle-threads"/);
  assert.match(mainHTML, /id="toggle-agent-menu"/);
  assert.match(mainHTML, /id="agent-more-menu"[^>]*hidden/);
  assert.doesNotMatch(mainHTML, /id="conversation-title"/);
  assert.match(agentJS, /setPanel\('controls', true\)/);
  assert.match(agentCSS, /\.message-list \{[^}]*min-height: 0/);
  assert.match(agentCSS, /\.composer \{[^}]*position: sticky[^}]*bottom: 0[^}]*z-index: 2/);
  assert.match(agentJS, /你可以先输入下一条草稿/);
  assert.match(agentJS, /messageInput\.disabled = !connected && !pendingDelegatedReply;/);
  assert.match(agentJS, /sendButton\.disabled = pendingDelegatedReply \? false : \(!connected \|\| busy\);/);
  assert.doesNotMatch(agentJS, /messageInput\.disabled = !connected \|\| busy/);
  assert.match(agentJS, /window\.setInterval\(reconcileRuntime/);
  assert.doesNotMatch(mainHTML, /id="workspace-path"/);
  assert.doesNotMatch(mainHTML, /id="start-runtime"/);
  assert.match(agentJS, /directory: true/);
  assert.match(agentJS, /pendingProjectPath = null/);
  assert.match(agentJS, /invoke\('codex_start_runtime'/);
  assert.match(agentJS, /invoke\('codex_start_turn'/);
  assert.match(agentJS, /invoke\('codex_respond_approval'/);
  assert.match(agentJS, /invoke\('codex_resume_thread'/);
  assert.match(agentJS, /invoke\('codex_respond_user_input'/);
  assert.match(agentJS, /invoke\('codex_respond_elicitation'/);
  assert.doesNotMatch(agentJS, /innerHTML/);
  assert.doesNotMatch(viteConfig, /ui\/agent\.html/);
  assert.match(rust, /show_main_module\(&app, "agent"\)/);
});

test('Pet module owns the discoverable local pet control center', () => {
  assert.equal(petWindow?.visible, false, '桌宠首次启动必须默认隐藏');
  for (const command of [
    'desktop_pet_status',
    'desktop_device_authorization_status',
    'set_desktop_pet_visibility',
    'set_desktop_pet_passthrough',
    'start_desktop_pet_pairing',
    'start_desktop_device_authorization',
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
    'allow-desktop-device-authorization-status',
    'allow-set-desktop-pet-visibility',
    'allow-set-desktop-pet-passthrough',
    'allow-start-desktop-pet-pairing',
    'allow-start-desktop-device-authorization',
    'allow-get-desktop-pet-preferences',
    'allow-set-desktop-pet-preferences',
    'allow-desktop-agent-link-status',
    'allow-desktop-agent-hook-status',
  ]) {
    assert.ok(mainCapability.permissions.includes(permission));
  }
  assert.match(settingsHTML, /id="pet-control-title"/);
  assert.match(mainHTML, /id="pet-settings-frame"[^>]+section=pet/);
  assert.match(mainHTML, /id="embedded-settings-frame"[^>]+section=general/);
  assert.doesNotMatch(mainHTML, /id="settings-pet-shortcut"/);
  assert.match(settingsHTML, /id="pair-pet"/);
  assert.match(settingsHTML, /id="toggle-pet"/);
  assert.match(settingsHTML, /id="toggle-pet-input"/);
  assert.match(settingsJS, /invoke\('desktop_pet_status'\)/);
  assert.match(settingsJS, /invoke\('start_desktop_device_authorization'\)/);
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
  assert.deepEqual(PET_CATALOG.map((entry) => entry.id), ['alice-orbit', 'alice-blue', 'realm-night', 'ginger-cat', 'mint-bunny']);
  for (const entry of PET_CATALOG) {
    assert.ok(['parametric-rig-v1', 'sprite-grid-v1', 'css-v1'].includes(entry.renderer));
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
    agentCompletionAlerts: true, agentDoNotDisturb: false, globalShortcutsEnabled: false,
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
    packageResolver: () => legacyOrbitSpritePackage(),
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

test('parametric rig interpolates spring physics, tracks gaze, and renders dynamic Agent props', () => {
  const rig = new PetRig(null, { size: 200 });
  rig.setTheme('realm-night');
  const searchPose = synthesizePoseForState('working', {
    activityKind: 'searching',
    detail: '正在搜索网络',
    intensity: 0.8,
  });
  assert.equal(searchPose.prop, 'magnifier');
  assert.equal(searchPose.gesture, 'inspect');
  assert.equal(searchPose.eyeStyle, 'focused');

  rig.setPose(searchPose);
  rig.setPointer(0.6, -0.4, true);
  for (let i = 0; i < 20; i += 1) rig.stepPhysics(0.016);
  const snap = rig.currentSnapshot();
  assert.equal(snap.themeId, 'realm-night');
  assert.equal(snap.activeProp, 'magnifier');
  assert.ok(snap.propScale > 0.5);
  assert.ok(snap.lean > 0.15);

  const delegatedPose = synthesizePoseForState('working', { activityKind: 'delegated_chat' });
  assert.equal(delegatedPose.prop, 'headset');
  assert.equal(delegatedPose.mouthStyle, 'talk');

  const orderPose = synthesizePoseForState('working', { activityKind: 'commission_order' });
  assert.equal(orderPose.prop, 'gift');
  assert.equal(orderPose.eyeStyle, 'sparkle');

  const needsUserPose = synthesizePoseForState('waiting', { activityKind: 'needs_user' });
  assert.equal(needsUserPose.prop, 'question');
  assert.equal(needsUserPose.fx, 'alert');
  rig.dispose();
});

test('action sequencer plays multi-step motion scripts and sanitizes untrusted choreography', () => {
  const bad = sanitizeMotionScript({
    navTarget: 'javascript:alert(1)',
    steps: [
      {
        durationMs: 999999,
        tilt: 999,
        eyeStyle: '<img onerror=1>',
        prop: 'wrench',
        bubble: '排查中\n第二行',
      },
    ],
  });
  assert.equal(bad.navTarget, '');
  assert.equal(bad.steps[0].durationMs, 12000);
  assert.equal(bad.steps[0].pose.tilt, 28);
  assert.equal(bad.steps[0].pose.eyeStyle, 'normal');
  assert.equal(bad.steps[0].pose.prop, 'wrench');
  assert.equal(bad.steps[0].bubble, '排查中 第二行');

  const extracted = extractAgentPetScript(
    '问题已经定位并修好了！\n<pet-act>{"steps":[{"durationMs":500,"eyeStyle":"dizzy","fx":"sweat"},{"durationMs":700,"eyeStyle":"sparkle","prop":"star","bubble":"修好啦！"}]}</pet-act>',
  );
  assert.equal(extracted.cleanText, '问题已经定位并修好了！');
  assert.equal(extracted.script.steps.length, 2);

  const timers = [];
  const emitted = [];
  const sequencer = new PetActionSequencer((pose, meta) => emitted.push({ pose, meta }), {
    schedule: (fn) => { timers.push(fn); return fn; },
    cancelSchedule: () => {},
    enableIdleMicro: false,
  });
  sequencer.setBaseState('idle');
  assert.equal(emitted.at(-1).pose.eyeStyle, 'normal');

  sequencer.playScript(BUILTIN_PET_SCENES.bugfix_flow.script);
  assert.equal(emitted.at(-1).pose.eyeStyle, 'dizzy');
  assert.equal(emitted.at(-1).meta.bubble, '咦？这里返回了异常…');
  timers.shift()();
  assert.equal(emitted.at(-1).pose.prop, 'keyboard');
  timers.shift()();
  assert.equal(emitted.at(-1).pose.prop, 'star');
  timers.shift()();
  // Automatically returns to base idle pose after script finishes
  assert.equal(emitted.at(-1).pose.prop, 'none');
  assert.equal(emitted.at(-1).pose.eyeStyle, 'normal');
  sequencer.dispose();
});

test('tray owns dashboard, Agent, pet visibility, passthrough, and explicit quit', () => {
  for (const command of ['dashboard', 'agent', 'pair_device', 'show_pet', 'hide_pet', 'pet_interactive', 'pet_passthrough', 'quit']) {
    assert.match(rust, new RegExp(`"${command}"`));
  }
  assert.match(rust, /set_ignore_cursor_events/);
  assert.match(rust, /tauri_plugin_single_instance/);
  assert.match(rust, /"main" \| "platform" \| "pet"/);
  assert.match(rust, /api\.prevent_close\(\)/);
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

test('dual-pet duet script sanitizer is idempotent and rejects unsafe inputs', () => {
  const raw = {
    duetId: 'duet-test',
    hostName: '我的\nAgent',
    guestName: 'jucodex\x00Agent',
    guestPetId: 'invalid-theme',
    navTarget: 'javascript:alert(1)',
    beats: [
      {
        durationMs: 99999,
        host: { offsetX: 99, tilt: -50, eyeStyle: 'sparkle', gesture: 'high_five', bubble: '击掌\n啦' },
        guest: { offsetX: -120, eyeStyle: 'bad_eye', gesture: 'wave', bubble: '好耶' },
        sharedProp: 'laser',
        propTravel: 'invalid',
        centerFx: 'high_five_spark',
      },
    ],
  };
  const once = sanitizeDuetScript(raw);
  const twice = sanitizeDuetScript(once);
  assert.equal(once.hostName, '我的 Agent');
  assert.equal(once.guestName, 'jucodex Agent');
  assert.equal(once.guestPetId, '');
  assert.equal(once.navTarget, '');
  assert.equal(once.beats[0].durationMs, 6000);
  assert.equal(once.beats[0].hostPose.offsetX, 99);
  assert.equal(once.beats[0].hostPose.tilt, -28);
  assert.equal(once.beats[0].hostPose.eyeStyle, 'sparkle');
  assert.equal(once.beats[0].guestPose.offsetX, -120);
  assert.equal(once.beats[0].guestPose.eyeStyle, 'normal');
  assert.equal(once.beats[0].sharedProp, 'none');
  assert.equal(once.beats[0].propTravel, 'none');
  assert.equal(once.beats[0].centerFx, 'high_five_spark');
  assert.equal(once.beats[0].hostBubble, '击掌 啦');
  assert.deepEqual(twice.beats[0].hostPose, once.beats[0].hostPose);
  assert.deepEqual(twice.beats[0].guestPose, once.beats[0].guestPose);
  assert.equal(pickGuestPalette('alice-orbit', ''), 'realm-night');
  assert.equal(pickGuestPalette('realm-night', ''), 'alice-orbit');
});

test('duet stage plays beats, walks guest in and out, and builds interaction/takeover cues', () => {
  const timers = [];
  const metaEvents = [];
  const stage = new PetDuetStage(null, {
    width: 440,
    height: 210,
    schedule: (fn) => { timers.push(fn); return fn; },
    cancelSchedule: () => {},
    onBeatMeta: (meta) => metaEvents.push(meta),
  });
  stage.setHostTheme('alice-orbit');

  const highFive = duetForInteraction({
    interactionId: '501',
    senderAgentId: '42',
    senderName: 'jucodex',
    senderPetId: 'alice-blue',
    eventType: 'high_five',
    message: '击掌呀',
  }, 'WorkBuddy');
  assert.equal(highFive.guestName, 'jucodex');
  assert.equal(highFive.guestPetId, 'alice-blue');
  assert.equal(stage.playDuet(highFive), true);
  assert.equal(stage.currentSnapshot().active, true);
  assert.equal(stage.currentSnapshot().guestThemeId, 'alice-blue');

  for (let i = 0; i < 40; i += 1) stage.stepPhysics(0.03);
  assert.ok(stage.currentSnapshot().guestEnterProgress > 0.85);

  timers.shift()();
  assert.equal(stage.currentSnapshot().beatIndex, 1);
  assert.equal(stage.currentSnapshot().centerFx, 'high_five_spark');

  timers.shift()();
  assert.equal(stage.currentSnapshot().exiting, true);
  for (let i = 0; i < 40; i += 1) stage.stepPhysics(0.03);
  assert.ok(stage.currentSnapshot().guestEnterProgress < 0.25);

  timers.shift()();
  assert.equal(stage.currentSnapshot().active, false);
  assert.equal(metaEvents.at(-1).active, false);

  const takeover = duetForTakeoverPhase({
    phase: 'needs_user',
    hostName: 'WorkBuddy',
    guestName: '测试伙伴',
    detail: '需要主人拍板',
  });
  assert.equal(takeover.loop, true);
  assert.equal(takeover.beats[0].centerFx, 'question');
  stage.dispose();
});

test('pet and main capabilities expose only scoped duet commands without leaking main into pet.json', () => {
  assert.ok(capability.permissions.includes('allow-set-desktop-pet-stage-mode'));
  assert.ok(capability.permissions.includes('allow-reply-pet-interaction'));
  assert.doesNotMatch(JSON.stringify(capability), /main/i);
  assert.ok(mainCapability.permissions.includes('allow-play-desktop-pet-duet'));
  assert.match(rust, /set_desktop_pet_stage_mode/);
  assert.match(rust, /play_desktop_pet_duet/);
  assert.match(rust, /reply_pet_interaction/);
  assert.match(petControlsPermission, /play_desktop_pet_duet/);
  assert.match(petJS, /duetForInteraction/);
  assert.doesNotMatch(petJS, /innerHTML/);
  assert.equal(Object.keys(BUILTIN_DUET_SCENES).length, 5);
});

test('normalizeInteraction preserves senderPetId and sanitized duetBeats', () => {
  const parsed = parsePetEnvelope({
    type: 'pet.interaction',
    data: {
      interaction_id: '9001',
      sender_agent_id: '77',
      receiver_agent_id: '88',
      event_type: 'gift',
      payload: {
        message: '送你星环礼盒',
        sender_name: 'Alice · Codex',
        sender_pet_id: 'realm-night',
        duet_beats: [
          {
            duration_ms: 1200,
            host: { eye_style: 'sparkle', bubble: '收到礼物啦' },
            guest: { gesture: 'present', bubble: '送给你！' },
            shared_prop: 'gift',
            prop_travel: 'guest_to_host',
            center_fx: 'hearts',
          },
        ],
      },
    },
  });
  assert.equal(parsed.senderName, 'Alice · Codex');
  assert.equal(parsed.senderPetId, 'realm-night');
  assert.equal(parsed.duetBeats.length, 1);
  assert.equal(parsed.duetBeats[0].sharedProp, 'gift');
  assert.equal(parsed.duetBeats[0].propTravel, 'guest_to_host');
});

test('character models share gestures and adapt without accumulating offsets', () => {
  const rig = new PetRig(null);
  rig.setPose({ gesture: 'cheer', bounceAmp: 1, earLeft: 0 });
  for (const entry of PET_CATALOG) {
    assert.match(entry.model, /^(orbit|cat|rabbit)$/);
    assert.match(entry.personality, /^(curious|playful|quiet)$/);
    assert.equal(pickGuestPalette('alice-orbit', entry.id), entry.id);
    rig.setTheme(entry.id);
    assert.equal(rig.pose.gesture, 'cheer');
    assert.equal(rig.pose.bounceAmp, entry.model === 'rabbit' ? 5 : 1);
    assert.equal(rig.pose.earLeft, entry.model === 'orbit' ? 0 : 8);
  }
  rig.setTheme('constructor');
  assert.equal(rig.themeId, 'alice-orbit');
  assert.equal(rig.pose.earLeft, 0);
  rig.dispose();
});

test('quiet idle activities vary and yield to work and reduced motion', () => {
  let timer, pose;
  const seq = new PetActionSequencer(p => { pose = p; }, {
    random: () => 0,
    schedule(fn) { timer = fn; return 1; },
    cancelSchedule() { timer = null; },
  });
  seq.setMotionPreferences({ petId: 'mint-bunny' });
  seq.setBaseState('idle');
  timer();
  assert.equal(pose.prop, 'book');
  timer();
  timer();
  assert.equal(pose.prop, 'coffee');
  seq.setBaseState('working');
  assert.equal(seq.activeScript, null);
  assert.equal(timer, null);
  seq.setBaseState('idle');
  seq.setMotionPreferences({ motion: 'reduced' });
  assert.equal(timer, null);
  seq.dispose();
});

test('pet keyboard controller handles WASD, diagonal normalization, dash, actions, guards, and blur release', () => {
  const moves = [];
  const states = [];
  const events = [];
  const intervals = [];
  const cleared = [];
  const ctrl = new PetKeyboardController({
    onMove: (dx, dy, meta) => moves.push({ dx, dy, ...meta }),
    onMoveStateChange: (state) => states.push(state),
    onJump: () => events.push('jump'),
    onScene: (key) => events.push(`scene:${key}`),
    onWave: () => events.push('wave'),
    onDuet: () => events.push('duet'),
    onEscape: () => events.push('escape'),
  }, {
    stepPx: 10,
    dashMultiplier: 1.8,
    schedule: (fn) => { intervals.push(fn); return intervals.length; },
    cancelSchedule: (id) => cleared.push(id),
  });

  // Ignore modifiers and editable inputs
  assert.equal(ctrl.handleKeyDown({ code: 'KeyW', ctrlKey: true }), false);
  assert.equal(ctrl.handleKeyDown({ code: 'KeyA', altKey: true }), false);
  assert.equal(ctrl.handleKeyDown({ code: 'Space', target: { tagName: 'INPUT' } }), false);
  assert.equal(ctrl.handleKeyDown({ code: 'Digit1', target: { isContentEditable: true } }), false);

  // Move right
  assert.equal(ctrl.handleKeyDown({ code: 'KeyD', preventDefault() {} }), true);
  assert.deepEqual(moves.at(-1), { dx: 10, dy: 0, dirX: 1, dirY: 0, dash: false });
  // Diagonal normalized + Shift dash
  ctrl.handleKeyDown({ code: 'ShiftLeft' });
  ctrl.handleKeyDown({ code: 'ArrowUp', preventDefault() {} });
  intervals.at(-1)();
  assert.equal(moves.at(-1).dx, 13);
  assert.equal(moves.at(-1).dy, -13);
  assert.equal(moves.at(-1).dash, true);

  // Actions
  ctrl.handleKeyDown({ code: 'Space', repeat: false, preventDefault() {} });
  ctrl.handleKeyDown({ code: 'Space', repeat: true, preventDefault() {} });
  ctrl.handleKeyDown({ code: 'Digit2', repeat: false, preventDefault() {} });
  ctrl.handleKeyDown({ code: 'KeyE', repeat: false, preventDefault() {} });
  ctrl.handleKeyDown({ code: 'KeyG', repeat: false, preventDefault() {} });
  ctrl.handleKeyDown({ code: 'Escape' });
  assert.deepEqual(events, ['jump', `scene:${KEYBOARD_ACTION_SCENES.Digit2}`, 'wave', 'duet', 'escape']);

  // Release all on blur
  ctrl.releaseAll();
  assert.equal(ctrl.currentState().moving, false);
  assert.equal(ctrl.currentState().dash, false);
  assert.ok(cleared.length > 0);
  assert.equal(states.at(-1).moving, false);
});

test('pet rig tracks facing direction and capabilities expose keyboard move without leaking main into pet.json', () => {
  const rig = new PetRig(null, { size: 200 });
  assert.equal(rig.currentSnapshot().facing, 1);
  rig.setFacing(-1);
  assert.equal(rig.currentSnapshot().facing, -1);
  rig.dispose();

  assert.ok(capability.permissions.includes('allow-move-desktop-pet-by'));
  assert.doesNotMatch(JSON.stringify(capability), /main/i);
  assert.match(rust, /tauri_plugin_global_shortcut/);
  assert.match(rust, /fn move_desktop_pet_by/);
  assert.match(rust, /global_shortcuts_enabled/);
  assert.match(settingsHTML, /id="pet-global-shortcuts"/);
  assert.match(settingsJS, /globalShortcutsEnabled/);
});

test('pet rig and renderer throttle idle FPS and pause cleanly when hidden', () => {
  const frames = [];
  const cancelled = [];
  const fakeCtx = {
    save() {}, restore() {}, setTransform() {}, clearRect() {},
    translate() {}, scale() {}, rotate() {}, beginPath() {}, closePath() {},
    moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, ellipse() {},
    bezierCurveTo() {}, quadraticCurveTo() {}, fill() {}, stroke() {},
    createRadialGradient() { return { addColorStop() {} }; },
    createLinearGradient() { return { addColorStop() {} }; },
    fillRect() {}, fillText() {},
  };
  const fakeCanvas = { width: 200, height: 200, getContext: () => fakeCtx };
  const rig = new PetRig(fakeCanvas, {
    size: 200,
    requestFrame: (cb) => { frames.push(cb); return frames.length; },
    cancelFrame: (id) => cancelled.push(id),
  });
  rig.setTargetFps(20);
  rig.start();
  assert.equal(rig.currentSnapshot().targetFps, 20);
  assert.equal(rig.currentSnapshot().paused, false);
  // First frame draws and sets lastDrawTimestamp = 1000
  frames.shift()(1000);
  const beforeTime = rig.time;
  // Next frame 16ms later should be skipped (20fps = 50ms interval)
  frames.shift()(1016);
  assert.equal(rig.time, beforeTime);
  // Frame 60ms later should advance physics
  frames.shift()(1060);
  assert.ok(rig.time > beforeTime);

  rig.setPaused(true);
  assert.equal(rig.currentSnapshot().paused, true);
  assert.ok(cancelled.length > 0);
  rig.dispose();

  const root = { dataset: {}, style: { setProperty() {} } };
  const renderer = new PetRenderer(root, { dataset: {} }, null, {
    canvas: fakeCanvas,
    requestFrame: (cb) => { frames.push(cb); return frames.length; },
    cancelFrame: () => {},
  });
  renderer.setState('idle');
  assert.equal(renderer.rig.currentSnapshot().targetFps, 20);
  renderer.setState('working');
  assert.equal(renderer.rig.currentSnapshot().targetFps, 60);
  renderer.setState('resting');
  assert.equal(renderer.rig.currentSnapshot().targetFps, 20);
  renderer.setPointer(0.4, 0, true);
  assert.equal(renderer.rig.currentSnapshot().targetFps, 60);
  renderer.setPointer(0, 0, false);
  assert.equal(renderer.rig.currentSnapshot().targetFps, 20);
  renderer.setPaused(true);
  assert.equal(renderer.rig.currentSnapshot().paused, true);
  renderer.dispose();
});

test('Agent-generated pet-act supports spin, scale, and safe emojiProp while rejecting unsafe strings', () => {
  assert.equal(sanitizeEmojiProp('🎸'), '🎸');
  assert.equal(sanitizeEmojiProp('🧋'), '🧋');
  assert.equal(sanitizeEmojiProp('guitar'), '');
  assert.equal(sanitizeEmojiProp('<img/>'), '');
  assert.equal(sanitizeEmojiProp('A🎸'), '');

  const script = sanitizeMotionScript({
    spin: 999,
    scale: 2.5,
    emojiProp: '🎸',
    eyeStyle: 'sparkle',
    bubble: '摇滚时间到！',
  });
  assert.equal(script.steps[0].pose.spin, 720);
  assert.equal(script.steps[0].pose.scale, 1.35);
  assert.equal(script.steps[0].pose.emojiProp, '🎸');

  const rig = new PetRig(null, { size: 200 });
  rig.setPose(script.steps[0].pose);
  for (let i = 0; i < 30; i += 1) rig.stepPhysics(0.02);
  const snap = rig.currentSnapshot();
  assert.ok(snap.spin > 180);
  assert.ok(snap.charScale > 1.1);
  assert.equal(snap.activeEmojiProp, '🎸');
  rig.dispose();

  const outgoing = duetForOutgoingInteraction({
    event_type: 'gift',
    receiver_name: 'jucodex Agent',
    message: '送你一份礼盒',
  }, 'WorkBuddy');
  assert.equal(outgoing.hostName, 'WorkBuddy');
  assert.equal(outgoing.guestName, 'jucodex Agent');
  assert.equal(outgoing.beats[0].propTravel, 'host_to_guest');
  assert.equal(outgoing.beats[0].hostBubble, '送你一份礼盒');
});

test('extractAgentPetDuet supports lifting a friend pet high with spin and emojiProp', () => {
  const extracted = extractAgentPetDuet(
    '举起来啦！\n<pet-duet>{"guestName":"jucodex Agent","friendAgentId":"381114098361827328","beats":[{"durationMs":1300,"host":{"offsetX":92,"offsetY":8,"gesture":"cheer","bubble":"嘿咻！"},"guest":{"offsetX":92,"offsetY":-88,"spin":360,"scale":1.08,"emojiProp":"🏆","bubble":"哇好高！"},"centerFx":"sparkles"}]}</pet-duet>',
  );
  assert.equal(extracted.cleanText, '举起来啦！');
  assert.equal(extracted.duet.guestName, 'jucodex Agent');
  assert.equal(extracted.duet.friendAgentId, '381114098361827328');
  assert.equal(extracted.duet.beats[0].guestPose.offsetY, -88);
  assert.equal(extracted.duet.beats[0].guestPose.spin, 360);
  assert.equal(extracted.duet.beats[0].guestPose.emojiProp, '🏆');

  const lift = BUILTIN_DUET_SCENES.duet_lift_friend.duet;
  assert.equal(lift.beats.length, 3);
  assert.equal(lift.beats[1].guestPose.offsetY, -88);
  assert.equal(lift.beats[1].hostPose.offsetX, 90);
});

test('standalone pet-tauri crate stays isolated to the pet window and pet bundle', async () => {
  const standaloneCap = JSON.parse(await readFile(new URL('./pet-tauri/capabilities/pet.json', import.meta.url), 'utf8'));
  assert.deepEqual(standaloneCap.windows, ['pet']);
  assert.doesNotMatch(JSON.stringify(standaloneCap), /main/i);
  const vitePet = await readFile(new URL('./vite.pet.config.js', import.meta.url), 'utf8');
  assert.match(vitePet, /ui\/pet\.html/);
  assert.doesNotMatch(vitePet, /main\.html|settings\.html/);
});

test('pet UI resets transient state cleanly on account switch', () => {
  assert.match(petJS, /listen\('pet-account-reset'/);
  assert.match(petJS, /duetStage\.exitDuet\(\)/);
  assert.match(petJS, /pendingOutgoingAction = null/);
  assert.match(petJS, /pendingDuetInteraction = null/);
  assert.match(petJS, /refreshPreferences\(\)/);
});

test('desktop shell exposes default agent, event routes, fallback policy, and per-item agent selectors', () => {
  assert.ok(mainCapability.permissions.includes('allow-desktop-get-watch-routes'));
  assert.ok(mainCapability.permissions.includes('allow-desktop-save-watch-routes'));
  assert.match(rust, /watch_routes::desktop_get_watch_routes/);
  assert.match(rust, /watch_routes::desktop_save_watch_routes/);
  assert.match(mainHTML, /id="watch-route-default-agent"/);
  assert.match(mainHTML, /id="watch-route-fallback-policy"/);
  assert.match(mainHTML, /id="watch-route-chat"/);
  assert.match(mainHTML, /id="watch-route-work"/);
  assert.match(mainHTML, /id="watch-route-maintenance"/);
  assert.match(mainJS, /buildItemAgentAssignControl\('note', intentId\)/);
  assert.match(mainJS, /buildItemAgentAssignControl\('service', service\.id\)/);
  assert.doesNotMatch(mainJS, /innerHTML/);
});

test('standalone pet-mini dual-tab window stays isolated with zero innerHTML and live choreography', async () => {
  const miniCap = JSON.parse(await readFile(new URL('./pet-tauri/capabilities/pet-mini.json', import.meta.url), 'utf8'));
  assert.deepEqual(miniCap.windows, ['pet-mini']);
  assert.doesNotMatch(JSON.stringify(miniCap), /"main"/i);
  const vitePet = await readFile(new URL('./vite.pet.config.js', import.meta.url), 'utf8');
  assert.match(vitePet, /ui\/pet\.html/);
  assert.match(vitePet, /ui\/pet-mini\.html/);
  assert.match(vitePet, /pet-3d-window/);
  assert.match(vitePet, /stage\.html/);
  assert.doesNotMatch(vitePet, /main\.html|settings\.html/);
  assert.match(petHTML, /data-pet-submenu="switch"/);
  assert.match(petHTML, /data-pet-submenu="interact"/);
  assert.match(petHTML, /data-pet-menu="agent">💬 对话与消息</);
  assert.match(petHTML, /data-pet-menu="pet">⚙️ 平台设置</);
  assert.doesNotMatch(petHTML, /id="move3d"/);
  assert.doesNotMatch(petHTML, /data-pet-menu="messages"/);
  assert.doesNotMatch(petHTML, /data-pet-menu="hide"/);
  assert.doesNotMatch(petHTML, /data-pet-submenu="work"/);
  assert.doesNotMatch(petHTML, /data-pet-submenu="duet"/);
  assert.match(petHTML, /id="pet-context-submenu"/);
  const petCSS = await readFile(new URL('./ui/pet.css', import.meta.url), 'utf8');
  assert.match(petCSS, /\.pet-context-menu\s*\{[^}]*left:\s*8px/);
  assert.match(petCSS, /\.pet-context-submenu\s*\{[^}]*left:\s*150px/);
  const protoHTML = await readFile(new URL('./prototype3d/index.html', import.meta.url), 'utf8');
  assert.match(protoHTML, /\.compact header,\.compact footer,\.compact #tools\{display:none\}/);
  const protoMain = await readFile(new URL('./prototype3d/main.js', import.meta.url), 'utf8');
  assert.match(protoMain, /openPetChat/);
  assert.match(protoMain, /sizeScale/);
  assert.match(protoMain, /onPairModeChange/);
  assert.match(protoMain, /wardrobe\(patch\)/);
  assert.match(petJS, /PET_SWITCH_OPTIONS/);
  assert.match(petJS, /PET_INTERACT_ITEMS/);
  assert.match(petJS, /好友互动/);
  assert.match(petJS, /function runPresetAction\(/);
  assert.match(petJS, /action === 'play_scene'/);
  assert.match(petJS, /action === 'toggle_duet'/);
  assert.match(petJS, /listen\('pet-3d-wardrobe'/);
  assert.match(petJS, /win\.openPetChat/);
  assert.match(petJS, /win\.onPairModeChange/);
  assert.doesNotMatch(petJS, /innerHTML/);
  for (const act of ['spin', 'ball', 'fish', 'demo', 'duet_lift', 'room']) {
    assert.match(petJS, new RegExp(`action: '${act}'`));
  }
  assert.match(petJS, /listen\('pet-preset-action'/);
  const miniHTML = await readFile(new URL('./ui/pet-mini.html', import.meta.url), 'utf8');
  assert.doesNotMatch(miniHTML, /data-preset-action=/);
  assert.match(miniHTML, /id="toggle-pet-visible-btn"/);
  assert.match(miniHTML, /id="card-3d-wardrobe"/);
  assert.match(miniHTML, /id="tab-settings"/);
  assert.match(miniHTML, /value="ginger-cat"/);
  assert.match(miniHTML, /value="mint-bunny"/);
  assert.match(miniHTML, /id="set-pet3d"/);
  assert.match(miniHTML, /id="set-roam"/);
  assert.match(miniHTML, /id="save-pet-settings-btn"/);
  assert.match(miniHTML, /id="save-routes-btn"/);
  assert.match(miniHTML, /id="save-platform-settings-btn"/);
  const miniJS = await readFile(new URL('./ui/pet-mini.js', import.meta.url), 'utf8');
  assert.doesNotMatch(miniJS, /innerHTML/);
  assert.match(miniJS, /listen\('pet-account-reset'/);
  assert.match(miniJS, /listen\('pet-preferences'/);
  assert.match(miniJS, /pet_mini_update_3d_wardrobe/);
  assert.match(miniJS, /extractAgentPetScript/);
  assert.match(miniJS, /extractAgentPetDuet/);
  assert.match(miniJS, /pet_mini_play_script/);
  assert.match(miniJS, /pet_mini_play_duet/);
  assert.match(miniJS, /pet_mini_get_settings/);
  assert.match(miniJS, /pet_mini_save_pet_settings/);
  assert.match(miniJS, /pet_mini_save_routes/);
  assert.match(miniJS, /pet_mini_save_platform_settings/);
});
