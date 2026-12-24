import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { PET_CATALOG, normalizePetPreferences } from './pet-catalog.js';
import { PetRig } from './pet-rig.js';

const settingsParams = new URLSearchParams(window.location.search);
const embedded = settingsParams.get('embedded') === '1';
const embeddedSection = settingsParams.get('section') || 'all';
const THEME_STORAGE_KEY = 'alicerealm.theme';
const themeMediaQuery = window.matchMedia?.('(prefers-color-scheme: dark)') || null;

function applySettingsTheme(theme) {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.dataset.theme = theme;
    return;
  }
  let stored = 'system';
  try {
    stored = window.localStorage.getItem(THEME_STORAGE_KEY) || 'system';
  } catch {
    stored = 'system';
  }
  const resolved = stored === 'light' || stored === 'dark'
    ? stored
    : (themeMediaQuery?.matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = resolved;
}

applySettingsTheme();
themeMediaQuery?.addEventListener?.('change', () => applySettingsTheme());

if (embedded) {
  document.body.classList.add('embedded');
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent
        || event.data?.type !== 'alicerealm-settings-theme') return;
    applySettingsTheme(event.data.theme);
  });
}
if (embeddedSection === 'pet') {
  document.querySelector('#desktop-settings-approvals').hidden = true;
  document.querySelector('#desktop-settings-update').hidden = true;
} else if (embeddedSection === 'general') {
  document.querySelector('#desktop-settings-pet').hidden = true;
}

let embeddedRequestSequence = 0;
let embeddedBridgeResolved = !embedded;
let resolveEmbeddedBridge = () => {};
const embeddedBridgeReady = embedded
  ? new Promise((resolve) => { resolveEmbeddedBridge = resolve; })
  : Promise.resolve();

function announceEmbeddedBridge() {
  if (!embedded || embeddedBridgeResolved) return;
  window.parent.postMessage({ type: 'alicerealm-settings-hello' }, window.location.origin);
}

if (embedded) {
  const helloTimer = window.setInterval(announceEmbeddedBridge, 250);
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent
        || event.data?.type !== 'alicerealm-settings-ready') return;
    embeddedBridgeResolved = true;
    window.clearInterval(helloTimer);
    resolveEmbeddedBridge();
  });
  announceEmbeddedBridge();
}

async function waitForEmbeddedBridge() {
  if (!embedded || embeddedBridgeResolved) return;
  await new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error('本机设置连接超时，请重新打开设置页')), 10_000);
    embeddedBridgeReady.then(() => {
      window.clearTimeout(timeout);
      resolve();
    });
  });
}

async function invoke(command, args) {
  if (!embedded) return tauriInvoke(command, args);
  await waitForEmbeddedBridge();
  const id = `settings-${Date.now()}-${embeddedRequestSequence += 1}`;
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      window.removeEventListener('message', receive);
      reject(new Error('本机设置请求超时'));
    }, command === 'install_desktop_update' ? 300_000 : 60_000);
    function receive(event) {
      if (event.origin !== window.location.origin || event.source !== window.parent
          || event.data?.type !== 'alicerealm-settings-result' || event.data.id !== id) return;
      window.clearTimeout(timeout);
      window.removeEventListener('message', receive);
      if (event.data.ok) resolve(event.data.value);
      else reject(new Error(event.data.error || '本机设置请求失败'));
    }
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'alicerealm-settings-invoke', id, command, args }, window.location.origin);
  });
}

async function listen(eventName, handler) {
  if (!embedded) return tauriListen(eventName, handler);
  const receive = (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent
        || event.data?.type !== 'alicerealm-settings-event' || event.data.event !== eventName) return;
    handler({ event: eventName, id: -1, payload: event.data.payload });
  };
  window.addEventListener('message', receive);
  return () => window.removeEventListener('message', receive);
}

