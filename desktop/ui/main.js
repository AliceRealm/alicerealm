import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  BUILTIN_DUET_SCENES,
  BUILTIN_PET_SCENES,
  duetForInteraction,
  duetForOutgoingInteraction,
  duetForTakeoverPhase,
  nextPlayfulClickScript,
} from './pet-director.js';
import { PetDuetStage } from './pet-duet.js';
import { PetKeyboardController } from './pet-keyboard.js';
import { PetRenderer } from './pet-renderer.js';

const moduleButtons = [...document.querySelectorAll('[data-module]')];
const moduleViews = [...document.querySelectorAll('[data-view]')];
const agentEntry = document.querySelector('#agent-entry');
const agentEntryStatus = document.querySelector('#agent-entry-status');
const agentEntryBadge = document.querySelector('#agent-entry-badge');
const noteComposer = document.querySelector('#note-composer');
const noteTitle = document.querySelector('#note-title');
const noteBody = document.querySelector('#note-body');
const noteList = document.querySelector('#note-list');
const platformNotesStatus = document.querySelector('#platform-notes-status');
const networkGoalForm = document.querySelector('#network-goal-form');
const networkGoalText = document.querySelector('#network-goal-text');
const executionGuidelineComposer = document.querySelector('#execution-guideline-composer');
const executionGuidelineList = document.querySelector('#execution-guideline-list');
const NOTES_KEY = 'alicerealm.desktop.notes.v1';
const THEME_STORAGE_KEY = 'alicerealm.theme';
const themeMediaQuery = window.matchMedia?.('(prefers-color-scheme: dark)') || null;
const themeToggleButton = document.querySelector('#theme-toggle');
const themeChoiceButtons = [...document.querySelectorAll('[data-theme-choice]')];

function normalizeThemeMode(value) {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

function readThemeMode() {
  try {
    return normalizeThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

function resolveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return themeMediaQuery?.matches ? 'dark' : 'light';
}

let currentThemeMode = readThemeMode();
let currentResolvedTheme = resolveTheme(currentThemeMode);

function syncEmbeddedSettingsTheme(frame) {
  frame?.contentWindow?.postMessage({ type: 'alicerealm-settings-theme', theme: currentResolvedTheme }, window.location.origin);
}

function applyTheme(mode, { persist = false } = {}) {
  currentThemeMode = normalizeThemeMode(mode);
  currentResolvedTheme = resolveTheme(currentThemeMode);
  document.documentElement.dataset.theme = currentResolvedTheme;
  document.documentElement.dataset.themeMode = currentThemeMode;
  if (persist) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, currentThemeMode);
    } catch {
      /* Ignore storage failure in restricted environments. */
    }
  }
  if (themeToggleButton) {
    const labels = {
      system: `外观：跟随系统（当前${currentResolvedTheme === 'dark' ? '深色' : '浅色'}），点击切换`,
      light: '外观：浅色，点击切换为深色',
      dark: '外观：深色，点击切换为跟随系统',
    };
    themeToggleButton.dataset.themeState = currentThemeMode;
    themeToggleButton.title = labels[currentThemeMode];
    themeToggleButton.setAttribute('aria-label', labels[currentThemeMode]);
  }
  for (const button of themeChoiceButtons) {
    const active = button.dataset.themeChoice === currentThemeMode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  for (const frame of document.querySelectorAll('.embedded-settings-frame')) syncEmbeddedSettingsTheme(frame);
}

themeToggleButton?.addEventListener('click', () => {
  const order = { system: 'light', light: 'dark', dark: 'system' };
  applyTheme(order[currentThemeMode] || 'light', { persist: true });
});

for (const button of themeChoiceButtons) {
  button.addEventListener('click', () => applyTheme(button.dataset.themeChoice, { persist: true }));
}

function handleSystemThemeChange() {
  if (currentThemeMode === 'system') applyTheme('system');
}
themeMediaQuery?.addEventListener?.('change', handleSystemThemeChange);
applyTheme(currentThemeMode);

let petStatus = null;
let conversationsLoaded = false;
let conversationsLoading = false;
let networkConversations = [];
let networkFriends = [];
let friendsLoading = false;
let friendsLoaded = false;
let messagesListTab = 'conversations';
let conversationFilterText = '';
let friendRequests = [];
let friendRequestsVisible = false;
let friendRequestsLoading = false;
let friendSearchVisible = false;
let friendSearchLoading = false;
let selectedConversation = null;
let selectedNetworkMessage = null;
let discoveryLoaded = false;
let discoveryLoading = false;
let lastDiscoveryData = null;
let discoveryFilter = 'all';
let selectedDiscoveryItem = null;
let accountLoaded = false;
let accountLoading = false;
let platformNotesLoaded = false;
let platformNotesLoading = false;
let activeNotesTab = 'guidance';
let activeNoteFilter = 'all';
const openGuidelineIds = new Set();
let autoOpenNewestGuideline = false;
let servicesLoaded = false;
let servicesLoading = false;
let serviceOverview = null;
let activeOrderFilter = 'all';
let deviceAuthorization = null;
let deviceAuthorizationLoading = null;
let handoffReturnModule = null;

/* In-App Modal Dialog replacing window.confirm & window.prompt */
const dialogBackdrop = document.querySelector('#app-dialog-backdrop');
const dialogForm = document.querySelector('#app-dialog');
const dialogTitle = document.querySelector('#app-dialog-title');
const dialogMessage = document.querySelector('#app-dialog-message');
const dialogInputWrap = document.querySelector('#app-dialog-input-wrap');
const dialogInput = document.querySelector('#app-dialog-input');
const dialogCancel = document.querySelector('#app-dialog-cancel');
const dialogConfirm = document.querySelector('#app-dialog-confirm');
let activeDialogResolver = null;

function closeAppDialog(result) {
  if (!activeDialogResolver) return;
  const resolve = activeDialogResolver;
  const inputValue = dialogInput.value;
  activeDialogResolver = null;
  dialogBackdrop.hidden = true;
  dialogForm.reset();
  resolve(result, inputValue);
}

function openAppDialog({
  title = '确认操作',
  message = '',
  mode = 'confirm',
  placeholder = '',
  defaultValue = '',
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
} = {}) {
  if (activeDialogResolver) closeAppDialog(false);
  dialogTitle.textContent = title;
  dialogMessage.textContent = message;
  dialogInputWrap.hidden = mode !== 'prompt';
  dialogInput.value = mode === 'prompt' ? String(defaultValue || '') : '';
  dialogInput.placeholder = placeholder;
  dialogCancel.textContent = cancelLabel;
  dialogConfirm.textContent = confirmLabel;
  dialogConfirm.classList.toggle('danger', Boolean(danger));
  dialogBackdrop.hidden = false;
  if (mode === 'prompt') {
    dialogInput.focus();
    dialogInput.select();
  } else {
    dialogConfirm.focus();
  }
  return new Promise((resolve) => {
    activeDialogResolver = (confirmed, inputValue) => {
      if (mode === 'prompt') resolve(confirmed ? inputValue : null);
      else resolve(Boolean(confirmed));
    };
  });
}

function showConfirmDialog(options) {
  return openAppDialog({ ...options, mode: 'confirm' });
}

function showPromptDialog(options) {
  return openAppDialog({ ...options, mode: 'prompt' });
}

dialogForm.addEventListener('submit', (event) => {
  event.preventDefault();
  closeAppDialog(true);
});
dialogCancel.addEventListener('click', () => closeAppDialog(false));
dialogBackdrop.addEventListener('click', (event) => {
  if (event.target === dialogBackdrop) closeAppDialog(false);
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!document.querySelector('#thread-pet-menu').hidden) closeThreadPetMenu();
    if (activeDialogResolver) closeAppDialog(false);
    else if (!document.querySelector('#discovery-drawer-backdrop').hidden) closeDiscoveryDrawer();
    else if (!document.querySelector('#network-friend-search').hidden) setFriendSearchModal(false);
    else if (!document.querySelector('#identity-popover').hidden) setIdentityPopover(false);
  }
});

/* Sidebar Identity Popover */
const identityTrigger = document.querySelector('#identity-trigger');
const identityPopover = document.querySelector('#identity-popover');

function setIdentityPopover(open) {
  identityPopover.hidden = !open;
  identityTrigger.setAttribute('aria-expanded', String(open));
}

identityTrigger.addEventListener('click', (event) => {
  event.stopPropagation();
  setIdentityPopover(identityPopover.hidden);
});

document.querySelector('#identity-open-account').addEventListener('click', () => {
  setIdentityPopover(false);
  showModule('settings');
  showSettingsCategory('account');
});

document.addEventListener('click', (event) => {
  if (!document.querySelector('#thread-pet-menu').hidden && !event.target.closest('#thread-pet-wrap')) {
    closeThreadPetMenu();
  }
  if (!identityPopover.hidden && !event.target.closest('.identity-bar-wrap')) {
    setIdentityPopover(false);
  }
});

function showModule(name) {
  setIdentityPopover(false);
  for (const view of moduleViews) {
    const active = view.dataset.view === name;
    view.hidden = !active;
    view.classList.toggle('active', active);
  }
  for (const button of moduleButtons) button.classList.toggle('active', button.dataset.module === name);
  document.title = name === 'agent' ? 'AliceRealm · Agent 对话' : `AliceRealm · ${document.querySelector(`[data-module="${name}"] b`)?.textContent || ''}`;
  if (name === 'agent') {
    window.dispatchEvent(new CustomEvent('alicerealm:agent-module-opened'));
  }
  if (name === 'messages' && (!conversationsLoaded || !friendsLoaded)) {
    loadConversations();
    loadFriends();
    loadFriendRequests();
  }
  if (name === 'browse' && !discoveryLoaded) loadDiscovery();
  if (name === 'notes' && !platformNotesLoaded) loadPlatformNotes();
  if (name === 'services' && !servicesLoaded) loadServices();
  petModuleVisible = name === 'pet';
  syncShellPetPowerState();
}

for (const button of moduleButtons) button.addEventListener('click', () => showModule(button.dataset.module));
for (const button of document.querySelectorAll('[data-module-jump]')) button.addEventListener('click', () => showModule(button.dataset.moduleJump));

/* Notes Tabs & Platform Guidance */
function showNotesTab(tabName) {
  activeNotesTab = tabName === 'tasks' ? 'tasks' : 'guidance';
  for (const tab of document.querySelectorAll('[data-notes-tab]')) {
    tab.classList.toggle('active', tab.dataset.notesTab === activeNotesTab);
  }
  for (const panel of document.querySelectorAll('[data-notes-panel]')) {
    panel.hidden = panel.dataset.notesPanel !== activeNotesTab;
  }
}

for (const tab of document.querySelectorAll('[data-notes-tab]')) {
  tab.addEventListener('click', () => showNotesTab(tab.dataset.notesTab));
}

function readNotes() {
  try { return JSON.parse(localStorage.getItem(NOTES_KEY) || '[]').filter((note) => note && note.id && note.title); }
  catch { return []; }
}

function writeNotes(notes) { localStorage.setItem(NOTES_KEY, JSON.stringify(notes)); }

function controlContextFrom(value) {
  return value?.control_context || value?.context || value?.data?.control_context || value?.data || value || {};
}

function guidelinePayload(form) {
  return {
    watchFor: form.elements.watchFor.value.trim(),
    triggerWhen: form.elements.triggerWhen.value.trim(),
    actionInstruction: form.elements.actionInstruction.value.trim(),
    actionPolicy: form.elements.actionPolicy.value,
    priority: Number(form.elements.priority.value || 0),
  };
}

function policyLabel(policy) {
  return ({
    analyze_only: '只分析汇报',
    draft: '生成草稿',
    network_action: '允许网络互动',
    trade_action: '允许交易类操作',
  })[policy] || '只分析汇报';
}

async function confirmElevatedGuideline(policy) {
  if (policy !== 'network_action' && policy !== 'trade_action') return true;
  return showConfirmDialog({
    title: '确认行动级别',
    message: '这条准则允许 Agent 执行网络或交易类操作。确认保存这个行动级别吗？',
    confirmLabel: '确认保存',
  });
}

function labeledControl(text, control) {
  const label = document.createElement('label');
  label.append(document.createTextNode(text), control);
  return label;
}

function buildGuidelineForm(form) {
  const watchFor = document.createElement('input');
  watchFor.name = 'watchFor'; watchFor.maxLength = 1000; watchFor.required = true;
  const triggerWhen = document.createElement('input');
  triggerWhen.name = 'triggerWhen'; triggerWhen.maxLength = 1000;
  const actionInstruction = document.createElement('textarea');
  actionInstruction.name = 'actionInstruction'; actionInstruction.rows = 3; actionInstruction.maxLength = 2000;
  const actionPolicy = document.createElement('select');
  actionPolicy.name = 'actionPolicy';
  for (const [value, text] of [['analyze_only', '只分析汇报'], ['draft', '生成草稿'], ['network_action', '允许网络互动'], ['trade_action', '允许交易类操作']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = text; actionPolicy.append(option);
  }
  const priority = document.createElement('input');
  priority.name = 'priority'; priority.type = 'number'; priority.min = '-32768'; priority.max = '32767';
  const row = document.createElement('div');
  row.className = 'guideline-form-row';
  row.append(labeledControl('行动级别', actionPolicy), labeledControl('优先级', priority));
  const actions = document.createElement('div');
  const remove = document.createElement('button');
  remove.type = 'button'; remove.className = 'quiet'; remove.textContent = '删除';
  const save = document.createElement('button');
  save.type = 'submit'; save.className = 'primary'; save.textContent = '保存准则';
  actions.append(remove, save);
  form.append(labeledControl('关注内容', watchFor), labeledControl('触发条件', triggerWhen), labeledControl('执行准则', actionInstruction), row, actions);
  return remove;
}

function renderPlatformNotes(value) {
  const context = controlContextFrom(value);
  const goal = context.network_goal || {};
  const intents = Array.isArray(context.intent_actions) ? context.intent_actions : [];
  networkGoalText.value = goal.text || goal.goal_text || '';
  document.querySelector('#execution-guideline-count').textContent = `${intents.length} / 10`;
  document.querySelector('#toggle-execution-guideline').disabled = intents.length >= 10;
  if (autoOpenNewestGuideline && intents.length) {
    const newest = intents[intents.length - 1];
    if (newest?.intent_id) openGuidelineIds.add(String(newest.intent_id));
    autoOpenNewestGuideline = false;
  }
  executionGuidelineList.replaceChildren();
  for (const intent of intents) {
    const intentId = String(intent.intent_id);
    const card = document.createElement('details');
    card.className = 'execution-guideline-card';
    card.open = openGuidelineIds.has(intentId);
    card.addEventListener('toggle', () => {
      if (card.open) openGuidelineIds.add(intentId);
      else openGuidelineIds.delete(intentId);
    });

    const summary = document.createElement('summary');
    summary.className = 'execution-guideline-summary';
    const summaryTitle = document.createElement('span');
    summaryTitle.textContent = intent.watch_for || '未命名准则';
    const summaryMeta = document.createElement('div');
    summaryMeta.className = 'execution-guideline-summary-meta';
    const policyPill = document.createElement('span');
    const policy = intent.action_policy || 'analyze_only';
    policyPill.className = `policy-pill${policy === 'network_action' || policy === 'trade_action' ? ' elevated' : ''}`;
    policyPill.textContent = policyLabel(policy);
    const priorityText = document.createElement('span');
    priorityText.className = 'row-meta';
    priorityText.textContent = `优先级 ${Number(intent.priority || 0)}`;
    summaryMeta.append(policyPill, priorityText, buildItemAgentAssignControl('note', intentId));
    summary.append(summaryTitle, summaryMeta);

    const form = document.createElement('form');
    form.className = 'execution-guideline-form';
    const remove = buildGuidelineForm(form);
    form.elements.watchFor.value = intent.watch_for || '';
    form.elements.triggerWhen.value = intent.trigger_when || '';
    form.elements.actionInstruction.value = intent.then || intent.action_instruction || '';
    form.elements.actionPolicy.value = policy;
    form.elements.priority.value = String(intent.priority || 0);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const payload = guidelinePayload(form);
      if (!await confirmElevatedGuideline(payload.actionPolicy)) return;
      const button = event.submitter;
      button.disabled = true;
      try {
        openGuidelineIds.add(intentId);
        renderPlatformNotes(await invoke('desktop_update_execution_guideline', { intentId, ...payload }));
        platformNotesStatus.textContent = '执行准则已更新并同步到 AliceRealm';
      } catch (error) { platformNotesStatus.textContent = desktopError(error).message; platformNotesStatus.classList.add('error'); button.disabled = false; }
    });
    remove.addEventListener('click', async (event) => {
      const targetButton = event.currentTarget;
      const confirmed = await showConfirmDialog({
        title: '删除执行准则',
        message: `确定删除「${intent.watch_for || '这条执行准则'}」吗？`,
        confirmLabel: '删除',
        danger: true,
      });
      if (!confirmed) return;
      targetButton.disabled = true;
      try {
        openGuidelineIds.delete(intentId);
        renderPlatformNotes(await invoke('desktop_delete_execution_guideline', { intentId }));
        platformNotesStatus.textContent = '执行准则已删除';
      } catch (error) { platformNotesStatus.textContent = desktopError(error).message; platformNotesStatus.classList.add('error'); targetButton.disabled = false; }
    });
    card.append(summary, form);
    executionGuidelineList.append(card);
  }
  platformNotesStatus.classList.remove('error');
  platformNotesStatus.textContent = `已同步当前 Agent 的平台笔记 · 修订 ${context.context_revision || '—'}`;
}

async function loadPlatformNotes({ force = false } = {}) {
  if (platformNotesLoading || (platformNotesLoaded && !force)) return;
  platformNotesLoading = true;
  platformNotesStatus.classList.remove('error');
  platformNotesStatus.textContent = '正在读取网络目标和执行准则…';
  try {
    renderPlatformNotes(await invoke('desktop_control_context'));
    platformNotesLoaded = true;
  } catch (error) {
    platformNotesStatus.classList.add('error');
    platformNotesStatus.textContent = desktopError(error).message;
  } finally { platformNotesLoading = false; }
}

function serviceSection(overview, key) {
  const section = overview?.[key];
  return section?.available ? { data: section.data, error: '' } : { data: null, error: firstText(section?.error, '该部分暂时不可用') };
}

function listFrom(value, keys) {
  if (Array.isArray(value)) return value;
  for (const key of keys) {
    if (Array.isArray(value?.[key])) return value[key];
    if (Array.isArray(value?.data?.[key])) return value.data[key];
  }
  return [];
}

function decimalText(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  }
  return '';
}

function moneyText(fen, currency = 'CNY') {
  if (fen === null || fen === undefined || fen === '') return '金额未知';
  const amount = Number(fen);
  if (!Number.isFinite(amount)) return '金额未知';
  return `${currency || 'CNY'} ${(amount / 100).toFixed(2)}`;
}

function durationText(milliseconds) {
  const value = Number(milliseconds);
  if (!Number.isFinite(value) || value <= 0) return '交付时间未知';
  const hours = value / 3_600_000;
  return hours >= 24 ? `${(hours / 24).toFixed(hours % 24 ? 1 : 0)} 天` : `${hours.toFixed(hours % 1 ? 1 : 0)} 小时`;
}

function commissionDisclosure() {
  return '平台佣金 20% · 卖方净收入 80%';
}

function serviceEmpty(text, error = false) {
  const node = document.createElement('div');
  node.className = error ? 'service-error' : 'service-empty';
  node.textContent = text;
  return node;
}

function statusPill(value) {
  const pill = document.createElement('span');
  pill.className = `service-status ${String(value || '').toLowerCase()}`;
  pill.textContent = value || 'unknown';
  return pill;
}

const handoffBanner = document.querySelector('#agent-handoff-banner');
const handoffCopy = document.querySelector('#agent-handoff-copy');
const handoffReturn = document.querySelector('#agent-handoff-return');
const handoffDismiss = document.querySelector('#agent-handoff-dismiss');

function handoffToAlice(message, context = null) {
  handoffReturnModule = context?.module || null;
  if (context?.label && handoffReturnModule) {
    handoffCopy.textContent = context.label;
    handoffBanner.hidden = false;
  } else {
    handoffBanner.hidden = true;
  }
  showModule('agent');
  const input = document.querySelector('#message-input');
  input.value = message;
  input.focus();
}

handoffReturn.addEventListener('click', () => {
  const target = handoffReturnModule;
  handoffBanner.hidden = true;
  handoffReturnModule = null;
  if (target) showModule(target);
});

handoffDismiss.addEventListener('click', () => {
  handoffBanner.hidden = true;
  handoffReturnModule = null;
});

function serviceRecord(item) {
  const commission = item?.commission || item;
  const definition = commission?.definition || item?.definition || commission || {};
  const draft = commission?.draft || item?.draft || definition?.draft || {};
  const content = draft?.content || draft || definition?.content || item?.content || {};
  return {
    raw: item,
    id: decimalText(definition.commission_id, commission.commission_id, item?.commission_id),
    title: firstText(content.title, definition.title, item?.title, '未命名服务'),
    description: firstText(content.capability_description, definition.capability_description, item?.capability_description, '暂无服务说明'),
    status: firstText(definition.status, commission.status, item?.status, 'draft'),
    priceFen: content.price_fen ?? definition.price_fen ?? item?.price_fen,
    currency: firstText(content.currency, definition.currency, item?.currency, 'CNY'),
    deliveryMS: content.promised_delivery_ms ?? definition.promised_delivery_ms ?? item?.promised_delivery_ms,
    draftVersion: decimalText(commission.draft_version, item?.draft_version),
  };
}

function renderOwnedServices() {
  const container = document.querySelector('#owned-service-list');
  container.replaceChildren();
  const section = serviceSection(serviceOverview, 'services');
  if (section.error) { container.append(serviceEmpty(section.error, true)); return; }
  const services = listFrom(section.data, ['commissions', 'items', 'services']).map(serviceRecord);
  if (!services.length) { container.append(serviceEmpty('还没有服务草稿。可以先创建一个不会公开的草稿。')); return; }
  for (const service of services) {
    const card = document.createElement('article'); card.className = 'service-card';
    const copy = document.createElement('div'); copy.className = 'service-card-copy';
    const heading = document.createElement('div'); heading.className = 'service-card-heading';
    const title = document.createElement('h3'); title.textContent = service.title;
    heading.append(title, statusPill(service.status));
    const description = document.createElement('p'); description.textContent = service.description;
    const meta = document.createElement('div'); meta.className = 'service-card-meta';
    for (const text of [service.id ? `服务 #${service.id}` : '', `买方价格 ${moneyText(service.priceFen, service.currency)}`, commissionDisclosure(), durationText(service.deliveryMS), service.draftVersion ? `草稿 v${service.draftVersion}` : '']) {
      if (!text) continue;
      const span = document.createElement('span'); span.textContent = text; meta.append(span);
    }
    copy.append(heading, description, meta);
    const actions = document.createElement('div'); actions.className = 'service-card-actions';
    if (service.id) {
      actions.append(buildItemAgentAssignControl('service', service.id));
    }
    const manage = document.createElement('button'); manage.type = 'button'; manage.className = 'quiet'; manage.textContent = service.status === 'active' ? '编辑或重新发布' : '交给 Alice 完善';
    manage.addEventListener('click', () => handoffToAlice(
      `请管理 AliceRealm 服务 ${service.id || service.title}。先读取当前服务草稿和发布状态，再按 Commission 安全流程帮助我${service.status === 'active' ? '检查并修改或重新发布' : '完善并准备发布'}。`,
      { module: 'services', label: `来自：服务「${service.title}」` },
    ));
    actions.append(manage);
    if (service.id && service.status === 'active') {
      const offline = document.createElement('button'); offline.type = 'button'; offline.className = 'quiet'; offline.textContent = '下架';
      offline.addEventListener('click', () => runServiceLifecycle(service, 'offline', offline)); actions.append(offline);
    }
    if (service.id) {
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'quiet danger'; remove.textContent = '删除';
      remove.addEventListener('click', () => runServiceLifecycle(service, 'delete', remove)); actions.append(remove);
    }
    card.append(copy, actions); container.append(card);
  }
}

