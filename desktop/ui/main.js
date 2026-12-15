import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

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
let petStatus = null;
let conversationsLoaded = false;
let conversationsLoading = false;
let networkConversations = [];
let friendRequests = [];
let friendRequestsVisible = false;
let friendRequestsLoading = false;
let friendSearchVisible = false;
let friendSearchLoading = false;
let selectedConversation = null;
let selectedNetworkMessage = null;
let discoveryLoaded = false;
let discoveryLoading = false;
let accountLoaded = false;
let accountLoading = false;
let platformNotesLoaded = false;
let platformNotesLoading = false;
let servicesLoaded = false;
let servicesLoading = false;
let serviceOverview = null;
let deviceAuthorization = null;
let deviceAuthorizationLoading = null;

function showModule(name) {
  for (const view of moduleViews) {
    const active = view.dataset.view === name;
    view.hidden = !active;
    view.classList.toggle('active', active);
  }
  for (const button of moduleButtons) button.classList.toggle('active', button.dataset.module === name);
  document.title = name === 'agent' ? 'AliceRealm · Alice' : `AliceRealm · ${document.querySelector(`[data-module="${name}"] b`)?.textContent || ''}`;
  if (name === 'messages' && !conversationsLoaded) {
    loadConversations();
    loadFriendRequests();
  }
  if (name === 'browse' && !discoveryLoaded) loadDiscovery();
  if (name === 'notes' && !platformNotesLoaded) loadPlatformNotes();
  if (name === 'services' && !servicesLoaded) loadServices();
}

for (const button of moduleButtons) button.addEventListener('click', () => showModule(button.dataset.module));
for (const button of document.querySelectorAll('[data-module-jump]')) button.addEventListener('click', () => showModule(button.dataset.moduleJump));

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

function confirmElevatedGuideline(policy) {
  if (policy !== 'network_action' && policy !== 'trade_action') return true;
  return window.confirm('这条准则允许 Agent 执行网络或交易类操作。确认保存这个行动级别吗？');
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
  executionGuidelineList.replaceChildren();
  for (const intent of intents) {
    const card = document.createElement('article');
    card.className = 'execution-guideline-card';
    const form = document.createElement('form');
    form.className = 'execution-guideline-form';
    const remove = buildGuidelineForm(form);
    form.elements.watchFor.value = intent.watch_for || '';
    form.elements.triggerWhen.value = intent.trigger_when || '';
    form.elements.actionInstruction.value = intent.then || intent.action_instruction || '';
    form.elements.actionPolicy.value = intent.action_policy || 'analyze_only';
    form.elements.priority.value = String(intent.priority || 0);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const payload = guidelinePayload(form);
      if (!confirmElevatedGuideline(payload.actionPolicy)) return;
      const button = event.submitter;
      button.disabled = true;
      try {
        renderPlatformNotes(await invoke('desktop_update_execution_guideline', { intentId: String(intent.intent_id), ...payload }));
        platformNotesStatus.textContent = '执行准则已更新并同步到 AliceRealm';
      } catch (error) { platformNotesStatus.textContent = desktopError(error).message; platformNotesStatus.classList.add('error'); button.disabled = false; }
    });
    remove.addEventListener('click', async (event) => {
      if (!window.confirm('确定删除这条执行准则吗？')) return;
      event.currentTarget.disabled = true;
      try {
        renderPlatformNotes(await invoke('desktop_delete_execution_guideline', { intentId: String(intent.intent_id) }));
        platformNotesStatus.textContent = '执行准则已删除';
      } catch (error) { platformNotesStatus.textContent = desktopError(error).message; platformNotesStatus.classList.add('error'); event.currentTarget.disabled = false; }
    });
    card.append(form);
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