const badge = document.querySelector('#version-badge');
const state = document.querySelector('#update-state');
const notes = document.querySelector('#release-notes');
const checkButton = document.querySelector('#check-update');
const installButton = document.querySelector('#install-update');
const progressWrap = document.querySelector('#progress-wrap');
const progressBar = document.querySelector('#progress-bar');
const progressCopy = document.querySelector('#progress-copy');
const approvalList = document.querySelector('#approval-list');
const approvalCount = document.querySelector('#approval-count');
const petStatusBadge = document.querySelector('#pet-status-badge');
const petStatusCopy = document.querySelector('#pet-status-copy');
const pairPetButton = document.querySelector('#pair-pet');
const togglePetButton = document.querySelector('#toggle-pet');
const togglePetInputButton = document.querySelector('#toggle-pet-input');
const petLibrary = document.querySelector('#pet-library');
const petSize = document.querySelector('#pet-size');
const petSizeButtons = [...document.querySelectorAll('[data-pet-size]')];
const petMotion = document.querySelector('#pet-motion');
const petSpeed = document.querySelector('#pet-speed');
const petSpeedValue = document.querySelector('#pet-speed-value');
const petPreferenceState = document.querySelector('#pet-preference-state');
const savePetPreferencesButton = document.querySelector('#save-pet-preferences');
const agentLinkEnabled = document.querySelector('#agent-link-enabled');
const agentController = document.querySelector('#agent-controller');
const agentIdleTimeout = document.querySelector('#agent-idle-timeout');
const agentCompletionAlerts = document.querySelector('#agent-completion-alerts');
const agentDoNotDisturb = document.querySelector('#agent-do-not-disturb');
const petGlobalShortcuts = document.querySelector('#pet-global-shortcuts');
const agentLinkState = document.querySelector('#agent-link-state');
const agentLinkCopy = document.querySelector('#agent-link-copy');
const codexHookDisclosure = document.querySelector('#codex-hook-disclosure');
const codexHookState = document.querySelector('#codex-hook-state');
const codexHookCopy = document.querySelector('#codex-hook-copy');
const codexHookCommand = document.querySelector('#codex-hook-command');
const refreshAgentHooksButton = document.querySelector('#refresh-agent-hooks');
const openCodexAgentButton = document.querySelector('#open-codex-agent');

let latestStatus = null;
let latestPetStatus = null;
let selectedPetId = PET_CATALOG[0].id;
let use3d = false;
const appearanceResult = document.querySelector('#appearance-result');
const threeCat = {
  ...PET_CATALOG.find(entry => entry.id === 'ginger-cat'),
  id: 'cat-3d', name: '3D 橘子猫', description: '桌面浮窗中的立体互动、换装和小屋',
};
function syncAppearance(value) {
  selectedPetId = normalizePetPreferences(value).petId;
  use3d = value?.pet3d ?? (localStorage.getItem('pet3d.enabled') === 'true');
  for (const option of petLibrary.children) {
    option.setAttribute('aria-checked', String(option.dataset.petId === (use3d ? threeCat.id : selectedPetId)));
  }
}

async function chooseAppearance(entry) {
  const is3d = entry === threeCat;
  savePetPreferencesButton.disabled = true;
  for (const option of petLibrary.children) option.disabled = true;
  appearanceResult.textContent = '正在切换…';
  try {
    const saved = await invoke('set_desktop_pet_appearance', {
      petId: is3d ? null : entry.id, enabled: is3d,
    });
    syncAppearance(saved);
    appearanceResult.textContent = '已切换并保存 · ' + entry.name;
  } catch (error) {
    appearanceResult.textContent = '切换失败 · ' + String(error);
  } finally {
    for (const option of petLibrary.children) option.disabled = false;
    savePetPreferencesButton.disabled = false;
  }
}
let latestAgentSnapshot = null;

function reportEmbeddedHeight() {
  if (!embedded) return;
  window.parent.postMessage({ type: 'alicerealm-settings-height', height: document.documentElement.scrollHeight }, window.location.origin);
}

if (embedded) {
  new ResizeObserver(reportEmbeddedHeight).observe(document.querySelector('.settings-shell'));
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || event.source !== window.parent || event.data?.type !== 'alicerealm-settings-focus') return;
    const targets = {
      pet: '#desktop-settings-pet',
      approvals: '#desktop-settings-approvals',
      update: '#desktop-settings-update',
    };
    const target = document.querySelector(targets[event.data.section]);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function decideApproval(id, decision) {
  await invoke('decide_desktop_approval', { id, decision });
  await renderApprovals();
}