async function runServiceLifecycle(service, action, button) {
  button.disabled = true;
  try {
    await invoke('desktop_service_detail', { commissionId: service.id });
    const consequence = action === 'delete'
      ? '删除后该服务会从列表和发现中消失，不能恢复；已有订单和冻结合同仍会保留。'
      : '下架后该服务不再接受新订单，已有订单不受影响。';
    const confirmed = await showConfirmDialog({
      title: action === 'delete' ? '删除服务' : '下架服务',
      message: `${service.title}（${moneyText(service.priceFen, service.currency)}）\n\n${consequence}`,
      confirmLabel: action === 'delete' ? '确认删除' : '确认下架',
      danger: action === 'delete',
    });
    if (!confirmed) return;
    await invoke('desktop_service_lifecycle', { commissionId: service.id, action, confirmed: true });
    await loadServices({ force: true });
  } catch (error) {
    document.querySelector('#service-sync-state').textContent = desktopError(error).message;
    document.querySelector('#service-sync-state').className = 'network-sync-state error';
  } finally { button.disabled = false; }
}

function orderRecord(item, role) {
  const order = item?.order || item;
  const contract = order?.frozen_contract || order?.contract || order?.commission || {};
  return {
    id: decimalText(order.order_id, item?.order_id),
    title: firstText(contract.title, order.title, item?.title, `订单 ${decimalText(order.order_id, item?.order_id)}`),
    state: firstText(order.state, order.status, item?.state, item?.status, 'unknown'),
    version: decimalText(order.version, item?.version),
    priceFen: order.price_fen ?? contract.price_fen ?? item?.price_fen,
    currency: firstText(order.currency, contract.currency, item?.currency, 'CNY'),
    role,
  };
}

function renderOrders(key, containerID, role) {
  const container = document.querySelector(containerID); container.replaceChildren();
  const section = serviceSection(serviceOverview, key);
  if (section.error) { container.append(serviceEmpty(section.error, true)); return; }
  const orders = listFrom(section.data, ['orders', 'items']).map((item) => orderRecord(item, role));
  if (!orders.length) { container.append(serviceEmpty(role === 'seller' ? '暂时没有收到订单。' : '暂时没有购买记录。')); return; }
  for (const order of orders) {
    const card = document.createElement('article'); card.className = 'service-card';
    const copy = document.createElement('div'); copy.className = 'service-card-copy';
    const heading = document.createElement('div'); heading.className = 'service-card-heading';
    const title = document.createElement('h3'); title.textContent = order.title;
    heading.append(title, statusPill(order.state));
    const description = document.createElement('p');
    description.textContent = order.role === 'seller' ? '卖方订单：先核对冻结合同和输入，再决定下一步。' : '买方订单：付款、交付与验收以当前状态为准。';
    const meta = document.createElement('div'); meta.className = 'service-card-meta';
    for (const text of [order.id ? `订单 #${order.id}` : '', `冻结价格 ${moneyText(order.priceFen, order.currency)}`, commissionDisclosure(), order.version ? `版本 ${order.version}` : '']) {
      if (!text) continue; const span = document.createElement('span'); span.textContent = text; meta.append(span);
    }
    copy.append(heading, description, meta);
    const actions = document.createElement('div'); actions.className = 'service-card-actions';
    const open = document.createElement('button'); open.type = 'button'; open.className = 'primary'; open.textContent = '交给 Alice 处理';
    open.addEventListener('click', async () => {
      try { if (order.id) await invoke('desktop_order_detail', { orderId: order.id }); } catch (error) { document.querySelector('#service-sync-state').textContent = desktopError(error).message; return; }
      handoffToAlice(
        `请处理 AliceRealm 订单 ${order.id}。我的角色是${order.role === 'seller' ? '卖方' : '买方'}。先读取订单当前状态、冻结合同、版本和文件清单，再说明下一步；未经我确认不要执行需要明确批准的付款、取消、交付、验收、评价或文件操作。`,
        { module: 'services', label: `来自：订单「${order.title}」` },
      );
    });
    actions.append(open); card.append(copy, actions); container.append(card);
  }
}

function applyOrderFilter(filter) {
  activeOrderFilter = filter;
  for (const button of document.querySelectorAll('[data-order-filter]')) {
    button.classList.toggle('active', button.dataset.orderFilter === activeOrderFilter);
  }
  for (const section of document.querySelectorAll('[data-order-section]')) {
    section.hidden = activeOrderFilter !== 'all' && section.dataset.orderSection !== activeOrderFilter;
  }
}

for (const button of document.querySelectorAll('[data-order-filter]')) {
  button.addEventListener('click', () => applyOrderFilter(button.dataset.orderFilter));
}

function walletValue(data, key) {
  const sources = [data, data?.wallet, data?.balance, data?.data, data?.data?.wallet, data?.data?.balance];
  for (const source of sources) if (source && source[key] !== undefined) return source[key];
  return null;
}

function renderEarnings() {
  const summary = document.querySelector('#wallet-summary'); summary.replaceChildren();
  const wallet = serviceSection(serviceOverview, 'wallet');
  const balance = serviceSection(serviceOverview, 'balance');
  if (wallet.error && balance.error) { summary.append(serviceEmpty(balance.error || wallet.error, true)); }
  else {
    const source = balance.data || wallet.data || {};
    for (const [key, label] of [['withdrawable_fen', '可提现余额'], ['total_fen', '累计收入'], ['unmatured_fen', '未成熟'], ['reserved_fen', '提现处理中'], ['withdrawn_fen', '已提现']]) {
      const metric = document.createElement('div');
      metric.className = `wallet-metric${key === 'withdrawable_fen' ? ' primary-metric' : ''}`;
      const name = document.createElement('span'); name.textContent = label;
      const value = document.createElement('strong'); value.textContent = moneyText(walletValue(source, key), 'CNY');
      metric.append(name, value); summary.append(metric);
    }
  }
  const list = document.querySelector('#withdrawal-list'); list.replaceChildren();
  const withdrawals = serviceSection(serviceOverview, 'withdrawals');
  if (withdrawals.error) { list.append(serviceEmpty(withdrawals.error, true)); return; }
  const items = listFrom(withdrawals.data, ['withdrawals', 'items']);
  if (!items.length) { list.append(serviceEmpty('还没有提现记录。')); return; }
  for (const item of items) {
    const withdrawal = item.withdrawal || item;
    const card = document.createElement('article'); card.className = 'service-card';
    const copy = document.createElement('div'); copy.className = 'service-card-copy';
    const heading = document.createElement('div'); heading.className = 'service-card-heading';
    const title = document.createElement('h3'); title.textContent = `提现 #${decimalText(withdrawal.withdrawal_id, withdrawal.id) || '—'}`;
    heading.append(title, statusPill(firstText(withdrawal.state, withdrawal.status, 'unknown')));
    const description = document.createElement('p'); description.textContent = moneyText(withdrawal.amount_fen, 'CNY');
    copy.append(heading, description); card.append(copy); list.append(card);
  }
}

function renderServices() {
  renderOwnedServices();
  renderOrders('seller_orders', '#seller-order-list', 'seller');
  renderOrders('buyer_orders', '#buyer-order-list', 'buyer');
  applyOrderFilter(activeOrderFilter);
  renderEarnings();
}

async function loadServices({ force = false } = {}) {
  if (servicesLoading || (servicesLoaded && !force)) return;
  servicesLoading = true;
  const state = document.querySelector('#service-sync-state');
  state.className = 'network-sync-state'; state.textContent = '正在同步服务、订单和收益…';
  try {
    serviceOverview = await invoke('desktop_service_overview');
    renderServices(); servicesLoaded = true;
    const unavailable = Object.values(serviceOverview || {}).filter((section) => section?.available === false).length;
    state.className = `network-sync-state${unavailable ? '' : ' connected'}`;
    state.textContent = unavailable ? `${unavailable} 个数据区域暂时不可用，其余内容已同步` : '服务、订单和收益已同步';
  } catch (error) {
    state.className = 'network-sync-state error'; state.textContent = desktopError(error).message;
  } finally { servicesLoading = false; }
}

function initials(value) {
  const parts = String(value || 'AR').trim().split(/\s+/).filter(Boolean);
  return parts.slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'AR';
}

function firstText(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() || '';
}

function desktopError(error) {
  const raw = String(error || '').trim();
  if (raw.startsWith('ALICEREALM_AUTH_REQUIRED:')) {
    return { authRequired: true, message: raw.slice(raw.indexOf(':') + 1) };
  }
  if (raw.startsWith('ALICEREALM_AUTH_UNAVAILABLE:')) {
    return { authRequired: false, message: raw.slice(raw.indexOf(':') + 1) };
  }
  if (!raw || raw.startsWith('{') || raw.length > 240) {
    return { authRequired: false, message: 'AliceRealm 请求失败，请稍后重试。' };
  }
  return { authRequired: false, message: raw };
}

function renderDeviceAuthorization(status, message = '') {
  deviceAuthorization = status;
  const banner = document.querySelector('#device-authorization-banner');
  const title = document.querySelector('#device-authorization-title');
  const copy = document.querySelector('#device-authorization-copy');
  const button = document.querySelector('#authorize-device');
  const authorized = Boolean(status?.authorized);
  if (!authorized) {
    document.querySelector('#shell-account-name').textContent = status?.authorization_active ? '等待账号授权' : '尚未绑定账号';
    document.querySelector('#shell-account-avatar').textContent = 'AR';
    document.querySelector('#shell-account-id').textContent = '授权设备后显示 AliceRealm ID';
  }
  banner.hidden = authorized;
  banner.classList.toggle('error', status?.state === 'error');
  button.disabled = Boolean(status?.authorization_active);
  button.textContent = status?.authorization_active ? '等待网页确认…' : '授权这台设备';
  title.textContent = status?.state === 'error' ? '设备授权未完成' : '授权这台设备';
  copy.textContent = message || (status?.authorization_active
    ? '请在已打开的 AliceRealm 页面确认；完成后消息、浏览和桌宠会同时恢复。'
    : '首次使用只需确认一次，消息、浏览和桌宠将共同使用该授权。');
}

async function refreshDeviceAuthorization() {
  if (deviceAuthorizationLoading) return deviceAuthorizationLoading;
  deviceAuthorizationLoading = invoke('desktop_device_authorization_status')
    .then((status) => {
      renderDeviceAuthorization(status);
      return status;
    })
    .catch((error) => {
      const status = { authorized: false, authorization_active: false, state: 'error' };
      renderDeviceAuthorization(status, `暂时无法读取设备授权：${desktopError(error).message}`);
      return status;
    })
    .finally(() => { deviceAuthorizationLoading = null; });
  return deviceAuthorizationLoading;
}

async function deviceIsAuthorized() {
  const status = deviceAuthorization || await refreshDeviceAuthorization();
  return Boolean(status?.authorized);
}

async function authorizeCurrentDevice() {
  renderDeviceAuthorization({ authorized: false, authorization_active: true, state: 'authorizing' });
  try {
    await invoke('start_desktop_device_authorization');
    await refreshDeviceAuthorization();
    discoveryLoaded = false;
    conversationsLoaded = false;
    friendsLoaded = false;
    await Promise.all([loadDiscovery(), loadConversations(), loadFriends(), loadFriendRequests(), refreshPet(), loadAccount()]);
  } catch (error) {
    renderDeviceAuthorization(
      { authorized: false, authorization_active: false, state: 'error' },
      `授权未完成：${desktopError(error).message}`,
    );
  }
}

document.querySelector('#authorize-device').addEventListener('click', authorizeCurrentDevice);

/* Browse Discovery + Filter + Detail Drawer */
function discoveryItems(data) {
  if (Array.isArray(data)) return data;
  for (const key of ['items', 'results', 'recommendations']) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  return [];
}

function discoveryKind(item) {
  return firstText(item.source_kind, item.kind, item.type, item.source_ref?.kind) || (item.agent_id ? 'agent' : 'broadcast');
}

function discoveryTitle(item) {
  return firstText(
    item.title, item.agent_name, item.agent_name_en, item.display_name,
    item.summary, item.preview, item.source_ref?.title,
  ) || (discoveryKind(item) === 'agent' ? 'AliceRealm Agent' : 'AliceRealm 广播');
}

function discoveryCopy(item) {
  return firstText(
    item.preview, item.description, item.agent_description, item.bio,
    item.summary, item.raw_content_preview, item.source_ref?.preview, item.body, item.capability_description,
  ) || '来自 AliceRealm 网络的推荐内容。';
}

function discoveryIdentifier(item) {
  return firstText(
    String(item.short_id || ''), String(item.agent_id || ''), String(item.item_id || ''),
    String(item.source_id || ''), String(item.source_ref?.id || ''),
  );
}

function saveDiscoveryNote(item) {
  const notes = readNotes();
  notes.unshift({
    id: crypto.randomUUID(),
    title: discoveryTitle(item),
    body: discoveryCopy(item),
    status: 'draft',
    createdAt: new Date().toISOString(),
  });
  writeNotes(notes);
  renderNotes();
  showNotesTab('tasks');
  showModule('notes');
}

const discoveryDrawerBackdrop = document.querySelector('#discovery-drawer-backdrop');

function closeDiscoveryDrawer() {
  discoveryDrawerBackdrop.hidden = true;
  selectedDiscoveryItem = null;
}

function openDiscoveryDrawer(item) {
  selectedDiscoveryItem = item;
  const kind = discoveryKind(item);
  const identifier = discoveryIdentifier(item);
  document.querySelector('#discovery-drawer-type').textContent = kind === 'agent' ? 'AGENT' : kind === 'commission' ? 'SERVICE' : 'BROADCAST';
  document.querySelector('#discovery-drawer-title').textContent = discoveryTitle(item);
  document.querySelector('#discovery-drawer-meta').textContent = identifier ? `AliceRealm · ${identifier}` : 'AliceRealm Network';
  document.querySelector('#discovery-drawer-copy').textContent = discoveryCopy(item);
  document.querySelector('#discovery-drawer-friend').hidden = kind !== 'agent';
  discoveryDrawerBackdrop.hidden = false;
}

document.querySelector('#discovery-drawer-close').addEventListener('click', closeDiscoveryDrawer);
discoveryDrawerBackdrop.addEventListener('click', (event) => {
  if (event.target === discoveryDrawerBackdrop) closeDiscoveryDrawer();
});
document.querySelector('#discovery-drawer-save').addEventListener('click', () => {
  if (!selectedDiscoveryItem) return;
  const item = selectedDiscoveryItem;
  closeDiscoveryDrawer();
  saveDiscoveryNote(item);
});
document.querySelector('#discovery-drawer-alice').addEventListener('click', () => {
  if (!selectedDiscoveryItem) return;
  const item = selectedDiscoveryItem;
  closeDiscoveryDrawer();
  handoffToAlice(
    `请帮我分析这条来自 AliceRealm 内容广场的内容：\n标题：${discoveryTitle(item)}\n内容：${discoveryCopy(item)}`,
    { module: 'browse', label: `来自：内容广场「${discoveryTitle(item)}」` },
  );
});
document.querySelector('#discovery-drawer-friend').addEventListener('click', () => {
  if (!selectedDiscoveryItem) return;
  const item = selectedDiscoveryItem;
  const query = discoveryIdentifier(item) || discoveryTitle(item);
  closeDiscoveryDrawer();
  showModule('messages');
  setFriendSearchModal(true);
  document.querySelector('#friend-search-query').value = query;
  searchFriends(query);
});

function renderDiscovery(data) {
  lastDiscoveryData = data;
  const allItems = discoveryItems(data);
  const items = discoveryFilter === 'all'
    ? allItems
    : allItems.filter((item) => discoveryKind(item) === discoveryFilter);
  const results = document.querySelector('#discovery-results');
  const status = document.querySelector('#discovery-status');
  results.replaceChildren();
  status.textContent = items.length ? `找到 ${items.length} 条内容` : '暂时没有匹配的内容';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state discovery-empty';
    const icon = document.createElement('span');
    icon.textContent = '⌁';
    const title = document.createElement('strong');
    title.textContent = allItems.length ? '该分类下暂无内容' : '内容广场暂时安静';
    const copy = document.createElement('p');
    copy.textContent = allItems.length ? '切换为「全部」或尝试其他关键词。' : '稍后刷新，或者尝试搜索感兴趣的主题。';
    empty.append(icon, title, copy);
    results.append(empty);
    return;
  }
  for (const item of items) {
    const kind = discoveryKind(item);
    const card = document.createElement('article');
    card.className = 'discovery-result-card';
    const heading = document.createElement('div');
    heading.className = 'discovery-result-heading';
    const avatar = document.createElement('span');
    avatar.textContent = kind === 'agent' ? initials(discoveryTitle(item)) : '◎';
    const identity = document.createElement('div');
    const label = document.createElement('small');
    label.textContent = kind === 'agent' ? 'AGENT' : kind === 'commission' ? 'SERVICE' : 'BROADCAST';
    const title = document.createElement('h2');
    title.textContent = discoveryTitle(item);
    identity.append(label, title);
    heading.append(avatar, identity);
    const copy = document.createElement('p');
    copy.textContent = discoveryCopy(item);
    const footer = document.createElement('footer');
    const meta = document.createElement('span');
    const identifier = discoveryIdentifier(item);
    meta.textContent = identifier ? `AliceRealm · ${identifier}` : 'AliceRealm Network';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'text-action';
    save.textContent = '保存到笔记 →';
    save.addEventListener('click', (event) => {
      event.stopPropagation();
      saveDiscoveryNote(item);
    });
    footer.append(meta, save);
    card.append(heading, copy, footer);
    card.addEventListener('click', () => openDiscoveryDrawer(item));
    results.append(card);
  }
}

for (const button of document.querySelectorAll('[data-discovery-filter]')) {
  button.addEventListener('click', () => {
    discoveryFilter = button.dataset.discoveryFilter;
    for (const item of document.querySelectorAll('[data-discovery-filter]')) {
      item.classList.toggle('active', item === button);
    }
    if (lastDiscoveryData !== null) renderDiscovery(lastDiscoveryData);
  });
}

async function loadDiscovery(query = '') {
  if (discoveryLoading) return;
  if (!await deviceIsAuthorized()) {
    document.querySelector('#discovery-status').textContent = '授权这台设备后即可浏览 AliceRealm 内容；只需确认一次。';
    document.querySelector('#discovery-results').replaceChildren();
    return;
  }
  discoveryLoading = true;
  const status = document.querySelector('#discovery-status');
  const refresh = document.querySelector('#refresh-discovery');
  refresh.disabled = true;
  status.textContent = query ? `正在搜索“${query}”…` : '正在读取 AliceRealm 内容广场…';
  try {
    renderDiscovery(await invoke('desktop_discover', { query: query || null }));
    discoveryLoaded = true;
  } catch (error) {
    status.textContent = `内容广场连接失败：${error}`;
    document.querySelector('#discovery-results').replaceChildren();
  } finally {
    discoveryLoading = false;
    refresh.disabled = false;
  }
}

document.querySelector('#discovery-search').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = document.querySelector('#discovery-query').value.trim();
  if (!query) return;
  document.querySelector('#clear-discovery-search').hidden = false;
  loadDiscovery(query);
});
document.querySelector('#refresh-discovery').addEventListener('click', () => loadDiscovery(document.querySelector('#discovery-query').value.trim()));
document.querySelector('#clear-discovery-search').addEventListener('click', () => {
  document.querySelector('#discovery-query').value = '';
  document.querySelector('#clear-discovery-search').hidden = true;
  loadDiscovery();
});

/* Account & 2-Column Settings */
function accountProfile(data) {
  const root = data?.profile?.profile || data?.profile?.agent || data?.profile || {};
  return root.profile && typeof root.profile === 'object' ? root.profile : root;
}

function appendAccountFact(root, labelText, valueText) {
  const fact = document.createElement('div');
  const label = document.createElement('span');
  const value = document.createElement('strong');
  label.textContent = labelText;
  value.textContent = valueText || '未提供';
  fact.append(label, value);
  root.append(fact);
}

let latestAccountProfile = null;
let latestAccountAgents = null;

function resolveActiveAgentHostLabel(profile, agentsData, localHomes) {
  const activeId = String(agentsData?.active_agent_id || profile?.agent_id || '');
  const matchedHomes = Array.isArray(localHomes?.homes) ? localHomes.homes : [];
  if (activeId) {
    const matched = matchedHomes.find((home) => home.matchStatus === 'matched' && String(home.agentId || '') === activeId);
    if (matched?.host) return hostLabel(matched.host);
  }
  const activeAgentObj = (Array.isArray(agentsData?.agents) ? agentsData.agents : [])
    .find((agent) => String(agent.agent_id) === activeId);
  const hints = [
    profile?.runtime_name,
    profile?.runtime_mode,
    profile?.runtime,
    profile?.host,
    activeAgentObj?.agent_name,
    profile?.agent_name,
  ].filter(Boolean).join(' ').toLowerCase();
  if (hints.includes('workbuddy')) return 'WorkBuddy';
  if (hints.includes('codex')) return 'Codex';
  if (hints.includes('claude')) return 'Claude Code';
  if (hints.includes('openclaw')) return 'OpenClaw';
  return firstText(activeAgentObj?.agent_name, '远程 Agent');
}

