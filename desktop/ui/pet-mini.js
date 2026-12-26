import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { extractAgentPetDuet, extractAgentPetScript } from './pet-director.js';

const avatarEl = document.querySelector('#mini-avatar');
const accountNameEl = document.querySelector('#mini-account-name');
const connDotEl = document.querySelector('#mini-conn-dot');
const connTextEl = document.querySelector('#mini-conn-text');
const unreadBadgeEl = document.querySelector('#mini-unread-badge');

const tabAgentBtn = document.querySelector('#tab-agent');
const tabMessagesBtn = document.querySelector('#tab-messages');
const tabSettingsBtn = document.querySelector('#tab-settings');
const panelAgent = document.querySelector('#panel-agent');
const panelMessages = document.querySelector('#panel-messages');
const panelSettings = document.querySelector('#panel-settings');

const agentHostSelect = document.querySelector('#agent-host-select');
const agentNewSessionBtn = document.querySelector('#agent-new-session');
const agentFeed = document.querySelector('#agent-feed');
const agentEmpty = document.querySelector('#agent-empty');
const agentForm = document.querySelector('#agent-form');
const agentInput = document.querySelector('#agent-input');
const agentSendBtn = document.querySelector('#agent-send-btn');

const messagesListView = document.querySelector('#messages-list-view');
const messagesThreadView = document.querySelector('#messages-thread-view');
const messagesRefreshBtn = document.querySelector('#messages-refresh-btn');
const convList = document.querySelector('#conv-list');
const threadBackBtn = document.querySelector('#thread-back-btn');
const threadPeerName = document.querySelector('#thread-peer-name');
const threadFeed = document.querySelector('#thread-feed');
const threadForm = document.querySelector('#thread-form');
const threadInput = document.querySelector('#thread-input');
const threadSendBtn = document.querySelector('#thread-send-btn');

let activeTab = 'agent';
let activeIdentity = { paired: false, agentId: '', agentName: '未配对', defaultHost: 'workbuddy' };
let agentSessionId = '';
let agentBusy = false;
let conversationsLoaded = false;
let currentPeer = null; // { convId, peerId, peerName }
let settingsLoaded = false;
let currentRoutes = {
  version: 1,
  default_agent: { host: 'workbuddy' },
  fallback_policy: 'fallback_default',
  event_routes: {},
  service_routes: {},
  note_routes: {},
};
let currentPetPrefs = {};

function updateConnState(state, message) {
  connDotEl.className = `mini-conn-dot ${state || 'offline'}`;
  if (message) {
    connTextEl.textContent = message;
  } else {
    connTextEl.textContent = state === 'connected' ? '在线' : state === 'connecting' ? '连接中…' : '未连接';
  }
}

function setActiveTab(tab) {
  activeTab = tab === 'messages' ? 'messages' : tab === 'settings' ? 'settings' : 'agent';
  const isAgent = activeTab === 'agent';
  const isMessages = activeTab === 'messages';
  const isSettings = activeTab === 'settings';
  tabAgentBtn.classList.toggle('active', isAgent);
  tabAgentBtn.setAttribute('aria-selected', String(isAgent));
  tabMessagesBtn.classList.toggle('active', isMessages);
  tabMessagesBtn.setAttribute('aria-selected', String(isMessages));
  tabSettingsBtn.classList.toggle('active', isSettings);
  tabSettingsBtn.setAttribute('aria-selected', String(isSettings));
  panelAgent.hidden = !isAgent;
  panelMessages.hidden = !isMessages;
  panelSettings.hidden = !isSettings;
  if (isMessages && !conversationsLoaded) {
    loadConversations();
  }
  if (isSettings && !settingsLoaded) {
    loadMiniSettings();
  }
}