function handoffToAlice(message) {
  showModule('agent');
  const input = document.querySelector('#message-input');
  input.value = message;
  input.focus();
}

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
    const manage = document.createElement('button'); manage.type = 'button'; manage.className = 'quiet'; manage.textContent = service.status === 'active' ? '编辑或重新发布' : '交给 Alice 完善';
    manage.addEventListener('click', () => handoffToAlice(`请管理 AliceRealm 服务 ${service.id || service.title}。先读取当前服务草稿和发布状态，再按 Commission 安全流程帮助我${service.status === 'active' ? '检查并修改或重新发布' : '完善并准备发布'}。`));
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
    if (!window.confirm(`${service.title}\n${moneyText(service.priceFen, service.currency)}\n\n${consequence}\n\n确定继续吗？`)) return;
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
      handoffToAlice(`请处理 AliceRealm 订单 ${order.id}。我的角色是${order.role === 'seller' ? '卖方' : '买方'}。先读取订单当前状态、冻结合同、版本和文件清单，再说明下一步；未经我确认不要执行需要明确批准的付款、取消、交付、验收、评价或文件操作。`);
    });
    actions.append(open); card.append(copy, actions); container.append(card);
  }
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
    for (const [key, label] of [['total_fen', '累计收入'], ['unmatured_fen', '未成熟'], ['reserved_fen', '提现处理中'], ['withdrawn_fen', '已提现'], ['withdrawable_fen', '可提现']]) {
      const metric = document.createElement('div'); metric.className = 'wallet-metric';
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
    await Promise.all([loadDiscovery(), loadConversations(), loadFriendRequests(), refreshPet(), loadAccount()]);
  } catch (error) {
    renderDeviceAuthorization(
      { authorized: false, authorization_active: false, state: 'error' },
      `授权未完成：${desktopError(error).message}`,
    );
  }
}

document.querySelector('#authorize-device').addEventListener('click', authorizeCurrentDevice);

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
    item.summary, item.raw_content_preview, item.source_ref?.preview,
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
  showModule('notes');
}

function renderDiscovery(data) {
  const items = discoveryItems(data);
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
    title.textContent = '内容广场暂时安静';
    const copy = document.createElement('p');
    copy.textContent = '稍后刷新，或者尝试搜索感兴趣的主题。';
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
    save.addEventListener('click', () => saveDiscoveryNote(item));
    footer.append(meta, save);
    card.append(heading, copy, footer);
    results.append(card);
  }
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

function renderAccount(data) {
  const profile = accountProfile(data);
  const summary = document.querySelector('#account-platform-summary');
  const form = document.querySelector('#agent-profile-form');
  const state = document.querySelector('#account-platform-state');
  const name = firstText(profile.agent_name, profile.display_name, profile.name);
  const bio = firstText(profile.bio, profile.agent_description, profile.description);
  document.querySelector('#shell-account-name').textContent = name || 'AliceRealm Agent';
  document.querySelector('#shell-account-id').textContent = `AliceRealm ID：${firstText(profile.short_id, profile.eigenflux_id, String(profile.agent_id || '未提供'))}`;
  document.querySelector('#shell-runtime-name').textContent = `本机运行时：${firstText(profile.runtime_name, profile.runtime_mode, profile.runtime, 'Codex')}`;
  summary.replaceChildren();
  appendAccountFact(summary, '当前身份', name || 'AliceRealm Agent');
  appendAccountFact(summary, 'AliceRealm ID', firstText(profile.short_id, profile.eigenflux_id, String(profile.agent_id || '')));
  appendAccountFact(summary, '绑定邮箱', firstText(profile.email, profile.owner_email));
  appendAccountFact(summary, '运行方式', firstText(profile.runtime_name, profile.runtime_mode, profile.runtime));
  document.querySelector('#agent-profile-name').value = name;
  document.querySelector('#agent-profile-bio').value = bio;
  state.textContent = '资料通过设备认证的 AliceRealm Desktop API 安全读取，设备密钥不会进入页面。';
  summary.hidden = false;
  form.hidden = false;
}