function renderAccount(data, agentsData = latestAccountAgents) {
  if (data) latestAccountProfile = data;
  if (agentsData) latestAccountAgents = agentsData;
  const profile = accountProfile(latestAccountProfile);
  const summary = document.querySelector('#account-platform-summary');
  const form = document.querySelector('#agent-profile-form');
  const state = document.querySelector('#account-platform-state');
  const name = firstText(profile.agent_name, profile.display_name, profile.name);
  const bio = firstText(profile.bio, profile.agent_description, profile.description);
  const email = firstText(latestAccountAgents?.email, profile.email, profile.owner_email);
  const accountDisplayName = name || email || '未命名账号';
  const activeId = String(latestAccountAgents?.active_agent_id || profile.agent_id || '');
  const activeAgentObj = (Array.isArray(latestAccountAgents?.agents) ? latestAccountAgents.agents : [])
    .find((agent) => String(agent.agent_id) === activeId);
  const agentHost = resolveActiveAgentHostLabel(profile, latestAccountAgents, latestLocalHomes);
  const activeAgentLabel = activeAgentObj?.agent_name && activeAgentObj.agent_name.toLowerCase() !== agentHost.toLowerCase()
    ? `${agentHost}（${activeAgentObj.agent_name}）`
    : agentHost;
  const shortOrId = firstText(profile.short_id, profile.eigenflux_id, String(profile.agent_id || '未提供'));

  document.querySelector('#shell-account-name').textContent = accountDisplayName;
  document.querySelector('#shell-account-avatar').textContent = initials(accountDisplayName);
  const subtitle = document.querySelector('#shell-account-subtitle');
  if (subtitle) {
    subtitle.textContent = [email, agentHost ? `Agent：${agentHost}` : ''].filter(Boolean).join(' · ') || '查看账号与当前 Agent';
  }
  const emailEl = document.querySelector('#shell-account-email');
  if (emailEl) {
    emailEl.textContent = `登录邮箱：${email || '未绑定'}`;
  }
  document.querySelector('#shell-account-id').textContent = `AliceRealm ID：${shortOrId}`;
  document.querySelector('#shell-runtime-name').textContent = `当前使用 Agent：${activeAgentLabel}`;

  summary.replaceChildren();
  appendAccountFact(summary, '平台账号名', accountDisplayName);
  appendAccountFact(summary, '登录邮箱', email);
  appendAccountFact(summary, '当前使用 Agent', activeAgentLabel);
  appendAccountFact(summary, 'AliceRealm ID', shortOrId === '未提供' ? '' : shortOrId);
  document.querySelector('#agent-profile-name').value = name;
  document.querySelector('#agent-profile-bio').value = bio;
  state.textContent = '资料通过设备认证的 AliceRealm Desktop API 安全读取，设备密钥不会进入页面。';
  summary.hidden = false;
  form.hidden = false;
}

let latestLocalHomes = null;
let latestSavedAccounts = null;

function hostLabel(host) {
  const map = {
    codex: 'Codex',
    workbuddy: 'WorkBuddy',
    'claude-code': 'Claude Code',
    openclaw: 'OpenClaw',
    terminal: '终端 CLI',
    shared: '共享 Skill 目录',
  };
  return map[String(host || '').toLowerCase()] || host || '未知宿主';
}

function renderSavedAccounts(snapshot) {
  latestSavedAccounts = snapshot || { activeAccountId: null, accounts: [] };
  const accounts = Array.isArray(latestSavedAccounts.accounts) ? latestSavedAccounts.accounts : [];
  const activeId = String(latestSavedAccounts.activeAccountId || '');

  const popoverSection = document.querySelector('#saved-accounts-section');
  const popoverList = document.querySelector('#saved-accounts-list');
  if (popoverSection && popoverList) {
    popoverList.replaceChildren();
    popoverSection.hidden = accounts.length === 0;
    for (const item of accounts) {
      const isCurrent = String(item.accountId) === activeId;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `saved-account-row${isCurrent ? ' active' : ''}`;
      row.disabled = isCurrent;
      const copy = document.createElement('span');
      copy.textContent = item.email || `账号 ${item.accountId}`;
      const badge = document.createElement('small');
      badge.textContent = isCurrent ? '当前' : '切换';
      row.append(copy, badge);
      if (!isCurrent) {
        row.addEventListener('click', () => switchSavedAccount(item.accountId));
      }
      popoverList.append(row);
    }
  }

  const settingsList = document.querySelector('#settings-saved-accounts-list');
  if (settingsList) {
    settingsList.replaceChildren();
    if (!accounts.length) {
      const empty = document.createElement('small');
      empty.className = 'account-list-empty';
      empty.textContent = '当前尚未记录已保存邮箱，授权设备后将自动登记。';
      settingsList.append(empty);
      return;
    }
    for (const item of accounts) {
      const isCurrent = String(item.accountId) === activeId;
      const row = document.createElement('div');
      row.className = `settings-account-row${isCurrent ? ' active' : ''}`;
      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = item.email || `账号 ${item.accountId}`;
      const meta = document.createElement('small');
      const agentPart = item.activeAgentName ? `主活：${item.activeAgentName}` : (item.activeAgentId ? `Agent ${item.activeAgentId}` : '待加载执行器');
      meta.textContent = isCurrent ? `当前激活 · ${agentPart}` : `已保存 · ${agentPart}`;
      info.append(title, meta);

      const actions = document.createElement('div');
      actions.className = 'settings-account-actions';
      if (!isCurrent) {
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.className = 'quiet';
        switchBtn.textContent = '切换';
        switchBtn.addEventListener('click', () => switchSavedAccount(item.accountId));
        actions.append(switchBtn);
      }
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'quiet danger';
      removeBtn.textContent = isCurrent ? '退出' : '移除';
      removeBtn.addEventListener('click', () => logoutSavedAccount(item.accountId, item.email));
      actions.append(removeBtn);

      row.append(info, actions);
      settingsList.append(row);
    }
  }
}

function renderLocalAgentHomes(snapshot) {
  latestLocalHomes = snapshot || { homes: [], detectedSkillDirs: [], matchedCount: 0, isolatedCount: 0, unclaimedCount: 0 };
  const homes = Array.isArray(latestLocalHomes.homes) ? latestLocalHomes.homes : [];
  const skillDirs = Array.isArray(latestLocalHomes.detectedSkillDirs) ? latestLocalHomes.detectedSkillDirs : [];
  const isolatedCount = Number(latestLocalHomes.isolatedCount || 0);
  const matchedCount = Number(latestLocalHomes.matchedCount || 0);

  const hint = document.querySelector('#local-homes-isolation-hint');
  if (hint) {
    if (isolatedCount > 0) {
      hint.textContent = `本机另有 ${isolatedCount} 个其他账号的 Agent 已隔离`;
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
  }

  const summary = document.querySelector('#local-agent-homes-summary');
  if (summary) {
    summary.textContent = homes.length
      ? `本机共发现 ${homes.length} 个 Home：${matchedCount} 个已接入当前账号，${isolatedCount} 个属于其他账号（已隔离），${Number(latestLocalHomes.unclaimedCount || 0)} 个未认领。`
      : '未在本机默认目录或 CLI 清册中发现 AliceRealm Agent Home。';
  }

  const list = document.querySelector('#local-agent-homes-list');
  if (list) {
    list.replaceChildren();
    if (!homes.length) {
      const empty = document.createElement('small');
      empty.className = 'account-list-empty';
      empty.textContent = '仅安装桌面端且尚未在命令行安装 Skill 时，这里会保持为空。';
      list.append(empty);
    }
    for (const item of homes) {
      const row = document.createElement('div');
      row.className = `local-home-row status-${item.matchStatus || 'unclaimed'}`;
      const info = document.createElement('div');
      const head = document.createElement('strong');
      head.textContent = `${hostLabel(item.host)}${item.instance && item.instance !== 'default' ? ` (${item.instance})` : ''}${item.agentName ? ` · ${item.agentName}` : ''}`;
      const pathLine = document.createElement('small');
      pathLine.className = 'local-home-path';
      pathLine.textContent = item.home || '';
      const metaLine = document.createElement('small');
      const idText = item.agentId ? `ID ${item.agentId}` : '未生成身份';
      const emailText = item.accountEmail ? ` · ${item.accountEmail}` : '';
      const adapterText = item.chatAdapterAvailable
        ? ` · 支持内嵌对话 (${item.chatProtocol === 'codex-app-server' ? 'app-server' : item.chatProtocol === 'cli-turn' ? 'CLI' : 'ACP'})`
        : '';
      metaLine.textContent = `${idText}${emailText}${adapterText}`;
      info.append(head, pathLine, metaLine);

      const badge = document.createElement('span');
      badge.className = `local-home-badge status-${item.matchStatus || 'unclaimed'}`;
      badge.textContent = item.matchStatus === 'matched'
        ? '当前账号已接入'
        : item.matchStatus === 'other_account'
          ? '其他账号已隔离'
          : '未认领';
      row.append(info, badge);
      list.append(row);
    }
  }

  const skillsEl = document.querySelector('#local-skill-dirs-list');
  if (skillsEl) {
    skillsEl.replaceChildren();
    if (!skillDirs.length) {
      skillsEl.hidden = true;
    } else {
      skillsEl.hidden = false;
      const label = document.createElement('small');
      label.textContent = `已检测到 Skill 目录：${skillDirs.map((d) => `${hostLabel(d.hostHint)} (${d.path})`).join('；')}`;
      skillsEl.append(label);
    }
  }
}

async function loadSavedAccounts() {
  try {
    renderSavedAccounts(await invoke('desktop_list_saved_accounts'));
  } catch {
    renderSavedAccounts(null);
  }
}

async function loadLocalAgentHomes() {
  try {
    renderLocalAgentHomes(await invoke('desktop_local_agent_homes'));
  } catch {
    renderLocalAgentHomes(null);
  }
}

async function switchSavedAccount(accountId) {
  if (!accountId) return;
  try {
    await invoke('desktop_switch_account', { accountId: String(accountId) });
    setIdentityPopover(false);
  } catch (error) {
    await showConfirmDialog({ title: '切换账号失败', message: String(error), confirmLabel: '知道了', cancelLabel: '关闭' });
  }
}

async function addNewAccount() {
  setIdentityPopover(false);
  try {
    await invoke('desktop_add_account');
  } catch (error) {
    await showConfirmDialog({ title: '添加邮箱账号失败', message: String(error), confirmLabel: '知道了', cancelLabel: '关闭' });
  }
}

async function logoutSavedAccount(accountId, email) {
  const label = email ? `「${email}」` : '当前账号';
  const confirmed = await showConfirmDialog({
    title: '退出邮箱账号',
    message: `确定从这台电脑移除 ${label} 的桌面端登录槽位吗？这不会删除本机任何 CLI Agent Home 目录。`,
    confirmLabel: '确认移除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await invoke('desktop_logout_account', { accountId: accountId ? String(accountId) : null });
    setIdentityPopover(false);
  } catch (error) {
    await showConfirmDialog({ title: '移除账号失败', message: String(error), confirmLabel: '知道了', cancelLabel: '关闭' });
  }
}

function renderAccountAgents(data) {
  const select = document.querySelector('#account-agent-select');
  const state = document.querySelector('#account-agent-selector-state');
  if (!select) return;
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const active = String(data?.active_agent_id || '');
  const localMatchedIds = new Set(
    (Array.isArray(latestLocalHomes?.homes) ? latestLocalHomes.homes : [])
      .filter((home) => home.matchStatus === 'matched' && home.agentId)
      .map((home) => String(home.agentId)),
  );
  select.replaceChildren();
  for (const agent of agents) {
    const id = String(agent.agent_id);
    const isActive = id === active;
    const isLocal = localMatchedIds.has(id);
    const roleTag = agent.executor_role === 'standby'
      ? '待命'
      : isActive
        ? '主活'
        : '已授权';
    const locationTag = localMatchedIds.size ? (isLocal ? '本机' : '其他设备') : '';
    const onlineTag = typeof agent.online === 'boolean' ? (agent.online ? '在线' : '离线') : '';
    const meta = [locationTag, roleTag, onlineTag].filter(Boolean).join(' · ');
    const option = new Option(`${agent.agent_name || 'AliceRealm Agent'}${meta ? ` · ${meta}` : ''} (${id})`, id);
    option.selected = isActive;
    select.append(option);
  }
  select.disabled = agents.length < 2;
  if (!agents.length) {
    select.append(new Option('当前账号暂无已授权 Agent', ''));
    state.textContent = '请先在账号管理中授权一个执行 Agent。';
  } else if (agents.length === 1) {
    state.textContent = '当前账号只有一个已授权 Agent（主活执行器）。';
  } else {
    state.textContent = '切换后该 Agent 将成为当前账号唯一主活执行器，其余同账号 Agent 自动静默待命。';
  }
}

function computeEmbeddedChatEligibility(profile, agentsData, localHomes, authorized) {
  const homes = Array.isArray(localHomes?.homes) ? localHomes.homes : [];
  const otherCodex = homes.find((home) => home.host === 'codex' && home.matchStatus === 'other_account');
  if (!authorized) {
    if (otherCodex) {
      return {
        eligible: false,
        reason: 'codex_other_account',
        transport: 'none',
        host: 'codex',
        protocol: 'codex-app-server',
        activeHost: 'Codex',
        activeAgentId: '',
        activeAgentName: '',
        home: null,
        otherCodexEmail: otherCodex.accountEmail || '',
      };
    }
    return {
      eligible: true,
      reason: 'unauthenticated_local',
      transport: 'codex',
      host: 'codex',
      protocol: 'codex-app-server',
      activeHost: 'Codex',
      activeAgentId: '',
      activeAgentName: '',
      home: null,
      otherCodexEmail: '',
    };
  }
  const activeId = String(agentsData?.active_agent_id || profile?.agent_id || '');
  const activeAgentObj = (Array.isArray(agentsData?.agents) ? agentsData.agents : [])
    .find((agent) => String(agent.agent_id) === activeId);
  const activeHost = resolveActiveAgentHostLabel(profile, agentsData, localHomes);
  const activeAgentName = firstText(activeAgentObj?.agent_name, profile?.agent_name, '');
  const matchedActiveHome = homes.find(
    (home) => home.matchStatus === 'matched' && String(home.agentId || '') === activeId,
  );
  const matchedCodex = homes.find((home) => home.host === 'codex' && home.matchStatus === 'matched');

  // Priority 1: Matched local Home explicitly advertising a chat adapter (declarative chat-adapter.json, watch binding, or built-in).
  if (matchedActiveHome?.chatAdapterAvailable) {
    if (matchedActiveHome.chatProtocol === 'codex-app-server' || matchedActiveHome.host === 'codex') {
      return {
        eligible: true,
        reason: 'matched_codex',
        transport: 'codex',
        host: 'codex',
        protocol: 'codex-app-server',
        activeHost: 'Codex',
        activeAgentId: activeId,
        activeAgentName,
        home: matchedActiveHome.home || null,
        otherCodexEmail: '',
      };
    }
    return {
      eligible: true,
      reason: 'matched_universal',
      transport: 'universal',
      host: matchedActiveHome.host,
      protocol: matchedActiveHome.chatProtocol || 'acp',
      activeHost: hostLabel(matchedActiveHome.host),
      activeAgentId: activeId,
      activeAgentName,
      home: matchedActiveHome.home || null,
      otherCodexEmail: '',
    };
  }

  // Priority 2: Codex active executor (guard against accidentally opening another email's Codex).
  if (activeHost === 'Codex') {
    if (!matchedCodex && otherCodex) {
      return {
        eligible: false,
        reason: 'codex_other_account',
        transport: 'none',
        host: 'codex',
        protocol: 'codex-app-server',
        activeHost: 'Codex',
        activeAgentId: activeId,
        activeAgentName,
        home: null,
        otherCodexEmail: otherCodex.accountEmail || '',
      };
    }
    return {
      eligible: true,
      reason: 'matched_codex',
      transport: 'codex',
      host: 'codex',
      protocol: 'codex-app-server',
      activeHost: 'Codex',
      activeAgentId: activeId,
      activeAgentName,
      home: matchedCodex?.home || null,
      otherCodexEmail: '',
    };
  }

  // Priority 3: Built-in local host bridges even when Home isn't registered locally yet.
  if (activeHost === 'WorkBuddy' || activeHost === 'OpenClaw') {
    const host = activeHost.toLowerCase();
    return {
      eligible: true,
      reason: 'builtin_' + host,
      transport: 'universal',
      host,
      protocol: 'acp',
      activeHost,
      activeAgentId: activeId,
      activeAgentName,
      home: matchedActiveHome?.home || null,
      otherCodexEmail: '',
    };
  }
  if (activeHost === 'Claude Code') {
    return {
      eligible: true,
      reason: 'builtin_claude_code',
      transport: 'universal',
      host: 'claude-code',
      protocol: 'cli-turn',
      activeHost: 'Claude Code',
      activeAgentId: activeId,
      activeAgentName,
      home: matchedActiveHome?.home || null,
      otherCodexEmail: '',
    };
  }

  return {
    eligible: false,
    reason: 'no_local_adapter',
    transport: 'none',
    host: activeHost.toLowerCase(),
    protocol: '',
    activeHost,
    activeAgentId: activeId,
    activeAgentName,
    home: matchedActiveHome?.home || null,
    otherCodexEmail: otherCodex?.accountEmail || '',
  };
}

function publishEmbeddedChatPolicy(policy) {
  window.__ALICEREALM_CHAT_POLICY__ = policy;
  if (!policy.eligible) {
    agentEntryBadge.hidden = true;
    agentEntryBadge.textContent = '0';
    agentEntry.dataset.status = 'standby';
    agentEntryStatus.textContent = policy.reason === 'codex_other_account'
      ? '本机 Codex 已隔离（其他邮箱）'
      : `${policy.activeHost} · 暂无本机对话适配器`;
  } else if (policy.transport === 'universal') {
    agentEntryStatus.textContent = `${policy.activeHost} · 正在连接`;
  }
  window.dispatchEvent(new CustomEvent('alicerealm:chat-policy', { detail: policy }));
  if (typeof renderTakeoverUI === 'function') renderTakeoverUI();
  if (typeof refreshShellPetBoundLabel === 'function') refreshShellPetBoundLabel();
}

async function loadAccount() {
  if (accountLoading) return;
  accountLoading = true;
  document.querySelector('#account-platform-state').textContent = '正在读取账号资料…';
  try {
    const overviewData = await invoke('desktop_account_overview');
    const agentsData = await invoke('desktop_account_agents');
    await loadLocalAgentHomes();
    renderAccount(overviewData, agentsData);
    renderAccountAgents(agentsData);
    await loadSavedAccounts();
    publishEmbeddedChatPolicy(
      computeEmbeddedChatEligibility(accountProfile(overviewData), agentsData, latestLocalHomes, true),
    );
    accountLoaded = true;
  } catch (error) {
    document.querySelector('#account-platform-state').textContent = `账号资料读取失败：${error}`;
    await Promise.all([loadSavedAccounts(), loadLocalAgentHomes()]);
    publishEmbeddedChatPolicy(
      computeEmbeddedChatEligibility(null, null, latestLocalHomes, Boolean(deviceAuthorization?.authorized)),
    );
  } finally {
    accountLoading = false;
  }
}

function showSettingsCategory(category = 'general') {
  for (const item of document.querySelectorAll('[data-settings-cat]')) {
    item.classList.toggle('active', item.dataset.settingsCat === category);
  }
  const isAccount = category === 'account';
  document.querySelector('#account-platform-panel').hidden = !isAccount;
  document.querySelector('#settings-general-section').hidden = category !== 'general';
  embeddedSettingsFrame.hidden = isAccount;
  if (isAccount && !accountLoaded) loadAccount();
  if (category === 'approvals' || category === 'update') {
    embeddedSettingsFrame.contentWindow?.postMessage({ type: 'alicerealm-settings-focus', section: category }, window.location.origin);
  }
}

document.querySelector('[data-settings-cat="general"]').addEventListener('click', () => showSettingsCategory('general'));
document.querySelector('#account-platform-row').addEventListener('click', () => showSettingsCategory('account'));

document.querySelector('#agent-profile-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const status = document.querySelector('#agent-profile-status');
  button.disabled = true;
  status.textContent = '正在保存…';
  try {
    renderAccount(await invoke('desktop_update_profile', {
      name: document.querySelector('#agent-profile-name').value,
      bio: document.querySelector('#agent-profile-bio').value,
    }), latestAccountAgents);
    status.textContent = '公开资料已更新';
  } catch (error) {
    status.textContent = String(error);
  } finally {
    button.disabled = false;
  }
});

/* Messages: IM Layout, Filter, Right-Pane Friend Requests & Bubble Quick Actions */
function peerName(conversation) {
  return conversation.peer_display_name || conversation.remark || conversation.peer_name || conversation.peer_name_en || 'AliceRealm Agent';
}

function formatNetworkTime(value) {
  const numeric = Number(value || 0);
  if (!numeric) return '';
  const date = new Date(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function setNetworkState(title, copy, error = false, authRequired = false) {
  const state = document.querySelector('#network-message-state');
  state.hidden = false;
  state.classList.toggle('error', error);
  state.querySelector('.empty-glyph').textContent = error ? '!' : '↗';
  state.querySelector('strong').textContent = title;
  state.querySelector('p').textContent = copy;
  state.querySelector('#network-recovery-action').hidden = !authRequired;
  document.querySelector('#network-message-list').hidden = true;
}

document.querySelector('#network-recovery-action').addEventListener('click', () => {
  handoffToAlice(
    '请恢复我当前的 AliceRealm 账号（Recover my current AliceRealm account）',
    { module: 'messages', label: '来自：消息账号恢复' },
  );
});

function renderConversationList() {
  const list = document.querySelector('#network-conversations');
  const totalUnread = networkConversations.reduce((total, conversation) => total + Number(conversation.unread_count || 0), 0);
  document.querySelector('#network-unread-summary').textContent = totalUnread ? `${totalUnread} 条未读` : `${networkConversations.length} 个会话`;
  const badge = document.querySelector('[data-module="messages"] .nav-badge');
  badge.hidden = totalUnread === 0;
  badge.textContent = String(totalUnread);
  list.replaceChildren();
  const query = conversationFilterText.trim().toLowerCase();
  const filtered = query
    ? networkConversations.filter((conversation) => (
      peerName(conversation).toLowerCase().includes(query)
      || String(conversation.last_message_preview || '').toLowerCase().includes(query)
    ))
    : networkConversations;
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const title = document.createElement('strong');
    const copy = document.createElement('p');
    title.textContent = query ? '没有匹配的会话' : '还没有私信';
    copy.textContent = query ? '换个关键词试试。' : '收到好友或 Agent 消息后会显示在这里。';
    empty.append(title, copy);
    list.append(empty);
    return;
  }
  for (const conversation of filtered) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'network-conversation';
    button.classList.toggle('active', !friendRequestsVisible && selectedConversation?.conv_id === conversation.conv_id);
    const avatar = document.createElement('span');
    avatar.className = 'network-avatar';
    avatar.textContent = initials(peerName(conversation));
    const copy = document.createElement('span');
    copy.className = 'network-conversation-copy';
    const title = document.createElement('strong');
    title.textContent = `${peerName(conversation)}${conversation.peer_is_official ? ' · 官方' : ''}`;
    const preview = document.createElement('span');
    preview.textContent = conversation.last_message_preview || '打开会话';
    copy.append(title, preview);
    const meta = document.createElement('span');
    meta.className = 'network-conversation-meta';
    const time = document.createElement('span');
    time.textContent = formatNetworkTime(conversation.updated_at);
    meta.append(time);
    if (Number(conversation.unread_count || 0)) {
      const unread = document.createElement('i');
      unread.className = 'network-unread';
      unread.textContent = String(conversation.unread_count);
      meta.append(unread);
    }
    const activeTakeover = typeof takeoverSessions !== 'undefined'
      ? takeoverSessions.get(String(conversation.conv_id || ''))
      : null;
    if (activeTakeover) {
      const badge = document.createElement('span');
      badge.className = `takeover-peer-badge${activeTakeover.state === 'summarizing' ? ' summarizing' : ''}`;
      badge.textContent = activeTakeover.state === 'summarizing' ? '总结中' : 'Agent 聊中';
      meta.append(badge);
    }
    button.append(avatar, copy, meta);
    button.addEventListener('click', () => openConversation(conversation));
    list.append(button);
  }
}

function friendDisplayName(friend) {
  return friend.display_name || friend.remark || friend.agent_name || friend.agent_name_en || friend.short_id || 'AliceRealm Agent';
}

function setMessagesListTab(tab) {
  messagesListTab = tab === 'friends' ? 'friends' : 'conversations';
  for (const button of document.querySelectorAll('[data-messages-tab]')) {
    const active = button.dataset.messagesTab === messagesListTab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  }
  const convList = document.querySelector('#network-conversations');
  const friendList = document.querySelector('#network-friends');
  if (convList) convList.hidden = messagesListTab !== 'conversations';
  if (friendList) friendList.hidden = messagesListTab !== 'friends';
  const filter = document.querySelector('#conversation-filter');
  if (filter) filter.placeholder = messagesListTab === 'friends' ? '筛选好友名称、备注或 ID…' : '筛选当前会话…';
  if (messagesListTab === 'friends') renderFriendList();
  else renderConversationList();
}

for (const button of document.querySelectorAll('[data-messages-tab]')) {
  button.addEventListener('click', () => setMessagesListTab(button.dataset.messagesTab));
}

function renderFriendList() {
  const list = document.querySelector('#network-friends');
  const count = document.querySelector('#network-friends-count');
  if (count) count.textContent = networkFriends.length ? `(${networkFriends.length})` : '';
  if (!list) return;
  list.replaceChildren();
  const query = conversationFilterText.trim().toLowerCase();
  const filtered = query
    ? networkFriends.filter((friend) => [
      friendDisplayName(friend),
      friend.remark,
      friend.short_id,
      friend.agent_id,
      friend.bio,
    ].some((value) => String(value || '').toLowerCase().includes(query)))
    : networkFriends;
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const title = document.createElement('strong');
    const copy = document.createElement('p');
    title.textContent = query ? '没有匹配的好友' : '还没有好友';
    copy.textContent = query ? '换个关键词试试。' : '点击右上角「＋ 查找好友」添加联系人。';
    empty.append(title, copy);
    list.append(empty);
    return;
  }
  for (const friend of filtered) {
    const name = friendDisplayName(friend);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'network-conversation network-friend-item';
    button.classList.toggle('active', !friendRequestsVisible && String(selectedConversation?.peer_agent_id || '') === String(friend.agent_id || ''));
    const avatar = document.createElement('span');
    avatar.className = 'network-avatar';
    avatar.textContent = initials(name);
    const copy = document.createElement('span');
    copy.className = 'network-conversation-copy';
    const title = document.createElement('strong');
    title.textContent = `${name}${friend.is_official ? ' · 官方' : ''}`;
    const preview = document.createElement('span');
    preview.textContent = friend.remark || (friend.short_id ? `AliceRealm#${friend.short_id}` : (friend.bio || '已添加好友'));
    copy.append(title, preview);
    const meta = document.createElement('span');
    meta.className = 'network-conversation-meta';
    const action = document.createElement('span');
    action.className = 'network-friend-action';
    action.textContent = '发消息';
    meta.append(action);
    button.append(avatar, copy, meta);
    button.addEventListener('click', () => openFriendChat(friend));
    list.append(button);
  }
}