async function renderApprovals() {
  const requests = await invoke('desktop_approval_requests');
  const pending = requests.filter((request) => request.status === 'pending');
  approvalCount.textContent = `${pending.length} 项待确认`;
  approvalList.replaceChildren();
  if (!requests.length) {
    approvalList.append(element('p', 'approval-empty', '目前没有待确认请求。'));
    return;
  }
  for (const request of requests.slice(0, 12)) {
    const card = element('article', 'approval-item');
    card.append(element('h3', '', request.title));
    card.append(element('p', '', `${request.agent_label} · ${request.summary}`));
    if (request.operations?.length) {
      const list = element('ul');
      for (const operation of request.operations) list.append(element('li', '', operation));
      card.append(list);
    }
    if (request.status === 'pending') {
      const actions = element('div', 'actions');
      const deny = element('button', 'secondary', '拒绝');
      const approve = element('button', 'primary', '同意并继续');
      deny.type = approve.type = 'button';
      deny.addEventListener('click', () => decideApproval(request.id, 'denied'));
      approve.addEventListener('click', () => decideApproval(request.id, 'approved'));
      actions.append(deny, approve);
      card.append(actions);
    } else {
      card.append(element('span', 'approval-status', request.status === 'approved' ? '已同意' : '已拒绝'));
    }
    approvalList.append(card);
  }
}

function renderPetStatus(status) {
  latestPetStatus = status;
  const stateLabels = {
    connected: '已连接',
    connecting: '正在连接',
    pairing: '等待授权',
    offline: '尚未授权',
    error: '授权异常',
  };
  petStatusBadge.textContent = stateLabels[status.connection_state] || '状态未知';
  petStatusCopy.textContent = status.paired
    ? `这台设备已授权 AliceRealm；消息、浏览和桌宠共用此授权。桌宠当前${status.visible ? '显示' : '隐藏'}，${status.passthrough ? '鼠标穿透已开启' : '可以拖动'}。`
    : '这台设备尚未授权。首次确认后，消息、浏览和桌宠会同时可用。';
  pairPetButton.textContent = status.paired ? '设备已授权' : '授权这台设备';
  pairPetButton.disabled = Boolean(status.paired || status.pairing_active);
  togglePetButton.textContent = status.visible ? '隐藏桌宠' : '显示桌宠';
  togglePetInputButton.textContent = status.passthrough ? '恢复拖动' : '开启鼠标穿透';
}

async function refreshPetStatus() {
  try {
    renderPetStatus(await invoke('desktop_pet_status'));
  } catch (error) {
    petStatusBadge.textContent = '状态不可用';
    petStatusCopy.textContent = `暂时无法读取桌宠状态：${String(error)}`;
  }
}

function renderPetLibrary() {
  petLibrary.replaceChildren();
  for (const entry of [...PET_CATALOG, threeCat]) {
    const button = element('button', 'pet-option');
    button.type = 'button';
    button.dataset.petId = entry.id;
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(entry.id === (use3d ? threeCat.id : selectedPetId)));
    const swatch = element('span', 'pet-option-swatch');
    swatch.style.setProperty('--pet-primary', entry.colors[0]);
    swatch.style.setProperty('--pet-secondary', entry.colors[1]);
    if (entry === threeCat) {
      swatch.textContent = '3D';
    } else if (entry.renderer === 'parametric-rig-v1') {
      const miniCanvas = document.createElement('canvas');
      miniCanvas.width = 76;
      miniCanvas.height = 76;
      miniCanvas.style.width = '100%';
      miniCanvas.style.height = '100%';
      swatch.append(miniCanvas);
      const miniRig = new PetRig(miniCanvas, { size: 76 });
      miniRig.setTheme(entry.id);
      miniRig.setMotionPreferences({ motion: 'reduced', animationSpeed: 1 });
      miniRig.setPose({ eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.35, ringGlow: 0.8 });
    } else if (entry.renderer === 'sprite-grid-v1') {
      swatch.classList.add('sprite-preview');
      swatch.style.backgroundImage = `url("${entry.asset}")`;
      swatch.style.backgroundSize = `${entry.grid.columns * 100}% ${entry.grid.rows * 100}%`;
      swatch.style.backgroundPosition = '0% 0%';
    }
    const copy = element('span', 'pet-option-copy');
    copy.append(element('strong', '', entry.name), element('small', '', entry.description));
    button.append(swatch, copy);
    button.addEventListener('click', () => chooseAppearance(entry));
    petLibrary.append(button);
  }
}