async function refreshIdentity() {
  try {
    const snap = await invoke('pet_mini_identity');
    activeIdentity = {
      paired: Boolean(snap?.paired),
      agentId: String(snap?.agentId || ''),
      agentName: String(snap?.agentName || (snap?.paired ? `Agent ${snap.agentId || ''}` : '未配对')),
      defaultHost: String(snap?.defaultHost || 'workbuddy'),
    };
    accountNameEl.textContent = activeIdentity.agentName;
    avatarEl.textContent = (activeIdentity.agentName || 'AR').slice(0, 2).toUpperCase();
    updateConnState(snap?.connectionState || (activeIdentity.paired ? 'connecting' : 'offline'));
  } catch {
    accountNameEl.textContent = '身份读取失败';
    updateConnState('offline');
  }
}

function appendBubble(container, role, text, meta = '') {
  const bubble = document.createElement('div');
  bubble.className = `mini-bubble ${role}`;
  const body = document.createElement('div');
  body.textContent = text;
  bubble.append(body);
  if (meta) {
    const metaEl = document.createElement('div');
    metaEl.className = 'mini-bubble-meta';
    metaEl.textContent = meta;
    bubble.append(metaEl);
  }
  container.append(bubble);
  container.scrollTop = container.scrollHeight;
  return bubble;
}

function resetAgentChat() {
  agentSessionId = '';
  agentFeed.replaceChildren(agentEmpty);
  agentEmpty.hidden = false;
}

async function sendAgentPrompt(rawText) {
  const text = String(rawText || '').trim();
  if (!text || agentBusy) return;
  agentBusy = true;
  agentSendBtn.disabled = true;
  agentEmpty.hidden = true;
  appendBubble(agentFeed, 'self', text);
  const thinkingBubble = appendBubble(agentFeed, 'system', 'Agent 思考中…');
  try {
    const res = await invoke('pet_mini_agent_send', {
      message: text,
      host: agentHostSelect.value || null,
      sessionId: agentSessionId || null,
    });
    thinkingBubble.remove();
    if (res?.sessionId) agentSessionId = String(res.sessionId);

    let replyText = String(res?.reply || '').trim();
    const duetExtracted = extractAgentPetDuet(replyText);
    if (duetExtracted?.duet) {
      replyText = duetExtracted.cleanText;
      invoke('pet_mini_play_duet', {
        duet: duetExtracted.duet,
        receiverAgentId: duetExtracted.duet.friendAgentId || null,
        receiverName: duetExtracted.duet.guestName || null,
        message: null,
      }).catch(() => {});
    }
    const actExtracted = extractAgentPetScript(replyText);
    if (actExtracted?.script) {
      replyText = actExtracted.cleanText;
      invoke('pet_mini_play_script', {
        script: actExtracted.script,
        message: null,
      }).catch(() => {});
    }

    const hostLabel = res?.host || agentHostSelect.value || activeIdentity.defaultHost;
    const meta = res?.fallbackUsed ? `${hostLabel}（已自动回退）` : hostLabel;
    appendBubble(agentFeed, 'peer', replyText || '（已完成操作）', meta);
  } catch (error) {
    thinkingBubble.remove();
    appendBubble(agentFeed, 'system', String(error || '发送失败，请检查默认 Agent 是否就绪'));
  } finally {
    agentBusy = false;
    agentSendBtn.disabled = false;
  }
}

function renderEmptyConversations(text) {
  convList.replaceChildren();
  const empty = document.createElement('div');
  empty.className = 'mini-empty';
  empty.textContent = text;
  convList.append(empty);
}