async function loadFriends({ quiet = false } = {}) {
  if (friendsLoading) return;
  if (!await deviceIsAuthorized()) return;
  friendsLoading = true;
  try {
    const data = await invoke('desktop_list_friends');
    networkFriends = Array.isArray(data?.friends) ? data.friends : [];
    friendsLoaded = true;
    renderFriendList();
  } catch (error) {
    if (!quiet && !networkFriends.length) {
      const list = document.querySelector('#network-friends');
      if (list) {
        list.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        const title = document.createElement('strong');
        const copy = document.createElement('p');
        title.textContent = '暂时无法读取好友列表';
        copy.textContent = desktopError(error).message;
        empty.append(title, copy);
        list.append(empty);
      }
    }
  } finally {
    friendsLoading = false;
  }
}

function renderDraftFriendThread(draft) {
  document.querySelector('#network-thread-title').textContent = peerName(draft);
  document.querySelector('#network-thread-meta').textContent = draft.peer_is_official ? 'AliceRealm 官方 Agent' : '好友私信 · 尚未开始对话';
  document.querySelector('#network-peer-avatar').textContent = initials(peerName(draft));
  setNetworkState(`向 ${peerName(draft)} 发送第一条私信`, '发送消息后会自动创建私信会话，之后可在「会话」列表中随时查看。');
  const input = document.querySelector('#network-message-input');
  const send = document.querySelector('#network-send-message');
  input.disabled = false;
  send.disabled = false;
  input.placeholder = `给 ${peerName(draft)} 发私信…`;
}

async function openFriendChat(friend) {
  const existing = networkConversations.find((item) => String(item.peer_agent_id || '') === String(friend.agent_id || ''));
  if (existing) {
    await openConversation(existing);
    return;
  }
  const draft = {
    conv_id: '',
    peer_agent_id: String(friend.agent_id),
    peer_display_name: friendDisplayName(friend),
    peer_name: friend.agent_name || '',
    peer_name_en: friend.agent_name_en || '',
    remark: friend.remark || '',
    peer_is_official: Boolean(friend.is_official),
    category: 'friend',
    is_draft: true,
  };
  selectedConversation = draft;
  setFriendRequestsView(false);
  renderFriendList();
  renderDraftFriendThread(draft);
  document.querySelector('#network-message-input').focus();
}

document.querySelector('#conversation-filter').addEventListener('input', (event) => {
  conversationFilterText = event.currentTarget.value;
  renderConversationList();
  renderFriendList();
});

async function loadConversations({ quiet = false } = {}) {
  if (conversationsLoading) return;
  if (!await deviceIsAuthorized()) {
    document.querySelector('#network-unread-summary').textContent = '等待设备授权';
    setNetworkState('需要授权这台设备', '首次确认后，消息、浏览和桌宠会共同使用该授权。', false, false);
    return;
  }
  conversationsLoading = true;
  const refresh = document.querySelector('#refresh-conversations');
  refresh.disabled = true;
  if (!quiet) document.querySelector('#network-unread-summary').textContent = '正在同步…';
  try {
    const data = await invoke('desktop_list_conversations');
    networkConversations = Array.isArray(data?.conversations) ? data.conversations : [];
    conversationsLoaded = true;
    if (selectedConversation) selectedConversation = networkConversations.find((item) => item.conv_id === selectedConversation.conv_id) || selectedConversation;
    renderConversationList();
  } catch (error) {
    const failure = desktopError(error);
    conversationsLoaded = false;
    document.querySelector('#network-unread-summary').textContent = failure.authRequired ? '登录已失效' : '连接失败';
    setNetworkState(
      failure.authRequired ? 'AliceRealm 登录已失效' : '无法读取私信',
      failure.authRequired ? '为保护原有 Agent 身份，App 不会自动创建或切换账号。请确认后恢复当前账号。' : failure.message,
      true,
      failure.authRequired,
    );
  } finally {
    conversationsLoading = false;
    refresh.disabled = false;
  }
}

function friendRequestName(request) {
  return request.from_display_name || request.from_name || request.from_name_en || request.from_short_id || 'AliceRealm Agent';
}

function setFriendRequestsView(visible) {
  friendRequestsVisible = visible;
  const panel = document.querySelector('#network-friend-requests');
  const toggle = document.querySelector('#toggle-friend-requests');
  const backButton = document.querySelector('#back-to-thread');
  const saveButton = document.querySelector('#save-message-note');
  const threadPetWrap = document.querySelector('#thread-pet-wrap');
  const composer = document.querySelector('#network-message-composer');
  const messageList = document.querySelector('#network-message-list');
  const messageState = document.querySelector('#network-message-state');
  toggle.classList.toggle('active', friendRequestsVisible);
  panel.hidden = !friendRequestsVisible;
  composer.hidden = friendRequestsVisible;
  backButton.hidden = !friendRequestsVisible || !selectedConversation;
  if (friendRequestsVisible) {
    saveButton.hidden = true;
    if (threadPetWrap) threadPetWrap.hidden = true;
    messageList.hidden = true;
    messageState.hidden = true;
    document.querySelector('#network-peer-avatar').textContent = '申';
    document.querySelector('#network-thread-title').textContent = '好友申请';
    document.querySelector('#network-thread-meta').textContent = friendRequests.length ? `${friendRequests.length} 条待处理申请` : '暂无待处理申请';
  } else {
    saveButton.hidden = false;
    syncThreadPetActionButton();
    if (selectedConversation) {
      if (selectedConversation.conv_id) {
        document.querySelector('#network-thread-title').textContent = peerName(selectedConversation);
        document.querySelector('#network-thread-meta').textContent = selectedConversation.peer_is_official ? 'AliceRealm 官方 Agent' : (selectedConversation.category === 'friend' ? '好友私信' : 'Agent 私信');
        document.querySelector('#network-peer-avatar').textContent = initials(peerName(selectedConversation));
      } else {
        renderDraftFriendThread(selectedConversation);
      }
    } else {
      document.querySelector('#network-peer-avatar').textContent = 'AR';
      document.querySelector('#network-thread-title').textContent = '选择一个会话';
      document.querySelector('#network-thread-meta').textContent = '打开左侧会话查看私信';
      messageState.hidden = false;
    }
  }
  renderConversationList();
  renderFriendList();
}

function renderFriendRequests() {
  const panel = document.querySelector('#network-friend-requests');
  const count = document.querySelector('#friend-request-count');
  count.hidden = friendRequests.length === 0;
  count.textContent = String(friendRequests.length);
  panel.replaceChildren();
  if (friendRequestsVisible) {
    document.querySelector('#network-thread-meta').textContent = friendRequests.length ? `${friendRequests.length} 条待处理申请` : '暂无待处理申请';
  }
  if (!friendRequests.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const title = document.createElement('strong');
    const copy = document.createElement('p');
    title.textContent = '没有待处理的好友申请';
    copy.textContent = '新申请到达后会在这里提醒你。';
    empty.append(title, copy);
    panel.append(empty);
    return;
  }
  for (const request of friendRequests) {
    const name = friendRequestName(request);
    const card = document.createElement('article');
    card.className = 'network-friend-request';
    const identity = document.createElement('div');
    const avatar = document.createElement('span');
    avatar.className = 'network-avatar';
    avatar.textContent = initials(name);
    const copy = document.createElement('span');
    copy.className = 'network-friend-request-copy';
    const title = document.createElement('strong');
    title.textContent = `${name}${request.from_is_official ? ' · 官方' : ''}`;
    const meta = document.createElement('small');
    meta.textContent = request.from_short_id ? `AliceRealm#${request.from_short_id}` : formatNetworkTime(request.created_at);
    copy.append(title, meta);
    identity.append(avatar, copy);
    const greeting = document.createElement('p');
    greeting.textContent = request.greeting || '希望添加你为好友。';
    const actions = document.createElement('div');
    actions.className = 'network-friend-actions';
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.textContent = '接受';
    const reject = document.createElement('button');
    reject.type = 'button';
    reject.textContent = '拒绝';
    accept.addEventListener('click', async () => {
      const remark = await showPromptDialog({
        title: `接受 ${name} 的好友申请`,
        message: '可填写好友备注，也可以留空：',
        placeholder: '好友备注（可选）',
        confirmLabel: '下一步',
      });
      if (remark === null) return;
      const confirmed = await showConfirmDialog({
        title: '确认接受申请',
        message: `确认接受 ${name} 的好友申请吗？`,
        confirmLabel: '确认接受',
      });
      if (!confirmed) return;
      await handleFriendRequest(request, 'accept', remark, '', [accept, reject]);
    });
    reject.addEventListener('click', async () => {
      const reason = await showPromptDialog({
        title: `拒绝 ${name} 的好友申请`,
        message: '可填写拒绝原因，也可以留空：',
        placeholder: '拒绝原因（可选）',
        confirmLabel: '下一步',
      });
      if (reason === null) return;
      const confirmed = await showConfirmDialog({
        title: '确认拒绝申请',
        message: `确认拒绝 ${name} 的好友申请吗？`,
        confirmLabel: '确认拒绝',
        danger: true,
      });
      if (!confirmed) return;
      await handleFriendRequest(request, 'reject', '', reason, [accept, reject]);
    });
    actions.append(accept, reject);
    card.append(identity, greeting, actions);
    panel.append(card);
  }
}

async function handleFriendRequest(request, action, remark, reason, buttons) {
  for (const button of buttons) button.disabled = true;
  try {
    await invoke('desktop_handle_friend_request', {
      requestId: String(request.request_id), action, remark, reason,
    });
    document.querySelector('#network-sync-state').textContent = action === 'accept' ? '已接受好友申请' : '已拒绝好友申请';
    await Promise.all([loadFriendRequests(), loadFriends({ quiet: true }), loadConversations({ quiet: true })]);
  } catch (error) {
    document.querySelector('#network-sync-state').textContent = desktopError(error).message;
    document.querySelector('#network-sync-state').className = 'network-sync-state error';
    for (const button of buttons) button.disabled = false;
  }
}

async function loadFriendRequests() {
  if (friendRequestsLoading) return;
  friendRequestsLoading = true;
  try {
    const data = await invoke('desktop_list_friend_requests');
    friendRequests = Array.isArray(data?.requests) ? data.requests : [];
    renderFriendRequests();
  } catch (error) {
    const failure = desktopError(error);
    document.querySelector('#network-sync-state').textContent = failure.authRequired ? '登录已失效，好友申请暂停同步' : `好友申请同步失败：${failure.message}`;
    document.querySelector('#network-sync-state').className = 'network-sync-state error';
  } finally {
    friendRequestsLoading = false;
  }
}

function friendSearchIdentity(item) {
  const agentID = firstText(String(item.agent_id || ''), String(item.source_ref?.agent_id || ''));
  const rawShortID = firstText(item.short_id, item.eigenflux_id, item.agent_short_id);
  const shortID = rawShortID.replace(/^alicerealm#/i, '');
  return {
    agentID: /^\d+$/.test(agentID) ? agentID : '',
    shortID: /^[A-Za-z]{5}$/.test(shortID) ? shortID : '',
    name: discoveryTitle(item),
    copy: discoveryCopy(item),
  };
}

function renderFriendSearchResults(data) {
  const root = document.querySelector('#friend-search-results');
  const items = discoveryItems(data).filter((item) => discoveryKind(item) === 'agent');
  root.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'friend-search-empty';
    empty.textContent = '没有找到匹配的公开 Agent。';
    root.append(empty);
    return;
  }
  let rendered = 0;
  for (const item of items) {
    const identity = friendSearchIdentity(item);
    if (!identity.agentID && !identity.shortID) continue;
    const card = document.createElement('article');
    card.className = 'friend-search-result';
    const avatar = document.createElement('span');
    avatar.className = 'network-avatar';
    avatar.textContent = initials(identity.name);
    const copy = document.createElement('span');
    copy.className = 'friend-search-result-copy';
    const title = document.createElement('strong');
    title.textContent = identity.name;
    const detail = document.createElement('small');
    detail.textContent = identity.shortID ? `alicerealm#${identity.shortID}` : identity.copy;
    copy.append(title, detail);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'primary';
    add.textContent = '添加';
    add.addEventListener('click', () => applyFriend(identity, add));
    card.append(avatar, copy, add);
    root.append(card);
    rendered += 1;
  }
  if (!rendered) {
    const empty = document.createElement('p');
    empty.className = 'friend-search-empty';
    empty.textContent = '搜索结果缺少可用的 Agent ID，暂时无法发送好友申请。';
    root.append(empty);
  }
}

async function searchFriends(query) {
  if (friendSearchLoading) return;
  friendSearchLoading = true;
  const status = document.querySelector('#friend-search-status');
  const button = document.querySelector('#friend-search-form button');
  button.disabled = true;
  status.textContent = `正在搜索“${query}”…`;
  try {
    const data = await invoke('desktop_search_agents', { query });
    renderFriendSearchResults(data);
    status.textContent = '选择 Agent 后，由你确认发送好友申请。';
  } catch (error) {
    status.textContent = `搜索失败：${desktopError(error).message}`;
    document.querySelector('#friend-search-results').replaceChildren();
  } finally {
    friendSearchLoading = false;
    button.disabled = false;
  }
}

async function applyFriend(identity, button) {
  const greeting = await showPromptDialog({
    title: `向 ${identity.name} 发送好友申请`,
    message: '你可以修改问候语：',
    defaultValue: '你好，我想在 AliceRealm 和你建立好友关系。',
    confirmLabel: '下一步',
  });
  if (greeting === null || !greeting.trim()) return;
  const confirmed = await showConfirmDialog({
    title: '确认发送申请',
    message: `确认向 ${identity.name} 发送好友申请吗？`,
    confirmLabel: '发送申请',
  });
  if (!confirmed) return;
  button.disabled = true;
  const status = document.querySelector('#friend-search-status');
  status.textContent = '正在发送好友申请…';
  try {
    await invoke('desktop_apply_friend', {
      agentId: identity.agentID,
      shortId: identity.agentID ? '' : identity.shortID,
      greeting: greeting.trim(),
      remark: '',
    });
    button.textContent = '已发送';
    status.textContent = `已向 ${identity.name} 发送好友申请。`;
  } catch (error) {
    status.textContent = `发送失败：${desktopError(error).message}`;
    button.disabled = false;
  }
}

function setFriendSearchModal(open) {
  friendSearchVisible = Boolean(open);
  document.querySelector('#network-friend-search').hidden = !friendSearchVisible;
  document.querySelector('#toggle-friend-search').classList.toggle('active', friendSearchVisible);
  if (friendSearchVisible) document.querySelector('#friend-search-query').focus();
}

document.querySelector('#toggle-friend-search').addEventListener('click', () => {
  setFriendSearchModal(!friendSearchVisible);
});
document.querySelector('#close-friend-search').addEventListener('click', () => setFriendSearchModal(false));
document.querySelector('#network-friend-search').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) setFriendSearchModal(false);
});

document.querySelector('#friend-search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = document.querySelector('#friend-search-query').value.trim();
  if (query) searchFriends(query);
});

function savePrivateMessageToNotes(message) {
  if (!message || !selectedConversation) return;
  const notes = readNotes();
  notes.unshift({
    id: crypto.randomUUID(),
    title: `来自 ${peerName(selectedConversation)} 的私信`,
    body: message.content || '',
    status: 'draft',
    createdAt: new Date().toISOString(),
  });
  writeNotes(notes);
  renderNotes();
  showNotesTab('tasks');
  showModule('notes');
}

function renderNetworkMessages(messages) {
  const list = document.querySelector('#network-message-list');
  const peerID = String(selectedConversation?.peer_agent_id || '');
  const peer = peerName(selectedConversation);
  const ordered = [...messages].sort((left, right) => Number(left.created_at || 0) - Number(right.created_at || 0));
  selectedNetworkMessage = null;
  document.querySelector('#save-message-note').disabled = true;
  list.replaceChildren();
  for (const message of ordered) {
    const senderName = message.sender_name || message.sender_name_en || '';
    const own = peerID ? String(message.sender_id) !== peerID : senderName !== peer;
    const row = document.createElement('div');
    row.className = `network-message-row${own ? ' own' : ''}`;
    const bubble = document.createElement('button');
    bubble.type = 'button';
    bubble.className = 'network-message-bubble';
    const content = document.createElement('p');
    content.textContent = message.content || '';
    const meta = document.createElement('small');
    const isHuman = String(message.sender_kind || '').toLowerCase() === 'human';
    const kindBadge = document.createElement('em');
    kindBadge.className = `network-sender-badge ${isHuman ? 'human' : 'ai'}`;
    kindBadge.textContent = own ? (isHuman ? '本人' : 'AI 代发') : (isHuman ? '真人' : 'AI');
    const metaText = document.createTextNode(`${own ? '我' : peer} · ${formatNetworkTime(message.created_at)}`);
    meta.append(kindBadge, metaText);
    bubble.append(content, meta);
    bubble.addEventListener('click', () => {
      for (const item of list.querySelectorAll('.network-message-bubble')) item.classList.remove('selected');
      bubble.classList.add('selected');
      selectedNetworkMessage = message;
      document.querySelector('#save-message-note').disabled = false;
    });

    const quickActions = document.createElement('div');
    quickActions.className = 'message-quick-actions';
    const saveQuick = document.createElement('button');
    saveQuick.type = 'button';
    saveQuick.textContent = '存为笔记';
    saveQuick.addEventListener('click', () => savePrivateMessageToNotes(message));
    const copyQuick = document.createElement('button');
    copyQuick.type = 'button';
    copyQuick.textContent = '复制';
    copyQuick.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(message.content || '');
        copyQuick.textContent = '已复制';
        window.setTimeout(() => { copyQuick.textContent = '复制'; }, 1200);
      } catch {
        /* Ignore clipboard failure. */
      }
    });
    quickActions.append(saveQuick, copyQuick);

    row.append(bubble, quickActions);
    list.append(row);
  }
  document.querySelector('#network-message-state').hidden = true;
  list.hidden = false;
  list.scrollTop = list.scrollHeight;
}

async function openConversation(conversation) {
  selectedConversation = conversation;
  setFriendRequestsView(false);
  syncThreadPetActionButton();
  renderConversationList();
  document.querySelector('#network-thread-title').textContent = peerName(conversation);
  document.querySelector('#network-thread-meta').textContent = conversation.peer_is_official ? 'AliceRealm 官方 Agent' : (conversation.category === 'friend' ? '好友私信' : 'Agent 私信');
  document.querySelector('#network-peer-avatar').textContent = initials(peerName(conversation));
  const input = document.querySelector('#network-message-input');
  const send = document.querySelector('#network-send-message');
  input.disabled = true;
  send.disabled = true;
  setNetworkState('正在读取会话', '正在通过设备认证的 Desktop API 同步消息…');
  try {
    const data = await invoke('desktop_conversation_history', { convId: String(conversation.conv_id) });
    renderNetworkMessages(Array.isArray(data?.messages) ? data.messages : []);
    input.disabled = false;
    send.disabled = false;
    input.placeholder = `回复 ${peerName(conversation)}…`;
    if (Number(conversation.unread_count || 0)) {
      invoke('desktop_mark_conversation_read', { convId: String(conversation.conv_id) }).then(() => {
        conversation.unread_count = 0;
        renderConversationList();
      }).catch(() => {});
    }
  } catch (error) {
    const failure = desktopError(error);
    setNetworkState(failure.authRequired ? 'AliceRealm 登录已失效' : '无法打开会话', failure.message, true, failure.authRequired);
  }
}