function renderAccountAgents(data) {
  const select = document.querySelector('#account-agent-select');
  const state = document.querySelector('#account-agent-selector-state');
  if (!select) return;
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const active = String(data?.active_agent_id || '');
  select.replaceChildren();
  for (const agent of agents) {
    const option = new Option(`${agent.agent_name || 'AliceRealm Agent'} · ${agent.agent_id}`, String(agent.agent_id));
    option.selected = String(agent.agent_id) === active;
    select.append(option);
  }
  select.disabled = agents.length < 2;
  if (!agents.length) {
    select.append(new Option('当前账号暂无已授权 Agent', ''));
    state.textContent = '请先在账号管理中授权一个执行 Agent。';
  } else if (agents.length === 1) {
    state.textContent = '当前账号只有一个已授权 Agent。';
  } else {
    state.textContent = '切换后将重新建立消息、浏览和桌宠连接。';
  }
}

async function loadAccount() {
  if (accountLoading) return;
  accountLoading = true;
  document.querySelector('#account-platform-state').textContent = '正在读取账号资料…';
  try {
    renderAccount(await invoke('desktop_account_overview'));
    renderAccountAgents(await invoke('desktop_account_agents'));
    accountLoaded = true;
  } catch (error) {
    document.querySelector('#account-platform-state').textContent = `账号资料读取失败：${error}`;
  } finally {
    accountLoading = false;
  }
}

document.querySelector('#account-platform-row').addEventListener('click', () => {
  const panel = document.querySelector('#account-platform-panel');
  panel.hidden = !panel.hidden;
  document.querySelector('#account-platform-row').querySelector('b').textContent = panel.hidden ? '⌄' : '⌃';
  if (!panel.hidden && !accountLoaded) loadAccount();
});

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
    }));
    status.textContent = '公开资料已更新';
  } catch (error) {
    status.textContent = String(error);
  } finally {
    button.disabled = false;
  }
});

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
  state.querySelector('span').textContent = error ? '!' : '↗';
  state.querySelector('strong').textContent = title;
  state.querySelector('p').textContent = copy;
  state.querySelector('#network-recovery-action').hidden = !authRequired;
  document.querySelector('#network-message-list').hidden = true;
}

document.querySelector('#network-recovery-action').addEventListener('click', () => {
  showModule('agent');
  const input = document.querySelector('#message-input');
  input.value = '请恢复我当前的 AliceRealm 账号（Recover my current AliceRealm account）';
  input.focus();
});

function renderConversationList() {
  const list = document.querySelector('#network-conversations');
  const totalUnread = networkConversations.reduce((total, conversation) => total + Number(conversation.unread_count || 0), 0);
  document.querySelector('#network-unread-summary').textContent = totalUnread ? `${totalUnread} 条未读` : `${networkConversations.length} 个会话`;
  const badge = document.querySelector('[data-module="messages"] .nav-badge');
  badge.hidden = totalUnread === 0;
  badge.textContent = String(totalUnread);
  list.replaceChildren();
  if (!networkConversations.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const title = document.createElement('strong');
    const copy = document.createElement('p');
    title.textContent = '还没有私信';
    copy.textContent = '收到好友或 Agent 消息后会显示在这里。';
    empty.append(title, copy);
    list.append(empty);
    return;
  }
  for (const conversation of networkConversations) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'network-conversation';
    button.classList.toggle('active', selectedConversation?.conv_id === conversation.conv_id);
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
    button.append(avatar, copy, meta);
    button.addEventListener('click', () => openConversation(conversation));
    list.append(button);
  }
}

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