function agentStateLabel(state) {
  return ({
    working: '执行任务', waiting: '等待输入', completed: '已完成', blocked: '遇到阻塞', thinking: '思考中', resting: '休息中',
  })[state] || state;
}

function renderAgentLinkStatus(snapshot, preferredController = agentController.value || 'auto') {
  latestAgentSnapshot = snapshot;
  const selected = preferredController || 'auto';
  const boundLabel = String(snapshot?.boundAgentLabel || '').trim();
  const boundHost = String(snapshot?.boundHost || '').trim().toLowerCase();
  if (codexHookDisclosure) {
    codexHookDisclosure.hidden = Boolean(boundHost && boundHost !== 'codex');
  }
  const autoOptionText = boundLabel
    ? `自动跟随当前 App Agent（${boundLabel}）`
    : '自动跟随当前 App 使用的 Agent';
  agentController.replaceChildren(element('option', '', autoOptionText));
  agentController.firstElementChild.value = 'auto';
  for (const agent of snapshot?.agents || []) {
    const detail = agent.detail || agentStateLabel(agent.status);
    const option = element('option', '', `${agent.agentLabel} · ${detail}`);
    option.value = agent.runtimeInstanceId;
    agentController.append(option);
  }
  if (selected !== 'auto' && !(snapshot?.agents || []).some((agent) => agent.runtimeInstanceId === selected)) {
    agentController.value = 'auto';
  } else {
    agentController.value = selected;
  }
  const active = snapshot?.active;
  if (active) {
    const detail = active.detail || agentStateLabel(active.status);
    agentLinkState.textContent = `${active.agentLabel} · ${detail}`;
    agentLinkCopy.textContent = `当前由 ${active.agentLabel} 驱动桌宠。当你切换右上角账号或主活 Agent 时，桌宠会自动同步切换；状态只在本机处理。`;
  } else if (boundLabel) {
    agentLinkState.textContent = `${boundLabel} · 待命中`;
    agentLinkCopy.textContent = `当前桌宠已自动绑定到 App 正在使用的 ${boundLabel}（空闲待命中）。发起对话、私信代聊或服务任务时将实时联动。`;
  } else {
    agentLinkState.textContent = '等待识别当前 Agent';
    agentLinkCopy.textContent = '登录并选择账号主活 Agent 后，桌宠会自动跟随该 Agent。状态只在本机处理，不会发送到服务器。';
  }
}

function renderAgentHookStatus(status) {
  const labels = { active: '已启用', review_required: '等待 Codex 审查', not_configured: '尚未配置' };
  codexHookState.textContent = labels[status.state] || '状态未知';
  codexHookCopy.textContent = status.nextAction;
  codexHookCommand.textContent = status.setupCommand;
  codexHookCommand.hidden = status.state === 'active';
}

async function refreshAgentHookStatus() {
  refreshAgentHooksButton.disabled = true;
  try {
    renderAgentHookStatus(await invoke('desktop_agent_hook_status'));
  } catch (error) {
    codexHookState.textContent = '检查失败';
    codexHookCopy.textContent = String(error);
    codexHookCommand.hidden = true;
  } finally {
    refreshAgentHooksButton.disabled = false;
  }
}

function readPetPreferenceForm() {
  return normalizePetPreferences({
    petId: selectedPetId,
    size: petSize.value,
    motion: petMotion.value,
    animationSpeed: Number(petSpeed.value),
    agentLinkEnabled: agentLinkEnabled.checked,
    agentController: agentController.value,
    agentIdleTimeoutSeconds: Number(agentIdleTimeout.value),
    agentCompletionAlerts: agentCompletionAlerts.checked,
    agentDoNotDisturb: agentDoNotDisturb.checked,
    globalShortcutsEnabled: petGlobalShortcuts ? petGlobalShortcuts.checked : true,
  });
}