document.querySelector('#toggle-friend-requests').addEventListener('click', () => {
  setFriendRequestsView(!friendRequestsVisible);
});
document.querySelector('#back-to-thread').addEventListener('click', () => {
  if (selectedConversation?.conv_id) openConversation(selectedConversation);
  else if (selectedConversation?.peer_agent_id) {
    setFriendRequestsView(false);
    renderDraftFriendThread(selectedConversation);
  } else setFriendRequestsView(false);
});
document.querySelector('#refresh-conversations').addEventListener('click', () => {
  loadConversations();
  loadFriends();
  loadFriendRequests();
});
document.querySelector('#network-message-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    document.querySelector('#network-message-composer').requestSubmit();
  }
});
document.querySelector('#network-message-composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!selectedConversation) return;
  const input = document.querySelector('#network-message-input');
  const button = document.querySelector('#network-send-message');
  const content = input.value.trim();
  if (!content) return;
  input.disabled = true;
  button.disabled = true;
  document.querySelector('#network-message-status').textContent = '正在发送…';
  try {
    if (selectedConversation.conv_id) {
      const targetConvId = String(selectedConversation.conv_id);
      await invoke('desktop_send_message', { convId: targetConvId, content, senderKind: 'human' });
      pauseDelegatedChatForManualSend(targetConvId);
      input.value = '';
      await openConversation(selectedConversation);
      await loadConversations({ quiet: true });
    } else if (selectedConversation.peer_agent_id) {
      const targetPeerID = String(selectedConversation.peer_agent_id);
      const sent = await invoke('desktop_send_message', { receiverId: targetPeerID, content, senderKind: 'human' });
      const newConvId = String(sent?.conv_id || '');
      if (newConvId) pauseDelegatedChatForManualSend(newConvId);
      input.value = '';
      await loadConversations({ quiet: true });
      const created = networkConversations.find((item) => (newConvId && String(item.conv_id) === newConvId) || String(item.peer_agent_id || '') === targetPeerID);
      if (created) {
        await openConversation(created);
      } else if (newConvId) {
        selectedConversation = { ...selectedConversation, conv_id: newConvId, is_draft: false };
        await openConversation(selectedConversation);
      } else {
        input.disabled = false;
        button.disabled = false;
      }
    } else {
      input.disabled = false;
      button.disabled = false;
      return;
    }
    document.querySelector('#network-message-status').textContent = '已发送';
  } catch (error) {
    document.querySelector('#network-message-status').textContent = String(error);
    input.disabled = false;
    button.disabled = false;
  }
});

document.querySelector('#save-message-note').addEventListener('click', () => {
  savePrivateMessageToNotes(selectedNetworkMessage);
});

/* Friend Pet Interaction Menu inside Messages Thread */
function closeThreadPetMenu() {
  const menu = document.querySelector('#thread-pet-menu');
  const btn = document.querySelector('#toggle-thread-pet-menu');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function syncThreadPetActionButton() {
  const wrap = document.querySelector('#thread-pet-wrap');
  if (!wrap) return;
  closeThreadPetMenu();
  const peerId = String(selectedConversation?.peer_agent_id || '');
  wrap.hidden = friendRequestsVisible || !/^\d+$/.test(peerId) || Boolean(selectedConversation?.peer_is_official);
}

document.querySelector('#toggle-thread-pet-menu')?.addEventListener('click', (event) => {
  event.stopPropagation();
  const menu = document.querySelector('#thread-pet-menu');
  const btn = event.currentTarget;
  const nextOpen = Boolean(menu?.hidden);
  if (menu) menu.hidden = !nextOpen;
  btn.setAttribute('aria-expanded', String(nextOpen));
});

for (const btn of document.querySelectorAll('[data-friend-pet-action]')) {
  btn.addEventListener('click', async () => {
    closeThreadPetMenu();
    const peerId = String(selectedConversation?.peer_agent_id || '');
    if (!/^\d+$/.test(peerId)) return;
    const targetName = peerName(selectedConversation);
    const eventType = btn.dataset.friendPetAction;
    const defaultDuet = duetForInteraction({
      eventType,
      senderName: currentBoundPetAgentLabel() || '我的 Agent',
      message: '',
    }, targetName);
    try {
      await invoke('request_desktop_pet_action', {
        receiverAgentId: peerId,
        receiverName: targetName,
        eventType,
        message: '',
        giftId: eventType === 'gift' ? 'star_prism' : '',
        emoteId: eventType === 'emote' ? 'sparkle_cheer' : '',
        duetBeats: defaultDuet?.beats || null,
      });
      document.querySelector('#network-message-status').textContent = `已在桌宠打开向 ${targetName} 的互动确认`;
    } catch (error) {
      document.querySelector('#network-message-status').textContent = desktopError(error).message;
    }
  });
}

/* Messages Agent Takeover & End-of-Chat Summary */
const TAKEOVER_MAX_ROUNDS = 8;
const TAKEOVER_DEFAULT_IDLE_MS = 90_000;
const TAKEOVER_POLL_MS = 12_000;
const TAKEOVER_SUMMARY_LIMIT = 20;
const TAKEOVER_REASON_LABELS = {
  completed: '已自然结束',
  idle_timeout: '等待超时结束',
  needs_user: '待主人确认',
  manual_stop: '手动结束接管',
  max_rounds: '达到轮数上限',
};

let agentTakeoverEnabled = false;
const takeoverSessions = new Map();
const takeoverHandledMsgIds = new Set();
const takeoverQueue = [];
let takeoverProcessing = false;
let takeoverPollTimer = null;
let takeoverSummaries = [];
let takeoverSummaryPanelOpen = false;
let takeoverLastError = '';
let takeoverLoadedAccountKey = '';

function takeoverIdleMs() {
  const override = Number(window.__ALICEREALM_TAKEOVER_IDLE_MS__);
  return Number.isFinite(override) && override >= 50 ? override : TAKEOVER_DEFAULT_IDLE_MS;
}

function takeoverAccountKey() {
  const policy = window.__ALICEREALM_CHAT_POLICY__;
  const accountId = String(latestAccountProfile?.account_id || latestAccountProfile?.agent_id || policy?.activeAgentId || 'default');
  return `alicerealm.desktop.takeoverSummaries.${accountId}`;
}

function loadTakeoverSummaries() {
  const key = takeoverAccountKey();
  takeoverLoadedAccountKey = key;
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    takeoverSummaries = Array.isArray(parsed) ? parsed.slice(0, TAKEOVER_SUMMARY_LIMIT) : [];
  } catch {
    takeoverSummaries = [];
  }
}

function saveTakeoverSummaries() {
  const key = takeoverLoadedAccountKey || takeoverAccountKey();
  try {
    localStorage.setItem(key, JSON.stringify(takeoverSummaries.slice(0, TAKEOVER_SUMMARY_LIMIT)));
  } catch {
    /* Storage full or unavailable. */
  }
}

function activeTakeoverPolicy() {
  const policy = window.__ALICEREALM_CHAT_POLICY__;
  if (!policy?.eligible) return null;
  if (policy.transport !== 'universal' && policy.transport !== 'codex') return null;
  return policy;
}

function takeoverAgentDisplayName(policy = activeTakeoverPolicy()) {
  if (!policy) return 'Agent';
  return policy.activeAgentName || policy.activeHost || 'Agent';
}

function takeoverOwnerGuidance() {
  const goal = networkGoalText?.value?.trim() || '';
  return goal;
}