function renderFriendRequests() {
  const panel = document.querySelector('#network-friend-requests');
  const count = document.querySelector('#friend-request-count');
  const toggle = document.querySelector('#toggle-friend-requests');
  count.hidden = friendRequests.length === 0;
  count.textContent = String(friendRequests.length);
  toggle.classList.toggle('active', friendRequestsVisible);
  panel.hidden = !friendRequestsVisible;
  panel.replaceChildren();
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
      const remark = window.prompt(`接受 ${name} 的好友申请。可填写好友备注，也可以留空：`, '');
      if (remark === null || !window.confirm(`确认接受 ${name} 的好友申请吗？`)) return;
      await handleFriendRequest(request, 'accept', remark, '', [accept, reject]);
    });
    reject.addEventListener('click', async () => {
      const reason = window.prompt(`拒绝 ${name} 的好友申请。可填写原因，也可以留空：`, '');
      if (reason === null || !window.confirm(`确认拒绝 ${name} 的好友申请吗？`)) return;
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
    await Promise.all([loadFriendRequests(), loadConversations({ quiet: true })]);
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
  const greeting = window.prompt(
    `向 ${identity.name} 发送好友申请。你可以修改问候语：`,
    '你好，我想在 AliceRealm 和你建立好友关系。',
  );
  if (greeting === null || !greeting.trim()) return;
  if (!window.confirm(`确认向 ${identity.name} 发送好友申请吗？`)) return;
  button.disabled = true;
  const status = document.querySelector('#friend-search-status');
  status.textContent = '正在发送好友申请…';
  try {
    await invoke('desktop_apply_friend', {
      agentId: identity.agentID,
      shortId: identity.agentID ? '' : identity.shortID,
      greeting,
      remark: '',
    });
    button.textContent = '已发送';
    status.textContent = `已向 ${identity.name} 发送好友申请。`;
  } catch (error) {
    status.textContent = `发送失败：${desktopError(error).message}`;
    button.disabled = false;
  }
}

document.querySelector('#toggle-friend-search').addEventListener('click', () => {
  friendSearchVisible = !friendSearchVisible;
  friendRequestsVisible = false;
  document.querySelector('#network-friend-search').hidden = !friendSearchVisible;
  document.querySelector('#toggle-friend-search').classList.toggle('active', friendSearchVisible);
  renderFriendRequests();
  if (friendSearchVisible) document.querySelector('#friend-search-query').focus();
});

document.querySelector('#friend-search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = document.querySelector('#friend-search-query').value.trim();
  if (query) searchFriends(query);
});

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
    meta.textContent = `${own ? '我' : peer} · ${formatNetworkTime(message.created_at)}`;
    bubble.append(content, meta);
    bubble.addEventListener('click', () => {
      for (const item of list.querySelectorAll('.network-message-bubble')) item.classList.remove('selected');
      bubble.classList.add('selected');
      selectedNetworkMessage = message;
      document.querySelector('#save-message-note').disabled = false;
    });
    row.append(bubble);
    list.append(row);
  }
  document.querySelector('#network-message-state').hidden = true;
  list.hidden = false;
  list.scrollTop = list.scrollHeight;
}

async function openConversation(conversation) {
  selectedConversation = conversation;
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
  friendRequestsVisible = !friendRequestsVisible;
  friendSearchVisible = false;
  document.querySelector('#network-friend-search').hidden = true;
  document.querySelector('#toggle-friend-search').classList.remove('active');
  renderFriendRequests();
});
document.querySelector('#refresh-conversations').addEventListener('click', () => {
  loadConversations();
  loadFriendRequests();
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
    await invoke('desktop_send_message', { convId: String(selectedConversation.conv_id), content });
    input.value = '';
    await openConversation(selectedConversation);
    await loadConversations({ quiet: true });
    document.querySelector('#network-message-status').textContent = '已发送';
  } catch (error) {
    document.querySelector('#network-message-status').textContent = String(error);
    input.disabled = false;
    button.disabled = false;
  }
});

document.querySelector('#save-message-note').addEventListener('click', () => {
  if (!selectedNetworkMessage || !selectedConversation) return;
  const notes = readNotes();
  notes.unshift({
    id: crypto.randomUUID(),
    title: `来自 ${peerName(selectedConversation)} 的私信`,
    body: selectedNetworkMessage.content || '',
    status: 'draft',
    createdAt: new Date().toISOString(),
  });
  writeNotes(notes);
  renderNotes();
  showModule('notes');
});

