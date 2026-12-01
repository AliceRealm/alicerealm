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
const NOTES_KEY = 'alicerealm.desktop.notes.v1';
let petStatus = null;
let conversationsLoaded = false;
let conversationsLoading = false;
let networkConversations = [];
let friendRequests = [];
let friendRequestsVisible = false;
let friendRequestsLoading = false;
let selectedConversation = null;
let selectedNetworkMessage = null;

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
}

for (const button of moduleButtons) button.addEventListener('click', () => showModule(button.dataset.module));
for (const button of document.querySelectorAll('[data-module-jump]')) button.addEventListener('click', () => showModule(button.dataset.moduleJump));

for (const button of document.querySelectorAll('[data-platform-route]')) {
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await invoke('show_platform_route', { route: button.dataset.platformRoute }); }
    finally { button.disabled = false; }
  });
}

function readNotes() {
  try { return JSON.parse(localStorage.getItem(NOTES_KEY) || '[]').filter((note) => note && note.id && note.title); }
  catch { return []; }
}

function writeNotes(notes) { localStorage.setItem(NOTES_KEY, JSON.stringify(notes)); }

function initials(value) {
  const parts = String(value || 'AR').trim().split(/\s+/).filter(Boolean);
  return parts.slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'AR';
}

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

function setNetworkState(title, copy, error = false) {
  const state = document.querySelector('#network-message-state');
  state.hidden = false;
  state.classList.toggle('error', error);
  state.querySelector('span').textContent = error ? '!' : '↗';
  state.querySelector('strong').textContent = title;
  state.querySelector('p').textContent = copy;
  document.querySelector('#network-message-list').hidden = true;
}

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
    conversationsLoaded = false;
    document.querySelector('#network-unread-summary').textContent = '连接失败';
    setNetworkState('无法读取私信', String(error), true);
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
    document.querySelector('#network-sync-state').textContent = String(error);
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
    document.querySelector('#network-sync-state').textContent = `好友申请同步失败：${error}`;
    document.querySelector('#network-sync-state').className = 'network-sync-state error';
  } finally {
    friendRequestsLoading = false;
  }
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
  setNetworkState('正在读取会话', '正在通过本机 AliceRealm CLI 同步消息…');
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
    setNetworkState('无法打开会话', String(error), true);
  }
}

document.querySelector('#toggle-friend-requests').addEventListener('click', () => {
  friendRequestsVisible = !friendRequestsVisible;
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

async function openSettings() { await invoke('show_desktop_settings'); }
document.querySelector('#open-desktop-settings').addEventListener('click', openSettings);
document.querySelector('#open-pet-settings').addEventListener('click', openSettings);
document.querySelector('#settings-pet-shortcut').addEventListener('click', () => showModule('pet'));
document.querySelector('#settings-update-shortcut').addEventListener('click', openSettings);
document.querySelector('#pair-shell-pet').addEventListener('click', () => invoke('start_desktop_pet_pairing'));
document.querySelector('#toggle-shell-pet').addEventListener('click', async () => {
  await invoke('set_desktop_pet_visibility', { visible: !petStatus?.visible });
  await refreshPet();
});

async function refreshPet() {
  try {
    petStatus = await invoke('desktop_pet_status');
    document.querySelector('#pet-shell-state').textContent = petStatus.paired ? '已连接 AliceRealm' : '本机模式';
    document.querySelector('#toggle-shell-pet').textContent = petStatus.visible ? '隐藏桌宠' : '显示桌宠';
  } catch (error) { document.querySelector('#pet-shell-state').textContent = String(error); }
}

function updateAgentEntry(snapshot) {
  const labels = { idle: '空闲', ready: '空闲', disconnected: '尚未连接', starting: '正在启动', thinking: '思考中', working: '执行中', waiting: '等待确认', completed: '已完成', error: '执行失败', stopped: '尚未连接' };
  agentEntryStatus.textContent = `本机 Agent · ${labels[snapshot.status] || snapshot.status || '尚未连接'}`;
  const pending = (snapshot.approvals?.length || 0) + (snapshot.inputRequests?.length || 0) + (snapshot.elicitations?.length || 0);
  agentEntryBadge.hidden = pending === 0;
  agentEntryBadge.textContent = String(pending);
  agentEntry.dataset.status = snapshot.status || 'stopped';
}

const stopRuntime = await listen('codex-runtime', (event) => updateAgentEntry(event.payload));
const stopPet = await listen('pet-connection', refreshPet);
const stopMessageConnection = await listen('desktop-message-connection', (event) => {
  const state = document.querySelector('#network-sync-state');
  state.textContent = event.payload?.message || '消息同步状态已更新';
  state.className = `network-sync-state${event.payload?.state === 'connected' ? ' connected' : event.payload?.state === 'offline' ? ' error' : ''}`;
});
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
window.addEventListener('beforeunload', () => { stopRuntime(); stopPet(); stopMessageConnection(); stopMessageEvents(); stopNavigation(); }, { once: true });
renderNotes();
await refreshPet();
try { updateAgentEntry(await invoke('codex_runtime_status')); } catch { /* Agent status remains disconnected. */ }