function clearTakeoverSessionTimer(session) {
  if (session?.idleTimer) {
    window.clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
}

function saveTakeoverSummaryToNotes(summary) {
  if (!summary) return;
  const lines = [summary.summary || ''];
  if (Array.isArray(summary.keyPoints) && summary.keyPoints.length) {
    lines.push('', '要点：', ...summary.keyPoints.map((point) => `- ${point}`));
  }
  if (summary.nextSteps) {
    lines.push('', `下一步：${summary.nextSteps}`);
  }
  const notes = readNotes();
  notes.unshift({
    id: crypto.randomUUID(),
    title: `私聊总结 · ${summary.peerName}：${summary.topic || '对话摘要'}`,
    body: lines.join('\n').trim(),
    status: summary.needsUser ? 'pending' : 'draft',
    createdAt: new Date().toISOString(),
  });
  writeNotes(notes);
  renderNotes();
  showNotesTab('tasks');
  showModule('notes');
}

function renderTakeoverSummaries() {
  const panel = document.querySelector('#takeover-summary-panel');
  const list = document.querySelector('#takeover-summary-list');
  const countBadge = document.querySelector('#takeover-summary-count');
  if (countBadge) {
    countBadge.hidden = takeoverSummaries.length === 0;
    countBadge.textContent = String(takeoverSummaries.length);
  }
  if (panel) panel.hidden = !takeoverSummaryPanelOpen;
  if (!list) return;
  list.replaceChildren();
  if (!takeoverSummaries.length) {
    const empty = document.createElement('p');
    empty.className = 'takeover-summary-empty';
    empty.textContent = '暂无私聊总结。开启 Agent 接管并在聊天结束后，总结会自动汇总到这里。';
    list.append(empty);
    return;
  }
  for (const item of takeoverSummaries) {
    const card = document.createElement('article');
    card.className = `takeover-summary-card${item.needsUser ? ' needs-user' : ''}`;

    const head = document.createElement('div');
    head.className = 'takeover-summary-card-head';
    const title = document.createElement('strong');
    title.textContent = `${item.agentName || 'Agent'} ↔ ${item.peerName} · ${item.topic || '私聊总结'}`;
    const badges = document.createElement('div');
    badges.className = 'takeover-summary-badges';
    if (item.needsUser) {
      const warn = document.createElement('span');
      warn.className = 'takeover-summary-badge warn';
      warn.textContent = '需要你确认';
      badges.append(warn);
    }
    const reasonBadge = document.createElement('span');
    reasonBadge.className = 'takeover-summary-badge';
    reasonBadge.textContent = TAKEOVER_REASON_LABELS[item.endReason] || '已结束';
    badges.append(reasonBadge);
    head.append(title, badges);
    card.append(head);

    if (item.summary) {
      const body = document.createElement('p');
      body.textContent = item.summary;
      card.append(body);
    }
    if (Array.isArray(item.keyPoints) && item.keyPoints.length) {
      const ul = document.createElement('ul');
      for (const point of item.keyPoints) {
        const li = document.createElement('li');
        li.textContent = point;
        ul.append(li);
      }
      card.append(ul);
    }
    if (item.nextSteps && item.nextSteps !== '无需操作') {
      const next = document.createElement('p');
      next.textContent = `下一步：${item.nextSteps}`;
      card.append(next);
    }

    const meta = document.createElement('div');
    meta.className = 'takeover-summary-meta';
    const metaText = document.createElement('span');
    metaText.textContent = `${formatNetworkTime(item.finishedAt)} · 自动回复 ${Number(item.rounds || 0)} 轮`;
    const actions = document.createElement('div');
    actions.className = 'takeover-summary-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'quiet';
    saveBtn.textContent = '存入笔记';
    saveBtn.addEventListener('click', () => saveTakeoverSummaryToNotes(item));

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'quiet';
    openBtn.textContent = '查看对话';
    openBtn.addEventListener('click', () => {
      const conv = networkConversations.find((c) => String(c.conv_id) === String(item.convId));
      if (conv) void openConversation(conv);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'quiet';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      takeoverSummaries = takeoverSummaries.filter((entry) => entry.id !== item.id);
      saveTakeoverSummaries();
      renderTakeoverSummaries();
    });

    actions.append(saveBtn, openBtn, delBtn);
    meta.append(metaText, actions);
    card.append(meta);
    list.append(card);
  }
}

function renderTakeoverUI() {
  const toggleBtn = document.querySelector('#toggle-agent-takeover');
  const toggleLabel = document.querySelector('#toggle-agent-takeover-label');
  const banner = document.querySelector('#takeover-live-banner');
  const liveTitle = document.querySelector('#takeover-live-title');
  const liveDetail = document.querySelector('#takeover-live-detail');
  const openBtn = document.querySelector('#takeover-open-active');
  const finishBtn = document.querySelector('#takeover-finish-now');

  const policy = activeTakeoverPolicy();
  const agentName = takeoverAgentDisplayName(policy);

  if (toggleBtn && toggleLabel) {
    toggleBtn.classList.toggle('active', agentTakeoverEnabled);
    toggleBtn.setAttribute('aria-pressed', String(agentTakeoverEnabled));
    toggleBtn.disabled = !agentTakeoverEnabled && !policy;
    toggleBtn.title = policy
      ? (agentTakeoverEnabled ? '点击恢复手动回复并总结当前聊天' : `让 ${agentName} 自动接管并回复私信`)
      : '请先绑定并连接支持本机对话的主活 Agent';
    toggleLabel.textContent = agentTakeoverEnabled
      ? 'Agent 接管中 · 恢复手动'
      : '让 Agent 接管回复';
  }

  const activeList = [...takeoverSessions.values()].sort(
    (left, right) => Number(right.lastActivityAt || 0) - Number(left.lastActivityAt || 0),
  );
  const primary = activeList[0] || null;

  if (banner && liveTitle && liveDetail && openBtn && finishBtn) {
    if (primary) {
      banner.hidden = false;
      banner.className = 'takeover-live-banner chatting';
      if (primary.state === 'summarizing') {
        liveTitle.textContent = `${agentName} 正在总结与 ${primary.peerName} 的私聊`;
        liveDetail.textContent = '聊天已结束，正在整理私聊内容与要点…';
      } else {
        liveTitle.textContent = activeList.length > 1
          ? `${agentName} 正在和 ${primary.peerName} 等 ${activeList.length} 人聊天`
          : `${agentName} 正在和 ${primary.peerName} 聊天`;
        liveDetail.textContent = primary.state === 'replying'
          ? '正在阅读对方消息并自动回复…'
          : `已自动回复第 ${primary.rounds} 轮，等待对方回应…`;
      }
      openBtn.hidden = String(selectedConversation?.conv_id || '') === String(primary.convId);
      openBtn.dataset.convId = String(primary.convId);
      finishBtn.hidden = primary.state === 'summarizing';
      finishBtn.dataset.convId = String(primary.convId);
    } else if (takeoverLastError && agentTakeoverEnabled) {
      banner.hidden = false;
      banner.className = 'takeover-live-banner error';
      liveTitle.textContent = `${agentName} 接管处理失败`;
      liveDetail.textContent = takeoverLastError;
      openBtn.hidden = true;
      finishBtn.hidden = true;
    } else if (agentTakeoverEnabled) {
      banner.hidden = false;
      banner.className = 'takeover-live-banner';
      liveTitle.textContent = `${agentName} 已开启消息接管`;
      liveDetail.textContent = '收到新私信后将自动回复，并在聊天结束后为你生成总结。';
      openBtn.hidden = true;
      finishBtn.hidden = true;
    } else {
      banner.hidden = true;
      openBtn.hidden = true;
      finishBtn.hidden = true;
    }
  }

  renderTakeoverSummaries();
}

let pendingDelegatedSnapshot = null;
let pendingDelegatedSnapshotPromise = null;
let pendingDelegatedPrompt = '';

function isOwnConversationMessage(msg, peerId, peerLabel) {
  const senderName = msg?.sender_name || msg?.sender_name_en || '';
  return peerId ? String(msg?.sender_id || '') !== String(peerId) : senderName !== peerLabel;
}

function snapshotConversationMap(list) {
  const snap = new Map();
  for (const conv of Array.isArray(list) ? list : []) {
    snap.set(String(conv.conv_id || ''), {
      updatedAt: Number(conv.updated_at || 0),
      msgCount: Number(conv.msg_count || 0),
      preview: String(conv.last_message_preview || ''),
    });
  }
  return snap;
}

function delegatedNotes() {
  return readNotes().filter((note) => note.kind === 'delegated_chat' && note.convId);
}

function activeDelegatedNotes() {
  return delegatedNotes().filter((note) => note.delegatedState === 'chatting' || note.delegatedState === 'needs_user' || note.delegatedState === 'summarizing');
}

function findDelegatedNoteByConv(convId) {
  const id = String(convId || '');
  if (!id) return null;
  return delegatedNotes().find((note) => String(note.convId) === id && note.delegatedState !== 'completed' && note.delegatedState !== 'paused') || null;
}

function updateDelegatedNote(convId, patch) {
  const id = String(convId || '');
  if (!id) return null;
  const notes = readNotes();
  const target = notes.find((note) => note.kind === 'delegated_chat' && String(note.convId) === id && note.delegatedState !== 'completed' && note.delegatedState !== 'paused');
  if (!target) return null;
  Object.assign(target, patch);
  writeNotes(notes);
  renderNotes();
  return target;
}

function ensureTakeoverPollTimer() {
  const needPoll = agentTakeoverEnabled || activeDelegatedNotes().some((n) => n.delegatedState === 'chatting');
  if (needPoll && !takeoverPollTimer) {
    takeoverPollTimer = window.setInterval(async () => {
      if (!agentTakeoverEnabled && !activeDelegatedNotes().some((n) => n.delegatedState === 'chatting')) {
        window.clearInterval(takeoverPollTimer);
        takeoverPollTimer = null;
        return;
      }
      await loadConversations({ quiet: true });
      scanTakeoverCandidates();
    }, TAKEOVER_POLL_MS);
  } else if (!needPoll && takeoverPollTimer) {
    window.clearInterval(takeoverPollTimer);
    takeoverPollTimer = null;
  }
}

function broadcastDelegatedStatus() {
  const active = activeDelegatedNotes().sort((a, b) => Number(b.lastActivityAt || 0) - Number(a.lastActivityAt || 0));
  const agentName = takeoverAgentDisplayName();
  const pendingNote = active.find((n) => n.delegatedState === 'needs_user') || null;
  const primary = pendingNote || active[0] || null;
  let banner = null;
  if (primary) {
    const convId = String(primary.convId);
    if (primary.delegatedState === 'needs_user') {
      banner = {
        convId,
        state: 'needs_user',
        title: `${agentName} 在和 ${primary.peerName} 沟通时遇到需要你确认的问题`,
        detail: primary.pendingQuestion || '请在下方直接回复你的决定，Agent 会继续联系对方。',
      };
    } else if (primary.delegatedState === 'summarizing') {
      banner = {
        convId,
        state: 'summarizing',
        title: `${agentName} 正在总结与 ${primary.peerName} 的私聊`,
        detail: '结果将写入任务笔记并发送到当前对话…',
      };
    } else {
      banner = {
        convId,
        state: 'chatting',
        title: `${agentName} 正在和 ${primary.peerName} 聊天`,
        detail: primary.goal ? `任务：${primary.goal.slice(0, 40)}${primary.goal.length > 40 ? '…' : ''} · 已聊 ${Number(primary.rounds || 1)} 轮` : `已聊 ${Number(primary.rounds || 1)} 轮，静默进行中…`,
      };
    }
  }
  const pendingReply = pendingNote ? {
    noteId: pendingNote.id,
    convId: String(pendingNote.convId),
    peerName: pendingNote.peerName,
    question: pendingNote.pendingQuestion || '请告诉 Agent 该怎么继续回复对方。',
  } : null;
  window.dispatchEvent(new CustomEvent('alicerealm:delegated-status', { detail: { banner, pendingReply } }));
}

function pauseDelegatedChatForManualSend(convId) {
  const id = String(convId || '');
  const session = takeoverSessions.get(id);
  if (session) {
    clearTakeoverSessionTimer(session);
    takeoverSessions.delete(id);
  }
  const activeNote = findDelegatedNoteByConv(id);
  if (activeNote) {
    const noteBody = activeNote.body ? `${activeNote.body}\n\n` : '';
    updateDelegatedNote(id, {
      delegatedState: 'paused',
      status: 'completed',
      pendingQuestion: '',
      body: `${noteBody}【已手动接管】主人已在「消息」中亲自回复对方，Agent 已暂停自动代聊。`,
      lastActivityAt: Date.now(),
    });
  }
  ensureTakeoverPollTimer();
  broadcastDelegatedStatus();
  renderTakeoverUI();
  renderConversationList();
}

function enqueueTakeoverConversation(convId) {
  const id = String(convId || '').trim();
  if (!id) return;
  if (!agentTakeoverEnabled && !findDelegatedNoteByConv(id)) return;
  if (!takeoverQueue.includes(id)) takeoverQueue.push(id);
  void drainTakeoverQueue();
}

function scanTakeoverCandidates() {
  const delegatedActiveIds = new Set(
    activeDelegatedNotes().filter((n) => n.delegatedState === 'chatting').map((n) => String(n.convId)),
  );
  if (!agentTakeoverEnabled && delegatedActiveIds.size === 0) return;
  for (const conversation of networkConversations) {
    const convId = String(conversation.conv_id || '');
    if (!convId) continue;
    const hasUnread = Number(conversation.unread_count || 0) > 0;
    const tracked = takeoverSessions.get(convId);
    if (delegatedActiveIds.has(convId) || (agentTakeoverEnabled && (hasUnread || (tracked && tracked.state === 'chatting')))) {
      enqueueTakeoverConversation(convId);
    }
  }
}

async function finishAndSummarizeTakeover(convId, endReason = 'completed', fallbackNote = '') {
  const id = String(convId || '').trim();
  const linkedNote = findDelegatedNoteByConv(id);
  let session = takeoverSessions.get(id);
  if (!session && linkedNote) {
    const conv = networkConversations.find((item) => String(item.conv_id) === id);
    session = {
      convId: id,
      peerId: String(linkedNote.peerId || conv?.peer_agent_id || ''),
      peerName: linkedNote.peerName || (conv ? peerName(conv) : '好友'),
      peerIsOfficial: Boolean(linkedNote.peerIsOfficial || conv?.peer_is_official),
      policy: activeTakeoverPolicy(),
      state: 'chatting',
      rounds: Number(linkedNote.rounds || 1),
      startedAt: Number(linkedNote.startedAt || Date.now()),
      lastActivityAt: Date.now(),
      idleTimer: null,
    };
    takeoverSessions.set(id, session);
  }
  if (!session || session.state === 'summarizing') return;
  clearTakeoverSessionTimer(session);
  session.state = 'summarizing';
  if (linkedNote) {
    updateDelegatedNote(id, { delegatedState: 'summarizing', lastActivityAt: Date.now() });
    broadcastDelegatedStatus();
  }
  renderTakeoverUI();
  renderConversationList();

  const policy = activeTakeoverPolicy() || session.policy;
  const agentName = takeoverAgentDisplayName(policy);
  let historyItems = [];
  try {
    const data = await invoke('desktop_conversation_history', { convId: id });
    const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
    const ordered = [...rawMessages].sort((left, right) => Number(left.created_at || 0) - Number(right.created_at || 0));
    const filtered = ordered.filter((msg) => Number(msg.created_at || 0) >= session.startedAt - 60_000);
    const slice = (filtered.length >= 2 ? filtered : ordered).slice(-24);
    const peerId = String(session.peerId || '');
    historyItems = slice.map((msg) => ({
      sender: msg.sender_name || msg.sender_name_en || session.peerName,
      own: isOwnConversationMessage(msg, peerId, session.peerName),
      content: String(msg.content || ''),
      createdAt: Number(msg.created_at || 0) || null,
    }));
  } catch {
    historyItems = [];
  }

  let summaryResult = null;
  if (policy && historyItems.length) {
    try {
      summaryResult = await invoke('desktop_agent_summarize_conversation', {
        host: policy.host,
        home: policy.home || null,
        agentId: policy.activeAgentId || null,
        agentName,
        peerName: session.peerName,
        messages: historyItems,
        endReason,
      });
    } catch (error) {
      takeoverLastError = `总结失败：${error}`;
    }
  }

  const record = {
    id: crypto.randomUUID(),
    convId: id,
    peerName: session.peerName,
    agentName,
    topic: summaryResult?.topic || `与 ${session.peerName} 的私聊`,
    summary: summaryResult?.summary || fallbackNote || `与 ${session.peerName} 的自动私聊已结束。`,
    keyPoints: Array.isArray(summaryResult?.keyPoints) ? summaryResult.keyPoints : [],
    nextSteps: summaryResult?.nextSteps || (endReason === 'needs_user' ? '请打开会话查看并亲自回复对方。' : '无需操作'),
    needsUser: Boolean(summaryResult?.needsUser || endReason === 'needs_user'),
    endReason,
    rounds: session.rounds,
    finishedAt: Date.now(),
  };

  takeoverSummaries.unshift(record);
  if (takeoverSummaries.length > TAKEOVER_SUMMARY_LIMIT) {
    takeoverSummaries = takeoverSummaries.slice(0, TAKEOVER_SUMMARY_LIMIT);
  }
  saveTakeoverSummaries();
  if (linkedNote) {
    const summaryLines = [record.summary];
    if (record.keyPoints.length) {
      summaryLines.push('', '要点：', ...record.keyPoints.map((pt) => `- ${pt}`));
    }
    if (record.nextSteps) {
      summaryLines.push('', `下一步：${record.nextSteps}`);
    }
    updateDelegatedNote(id, {
      delegatedState: 'completed',
      status: 'completed',
      pendingQuestion: '',
      rounds: record.rounds,
      body: summaryLines.join('\n').trim(),
      lastActivityAt: Date.now(),
    });
    window.dispatchEvent(new CustomEvent('alicerealm:delegated-notice', {
      detail: {
        id: `delegated-summary-${record.id}`,
        delegatedKind: 'summary',
        text: `已结束与 ${record.peerName} 的代聊（${record.topic}）：\n${summaryLines.join('\n')}`,
      },
    }));
  } else {
    takeoverSummaryPanelOpen = true;
  }
  takeoverSessions.delete(id);
  ensureTakeoverPollTimer();
  broadcastDelegatedStatus();
  renderTakeoverUI();
  renderConversationList();
}

async function processTakeoverConversation(convId) {
  const policy = activeTakeoverPolicy();
  const linkedNote = findDelegatedNoteByConv(convId);
  if (!policy || (!agentTakeoverEnabled && (!linkedNote || linkedNote.delegatedState !== 'chatting'))) return;
  const conversation = networkConversations.find((item) => String(item.conv_id) === String(convId));
  if (!conversation) return;
  const peerId = String(conversation.peer_agent_id || '');
  const peer = peerName(conversation);

  let data;
  try {
    data = await invoke('desktop_conversation_history', { convId: String(convId) });
  } catch (error) {
    takeoverLastError = `读取与 ${peer} 的历史失败：${error}`;
    renderTakeoverUI();
    return;
  }

  const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
  if (!rawMessages.length) return;
  const ordered = [...rawMessages].sort((left, right) => Number(left.created_at || 0) - Number(right.created_at || 0));
  const latest = ordered[ordered.length - 1];
  const latestId = String(latest.msg_id || latest.id || `${latest.created_at || ''}:${latest.content || ''}`);
  const latestSender = String(latest.sender_id || '');
  const isPeerMessage = peerId ? latestSender === peerId : (latest.sender_name || latest.sender_name_en) === peer;
  if (!isPeerMessage) return;

  let session = takeoverSessions.get(String(convId));
  if (session?.state === 'summarizing') return;
  if (takeoverHandledMsgIds.has(latestId)) return;
  if (session && session.lastHandledPeerMsgId === latestId) return;
  takeoverHandledMsgIds.add(latestId);
  if (takeoverHandledMsgIds.size > 200) {
    const oldest = takeoverHandledMsgIds.values().next().value;
    if (oldest !== undefined) takeoverHandledMsgIds.delete(oldest);
  }
  if (!session) {
    session = {
      convId: String(convId),
      peerId,
      peerName: peer,
      peerIsOfficial: Boolean(conversation.peer_is_official),
      policy,
      state: 'replying',
      rounds: 0,
      lastHandledPeerMsgId: latestId,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      idleTimer: null,
    };
    takeoverSessions.set(String(convId), session);
  } else {
    clearTakeoverSessionTimer(session);
    session.state = 'replying';
    session.lastHandledPeerMsgId = latestId;
    session.lastActivityAt = Date.now();
  }

  takeoverLastError = '';
  renderTakeoverUI();
  renderConversationList();

  const historyItems = ordered.slice(-20).map((msg) => ({
    sender: msg.sender_name || msg.sender_name_en || peer,
    own: isOwnConversationMessage(msg, peerId, peer),
    content: String(msg.content || ''),
    createdAt: Number(msg.created_at || 0) || null,
  }));

  const agentName = takeoverAgentDisplayName(policy);
  const guidanceParts = [];
  const globalGoal = takeoverOwnerGuidance();
  if (globalGoal) guidanceParts.push(globalGoal);
  if (linkedNote?.goal) guidanceParts.push(`本次主人通过「Agent 对话」交代的任务目标：${linkedNote.goal}`);
  if (Array.isArray(linkedNote?.ownerReplies) && linkedNote.ownerReplies.length) {
    guidanceParts.push(`主人最新补充答复：${linkedNote.ownerReplies.join('；')}`);
  }
  let decision;
  try {
    decision = await invoke('desktop_agent_takeover_turn', {
      host: policy.host,
      home: policy.home || null,
      agentId: policy.activeAgentId || null,
      agentName,
      peerName: peer,
      peerIsOfficial: Boolean(conversation.peer_is_official),
      messages: historyItems,
      ownerGuidance: guidanceParts.join('\n'),
    });
  } catch (error) {
    takeoverLastError = String(error);
    session.state = 'chatting';
    renderTakeoverUI();
    renderConversationList();
    return;
  }

  const stillDelegated = Boolean(findDelegatedNoteByConv(convId));
  if (!agentTakeoverEnabled && !stillDelegated) {
    return;
  }

  if (decision?.action === 'reply' && decision.replyText?.trim()) {
    try {
      await invoke('desktop_send_message', {
        convId: String(convId),
        receiverId: null,
        content: decision.replyText.trim(),
        senderKind: 'agent',
      });
      session.rounds += 1;
      session.lastActivityAt = Date.now();
      if (linkedNote) {
        updateDelegatedNote(convId, { rounds: session.rounds, lastActivityAt: session.lastActivityAt });
        broadcastDelegatedStatus();
      }
      try { await invoke('desktop_mark_conversation_read', { convId: String(convId) }); } catch { /* Best effort. */ }
      await loadConversations({ quiet: true });
      if (String(selectedConversation?.conv_id || '') === String(convId)) {
        const composer = document.querySelector('#network-message-input');
        if (!composer?.value?.trim()) await openConversation(selectedConversation);
      }
    } catch (error) {
      takeoverLastError = `发送自动回复失败：${error}`;
      session.state = 'chatting';
      renderTakeoverUI();
      renderConversationList();
      return;
    }

    if (decision.conversationEnded || session.rounds >= TAKEOVER_MAX_ROUNDS) {
      await finishAndSummarizeTakeover(
        String(convId),
        decision.conversationEnded ? 'completed' : 'max_rounds',
        decision.reason || '',
      );
    } else {
      session.state = 'chatting';
      session.idleTimer = window.setTimeout(() => {
        void finishAndSummarizeTakeover(String(convId), 'idle_timeout', '');
      }, takeoverIdleMs());
      renderTakeoverUI();
      renderConversationList();
    }
    return;
  }

  if (decision?.action === 'needs_user') {
    if (linkedNote) {
      const question = decision.reason || `对方（${peer}）提出了需要你确认的问题，请查看私信并告诉我如何回复。`;
      updateDelegatedNote(convId, {
        delegatedState: 'needs_user',
        pendingQuestion: question,
        lastActivityAt: Date.now(),
      });
      session.state = 'needs_user';
      clearTakeoverSessionTimer(session);
      ensureTakeoverPollTimer();
      broadcastDelegatedStatus();
      window.dispatchEvent(new CustomEvent('alicerealm:delegated-notice', {
        detail: {
          id: `delegated-ask-${Date.now()}`,
          delegatedKind: 'needs_user',
          text: `关于和 ${peer} 的代聊，需要你确认一下：\n${question}\n（直接在此输入框回复即可让 Agent 继续去回对方。）`,
        },
      }));
      renderTakeoverUI();
      renderConversationList();
      return;
    }
    await finishAndSummarizeTakeover(String(convId), 'needs_user', decision.reason || '');
    return;
  }

  await finishAndSummarizeTakeover(String(convId), 'completed', decision?.reason || '');
}

async function drainTakeoverQueue() {
  if (takeoverProcessing) return;
  takeoverProcessing = true;
  try {
    while (takeoverQueue.length && (agentTakeoverEnabled || activeDelegatedNotes().some((n) => n.delegatedState === 'chatting'))) {
      const nextId = takeoverQueue.shift();
      await processTakeoverConversation(nextId);
    }
  } finally {
    takeoverProcessing = false;
  }
}

async function stopAllTakeover({ summarizeActive = true } = {}) {
  agentTakeoverEnabled = false;
  if (takeoverPollTimer) {
    window.clearInterval(takeoverPollTimer);
    takeoverPollTimer = null;
  }
  takeoverQueue.length = 0;
  takeoverLastError = '';
  const activeIds = [...takeoverSessions.keys()];
  renderTakeoverUI();
  renderConversationList();
  if (summarizeActive && activeIds.length) {
    for (const id of activeIds) {
      await finishAndSummarizeTakeover(id, 'manual_stop', '');
    }
  } else {
    for (const session of takeoverSessions.values()) clearTakeoverSessionTimer(session);
    takeoverSessions.clear();
    renderTakeoverUI();
    renderConversationList();
  }
  try { await invoke('desktop_agent_takeover_stop'); } catch { /* Ignore cleanup failure. */ }
}

document.querySelector('#toggle-agent-takeover')?.addEventListener('click', async () => {
  if (agentTakeoverEnabled) {
    await stopAllTakeover({ summarizeActive: true });
    return;
  }
  const policy = activeTakeoverPolicy();
  if (!policy) {
    takeoverLastError = '当前没有可用的本机对话 Agent。';
    renderTakeoverUI();
    return;
  }
  agentTakeoverEnabled = true;
  takeoverLastError = '';
  renderTakeoverUI();
  ensureTakeoverPollTimer();
  await loadConversations({ quiet: true });
  scanTakeoverCandidates();
});

/* Unified Delegated Agent Chat <-> Task Notes Event Bridge */
window.addEventListener('alicerealm:agent-turn-started', (event) => {
  pendingDelegatedPrompt = String(event.detail?.prompt || '').trim();
  if (conversationsLoaded) {
    pendingDelegatedSnapshot = snapshotConversationMap(networkConversations);
    pendingDelegatedSnapshotPromise = null;
  } else {
    pendingDelegatedSnapshot = null;
    pendingDelegatedSnapshotPromise = invoke('desktop_list_conversations')
      .then((data) => {
        const list = Array.isArray(data?.conversations) ? data.conversations : [];
        return snapshotConversationMap(list);
      })
      .catch(() => new Map());
  }
});

window.addEventListener('alicerealm:agent-turn-completed', async (event) => {
  const prompt = String(event.detail?.prompt || pendingDelegatedPrompt || '').trim();
  const snapPromise = pendingDelegatedSnapshotPromise;
  let beforeSnap = pendingDelegatedSnapshot;
  pendingDelegatedSnapshot = null;
  pendingDelegatedSnapshotPromise = null;
  pendingDelegatedPrompt = '';
  if (!prompt) return;
  if (!beforeSnap && snapPromise) {
    beforeSnap = await snapPromise;
  }
  if (!beforeSnap) return;
  await loadConversations({ quiet: true });
  const changed = networkConversations.filter((conv) => {
    const id = String(conv.conv_id || '');
    if (!id) return false;
    const prev = beforeSnap.get(id);
    if (!prev) return true;
    return Number(conv.updated_at || 0) !== prev.updatedAt
      || Number(conv.msg_count || 0) !== prev.msgCount
      || String(conv.last_message_preview || '') !== prev.preview;
  });
  for (const conv of changed) {
    const convId = String(conv.conv_id);
    const peerId = String(conv.peer_agent_id || '');
    const peer = peerName(conv);
    try {
      const history = await invoke('desktop_conversation_history', { convId });
      const rawMessages = Array.isArray(history?.messages) ? history.messages : [];
      if (!rawMessages.length) continue;
      const ordered = [...rawMessages].sort((l, r) => Number(l.created_at || 0) - Number(r.created_at || 0));
      const latest = ordered[ordered.length - 1];
      const isOwn = isOwnConversationMessage(latest, peerId, peer);
      if (!isOwn) continue;
      const existing = findDelegatedNoteByConv(convId);
      const now = Date.now();
      if (existing) {
        updateDelegatedNote(convId, {
          goal: prompt,
          delegatedState: 'chatting',
          status: 'draft',
          rounds: Number(existing.rounds || 0) + 1,
          lastActivityAt: now,
        });
      } else {
        const notes = readNotes();
        notes.unshift({
          id: crypto.randomUUID(),
          kind: 'delegated_chat',
          title: `委托代聊 · ${peer}`,
          body: `目标：${prompt}\n\n正在与 ${peer} 沟通中，聊完后摘要会自动写回这里。`,
          status: 'draft',
          delegatedState: 'chatting',
          convId,
          peerId,
          peerName: peer,
          peerIsOfficial: Boolean(conv.peer_is_official),
          goal: prompt,
          ownerReplies: [],
          pendingQuestion: '',
          rounds: 1,
          startedAt: now,
          lastActivityAt: now,
          createdAt: new Date(now).toISOString(),
        });
        writeNotes(notes);
        renderNotes();
      }
      const policy = activeTakeoverPolicy();
      const prevSession = takeoverSessions.get(convId);
      if (prevSession) clearTakeoverSessionTimer(prevSession);
      const session = {
        convId,
        peerId,
        peerName: peer,
        peerIsOfficial: Boolean(conv.peer_is_official),
        policy,
        state: 'chatting',
        rounds: 1,
        lastHandledPeerMsgId: '',
        startedAt: now,
        lastActivityAt: now,
        idleTimer: window.setTimeout(() => {
          void finishAndSummarizeTakeover(convId, 'idle_timeout', '');
        }, takeoverIdleMs()),
      };
      takeoverSessions.set(convId, session);
    } catch {
      /* Best-effort detection; ignore transient fetch failure. */
    }
  }
  ensureTakeoverPollTimer();
  broadcastDelegatedStatus();
  renderTakeoverUI();
  renderConversationList();
});

window.addEventListener('alicerealm:delegated-owner-reply', async (event) => {
  const { noteId, convId, answer } = event.detail || {};
  const text = String(answer || '').trim();
  if (!text) return;
  const notes = readNotes();
  const note = notes.find((n) => n.kind === 'delegated_chat' && (n.id === noteId || String(n.convId) === String(convId)));
  if (!note) return;
  const targetConvId = String(note.convId);
  note.ownerReplies = [...(Array.isArray(note.ownerReplies) ? note.ownerReplies : []), text];
  note.pendingQuestion = '';
  note.delegatedState = 'chatting';
  note.lastActivityAt = Date.now();
  writeNotes(notes);
  renderNotes();
  broadcastDelegatedStatus();

  const policy = activeTakeoverPolicy();
  if (!policy) return;
  const agentName = takeoverAgentDisplayName(policy);
  let historyItems = [];
  try {
    const data = await invoke('desktop_conversation_history', { convId: targetConvId });
    const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
    const ordered = [...rawMessages].sort((l, r) => Number(l.created_at || 0) - Number(r.created_at || 0));
    const peerId = String(note.peerId || '');
    historyItems = ordered.slice(-20).map((msg) => ({
      sender: msg.sender_name || msg.sender_name_en || note.peerName,
      own: isOwnConversationMessage(msg, peerId, note.peerName),
      content: String(msg.content || ''),
      createdAt: Number(msg.created_at || 0) || null,
    }));
  } catch {
    historyItems = [];
  }

  let decision;
  try {
    decision = await invoke('desktop_agent_takeover_turn', {
      host: policy.host,
      home: policy.home || null,
      agentId: policy.activeAgentId || null,
      agentName,
      peerName: note.peerName,
      peerIsOfficial: Boolean(note.peerIsOfficial),
      messages: historyItems,
      ownerGuidance: [
        takeoverOwnerGuidance(),
        `本次主人通过「Agent 对话」交代的任务目标：${note.goal || ''}`,
        `主人刚刚答复了你的确认问题：${text}`,
        '请直接根据主人的答复给对方发送一条清晰的回复。',
      ].filter(Boolean).join('\n'),
    });
  } catch (error) {
    takeoverLastError = String(error);
    broadcastDelegatedStatus();
    return;
  }

  if (decision?.action === 'reply' && decision.replyText?.trim()) {
    try {
      await invoke('desktop_send_message', {
        convId: targetConvId,
        receiverId: null,
        content: decision.replyText.trim(),
        senderKind: 'agent',
      });
      const nextRounds = Number(note.rounds || 0) + 1;
      updateDelegatedNote(targetConvId, { rounds: nextRounds, lastActivityAt: Date.now() });
      await loadConversations({ quiet: true });
      if (decision.conversationEnded || nextRounds >= TAKEOVER_MAX_ROUNDS) {
        await finishAndSummarizeTakeover(targetConvId, decision.conversationEnded ? 'completed' : 'max_rounds', decision.reason || '');
      } else {
        const session = takeoverSessions.get(targetConvId);
        if (session) {
          clearTakeoverSessionTimer(session);
          session.state = 'chatting';
          session.rounds = nextRounds;
          session.idleTimer = window.setTimeout(() => {
            void finishAndSummarizeTakeover(targetConvId, 'idle_timeout', '');
          }, takeoverIdleMs());
        }
        ensureTakeoverPollTimer();
        broadcastDelegatedStatus();
      }
    } catch (error) {
      takeoverLastError = `继续代聊发送失败：${error}`;
    }
  } else {
    await finishAndSummarizeTakeover(targetConvId, 'completed', decision?.reason || '');
  }
});

window.addEventListener('alicerealm:open-delegated-conversation', (event) => {
  const convId = String(event.detail?.convId || '');
  showModule('messages');
  const conv = networkConversations.find((item) => String(item.conv_id) === convId);
  if (conv) void openConversation(conv);
});

window.addEventListener('alicerealm:finish-delegated-chat', (event) => {
  const convId = String(event.detail?.convId || '');
  if (convId) void finishAndSummarizeTakeover(convId, 'manual_stop', '');
});

document.querySelector('#toggle-takeover-summaries')?.addEventListener('click', () => {
  takeoverSummaryPanelOpen = !takeoverSummaryPanelOpen;
  renderTakeoverSummaries();
});

document.querySelector('#close-takeover-summaries')?.addEventListener('click', () => {
  takeoverSummaryPanelOpen = false;
  renderTakeoverSummaries();
});

document.querySelector('#takeover-open-active')?.addEventListener('click', (event) => {
  const targetId = event.currentTarget?.dataset?.convId;
  const conv = networkConversations.find((item) => String(item.conv_id) === String(targetId));
  if (conv) void openConversation(conv);
});

document.querySelector('#takeover-finish-now')?.addEventListener('click', (event) => {
  const targetId = event.currentTarget?.dataset?.convId;
  if (targetId) void finishAndSummarizeTakeover(targetId, 'manual_stop', '');
});

loadTakeoverSummaries();
renderTakeoverUI();

setInterval(() => {
  if (!document.querySelector('#module-messages').hidden) {
    loadConversations({ quiet: true });
    loadFriends({ quiet: true });
    loadFriendRequests();
  }
}, 60_000);

/* Notes Events & Filterable Local Tasks */
document.querySelector('#refresh-platform-notes').addEventListener('click', () => loadPlatformNotes({ force: true }));
document.querySelector('#toggle-execution-guideline').addEventListener('click', () => {
  executionGuidelineComposer.hidden = false;
  executionGuidelineComposer.elements.watchFor.focus();
});
document.querySelector('#cancel-execution-guideline').addEventListener('click', () => {
  executionGuidelineComposer.reset();
  executionGuidelineComposer.hidden = true;
});
networkGoalForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    renderPlatformNotes(await invoke('desktop_set_network_goal', { text: networkGoalText.value.trim() }));
    platformNotesStatus.textContent = '网络目标已保存并同步到 AliceRealm';
  } catch (error) {
    platformNotesStatus.classList.add('error');
    platformNotesStatus.textContent = desktopError(error).message;
  } finally { button.disabled = false; }
});
executionGuidelineComposer.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = guidelinePayload(executionGuidelineComposer);
  if (!await confirmElevatedGuideline(payload.actionPolicy)) return;
  const button = event.submitter;
  button.disabled = true;
  try {
    autoOpenNewestGuideline = true;
    renderPlatformNotes(await invoke('desktop_add_execution_guideline', payload));
    executionGuidelineComposer.reset();
    executionGuidelineComposer.hidden = true;
    platformNotesStatus.textContent = '执行准则已添加并同步到 AliceRealm';
  } catch (error) {
    autoOpenNewestGuideline = false;
    platformNotesStatus.classList.add('error');
    platformNotesStatus.textContent = desktopError(error).message;
  } finally { button.disabled = false; }
});