function syncPetSizeButtons(sizeValue) {
  for (const button of petSizeButtons) {
    const active = button.dataset.petSize === sizeValue;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

function populatePetPreferenceForm(value) {
  const preferences = normalizePetPreferences(value);
  syncAppearance(value);
  petSize.value = preferences.size;
  syncPetSizeButtons(preferences.size);
  petMotion.value = preferences.motion;
  petSpeed.value = String(preferences.animationSpeed);
  petSpeedValue.textContent = `${preferences.animationSpeed.toFixed(2)}×`;
  agentLinkEnabled.checked = preferences.agentLinkEnabled;
  agentIdleTimeout.value = String(preferences.agentIdleTimeoutSeconds);
  agentCompletionAlerts.checked = preferences.agentCompletionAlerts;
  agentDoNotDisturb.checked = preferences.agentDoNotDisturb;
  if (petGlobalShortcuts) petGlobalShortcuts.checked = preferences.globalShortcutsEnabled;
  renderAgentLinkStatus(latestAgentSnapshot, preferences.agentController);
  petPreferenceState.textContent = '已保存';
  renderPetLibrary();
}

async function refreshPetPreferences() {
  try {
    populatePetPreferenceForm(await invoke('get_desktop_pet_preferences'));
  } catch (error) {
    petPreferenceState.textContent = `读取失败：${String(error)}`;
  }
}

for (const control of [petSize, petMotion, agentLinkEnabled, agentController, agentIdleTimeout, agentCompletionAlerts, agentDoNotDisturb, petGlobalShortcuts].filter(Boolean)) {
  control.addEventListener('change', () => {
    if (control === petSize) syncPetSizeButtons(petSize.value);
    petPreferenceState.textContent = '有未保存修改';
  });
}
for (const button of petSizeButtons) {
  button.addEventListener('click', () => {
    petSize.value = button.dataset.petSize;
    syncPetSizeButtons(petSize.value);
    petPreferenceState.textContent = '有未保存修改';
  });
}
petSpeed.addEventListener('input', () => {
  petSpeedValue.textContent = `${Number(petSpeed.value).toFixed(2)}×`;
  petPreferenceState.textContent = '有未保存修改';
});
savePetPreferencesButton.addEventListener('click', async () => {
  savePetPreferencesButton.disabled = true;
  petPreferenceState.textContent = '正在保存…';
  try {
    populatePetPreferenceForm(await invoke('set_desktop_pet_preferences', { preferences: { ...readPetPreferenceForm(), pet3d: use3d } }));
  } catch (error) {
    petPreferenceState.textContent = `保存失败：${String(error)}`;
  } finally {
    savePetPreferencesButton.disabled = false;
  }
});

pairPetButton.addEventListener('click', async () => {
  pairPetButton.disabled = true;
  petStatusBadge.textContent = '等待授权';
  petStatusCopy.textContent = '已打开 AliceRealm 确认页面。请确认一次，消息、浏览和桌宠会同时恢复。';
  try {
    await invoke('start_desktop_device_authorization');
  } catch (error) {
    petStatusCopy.textContent = `设备授权未完成：${String(error)}`;
  } finally {
    await refreshPetStatus();
  }
});

togglePetButton.addEventListener('click', async () => {
  togglePetButton.disabled = true;
  try {
    await invoke('set_desktop_pet_visibility', { visible: !latestPetStatus?.visible });
    await refreshPetStatus();
  } catch (error) {
    petStatusCopy.textContent = `无法切换桌宠显示状态：${String(error)}`;
  } finally {
    togglePetButton.disabled = false;
  }
});

togglePetInputButton.addEventListener('click', async () => {
  togglePetInputButton.disabled = true;
  try {
    await invoke('set_desktop_pet_passthrough', { enabled: !latestPetStatus?.passthrough });
    await refreshPetStatus();
  } catch (error) {
    petStatusCopy.textContent = `无法切换桌宠交互状态：${String(error)}`;
  } finally {
    togglePetInputButton.disabled = false;
  }
});

refreshAgentHooksButton.addEventListener('click', refreshAgentHookStatus);
openCodexAgentButton.addEventListener('click', () => invoke('show_codex_agent_window'));

function renderStatus(status) {
  latestStatus = status;
  badge.textContent = `当前版本 ${status.current_version}`;
  state.className = 'update-state';
  notes.hidden = true;
  installButton.hidden = true;
  if (status.available) {
    state.textContent = `发现新版本 ${status.latest_version}`;
    state.classList.add('available');
    notes.textContent = status.notes || '此版本包含 AliceRealm 桌面端改进。';
    notes.hidden = false;
    installButton.hidden = false;
  } else {
    state.textContent = '你正在使用最新版本。';
  }
}

async function checkForUpdate() {
  checkButton.disabled = true;
  installButton.disabled = true;
  state.className = 'update-state';
  state.textContent = '正在检查官方更新…';
  try {
    renderStatus(await invoke('desktop_update_status'));
  } catch (error) {
    state.textContent = `暂时无法检查更新：${String(error)}`;
    state.classList.add('error');
  } finally {
    checkButton.disabled = false;
    installButton.disabled = false;
  }
}

checkButton.addEventListener('click', checkForUpdate);
installButton.addEventListener('click', async () => {
  if (!latestStatus?.available) return;
  checkButton.disabled = true;
  installButton.disabled = true;
  progressWrap.hidden = false;
  state.className = 'update-state available';
  state.textContent = `正在安装 ${latestStatus.latest_version}，请不要关闭 AliceRealm。`;
  try {
    await invoke('install_desktop_update');
  } catch (error) {
    state.textContent = `更新失败：${String(error)}`;
    state.className = 'update-state error';
    checkButton.disabled = false;
    installButton.disabled = false;
  }
});

const stopProgress = await listen('desktop-update-progress', (event) => {
  const downloaded = Number(event.payload?.downloaded || 0);
  const total = Number(event.payload?.total || 0);
  if (total > 0) {
    const percent = Math.min(100, Math.round(downloaded * 100 / total));
    progressBar.style.width = `${percent}%`;
    progressCopy.textContent = `已下载 ${percent}%`;
  } else if (event.payload?.state === 'downloaded') {
    progressBar.style.width = '100%';
    progressCopy.textContent = '下载完成，正在验证签名并启动安装程序…';
  } else {
    progressCopy.textContent = '正在下载更新…';
  }
});

const stopAvailable = await listen('desktop-update-available', (event) => renderStatus(event.payload));
const stopApproval = await listen('approval-requested', renderApprovals);
const stopApprovalUpdated = await listen('approval-updated', renderApprovals);
const stopPetPreferences = await listen('pet-preferences', event => {
  syncAppearance(event.payload);
  appearanceResult.textContent = '当前形象 · ' + (use3d ? threeCat.name : PET_CATALOG.find(p => p.id === selectedPetId).name);
});
const stopPetConnection = await listen('pet-connection', refreshPetStatus);
const stopAgentStatus = await listen('pet-agent-status', (event) => {
  renderAgentLinkStatus(event.payload);
  refreshAgentHookStatus();
});
window.addEventListener('beforeunload', () => { stopProgress(); stopAvailable(); stopApproval(); stopApprovalUpdated(); stopPetConnection(); stopPetPreferences(); stopAgentStatus(); }, { once: true });

async function refreshAgentLinkStatus() {
  try {
    renderAgentLinkStatus(await invoke('desktop_agent_link_status'));
  } catch (error) {
    agentLinkState.textContent = 'Agent 联动状态不可用';
    agentLinkCopy.textContent = String(error);
  }
}

const initialTasks = embeddedSection === 'pet'
  ? [refreshPetStatus(), refreshPetPreferences(), refreshAgentHookStatus(), refreshAgentLinkStatus()]
  : embeddedSection === 'general'
    ? [renderApprovals(), checkForUpdate()]
    : [renderApprovals(), refreshPetStatus(), refreshPetPreferences(), refreshAgentHookStatus(), refreshAgentLinkStatus(), checkForUpdate()];
await Promise.allSettled(initialTasks);
reportEmbeddedHeight();