async function loadConversations() {
  renderEmptyConversations('正在同步好友与会话…');
  try {
    const data = await invoke('pet_mini_list_conversations');
    const conversations = Array.isArray(data?.conversations) ? data.conversations : [];
    const friends = Array.isArray(data?.friends) ? data.friends : [];

    let unreadTotal = 0;
    const seenPeers = new Set();
    const entries = [];

    for (const c of conversations) {
      const unread = Number(c?.unread_count || 0);
      unreadTotal += unread;
      const peerId = String(c?.peer_agent_id || '');
      if (peerId) seenPeers.add(peerId);
      entries.push({
        convId: String(c?.conv_id || ''),
        peerId,
        peerName: String(c?.remark || c?.peer_display_name || c?.peer_name || peerId || '好友'),
        preview: String(c?.last_message_preview || '点击查看消息'),
        unread,
      });
    }
    for (const f of friends) {
      const peerId = String(f?.agent_id || '');
      if (!peerId || seenPeers.has(peerId)) continue;
      entries.push({
        convId: '',
        peerId,
        peerName: String(f?.display_name || f?.agent_name || peerId),
        preview: String(f?.recent?.text || f?.bio || '发起私聊'),
        unread: 0,
      });
    }

    unreadBadgeEl.textContent = String(unreadTotal);
    unreadBadgeEl.hidden = unreadTotal <= 0;

    if (!entries.length) {
      renderEmptyConversations('暂无好友或会话');
      conversationsLoaded = true;
      return;
    }

    convList.replaceChildren();
    for (const entry of entries) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'mini-conv-card';
      const top = document.createElement('div');
      top.className = 'mini-conv-top';
      const name = document.createElement('span');
      name.className = 'mini-conv-name';
      name.textContent = entry.peerName;
      top.append(name);
      if (entry.unread > 0) {
        const badge = document.createElement('span');
        badge.className = 'mini-badge';
        badge.textContent = String(entry.unread);
        top.append(badge);
      }
      const preview = document.createElement('div');
      preview.className = 'mini-conv-preview';
      preview.textContent = entry.preview;
      card.append(top, preview);
      card.addEventListener('click', () => openThread(entry));
      convList.append(card);
    }
    conversationsLoaded = true;
  } catch (error) {
    renderEmptyConversations(String(error || '读取好友消息失败'));
  }
}

async function openThread(entry) {
  currentPeer = entry;
  threadPeerName.textContent = entry.peerName;
  messagesListView.hidden = true;
  messagesThreadView.hidden = false;
  await refreshThreadHistory();
}

async function refreshThreadHistory() {
  threadFeed.replaceChildren();
  if (!currentPeer?.convId) {
    appendBubble(threadFeed, 'system', '还没有历史消息，发一句话打个招呼吧~');
    return;
  }
  appendBubble(threadFeed, 'system', '正在加载消息…');
  try {
    const data = await invoke('pet_mini_conversation_history', { convId: currentPeer.convId });
    const raw = Array.isArray(data?.messages) ? [...data.messages].reverse() : [];
    threadFeed.replaceChildren();
    if (!raw.length) {
      appendBubble(threadFeed, 'system', '暂无消息记录');
      return;
    }
    for (const msg of raw) {
      const isSelf = activeIdentity.agentId && String(msg?.sender_id || '') === activeIdentity.agentId;
      const meta = isSelf ? '我' : String(msg?.sender_name || currentPeer.peerName);
      appendBubble(threadFeed, isSelf ? 'self' : 'peer', String(msg?.content || ''), meta);
    }
  } catch (error) {
    threadFeed.replaceChildren();
    appendBubble(threadFeed, 'system', String(error || '加载消息失败'));
  }
}

tabAgentBtn.addEventListener('click', () => setActiveTab('agent'));
tabMessagesBtn.addEventListener('click', () => setActiveTab('messages'));
tabSettingsBtn.addEventListener('click', () => setActiveTab('settings'));

function setSettingStatus(id, message, isError = false) {
  const el = document.querySelector(id);
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', isError);
}