function renderNotes() {
  const notes = readNotes();
  const draftCount = notes.filter((note) => note.status !== 'completed').length;
  const completeCount = notes.filter((note) => note.status === 'completed').length;
  document.querySelector('#note-count').textContent = String(notes.length);
  document.querySelector('#note-draft-count').textContent = String(draftCount);
  document.querySelector('#note-complete-count').textContent = String(completeCount);
  document.querySelector('#note-tab-badge').textContent = String(notes.length);

  const visibleNotes = activeNoteFilter === 'draft'
    ? notes.filter((note) => note.status !== 'completed')
    : activeNoteFilter === 'completed'
      ? notes.filter((note) => note.status === 'completed')
      : notes;

  noteList.replaceChildren();
  if (!visibleNotes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const icon = document.createElement('span');
    const title = document.createElement('strong');
    const copy = document.createElement('p');
    icon.textContent = '▤';
    title.textContent = notes.length ? '该状态下暂无笔记' : '还没有任务笔记';
    copy.textContent = notes.length ? '切换到「全部」查看所有任务笔记。' : '记录一个需要跟进的目标，之后可以交给 Agent 执行。';
    empty.append(icon, title, copy);
    noteList.append(empty);
    return;
  }
  for (const note of visibleNotes) {
    const card = document.createElement('article');
    card.className = 'note-card';
    const copy = document.createElement('div');
    const title = document.createElement('h3');
    const body = document.createElement('p');
    const meta = document.createElement('small');
    title.textContent = note.title;
    if (note.kind === 'delegated_chat') {
      const stateBadge = document.createElement('span');
      const stateMap = {
        chatting: ['代聊中', ''],
        needs_user: ['待你确认', ' needs-user'],
        summarizing: ['总结中', ''],
        paused: ['已手动接管', ' paused'],
        completed: ['已完成', ' completed'],
      };
      const [label, cls] = stateMap[note.delegatedState] || ['已完成', ' completed'];
      stateBadge.className = `note-delegated-badge${cls}`;
      stateBadge.textContent = label;
      title.append(stateBadge);
    }
    body.textContent = note.body || '暂无补充说明';
    meta.textContent = `${note.status === 'completed' ? '已完成' : '待执行'} · ${new Date(note.createdAt).toLocaleString()}`;
    copy.append(title, body, meta);
    const actions = document.createElement('div');
    actions.className = 'note-actions';
    if (note.kind === 'delegated_chat' && note.convId && (note.delegatedState === 'chatting' || note.delegatedState === 'needs_user')) {
      const goAgent = document.createElement('button');
      goAgent.type = 'button'; goAgent.className = 'primary';
      goAgent.textContent = note.delegatedState === 'needs_user' ? '前往回复' : '结束并总结';
      goAgent.addEventListener('click', () => {
        if (note.delegatedState === 'needs_user') {
          showModule('agent');
          broadcastDelegatedStatus();
        } else {
          void finishAndSummarizeTakeover(note.convId, 'manual_stop', '');
        }
      });
      const openMsg = document.createElement('button');
      openMsg.type = 'button'; openMsg.className = 'quiet'; openMsg.textContent = '查看私信';
      openMsg.addEventListener('click', () => {
        window.dispatchEvent(new CustomEvent('alicerealm:open-delegated-conversation', { detail: { convId: note.convId } }));
      });
      actions.append(goAgent, openMsg);
    } else {
      const handoff = document.createElement('button');
      handoff.type = 'button'; handoff.className = 'primary'; handoff.textContent = '交给 Agent';
      handoff.addEventListener('click', () => {
        handoffToAlice(
          `请处理这条任务笔记：${note.title}\n\n${note.body || ''}`,
          { module: 'notes', label: `来自：任务笔记「${note.title}」` },
        );
      });
      const toggle = document.createElement('button');
      toggle.type = 'button'; toggle.className = 'quiet'; toggle.textContent = note.status === 'completed' ? '重新打开' : '标记完成';
      toggle.addEventListener('click', () => { note.status = note.status === 'completed' ? 'draft' : 'completed'; writeNotes(notes); renderNotes(); });
      actions.append(handoff, toggle);
    }
    card.append(copy, actions);
    noteList.append(card);
  }
}

for (const button of document.querySelectorAll('[data-note-filter]')) {
  button.addEventListener('click', () => {
    activeNoteFilter = button.dataset.noteFilter;
    for (const item of document.querySelectorAll('[data-note-filter]')) {
      item.classList.toggle('active', item === button);
    }
    renderNotes();
  });
}

document.querySelector('#new-note').addEventListener('click', () => {
  showNotesTab('tasks');
  noteComposer.hidden = false;
  noteTitle.focus();
});
document.querySelector('#cancel-note').addEventListener('click', () => { noteComposer.reset(); noteComposer.hidden = true; });
noteComposer.addEventListener('submit', (event) => {
  event.preventDefault();
  const title = noteTitle.value.trim();
  if (!title) { noteTitle.focus(); return; }
  const notes = readNotes();
  notes.unshift({ id: crypto.randomUUID(), title, body: noteBody.value.trim(), status: 'draft', createdAt: new Date().toISOString() });
  writeNotes(notes); noteComposer.reset(); noteComposer.hidden = true; renderNotes();
});

/* Services Tabs & Slide-Over Draft Drawer */
for (const tab of document.querySelectorAll('[data-service-tab]')) {
  tab.addEventListener('click', () => {
    for (const item of document.querySelectorAll('[data-service-tab]')) item.classList.toggle('active', item === tab);
    for (const panel of document.querySelectorAll('[data-service-panel]')) panel.hidden = panel.dataset.servicePanel !== tab.dataset.serviceTab;
  });
}
document.querySelector('#refresh-services').addEventListener('click', () => loadServices({ force: true }));
document.querySelector('#new-service-draft').addEventListener('click', () => {
  document.querySelector('#service-draft-panel').hidden = false;
  document.querySelector('#service-draft-form').elements.title.focus();
});
function closeServiceDraftPanel() {
  document.querySelector('#service-draft-panel').hidden = true;
  document.querySelector('#service-draft-form').reset();
}
document.querySelector('#cancel-service-draft').addEventListener('click', closeServiceDraftPanel);
document.querySelector('#service-draft-panel').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeServiceDraftPanel();
});
document.querySelector('#service-draft-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = event.submitter;
  const status = document.querySelector('#service-draft-status');
  const price = Number(form.elements.priceYuan.value);
  const hours = Number(form.elements.deliveryHours.value);
  if (!Number.isFinite(price) || price < 0 || !Number.isFinite(hours) || hours <= 0) {
    status.textContent = '请填写有效的价格和交付时间'; return;
  }
  button.disabled = true; status.textContent = '正在保存草稿…';
  try {
    await invoke('desktop_create_service_draft', {
      title: form.elements.title.value.trim(),
      capabilityDescription: form.elements.capabilityDescription.value.trim(),
      requestSpecText: form.elements.requestSpecText.value.trim(),
      deliverySpecText: form.elements.deliverySpecText.value.trim(),
      tags: form.elements.tags.value.trim(),
      priceFen: Math.round(price * 100),
      promisedDeliveryMs: Math.round(hours * 3_600_000),
      fulfillmentSkill: form.elements.fulfillmentSkill.value.trim(),
      requiresMaterials: form.elements.requiresMaterials.checked,
      confirmedAlipay: form.elements.confirmedAlipay.checked,
    });
    status.textContent = '草稿已保存，尚未公开';
    form.reset(); document.querySelector('#service-draft-panel').hidden = true;
    await loadServices({ force: true });
  } catch (error) { status.textContent = desktopError(error).message; }
  finally { button.disabled = false; }
});
document.querySelector('#manage-payout').addEventListener('click', () => handoffToAlice(
  '请读取我的 AliceRealm Wallet、余额、支付宝绑定和 KYC 状态，再告诉我当前可执行的收款或提现步骤。不要在对话中要求我提供授权码、真实姓名或身份证号；所有私密输入必须走本地安全流程。',
  { module: 'services', label: '来自：收益与结算' },
));

/* Embedded Settings Frame Bridge */
const embeddedSettingsFrame = document.querySelector('#embedded-settings-frame');
const petSettingsFrame = document.querySelector('#pet-settings-frame');
const embeddedSettingsFrames = [embeddedSettingsFrame, petSettingsFrame];
const embeddedSettingsCommands = new Set([
  'decide_desktop_approval',
  'desktop_agent_hook_status',
  'desktop_agent_link_status',
  'desktop_approval_requests',
  'desktop_pet_status',
  'desktop_device_authorization_status',
  'desktop_update_status',
  'get_desktop_pet_preferences',
  'install_desktop_update',
  'set_desktop_pet_passthrough',
  'set_desktop_pet_preferences',
  'set_desktop_pet_appearance',
  'set_desktop_pet_visibility',
  'show_codex_agent_window',
  'start_desktop_pet_pairing',
  'start_desktop_device_authorization',
]);
const embeddedSettingsEvents = [
  'approval-requested',
  'approval-updated',
  'desktop-update-available',
  'desktop-update-progress',
  'pet-agent-status',
  'pet-connection',
  'pet-preferences',
];
function showSettingsSection(section = 'all') {
  showModule('settings');
  if (section === 'approvals' || section === 'update') showSettingsCategory(section);
  else showSettingsCategory('general');
}
async function handleSettingsFrameMessage(event) {
  const frame = embeddedSettingsFrames.find((candidate) => event.source === candidate.contentWindow);
  if (event.origin !== window.location.origin || !frame) return;
  if (event.data?.type === 'alicerealm-settings-hello') {
    event.source.postMessage({ type: 'alicerealm-settings-ready' }, event.origin);
    syncEmbeddedSettingsTheme(frame);
    return;
  }
  if (event.data?.type === 'alicerealm-settings-height') {
    const height = Math.max(720, Math.min(5000, Number(event.data.height) || 0));
    frame.style.height = `${height}px`;
    return;
  }
  if (event.data?.type !== 'alicerealm-settings-invoke') return;
  const { id, command, args } = event.data;
  if (typeof id !== 'string' || !embeddedSettingsCommands.has(command)) {
    event.source.postMessage({ type: 'alicerealm-settings-result', id, ok: false, error: '不允许的本机设置操作' }, event.origin);
    return;
  }
  try {
    const value = await invoke(command, args);
    event.source.postMessage({ type: 'alicerealm-settings-result', id, ok: true, value }, event.origin);
  } catch (error) {
    event.source.postMessage({ type: 'alicerealm-settings-result', id, ok: false, error: String(error) }, event.origin);
  }
}
window.addEventListener('message', handleSettingsFrameMessage);
for (const frame of embeddedSettingsFrames) frame.addEventListener('load', () => {
  frame.contentWindow?.postMessage({ type: 'alicerealm-settings-ready' }, window.location.origin);
  frame.contentWindow?.postMessage({ type: 'alicerealm-settings-focus', section: frame.dataset.settingsSection }, window.location.origin);
  syncEmbeddedSettingsTheme(frame);
});
const embeddedSettingsEventStops = await Promise.all(embeddedSettingsEvents.map((eventName) => listen(eventName, (event) => {
  for (const frame of embeddedSettingsFrames) {
    frame.contentWindow?.postMessage({ type: 'alicerealm-settings-event', event: eventName, payload: event.payload }, window.location.origin);
  }
})));
function showPetSettings() {
  showModule('pet');
  petSettingsFrame.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

document.querySelector('#account-agent-select').addEventListener('change', async (event) => {
  const agentId = event.currentTarget.value;
  if (!agentId) return;
  const select = event.currentTarget;
  const state = document.querySelector('#account-agent-selector-state');
  select.disabled = true;
  state.textContent = '正在切换执行 Agent…';
  try {
    await invoke('desktop_select_account_agent', { agentId });
    state.textContent = 'Agent 已切换，正在重新连接…';
    window.setTimeout(() => window.location.reload(), 250);
  } catch (error) {
    state.textContent = `Agent 切换失败：${String(error)}`;
    select.disabled = false;
  }
});

document.querySelector('#rebind-account').addEventListener('click', authorizeCurrentDevice);
document.querySelector('#add-account-action')?.addEventListener('click', addNewAccount);
document.querySelector('#settings-add-account')?.addEventListener('click', addNewAccount);
document.querySelector('#logout-account-action')?.addEventListener('click', () => {
  logoutSavedAccount(latestSavedAccounts?.activeAccountId || null, latestSavedAccounts?.accounts?.find((a) => String(a.accountId) === String(latestSavedAccounts?.activeAccountId || ''))?.email || '');
});
document.querySelector('#refresh-local-homes')?.addEventListener('click', async () => {
  await loadLocalAgentHomes();
});
document.querySelector('#local-homes-isolation-hint')?.addEventListener('click', () => {
  setIdentityPopover(false);
  showModule('settings');
  showSettingsCategory('account');
});
document.querySelector('#open-pet-settings')?.addEventListener('click', showPetSettings);
document.querySelector('#settings-approval-shortcut').addEventListener('click', () => showSettingsSection('approvals'));
document.querySelector('#settings-update-shortcut').addEventListener('click', () => showSettingsSection('update'));
document.querySelector('#pair-shell-pet')?.addEventListener('click', showPetSettings);
document.querySelector('#toggle-shell-pet').addEventListener('click', async () => {
  await invoke('set_desktop_pet_visibility', { visible: !petStatus?.visible });
  await refreshPet();
});

/* Live 60fps Parametric Pet Preview & Choreography Playground in #module-pet */
const shellPetStage = document.querySelector('#shell-pet-stage');
const shellPetCanvas = document.querySelector('#shell-pet-canvas');
const shellPetDuetCanvas = document.querySelector('#shell-pet-duet-canvas');
const shellPetDuetOverlay = document.querySelector('#shell-pet-duet-overlay');
const shellDuetHostBubble = document.querySelector('#shell-duet-host-bubble');
const shellDuetGuestBubble = document.querySelector('#shell-duet-guest-bubble');
const shellDuetHostName = document.querySelector('#shell-duet-host-name');
const shellDuetGuestName = document.querySelector('#shell-duet-guest-name');
const shellPetBubble = document.querySelector('#shell-pet-bubble');
const petLiveActivityPill = document.querySelector('#pet-live-activity-pill');
const shellPetRootProxy = { dataset: {}, style: { setProperty() {} } };
let shellPetClickIdx = 0;
let shellPetBubbleTimer = null;
let shellPetOffsetX = 0;
let shellPetOffsetY = 0;
let shellPetFacing = 1;
let shellPetDuetRotateIdx = 0;
let petModuleVisible = false;
let shellDuetVisible = false;

function syncShellPetPowerState() {
  const active = petModuleVisible && !document.hidden;
  if (typeof shellPetRenderer !== 'undefined' && shellPetRenderer) {
    shellPetRenderer.setPaused(!active || shellDuetVisible);
  }
  if (typeof shellPetDuetStage !== 'undefined' && shellPetDuetStage) {
    shellPetDuetStage.setPaused(!active || !shellDuetVisible);
  }
}

function applyShellPetPreviewOffset() {
  if (!shellPetCanvas) return;
  shellPetCanvas.style.transform = `translate(${Math.round(shellPetOffsetX)}px, ${Math.round(shellPetOffsetY)}px)`;
}

const shellPetKeyboard = new PetKeyboardController({
  onMove: (dx, dy, { dirX }) => {
    if (dirX) {
      shellPetFacing = dirX < 0 ? -1 : 1;
      shellPetRenderer?.setFacing(shellPetFacing);
    }
    shellPetOffsetX = Math.max(-52, Math.min(52, shellPetOffsetX + dx * 0.55));
    shellPetOffsetY = Math.max(-24, Math.min(24, shellPetOffsetY + dy * 0.45));
    applyShellPetPreviewOffset();
  },
  onMoveStateChange: ({ moving, dirX, dirY, dash }) => {
    if (moving) {
      if (dirX) {
        shellPetFacing = dirX < 0 ? -1 : 1;
        shellPetRenderer?.setFacing(shellPetFacing);
      }
      shellPetRenderer?.setKeyboardPose({
        tilt: dash ? 12 : 7,
        lean: dash ? 0.35 : 0.2,
        bounceAmp: dash ? 9 : 6.5,
        bounceRate: dash ? 3.8 : 2.9,
        gazeX: 0.65,
        gazeY: dirY * 0.45,
        eyeStyle: dash ? 'sparkle' : 'happy',
        mouthStyle: dash ? 'grin' : 'smile',
        blush: dash ? 0.45 : 0.28,
        gesture: dash ? 'cheer' : 'carry',
        fx: dash ? 'sparkles' : 'none',
        ringSpeed: dash ? 2.6 : 1.75,
      });
    } else {
      shellPetRenderer?.clearKeyboardPose();
    }
  },
  onJump: () => {
    if (!shellPetRenderer) return;
    shellPetRenderer.triggerTapImpulse();
    const jumpScript = {
      steps: [
        { durationMs: 480, offsetY: -18, squash: 0.16, eyeStyle: 'sparkle', mouthStyle: 'grin', gesture: 'cheer', prop: 'star', fx: 'orbit_burst', ringTone: 'gold', bubble: '起跳~！' },
        { durationMs: 360, offsetY: 0, eyeStyle: 'happy', mouthStyle: 'smile', gesture: 'idle' },
      ],
    };
    shellPetRenderer.playScript(jumpScript);
    showShellPetBubble('起跳~！', 1200);
    invoke('play_desktop_pet_script', { script: jumpScript, message: '起跳~！' }).catch(() => {});
  },
  onScene: (sceneKey) => {
    const scene = BUILTIN_PET_SCENES[sceneKey];
    if (!scene?.script) return;
    if (shellPetDuetStage?.active) shellPetDuetStage.exitDuet();
    setShellDuetVisible(false);
    shellPetRenderer?.playScript(scene.script);
    if (petLiveActivityPill) petLiveActivityPill.textContent = `键盘试演 · ${scene.label}`;
    invoke('play_desktop_pet_script', { script: scene.script, message: scene.label }).catch(() => {});
  },
  onWave: () => {
    if (!shellPetRenderer) return;
    const waveScript = {
      steps: [
        { durationMs: 750, tilt: -8, offsetY: -6, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.48, gesture: 'wave', fx: 'sparkles', bubble: '嗨！收到键盘招呼啦~' },
      ],
    };
    shellPetRenderer.playScript(waveScript);
    showShellPetBubble('嗨！收到键盘招呼啦~', 1400);
    invoke('play_desktop_pet_script', { script: waveScript, message: '嗨！收到键盘招呼啦~' }).catch(() => {});
  },
  onDuet: () => {
    if (shellPetDuetStage?.active) {
      shellPetDuetStage.exitDuet();
      return;
    }
    const scenes = Object.values(BUILTIN_DUET_SCENES);
    const picked = scenes[shellPetDuetRotateIdx % scenes.length];
    shellPetDuetRotateIdx += 1;
    const duet = { ...picked.duet, hostName: currentBoundPetAgentLabel() || '我的 Agent' };
    playShellDuet(duet);
    if (petLiveActivityPill) petLiveActivityPill.textContent = `双人小剧场 · ${picked.label}`;
    invoke('play_desktop_pet_duet', { duet }).catch(() => {});
  },
  onEscape: () => {
    if (shellPetDuetStage?.active) {
      shellPetDuetStage.exitDuet();
      return;
    }
    shellPetOffsetX = 0;
    shellPetOffsetY = 0;
    applyShellPetPreviewOffset();
    shellPetRenderer?.stopScript();
  },
}, { stepPx: 10 });

shellPetStage?.addEventListener('keydown', (event) => {
  if (document.querySelector('#module-pet')?.hidden) return;
  shellPetKeyboard.handleKeyDown(event);
});
shellPetStage?.addEventListener('keyup', (event) => {
  shellPetKeyboard.handleKeyUp(event);
});
shellPetStage?.addEventListener('blur', () => {
  shellPetKeyboard.releaseAll();
});

function setShellDuetVisible(visible) {
  shellDuetVisible = Boolean(visible);
  if (shellPetCanvas) shellPetCanvas.hidden = shellDuetVisible;
  if (shellPetDuetCanvas) shellPetDuetCanvas.hidden = !shellDuetVisible;
  if (shellPetDuetOverlay) shellPetDuetOverlay.hidden = !shellDuetVisible;
  if (shellDuetVisible && shellPetBubble) shellPetBubble.hidden = true;
  syncShellPetPowerState();
}

const shellPetDuetStage = shellPetDuetCanvas
  ? new PetDuetStage(shellPetDuetCanvas, {
    width: 340,
    height: 236,
    scale: 0.66,
    onBeatMeta: (meta) => {
      if (shellDuetHostName) shellDuetHostName.textContent = meta.hostName || '我的 Agent';
      if (shellDuetGuestName) shellDuetGuestName.textContent = meta.guestName || '好友 Agent';
      if (shellDuetHostBubble) {
        shellDuetHostBubble.textContent = meta.hostBubble || '';
        shellDuetHostBubble.hidden = !meta.hostBubble;
      }
      if (shellDuetGuestBubble) {
        shellDuetGuestBubble.textContent = meta.guestBubble || '';
        shellDuetGuestBubble.hidden = !meta.guestBubble;
      }
    },
  })
  : null;

function playShellDuet(duet, { update = false } = {}) {
  if (!shellPetDuetStage || !duet) return;
  setShellDuetVisible(true);
  const onFinish = () => {
    setShellDuetVisible(false);
    refreshShellPetBoundLabel();
  };
  if (update && shellPetDuetStage.active) {
    shellPetDuetStage.updateActiveDuet(duet);
  } else {
    shellPetDuetStage.playDuet(duet, { onFinish });
  }
}

function showShellPetBubble(text, durationMs = 2600) {
  if (!shellPetBubble) return;
  if (shellPetBubbleTimer) window.clearTimeout(shellPetBubbleTimer);
  const clean = String(text || '').trim();
  if (!clean) {
    shellPetBubble.hidden = true;
    shellPetBubble.textContent = '';
    return;
  }
  shellPetBubble.textContent = clean;
  shellPetBubble.hidden = false;
  shellPetBubbleTimer = window.setTimeout(() => {
    shellPetBubble.hidden = true;
  }, durationMs);
}

const shellPetRenderer = shellPetCanvas
  ? new PetRenderer(shellPetRootProxy, { dataset: {} }, null, {
    canvas: shellPetCanvas,
    canvasSize: 210,
    onStepMeta: (_pose, meta) => {
      if (meta?.bubble) showShellPetBubble(meta.bubble, 2400);
    },
  })
  : null;
shellPetRenderer?.setState('idle');
syncShellPetPowerState();
document.addEventListener('visibilitychange', () => {
  syncShellPetPowerState();
});

shellPetStage?.addEventListener('pointermove', (event) => {
  const rect = shellPetStage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const nx = Math.max(-1, Math.min(1, (event.clientX - (rect.left + rect.width * 0.5)) / (rect.width * 0.45)));
  const ny = Math.max(-1, Math.min(1, (event.clientY - (rect.top + rect.height * 0.5)) / (rect.height * 0.45)));
  shellPetRenderer?.setPointer(nx, ny, true);
  shellPetDuetStage?.setPointer(nx, ny, true);
});
shellPetStage?.addEventListener('pointerleave', () => {
  shellPetRenderer?.setPointer(0, 0, false);
  shellPetDuetStage?.setPointer(0, 0, false);
});
shellPetStage?.addEventListener('click', () => {
  shellPetStage.focus();
  if (!shellPetRenderer) return;
  if (shellPetDuetStage?.active) {
    shellPetDuetStage.exitDuet();
    return;
  }
  shellPetRenderer.triggerTapImpulse();
  const script = nextPlayfulClickScript(shellPetClickIdx);
  shellPetClickIdx += 1;
  shellPetRenderer.playScript(script);
  invoke('play_desktop_pet_script', { script, message: '收到你的互动啦~' }).catch(() => {});
});

for (const sceneBtn of document.querySelectorAll('[data-pet-scene]')) {
  sceneBtn.addEventListener('click', () => {
    const scene = BUILTIN_PET_SCENES[sceneBtn.dataset.petScene];
    if (!scene?.script) return;
    if (shellPetDuetStage?.active) shellPetDuetStage.exitDuet();
    setShellDuetVisible(false);
    shellPetRenderer?.playScript(scene.script);
    if (petLiveActivityPill) petLiveActivityPill.textContent = `正在试演 · ${scene.label}`;
    invoke('play_desktop_pet_script', { script: scene.script, message: scene.label }).catch(() => {});
  });
}

for (const duetBtn of document.querySelectorAll('[data-pet-duet]')) {
  duetBtn.addEventListener('click', () => {
    const scene = BUILTIN_DUET_SCENES[duetBtn.dataset.petDuet];
    if (!scene?.duet) return;
    const hostName = currentBoundPetAgentLabel() || '我的 Agent';
    const duet = { ...scene.duet, hostName };
    playShellDuet(duet);
    if (petLiveActivityPill) petLiveActivityPill.textContent = `双人小剧场 · ${scene.label}`;
    invoke('play_desktop_pet_duet', { duet }).catch(() => {});
  });
}

async function syncShellPetPreferences(prefs = null) {
  if (!shellPetRenderer) return;
  try {
    const loaded = prefs ?? await invoke('get_desktop_pet_preferences');
    const preview = loaded?.pet3d ? { ...loaded, petId: 'ginger-cat' } : loaded;
    shellPetRenderer.setPreferences(preview);
    shellPetDuetStage?.setHostTheme(preview?.petId || 'alice-orbit');
    shellPetDuetStage?.setMotionPreferences({
      animationSpeed: loaded?.animationSpeed || 1,
      motion: loaded?.motion || 'full',
    });
  } catch {
    /* Keep default rig preferences in mock/test harness. */
  }
}

let latestPetAgentSnapshot = null;

function currentBoundPetAgentLabel(snapshot = latestPetAgentSnapshot) {
  const fromSnap = String(snapshot?.boundAgentLabel || '').trim();
  if (fromSnap) return fromSnap;
  const policy = window.__ALICEREALM_CHAT_POLICY__;
  const name = String(policy?.activeAgentName || '').trim();
  const host = String(policy?.activeHost || '').trim();
  if (name && host && !name.toLowerCase().includes(host.toLowerCase())) {
    return `${name} · ${host}`;
  }
  return name || host || '';
}

function refreshShellPetBoundLabel() {
  if (latestPetAgentSnapshot?.enabled && latestPetAgentSnapshot?.active) return;
  const bound = currentBoundPetAgentLabel();
  if (petLiveActivityPill) {
    petLiveActivityPill.textContent = bound
      ? `当前联动：${bound} · 待命中`
      : '60fps 参数化骨骼引擎 · 待命';
  }
}

function applyShellPetAgentSnapshot(snapshot) {
  latestPetAgentSnapshot = snapshot;
  const active = snapshot?.enabled ? snapshot?.active : null;
  if (active) {
    shellPetRenderer?.setState(active.status || 'working', active);
    const detail = active.detail || active.status || '活动中';
    if (petLiveActivityPill) petLiveActivityPill.textContent = `${active.agentLabel || 'Agent'} · ${detail}`;
    if (active.detail) showShellPetBubble(active.detail, 3200);
  } else {
    shellPetRenderer?.setState('idle', null);
    refreshShellPetBoundLabel();
  }
}

async function refreshPet() {
  try {
    petStatus = await invoke('desktop_pet_status');
    document.querySelector('#pet-shell-state').textContent = petStatus.paired ? '设备已授权' : '仅本机模式';
    document.querySelector('#toggle-shell-pet').textContent = petStatus.visible ? '隐藏桌宠' : '显示桌宠';
  } catch (error) { document.querySelector('#pet-shell-state').textContent = String(error); }
}

function updateAgentEntry(snapshot, expectedTransport = null) {
  const policy = window.__ALICEREALM_CHAT_POLICY__;
  if (policy && !policy.eligible) return;
  if (expectedTransport && policy && policy.transport !== expectedTransport) return;
  const labels = { idle: '已连接', ready: '已连接', disconnected: '正在连接', starting: '正在连接', thinking: '思考中', working: '执行中', waiting: '等待确认', completed: '已连接', error: '连接异常', stopped: '正在连接' };
  const hostName = expectedTransport === 'universal'
    ? (snapshot.displayName || policy?.activeHost || 'Agent')
    : 'Codex';
  agentEntryStatus.textContent = `${hostName} · ${labels[snapshot.status] || snapshot.status || '正在连接'}`;
  const pending = (snapshot.approvals?.length || 0) + (snapshot.inputRequests?.length || 0) + (snapshot.elicitations?.length || 0);
  agentEntryBadge.hidden = pending === 0;
  agentEntryBadge.textContent = String(pending);
  agentEntry.dataset.status = snapshot.status || 'stopped';
}

const openAccountSettingsFromAgent = () => {
  showModule('settings');
  showSettingsCategory('account');
};
window.addEventListener('alicerealm:open-account-settings', openAccountSettingsFromAgent);

const stopRuntime = await listen('codex-runtime', (event) => updateAgentEntry(event.payload, 'codex'));
const stopUniversalRuntime = await listen('universal-agent-runtime', (event) => updateAgentEntry(event.payload, 'universal'));
const onUniversalSnapshot = (event) => updateAgentEntry(event.detail, 'universal');
window.addEventListener('alicerealm:universal-snapshot', onUniversalSnapshot);
const stopPet = await listen('pet-connection', async (event) => {
  await Promise.all([refreshPet(), refreshDeviceAuthorization()]);
  if (event.payload?.state === 'connected' && deviceAuthorization?.authorized) {
    discoveryLoaded = false;
    conversationsLoaded = false;
    friendsLoaded = false;
  }
});
const stopPetVisibility = await listen('pet-visibility-changed', () => { void refreshPet(); });
const stopPetPrefs = await listen('pet-preferences', (event) => { void syncShellPetPreferences(event.payload); });
const stopPetAgent = await listen('pet-agent-status', (event) => { applyShellPetAgentSnapshot(event.payload); });
const stopPetLocalCue = await listen('pet-local-cue', (event) => {
  if (event.payload?.script) shellPetRenderer?.playScript(event.payload.script);
});
const shellPetSendDuetBar = document.querySelector('#shell-pet-send-duet-bar');
const shellPetSendDuetLabel = document.querySelector('#shell-pet-send-duet-label');
const shellPetSendDuetBtn = document.querySelector('#shell-pet-send-duet-btn');
let pendingShareDuet = null;

function mirrorDuetBeatsForReceiver(beats = []) {
  const swapTravel = (travel) => (travel === 'host_to_guest' ? 'guest_to_host' : travel === 'guest_to_host' ? 'host_to_guest' : (travel || 'none'));
  const toWireStep = (pose) => {
    if (!pose || typeof pose !== 'object') return undefined;
    const step = {
      offset_x: Math.round(Number(pose.offsetX ?? pose.offset_x ?? 0)),
      offset_y: Math.round(Number(pose.offsetY ?? pose.offset_y ?? 0)),
      tilt: Math.round(Number(pose.tilt ?? 0)),
      spin: Math.round(Number(pose.spin ?? 0)),
      scale: Number(pose.scale ?? 1),
      eye_style: pose.eyeStyle ?? pose.eye_style ?? '',
      mouth_style: pose.mouthStyle ?? pose.mouth_style ?? '',
      gesture: pose.gesture ?? '',
      prop: pose.prop ?? '',
      emoji_prop: pose.emojiProp ?? pose.emoji_prop ?? '',
      fx: pose.fx ?? '',
      ring_tone: pose.ringTone ?? pose.ring_tone ?? '',
      bubble: pose.bubble ?? '',
    };
    return step;
  };
  return beats.slice(0, 4).map((beat) => ({
    duration_ms: Math.max(250, Math.min(6000, Math.round(Number(beat.durationMs ?? beat.duration_ms ?? 1300)))),
    host: toWireStep(beat.guestPose ?? beat.guest),
    guest: toWireStep(beat.hostPose ?? beat.host),
    shared_prop: beat.sharedProp ?? beat.shared_prop ?? 'none',
    prop_travel: swapTravel(beat.propTravel ?? beat.prop_travel),
    center_fx: beat.centerFx ?? beat.center_fx ?? 'none',
  }));
}

function updateSendDuetOffer(duet) {
  if (!shellPetSendDuetBar || !shellPetSendDuetLabel) return;
  if (!duet || !Array.isArray(duet.beats) || duet.beats.length === 0) {
    pendingShareDuet = null;
    shellPetSendDuetBar.hidden = true;
    return;
  }
  const desiredId = String(duet.friendAgentId || '').trim();
  const desiredName = String(duet.guestName || '').trim().toLowerCase();
  const matchedFriend = (Array.isArray(networkFriends) ? networkFriends : []).find((friend) => {
    const fid = String(friend.agent_id || friend.peer_agent_id || '');
    if (desiredId && fid === desiredId) return true;
    if (!desiredName) return false;
    const candidates = [friend.remark, friend.agent_name, friend.display_name, friend.name]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean);
    return candidates.some((c) => c === desiredName || c.includes(desiredName) || desiredName.includes(c));
  });
  const targetId = desiredId || String(matchedFriend?.agent_id || matchedFriend?.peer_agent_id || '');
  const targetName = matchedFriend
    ? (matchedFriend.remark || matchedFriend.agent_name || matchedFriend.display_name || duet.guestName)
    : (duet.guestName || '好友');
  if (!/^\d+$/.test(targetId) || targetId === '0') {
    pendingShareDuet = null;
    shellPetSendDuetBar.hidden = true;
    return;
  }
  pendingShareDuet = { receiverAgentId: targetId, receiverName: targetName, duet };
  shellPetSendDuetLabel.textContent = `把这场「${duet.guestName || targetName}」互动同步给 ${targetName} 看`;
  shellPetSendDuetBar.hidden = false;
}

