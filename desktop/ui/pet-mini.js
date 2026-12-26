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
const panelAgent = document.querySelector('#panel-agent');
const panelMessages = document.querySelector('#panel-messages');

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

function updateConnState(state, message) {
  connDotEl.className = `mini-conn-dot ${state || 'offline'}`;
  if (message) {
    connTextEl.textContent = message;
  } else {
    connTextEl.textContent = state === 'connected' ? '在线' : state === 'connecting' ? '连接中…' : '未连接';
  }
}

function setActiveTab(tab) {
  activeTab = tab === 'messages' ? 'messages' : 'agent';
  const isAgent = activeTab === 'agent';
  tabAgentBtn.classList.toggle('active', isAgent);
  tabAgentBtn.setAttribute('aria-selected', String(isAgent));
  tabMessagesBtn.classList.toggle('active', !isAgent);
  tabMessagesBtn.setAttribute('aria-selected', String(!isAgent));
  panelAgent.hidden = !isAgent;
  panelMessages.hidden = isAgent;
  if (!isAgent && !conversationsLoaded) {
    loadConversations();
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
  listen('pet-account-reset', async () => {
    resetAgentChat();
    currentPeer = null;
    conversationsLoaded = false;
    messagesThreadView.hidden = true;
    messagesListView.hidden = false;
    await refreshIdentity();
    if (activeTab === 'messages') {
      await loadConversations();
    }
  }),
]);

await refreshIdentity();