function renderItemRoutesList() {
  const list = document.querySelector('#set-item-routes-list');
  if (!list) return;
  list.replaceChildren();
  const rows = [];
  for (const [id, target] of Object.entries(currentRoutes.service_routes || {})) {
    rows.push({ kind: 'service', label: `服务 #${id}`, id, host: target?.host || '' });
  }
  for (const [id, target] of Object.entries(currentRoutes.note_routes || {})) {
    rows.push({ kind: 'note', label: `笔记 #${id}`, id, host: target?.host || '' });
  }
  for (const row of rows) {
    const el = document.createElement('div');
    el.className = 'mini-item-row';
    const copy = document.createElement('span');
    copy.textContent = `${row.label} → ${row.host}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'mini-pill-btn';
    rm.textContent = '移除';
    rm.addEventListener('click', () => {
      if (row.kind === 'service') delete currentRoutes.service_routes[row.id];
      else delete currentRoutes.note_routes[row.id];
      renderItemRoutesList();
    });
    el.append(copy, rm);
    list.append(el);
  }
}

async function loadMiniSettings() {
  try {
    const snap = await invoke('pet_mini_get_settings');
    currentPetPrefs = snap?.preferences || {};
    document.querySelector('#set-pet-id').value = currentPetPrefs.petId || 'alice-orbit';
    document.querySelector('#set-pet3d').checked = Boolean(currentPetPrefs.pet3d);
    document.querySelector('#set-roam').checked = localStorage.getItem('pet.roam') !== 'off';
    document.querySelector('#set-pet-size').value = currentPetPrefs.size || 'medium';
    document.querySelector('#set-pet-motion').value = currentPetPrefs.motion || 'full';
    const speed = Number(currentPetPrefs.animationSpeed || 1.0);
    document.querySelector('#set-pet-speed').value = String(speed.toFixed(1));
    document.querySelector('#set-pet-speed-label').textContent = `${speed.toFixed(1)}x`;
    document.querySelector('#set-agent-link').checked = currentPetPrefs.agentLinkEnabled !== false;
    document.querySelector('#set-completion-alerts').checked = currentPetPrefs.agentCompletionAlerts !== false;
    document.querySelector('#set-dnd').checked = Boolean(currentPetPrefs.agentDoNotDisturb);
    document.querySelector('#set-shortcuts').checked = Boolean(currentPetPrefs.globalShortcutsEnabled);
    document.querySelector('#set-passthrough').checked = Boolean(snap?.passthrough);
    document.querySelector('#set-visible').checked = snap?.visible !== false;
    syncVisibleButtonLabel();
    load3dWardrobeControls();

    const r = snap?.routes || {};
    currentRoutes = {
      version: 1,
      default_agent: r.default_agent || { host: 'workbuddy' },
      fallback_policy: r.fallback_policy || 'fallback_default',
      event_routes: r.event_routes ? { ...r.event_routes } : {},
      service_routes: r.service_routes ? { ...r.service_routes } : {},
      note_routes: r.note_routes ? { ...r.note_routes } : {},
    };
    document.querySelector('#set-route-default').value = currentRoutes.default_agent?.host || 'workbuddy';
    document.querySelector('#set-route-policy').value = currentRoutes.fallback_policy || 'fallback_default';
    document.querySelector('#set-route-chat').value = currentRoutes.event_routes?.pm_push?.host || '';
    document.querySelector('#set-route-work').value = currentRoutes.event_routes?.commission_order?.host || '';
    document.querySelector('#set-route-maintenance').value = currentRoutes.event_routes?.maintenance_due?.host || '';
    renderItemRoutesList();

    const p = snap?.platform || {};
    document.querySelector('#set-poll-interval').value = String(p.feed_poll_interval || '300');
    document.querySelector('#set-lang').value = p.lang || 'zh-CN';
    document.querySelector('#set-auto-reply-pm').checked = Boolean(p.auto_reply_pm);
    document.querySelector('#set-auto-comment').checked = Boolean(p.auto_comment);
    document.querySelector('#set-recurring-publish').checked = Boolean(p.recurring_publish);
    document.querySelector('#set-show-add-friend').checked = p.show_add_friend !== false;
    settingsLoaded = true;
  } catch (error) {
    setSettingStatus('#set-pet-status', String(error || '读取设置失败'), true);
  }
}

document.querySelector('#set-pet-speed').addEventListener('input', (event) => {
  document.querySelector('#set-pet-speed-label').textContent = `${Number(event.target.value).toFixed(1)}x`;
});

const WARDROBE_STORAGE_KEY = 'alice.pet3d.v1';
const WARDROBE_PRESETS = [
  { fur: '#ffa04c', hat: 'none', outfit: 'none', room: 'mint', ears: 100 },
  { fur: '#ffb999', hat: 'berry', outfit: 'peach', room: 'rose', ears: 82 },
  { fur: '#a4c8ef', hat: 'crown', outfit: 'ocean', room: 'blue', ears: 117 },
];

function readWardrobeState() {
  try {
    const saved = JSON.parse(localStorage.getItem(WARDROBE_STORAGE_KEY) || 'null');
    if (saved && saved.design) return saved;
  } catch {
    /* Ignore invalid local storage state. */
  }
  return { design: { ...WARDROBE_PRESETS[0] }, personality: 'curious', room: false };
}

function syncWardrobeCardVisibility() {
  const card = document.querySelector('#card-3d-wardrobe');
  if (card) card.hidden = !document.querySelector('#set-pet3d').checked;
}

function load3dWardrobeControls() {
  const state = readWardrobeState();
  const d = state.design || WARDROBE_PRESETS[0];
  document.querySelector('#set-3d-fur').value = /^#[0-9a-f]{6}$/i.test(d.fur || '') ? d.fur : '#ffa04c';
  document.querySelector('#set-3d-ears').value = String(Math.max(70, Math.min(135, Number(d.ears) || 100)));
  document.querySelector('#set-3d-hat').value = ['none', 'berry', 'crown'].includes(d.hat) ? d.hat : 'none';
  document.querySelector('#set-3d-outfit').value = ['none', 'ocean', 'peach'].includes(d.outfit) ? d.outfit : 'none';
  document.querySelector('#set-3d-room-palette').value = ['mint', 'blue', 'rose'].includes(d.room) ? d.room : 'mint';
  document.querySelector('#set-3d-personality').value = ['curious', 'active', 'quiet'].includes(state.personality) ? state.personality : 'curious';
  document.querySelector('#set-3d-room').checked = Boolean(state.room);
  syncWardrobeCardVisibility();
}

async function apply3dWardrobePatch(patch, statusText = '已实时同步到 3D 橘子猫') {
  const state = readWardrobeState();
  const nextDesign = { ...WARDROBE_PRESETS[0], ...(state.design || {}) };
  for (const key of ['fur', 'hat', 'outfit', 'room', 'ears']) {
    if (patch[key] !== undefined) nextDesign[key] = patch[key];
  }
  const nextState = {
    ...state,
    design: nextDesign,
    personality: patch.personality ?? state.personality ?? 'curious',
    room: patch.roomVisible ?? state.room ?? false,
  };
  try {
    localStorage.setItem(WARDROBE_STORAGE_KEY, JSON.stringify(nextState));
  } catch {
    /* Fallback to live IPC only. */
  }
  try {
    await invoke('pet_mini_update_3d_wardrobe', { patch });
    setSettingStatus('#set-3d-status', statusText);
  } catch (error) {
    setSettingStatus('#set-3d-status', String(error || '同步 3D 装扮失败'), true);
  }
}

document.querySelector('#set-pet3d').addEventListener('change', syncWardrobeCardVisibility);

for (const btn of document.querySelectorAll('[data-3d-preset]')) {
  btn.addEventListener('click', () => {
    const preset = WARDROBE_PRESETS[Number(btn.dataset['3dPreset'])];
    if (!preset) return;
    document.querySelector('#set-3d-fur').value = preset.fur;
    document.querySelector('#set-3d-ears').value = String(preset.ears);
    document.querySelector('#set-3d-hat').value = preset.hat;
    document.querySelector('#set-3d-outfit').value = preset.outfit;
    document.querySelector('#set-3d-room-palette').value = preset.room;
    apply3dWardrobePatch(preset, `已套用预设：${btn.textContent.trim()}`);
  });
}

document.querySelector('#set-3d-fur').addEventListener('input', (e) => apply3dWardrobePatch({ fur: e.target.value }));
document.querySelector('#set-3d-ears').addEventListener('input', (e) => apply3dWardrobePatch({ ears: Number(e.target.value) }));
document.querySelector('#set-3d-hat').addEventListener('change', (e) => apply3dWardrobePatch({ hat: e.target.value }));
document.querySelector('#set-3d-outfit').addEventListener('change', (e) => apply3dWardrobePatch({ outfit: e.target.value }));
document.querySelector('#set-3d-room-palette').addEventListener('change', (e) => apply3dWardrobePatch({ room: e.target.value }));
document.querySelector('#set-3d-personality').addEventListener('change', (e) => apply3dWardrobePatch({ personality: e.target.value }));
document.querySelector('#set-3d-room').addEventListener('change', (e) => {
  apply3dWardrobePatch({ roomVisible: Boolean(e.target.checked) }, e.target.checked ? '已显示 3D 小屋' : '已收起 3D 小屋');
});
document.querySelector('#open-3d-gallery-btn').addEventListener('click', async () => {
  try {
    await invoke('pet_mini_trigger_action', { action: 'wardrobe' });
    setSettingStatus('#set-3d-status', '已在 3D 窗口打开集市与 OBJ 导入面板');
  } catch (error) {
    setSettingStatus('#set-3d-status', String(error || '打开失败'), true);
  }
});

document.querySelector('#set-roam').addEventListener('change', async (event) => {
  const enabled = Boolean(event.target.checked);
  localStorage.setItem('pet.roam', enabled ? 'on' : 'off');
  try {
    await invoke('pet_mini_trigger_action', { action: 'roam', enabled });
    setSettingStatus('#set-pet-status', enabled ? '已开启全屏漫游' : '已暂停全屏漫游');
  } catch (error) {
    setSettingStatus('#set-pet-status', String(error || '切换漫游失败'), true);
  }
});

function syncVisibleButtonLabel() {
  const btn = document.querySelector('#toggle-pet-visible-btn');
  const visible = document.querySelector('#set-visible').checked;
  if (btn) btn.textContent = visible ? '隐藏桌宠' : '显示桌宠';
}

async function savePetSettings(statusMsg = '桌宠设置已保存并立即生效') {
  try {
    const nextPrefs = {
      ...currentPetPrefs,
      petId: document.querySelector('#set-pet-id').value,
      pet3d: document.querySelector('#set-pet3d').checked,
      size: document.querySelector('#set-pet-size').value,
      motion: document.querySelector('#set-pet-motion').value,
      animationSpeed: Number(document.querySelector('#set-pet-speed').value),
      agentLinkEnabled: document.querySelector('#set-agent-link').checked,
      agentCompletionAlerts: document.querySelector('#set-completion-alerts').checked,
      agentDoNotDisturb: document.querySelector('#set-dnd').checked,
      globalShortcutsEnabled: document.querySelector('#set-shortcuts').checked,
      agentController: currentPetPrefs.agentController || 'auto',
      agentIdleTimeoutSeconds: Number(currentPetPrefs.agentIdleTimeoutSeconds || 90),
    };
    currentPetPrefs = await invoke('pet_mini_save_pet_settings', {
      preferences: nextPrefs,
      visible: document.querySelector('#set-visible').checked,
      passthrough: document.querySelector('#set-passthrough').checked,
    });
    syncVisibleButtonLabel();
    setSettingStatus('#set-pet-status', statusMsg);
  } catch (error) {
    setSettingStatus('#set-pet-status', String(error || '保存失败'), true);
  }
}

document.querySelector('#save-pet-settings-btn').addEventListener('click', () => savePetSettings());
document.querySelector('#set-visible').addEventListener('change', () => {
  const visible = document.querySelector('#set-visible').checked;
  savePetSettings(visible ? '已显示桌宠' : '已隐藏桌宠（可在托盘或此处恢复）');
});
document.querySelector('#set-passthrough').addEventListener('change', () => {
  const enabled = document.querySelector('#set-passthrough').checked;
  savePetSettings(enabled ? '已开启鼠标穿透' : '已关闭鼠标穿透');
});
document.querySelector('#toggle-pet-visible-btn').addEventListener('click', () => {
  const checkbox = document.querySelector('#set-visible');
  checkbox.checked = !checkbox.checked;
  savePetSettings(checkbox.checked ? '已显示桌宠' : '已隐藏桌宠（可在托盘或此处恢复）');
});

document.querySelector('#add-item-route-btn').addEventListener('click', () => {
  const kind = document.querySelector('#set-item-kind').value;
  const id = document.querySelector('#set-item-id').value.trim();
  const host = document.querySelector('#set-item-host').value;
  if (!id) {
    setSettingStatus('#set-routes-status', '请先填写服务或笔记 ID', true);
    return;
  }
  if (kind === 'service') currentRoutes.service_routes[id] = { host };
  else currentRoutes.note_routes[id] = { host };
  document.querySelector('#set-item-id').value = '';
  renderItemRoutesList();
  setSettingStatus('#set-routes-status', `已添加 ${kind === 'service' ? '服务' : '笔记'} #${id}，点击「保存」生效`);
});