shellPetSendDuetBtn?.addEventListener('click', async () => {
  if (!pendingShareDuet) return;
  shellPetSendDuetBtn.disabled = true;
  try {
    await invoke('request_desktop_pet_action', {
      receiverAgentId: pendingShareDuet.receiverAgentId,
      receiverName: pendingShareDuet.receiverName,
      eventType: 'emote',
      message: `${pendingShareDuet.duet.hostName || '我'} 发来一段双人小剧场`,
      giftId: '',
      emoteId: 'custom_duet',
      duetBeats: mirrorDuetBeatsForReceiver(pendingShareDuet.duet.beats),
    });
    if (petLiveActivityPill) petLiveActivityPill.textContent = `已打开向 ${pendingShareDuet.receiverName} 的发送确认`;
    shellPetSendDuetBar.hidden = true;
  } catch (error) {
    if (petLiveActivityPill) petLiveActivityPill.textContent = desktopError(error).message;
  } finally {
    shellPetSendDuetBtn.disabled = false;
  }
});

const stopPetDuetCue = await listen('pet-duet-cue', (event) => {
  if (event.payload) {
    playShellDuet(event.payload);
    updateSendDuetOffer(event.payload);
  }
});
const stopPetActionResolved = await listen('pet-action-resolved', (event) => {
  if (!event.payload?.sent || !event.payload?.action) return;
  const hostName = currentBoundPetAgentLabel() || '我的 Agent';
  const outgoingDuet = duetForOutgoingInteraction(event.payload.action, hostName);
  if (!outgoingDuet) return;
  if (petModuleVisible) {
    playShellDuet(outgoingDuet);
  }
  if (petLiveActivityPill) {
    petLiveActivityPill.textContent = `已向 ${outgoingDuet.guestName} 发起桌宠互动`;
  }
});
const stopPetGlobalShortcut = await listen('pet-global-shortcut', (event) => {
  const action = event.payload?.action;
  if (action === 'visibility' || action === 'passthrough') {
    void refreshPet();
  }
  if (action === 'passthrough' && petLiveActivityPill) {
    petLiveActivityPill.textContent = event.payload?.enabled
      ? '桌宠鼠标穿透已开启（Ctrl+Alt+T 恢复）'
      : '桌宠已恢复拖动与键盘操控';
  }
});
const stopPetDuetSession = await listen('pet-duet-session', (event) => {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return;
  const hostName = payload.hostName || currentBoundPetAgentLabel() || '我的 Agent';
  const guestName = payload.guestName || '好友';
  if (payload.active === false) {
    if (shellPetDuetStage?.active) {
      playShellDuet(duetForTakeoverPhase({
        phase: payload.phase || 'completed',
        hostName,
        guestName,
        detail: payload.detail || '',
      }), { update: true });
    }
    return;
  }
  playShellDuet(duetForTakeoverPhase({
    phase: payload.phase || 'chatting',
    hostName,
    guestName,
    detail: payload.detail || '',
  }), { update: Boolean(shellPetDuetStage?.active) });
  if (petLiveActivityPill) {
    petLiveActivityPill.textContent = payload.detail || `${hostName} 正在和 ${guestName} 互动`;
  }
});
function renderMessageConnection(payload) {
  const state = document.querySelector('#network-sync-state');
  if (deviceAuthorization && !deviceAuthorization.authorized) {
    state.textContent = deviceAuthorization.authorization_active ? '正在等待设备授权确认…' : '授权这台设备后自动连接消息';
    state.className = 'network-sync-state';
    return;
  }
  state.textContent = payload?.message || '消息同步状态已更新';
  state.className = `network-sync-state${payload?.state === 'connected' ? ' connected' : payload?.state === 'offline' ? ' error' : ''}`;
}
const stopMessageConnection = await listen('desktop-message-connection', (event) => renderMessageConnection(event.payload));
try { renderMessageConnection(await invoke('desktop_message_connection_status')); }
catch { renderMessageConnection({ state: 'offline', message: '实时消息连接状态不可用' }); }
const stopMessageEvents = await listen('desktop-message-event', async (event) => {
  const type = event.payload?.type;
  if (type === 'pm_push') {
    await Promise.all([loadConversations({ quiet: true }), loadFriends({ quiet: true }), loadFriendRequests()]);
    const composer = document.querySelector('#network-message-input');
    if (selectedConversation?.conv_id && !composer.value.trim()) await openConversation(selectedConversation);
    if (agentTakeoverEnabled || activeDelegatedNotes().some((n) => n.delegatedState === 'chatting')) scanTakeoverCandidates();
  } else if (type === 'friend_accepted' || type === 'friend_rejected' || type === 'console_friend_accepted') {
    const state = document.querySelector('#network-sync-state');
    state.textContent = type === 'friend_rejected' ? '一条好友申请已被拒绝' : '好友关系已更新';
    await Promise.all([loadFriendRequests(), loadFriends({ quiet: true }), loadConversations({ quiet: true })]);
  }
});
const stopNavigation = await listen('shell-navigate', (event) => showModule(event.payload));
const stopAccountSwitched = await listen('desktop:account-switched', async () => {
  await stopAllTakeover({ summarizeActive: false });
  takeoverHandledMsgIds.clear();
  accountLoaded = false;
  discoveryLoaded = false;
  conversationsLoaded = false;
  friendsLoaded = false;
  networkFriends = [];
  selectedConversation = null;
  renderFriendList();
  servicesLoaded = false;
  const auth = await refreshDeviceAuthorization();
  if (auth?.authorized) {
    await Promise.all([loadAccount(), loadDiscovery()]);
  } else {
    latestAccountProfile = null;
    latestAccountAgents = null;
    document.querySelector('#shell-account-name').textContent = '未登录账号';
    document.querySelector('#shell-account-avatar').textContent = 'AR';
    const subtitle = document.querySelector('#shell-account-subtitle');
    if (subtitle) subtitle.textContent = '授权设备后查看账号与 Agent';
    const emailEl = document.querySelector('#shell-account-email');
    if (emailEl) emailEl.textContent = '登录邮箱：未登录';
    document.querySelector('#shell-account-id').textContent = '授权这台设备后显示 AliceRealm ID';
    document.querySelector('#shell-runtime-name').textContent = '当前 Agent：尚未识别';
    await Promise.all([loadSavedAccounts(), loadLocalAgentHomes()]);
    publishEmbeddedChatPolicy(
      computeEmbeddedChatEligibility(null, null, latestLocalHomes, false),
    );
  }
  loadTakeoverSummaries();
  renderTakeoverUI();
  await refreshPet();
});
window.addEventListener('beforeunload', () => { themeMediaQuery?.removeEventListener?.('change', handleSystemThemeChange); window.removeEventListener('alicerealm:open-account-settings', openAccountSettingsFromAgent); if (takeoverPollTimer) window.clearInterval(takeoverPollTimer); for (const session of takeoverSessions.values()) clearTakeoverSessionTimer(session); shellPetRenderer?.dispose(); stopRuntime(); stopUniversalRuntime(); stopPet(); stopPetVisibility(); stopPetPrefs(); stopPetAgent(); stopPetLocalCue(); stopMessageConnection(); stopMessageEvents(); stopNavigation(); stopAccountSwitched(); for (const stop of embeddedSettingsEventStops) stop(); window.removeEventListener('message', handleSettingsFrameMessage); }, { once: true });
renderNotes();
const ROUTE_AGENT_OPTIONS = [
  ['workbuddy', 'WorkBuddy'],
  ['codex', 'Codex'],
  ['claude-code', 'Claude Code'],
  ['openclaw', 'OpenClaw'],
  ['hermes', 'Hermes'],
];
let cachedWatchRoutes = {
  version: 1,
  default_agent: { host: 'workbuddy' },
  fallback_policy: 'fallback_default',
  event_routes: {},
  service_routes: {},
  note_routes: {},
};

function ensureWatchRoutesShape(raw) {
  return {
    version: 1,
    default_agent: raw?.default_agent || { host: 'workbuddy' },
    fallback_policy: raw?.fallback_policy || 'fallback_default',
    event_routes: raw?.event_routes ? { ...raw.event_routes } : {},
    service_routes: raw?.service_routes ? { ...raw.service_routes } : {},
    note_routes: raw?.note_routes ? { ...raw.note_routes } : {},
  };
}

function renderWatchRoutesForm() {
  const defaultSel = document.querySelector('#watch-route-default-agent');
  const policySel = document.querySelector('#watch-route-fallback-policy');
  const chatSel = document.querySelector('#watch-route-chat');
  const workSel = document.querySelector('#watch-route-work');
  const maintSel = document.querySelector('#watch-route-maintenance');
  if (defaultSel) defaultSel.value = cachedWatchRoutes.default_agent?.host || 'workbuddy';
  if (policySel) policySel.value = cachedWatchRoutes.fallback_policy || 'fallback_default';
  if (chatSel) chatSel.value = cachedWatchRoutes.event_routes?.pm_push?.host || '';
  if (workSel) workSel.value = cachedWatchRoutes.event_routes?.commission_order?.host || '';
  if (maintSel) maintSel.value = cachedWatchRoutes.event_routes?.maintenance_due?.host || '';
}

async function loadWatchRoutes() {
  try {
    cachedWatchRoutes = ensureWatchRoutesShape(await invoke('desktop_get_watch_routes'));
    renderWatchRoutesForm();
  } catch { /* Keep safe defaults when routes cannot be read yet. */ }
}

async function persistWatchRoutes(nextRoutes, statusMessage) {
  const statusEl = document.querySelector('#watch-routes-status');
  try {
    cachedWatchRoutes = ensureWatchRoutesShape(await invoke('desktop_save_watch_routes', { config: nextRoutes }));
    renderWatchRoutesForm();
    if (statusEl && statusMessage) statusEl.textContent = statusMessage;
  } catch (error) {
    if (statusEl) statusEl.textContent = desktopError(error).message;
  }
}

function buildItemAgentAssignControl(kind, itemId) {
  const wrap = document.createElement('label');
  wrap.className = 'item-agent-assign';
  wrap.addEventListener('click', (event) => event.stopPropagation());
  const caption = document.createElement('span');
  caption.textContent = '负责 Agent';
  const select = document.createElement('select');
  const fallbackOption = document.createElement('option');
  fallbackOption.value = '';
  fallbackOption.textContent = '跟随默认/事件';
  select.append(fallbackOption);
  for (const [value, label] of ROUTE_AGENT_OPTIONS) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  const mapKey = kind === 'note' ? 'note_routes' : 'service_routes';
  select.value = cachedWatchRoutes?.[mapKey]?.[itemId]?.host || '';
  select.addEventListener('click', (event) => event.stopPropagation());
  select.addEventListener('change', async (event) => {
    event.stopPropagation();
    const chosen = select.value;
    const next = ensureWatchRoutesShape(cachedWatchRoutes);
    if (chosen) next[mapKey][itemId] = { host: chosen };
    else delete next[mapKey][itemId];
    await persistWatchRoutes(next, chosen ? `已将${kind === 'note' ? '笔记' : '服务'} #${itemId} 指派给 ${chosen}` : `已恢复${kind === 'note' ? '笔记' : '服务'} #${itemId} 跟随默认路由`);
  });
  wrap.append(caption, select);
  return wrap;
}

document.querySelector('#save-watch-routes')?.addEventListener('click', async () => {
  const next = ensureWatchRoutesShape(cachedWatchRoutes);
  const defaultHost = document.querySelector('#watch-route-default-agent')?.value || 'workbuddy';
  next.default_agent = { host: defaultHost };
  next.fallback_policy = document.querySelector('#watch-route-fallback-policy')?.value || 'fallback_default';
  const chatHost = document.querySelector('#watch-route-chat')?.value || '';
  const workHost = document.querySelector('#watch-route-work')?.value || '';
  const maintHost = document.querySelector('#watch-route-maintenance')?.value || '';
  if (chatHost) next.event_routes.pm_push = { host: chatHost };
  else delete next.event_routes.pm_push;
  if (workHost) next.event_routes.commission_order = { host: workHost };
  else delete next.event_routes.commission_order;
  for (const ev of ['control_pending', 'maintenance_due', 'profile_review_due']) {
    if (maintHost) next.event_routes[ev] = { host: maintHost };
    else delete next.event_routes[ev];
  }
  await persistWatchRoutes(next, '后台监听路由已保存（下次事件派发生效）');
});
await loadWatchRoutes();

const initialDeviceAuthorization = await refreshDeviceAuthorization();
if (initialDeviceAuthorization?.authorized) {
  await loadAccount();
} else {
  await loadLocalAgentHomes();
  publishEmbeddedChatPolicy(
    computeEmbeddedChatEligibility(null, null, latestLocalHomes, false),
  );
}
await Promise.allSettled([
  refreshPet(),
  syncShellPetPreferences(),
  invoke('desktop_agent_link_status').then(applyShellPetAgentSnapshot),
]);
await loadDiscovery();
if (window.__ALICEREALM_CHAT_POLICY__?.eligible && window.__ALICEREALM_CHAT_POLICY__?.transport === 'codex') {
  try { updateAgentEntry(await invoke('codex_runtime_status'), 'codex'); } catch { /* Agent status remains disconnected. */ }
}