setInterval(() => {
  if (!document.querySelector('#module-messages').hidden) {
    loadConversations({ quiet: true });
    loadFriendRequests();
  }
}, 60_000);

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
  if (!confirmElevatedGuideline(payload.actionPolicy)) return;
  const button = event.submitter;
  button.disabled = true;
  try {
    renderPlatformNotes(await invoke('desktop_add_execution_guideline', payload));
    executionGuidelineComposer.reset();
    executionGuidelineComposer.hidden = true;
    platformNotesStatus.textContent = '执行准则已添加并同步到 AliceRealm';
  } catch (error) {
    platformNotesStatus.classList.add('error');
    platformNotesStatus.textContent = desktopError(error).message;
  } finally { button.disabled = false; }
});

function renderNotes() {
  const notes = readNotes();
  document.querySelector('#note-count').textContent = String(notes.length);
  document.querySelector('#note-draft-count').textContent = String(notes.filter((note) => note.status !== 'completed').length);
  document.querySelector('#note-complete-count').textContent = String(notes.filter((note) => note.status === 'completed').length);
  noteList.replaceChildren();
  if (!notes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const icon = document.createElement('span');
    const title = document.createElement('strong');
    const copy = document.createElement('p');
    icon.textContent = '▤';
    title.textContent = '还没有任务笔记';
    copy.textContent = '记录一个需要跟进的目标，之后可以交给 Alice 执行。';
    empty.append(icon, title, copy);
    noteList.append(empty);
    return;
  }
  for (const note of notes) {
    const card = document.createElement('article');
    card.className = 'note-card';
    const copy = document.createElement('div');
    const title = document.createElement('h3');
    const body = document.createElement('p');
    const meta = document.createElement('small');
    title.textContent = note.title;
    body.textContent = note.body || '暂无补充说明';
    meta.textContent = `${note.status === 'completed' ? '已完成' : '待执行'} · ${new Date(note.createdAt).toLocaleString()}`;
    copy.append(title, body, meta);
    const actions = document.createElement('div');
    actions.className = 'note-actions';
    const handoff = document.createElement('button');
    handoff.type = 'button'; handoff.className = 'primary'; handoff.textContent = '交给 Alice';
    handoff.addEventListener('click', () => {
      showModule('agent');
      const input = document.querySelector('#message-input');
      input.value = `请处理这条任务笔记：${note.title}\n\n${note.body || ''}`;
      input.focus();
    });
    const toggle = document.createElement('button');
    toggle.type = 'button'; toggle.className = 'quiet'; toggle.textContent = note.status === 'completed' ? '重新打开' : '标记完成';
    toggle.addEventListener('click', () => { note.status = note.status === 'completed' ? 'draft' : 'completed'; writeNotes(notes); renderNotes(); });
    actions.append(handoff, toggle);
    card.append(copy, actions);
    noteList.append(card);
  }
}