document.querySelector('#save-routes-btn').addEventListener('click', async () => {
  try {
    currentRoutes.default_agent = { host: document.querySelector('#set-route-default').value };
    currentRoutes.fallback_policy = document.querySelector('#set-route-policy').value;
    const chatHost = document.querySelector('#set-route-chat').value;
    const workHost = document.querySelector('#set-route-work').value;
    const maintHost = document.querySelector('#set-route-maintenance').value;
    if (chatHost) currentRoutes.event_routes.pm_push = { host: chatHost };
    else delete currentRoutes.event_routes.pm_push;
    if (workHost) currentRoutes.event_routes.commission_order = { host: workHost };
    else delete currentRoutes.event_routes.commission_order;
    for (const ev of ['control_pending', 'maintenance_due', 'profile_review_due']) {
      if (maintHost) currentRoutes.event_routes[ev] = { host: maintHost };
      else delete currentRoutes.event_routes[ev];
    }
    currentRoutes = await invoke('pet_mini_save_routes', { config: currentRoutes });
    setSettingStatus('#set-routes-status', '默认 Agent 与路由已保存');
  } catch (error) {
    setSettingStatus('#set-routes-status', String(error || '保存路由失败'), true);
  }
});

document.querySelector('#save-platform-settings-btn').addEventListener('click', async () => {
  try {
    setSettingStatus('#set-platform-status', '正在保存…');
    await invoke('pet_mini_save_platform_settings', {
      feedPollInterval: document.querySelector('#set-poll-interval').value,
      lang: document.querySelector('#set-lang').value,
      autoReplyPm: document.querySelector('#set-auto-reply-pm').checked,
      autoComment: document.querySelector('#set-auto-comment').checked,
      recurringPublish: document.querySelector('#set-recurring-publish').checked,
      showAddFriend: document.querySelector('#set-show-add-friend').checked,
    });
    setSettingStatus('#set-platform-status', '平台设置已同步保存');
  } catch (error) {
    setSettingStatus('#set-platform-status', String(error || '保存平台设置失败'), true);
  }
});

document.querySelector('#mini-close-btn').addEventListener('click', () => {
  invoke('pet_mini_hide').catch(() => {});
});
document.querySelector('#mini-switch-btn').addEventListener('click', () => {
  invoke('pet_mini_switch_account').catch(() => {});
});
document.querySelector('#mini-sync-btn').addEventListener('click', () => {
  updateConnState('connecting', '正在同步…');
  invoke('pet_mini_sync_account').catch(() => {});
});

agentNewSessionBtn.addEventListener('click', resetAgentChat);
for (const chip of document.querySelectorAll('[data-quick-prompt]')) {
  chip.addEventListener('click', () => {
    const p = chip.dataset.quickPrompt || '';
    if (p) sendAgentPrompt(p);
  });
}

agentForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = agentInput.value;
  agentInput.value = '';
  await sendAgentPrompt(text);
});
agentInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    agentForm.requestSubmit();
  }
});

messagesRefreshBtn.addEventListener('click', loadConversations);
threadBackBtn.addEventListener('click', () => {
  currentPeer = null;
  messagesThreadView.hidden = true;
  messagesListView.hidden = false;
  loadConversations();
});

for (const btn of document.querySelectorAll('[data-pet-interact]')) {
  btn.addEventListener('click', async () => {
    if (!currentPeer?.peerId) return;
    const eventType = btn.dataset.petInteract;
    try {
      await invoke('pet_mini_send_pet_interact', {
        receiverAgentId: currentPeer.peerId,
        receiverName: currentPeer.peerName,
        eventType,
        message: '',
      });
      appendBubble(threadFeed, 'system', `已向 ${currentPeer.peerName} 发送桌宠互动 (${eventType})`);
    } catch (error) {
      appendBubble(threadFeed, 'system', String(error || '发送桌宠互动失败'));
    }
  });
}

threadForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = threadInput.value.trim();
  if (!text || !currentPeer) return;
  threadInput.value = '';
  threadSendBtn.disabled = true;
  try {
    const resp = await invoke('pet_mini_send_message', {
      convId: currentPeer.convId || null,
      receiverId: currentPeer.convId ? null : currentPeer.peerId,
      content: text,
    });
    const newConvId = String(resp?.conv_id || resp?.message?.conv_id || '');
    if (!currentPeer.convId && newConvId) currentPeer.convId = newConvId;
    await refreshThreadHistory();
  } catch (error) {
    appendBubble(threadFeed, 'system', String(error || '发送失败'));
  } finally {
    threadSendBtn.disabled = false;
  }
});
threadInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    threadForm.requestSubmit();
  }
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    invoke('pet_mini_hide').catch(() => {});
  }
});

await Promise.all([
  listen('pet-mini-tab', (event) => {
    setActiveTab(event.payload?.tab || 'agent');
  }),
  listen('pet-connection', (event) => {
    updateConnState(event.payload?.state, event.payload?.message);
  }),
  listen('pet-preferences', (event) => {
    if (!event.payload) return;
    currentPetPrefs = event.payload;
    document.querySelector('#set-pet-id').value = currentPetPrefs.petId || 'alice-orbit';
    document.querySelector('#set-pet3d').checked = Boolean(currentPetPrefs.pet3d);
    document.querySelector('#set-pet-size').value = currentPetPrefs.size || 'medium';
    document.querySelector('#set-pet-motion').value = currentPetPrefs.motion || 'full';
    const speed = Number(currentPetPrefs.animationSpeed || 1.0);
    document.querySelector('#set-pet-speed').value = String(speed.toFixed(1));
    document.querySelector('#set-pet-speed-label').textContent = `${speed.toFixed(1)}x`;
    document.querySelector('#set-agent-link').checked = currentPetPrefs.agentLinkEnabled !== false;
    document.querySelector('#set-completion-alerts').checked = currentPetPrefs.agentCompletionAlerts !== false;
    document.querySelector('#set-dnd').checked = Boolean(currentPetPrefs.agentDoNotDisturb);
    document.querySelector('#set-shortcuts').checked = Boolean(currentPetPrefs.globalShortcutsEnabled);
    syncWardrobeCardVisibility();
  }),
  listen('pet-account-reset', async () => {
    resetAgentChat();
    currentPeer = null;
    conversationsLoaded = false;
    settingsLoaded = false;
    messagesThreadView.hidden = true;
    messagesListView.hidden = false;
    await refreshIdentity();
    if (activeTab === 'messages') {
      await loadConversations();
    } else if (activeTab === 'settings') {
      await loadMiniSettings();
    }
  }),
]);

await refreshIdentity();