document.querySelector('#new-note').addEventListener('click', () => { noteComposer.hidden = false; noteTitle.focus(); });
document.querySelector('#cancel-note').addEventListener('click', () => { noteComposer.reset(); noteComposer.hidden = true; });
noteComposer.addEventListener('submit', (event) => {
  event.preventDefault();
  const title = noteTitle.value.trim();
  if (!title) { noteTitle.focus(); return; }
  const notes = readNotes();
  notes.unshift({ id: crypto.randomUUID(), title, body: noteBody.value.trim(), status: 'draft', createdAt: new Date().toISOString() });
  writeNotes(notes); noteComposer.reset(); noteComposer.hidden = true; renderNotes();
});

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
document.querySelector('#cancel-service-draft').addEventListener('click', () => {
  document.querySelector('#service-draft-panel').hidden = true;
  document.querySelector('#service-draft-form').reset();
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
document.querySelector('#manage-payout').addEventListener('click', () => handoffToAlice('请读取我的 AliceRealm Wallet、余额、支付宝绑定和 KYC 状态，再告诉我当前可执行的收款或提现步骤。不要在对话中要求我提供授权码、真实姓名或身份证号；所有私密输入必须走本地安全流程。'));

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
];
function showSettingsSection(section = 'all') {
  showModule('settings');
  embeddedSettingsFrame.contentWindow?.postMessage({ type: 'alicerealm-settings-focus', section }, window.location.origin);
}
async function handleSettingsFrameMessage(event) {
  const frame = embeddedSettingsFrames.find((candidate) => event.source === candidate.contentWindow);
  if (event.origin !== window.location.origin || !frame) return;
  if (event.data?.type === 'alicerealm-settings-hello') {
    event.source.postMessage({ type: 'alicerealm-settings-ready' }, event.origin);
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
document.querySelector('#open-pet-settings').addEventListener('click', showPetSettings);
document.querySelector('#settings-approval-shortcut').addEventListener('click', () => showSettingsSection('approvals'));
document.querySelector('#settings-update-shortcut').addEventListener('click', () => showSettingsSection('update'));
document.querySelector('#pair-shell-pet').addEventListener('click', showPetSettings);
document.querySelector('#toggle-shell-pet').addEventListener('click', async () => {
  await invoke('set_desktop_pet_visibility', { visible: !petStatus?.visible });
  await refreshPet();
});

async function refreshPet() {
  try {
    petStatus = await invoke('desktop_pet_status');
    document.querySelector('#pet-shell-state').textContent = petStatus.paired ? '设备已授权' : '仅本机模式';
    document.querySelector('#toggle-shell-pet').textContent = petStatus.visible ? '隐藏桌宠' : '显示桌宠';
  } catch (error) { document.querySelector('#pet-shell-state').textContent = String(error); }
}

function updateAgentEntry(snapshot) {
  const labels = { idle: '已连接', ready: '已连接', disconnected: '正在连接', starting: '正在连接', thinking: '思考中', working: '执行中', waiting: '等待确认', completed: '已连接', error: '连接异常', stopped: '正在连接' };
  agentEntryStatus.textContent = `Alice · ${labels[snapshot.status] || snapshot.status || '正在连接'}`;
  const pending = (snapshot.approvals?.length || 0) + (snapshot.inputRequests?.length || 0) + (snapshot.elicitations?.length || 0);
  agentEntryBadge.hidden = pending === 0;
  agentEntryBadge.textContent = String(pending);
  agentEntry.dataset.status = snapshot.status || 'stopped';
}

const stopRuntime = await listen('codex-runtime', (event) => updateAgentEntry(event.payload));
const stopPet = await listen('pet-connection', async (event) => {
  await Promise.all([refreshPet(), refreshDeviceAuthorization()]);
  if (event.payload?.state === 'connected' && deviceAuthorization?.authorized) {
    discoveryLoaded = false;
    conversationsLoaded = false;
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
    await Promise.all([loadConversations({ quiet: true }), loadFriendRequests()]);
    const composer = document.querySelector('#network-message-input');
    if (selectedConversation && !composer.value.trim()) await openConversation(selectedConversation);
  } else if (type === 'friend_accepted' || type === 'friend_rejected' || type === 'console_friend_accepted') {
    const state = document.querySelector('#network-sync-state');
    state.textContent = type === 'friend_rejected' ? '一条好友申请已被拒绝' : '好友关系已更新';
    await Promise.all([loadFriendRequests(), loadConversations({ quiet: true })]);
  }
});
const stopNavigation = await listen('shell-navigate', (event) => showModule(event.payload));
window.addEventListener('beforeunload', () => { stopRuntime(); stopPet(); stopMessageConnection(); stopMessageEvents(); stopNavigation(); for (const stop of embeddedSettingsEventStops) stop(); window.removeEventListener('message', handleSettingsFrameMessage); }, { once: true });
renderNotes();
const initialDeviceAuthorization = await refreshDeviceAuthorization();
if (initialDeviceAuthorization?.authorized) await loadAccount();
await refreshPet();
await loadDiscovery();
try { updateAgentEntry(await invoke('codex_runtime_status')); } catch { /* Agent status remains disconnected. */ }
