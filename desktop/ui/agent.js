import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';

const runtimeState = document.querySelector('.runtime-state');
const runtimeLabel = document.querySelector('#runtime-label');
const reconnectButton = document.querySelector('#reconnect-runtime');
const chatRuntimeSubtitle = document.querySelector('#agent-chat-runtime');
const agentLayout = document.querySelector('#agent-layout');
const threadPanel = document.querySelector('#thread-panel');
const approvalPanel = document.querySelector('#approval-panel');
const toggleThreadsButton = document.querySelector('#toggle-threads');
const toggleControlsButton = document.querySelector('#toggle-controls');
const controlCount = document.querySelector('#control-count');
const toggleAgentMenuButton = document.querySelector('#toggle-agent-menu');
const agentMoreMenu = document.querySelector('#agent-more-menu');
const threadList = document.querySelector('#thread-list');
const refreshThreadsButton = document.querySelector('#refresh-threads');
const newThreadButton = document.querySelector('#new-thread');
const headerNewThreadButton = document.querySelector('#header-new-thread');
const authorizeProjectButton = document.querySelector('#authorize-project');
const composerAttachProjectButton = document.querySelector('#composer-attach-project');
const projectAccess = document.querySelector('#project-access');
const projectAccessCopy = document.querySelector('#project-access-copy');
const clearProjectAccessButton = document.querySelector('#clear-project-access');
const messageList = document.querySelector('#message-list');
const composer = document.querySelector('#composer');
const messageInput = document.querySelector('#message-input');
const sendButton = document.querySelector('#send-message');
const statusCopy = document.querySelector('#status-copy');
const interruptButton = document.querySelector('#interrupt-turn');
const approvalCount = document.querySelector('#approval-count');
const elicitationList = document.querySelector('#elicitation-list');
const inputList = document.querySelector('#input-list');
const approvalList = document.querySelector('#approval-list');
const turnDiffCard = document.querySelector('#turn-diff-card');
const turnDiff = document.querySelector('#turn-diff');
const delegatedBanner = document.querySelector('#agent-delegated-banner');
const delegatedTitle = document.querySelector('#agent-delegated-title');
const delegatedDetail = document.querySelector('#agent-delegated-detail');
const delegatedOpenMessagesButton = document.querySelector('#agent-delegated-open-messages');
const delegatedFinishButton = document.querySelector('#agent-delegated-finish');
const delegatedReplyBar = document.querySelector('#agent-delegated-reply-bar');
const delegatedReplyTitle = document.querySelector('#agent-delegated-reply-title');
const delegatedReplyDetail = document.querySelector('#agent-delegated-reply-detail');
const delegatedCancelReplyButton = document.querySelector('#agent-delegated-cancel-reply');

let latest = null;
let pendingProjectPath = null;
let lastPendingCount = 0;
let chatPolicy = window.__ALICEREALM_CHAT_POLICY__ || null;
let runtimeInitializedKey = '';
let universalReconnectInFlight = false;
let delegatedNotices = [];
let pendingDelegatedReply = null;
let activeDelegatedBanner = null;
let lastSubmittedPrompt = '';
let lastTurnActive = false;

function activeHostName() {
  if (chatPolicy?.transport === 'universal') {
    return latest?.displayName || chatPolicy.activeHost || 'Agent';
  }
  return 'Codex';
}

function protocolDisplayLabel(policy) {
  if (!policy || policy.transport === 'codex') return 'Codex · app-server';
  const proto = policy.protocol === 'cli-turn' ? 'CLI' : 'ACP';
  return `${policy.activeHost || 'Agent'} · ${proto}`;
}

function setPanel(panel, open) {
  const isThreads = panel === 'threads';
  const target = isThreads ? threadPanel : approvalPanel;
  const button = isThreads ? toggleThreadsButton : toggleControlsButton;
  const className = isThreads ? 'threads-open' : 'controls-open';
  target.hidden = !open;
  agentLayout.classList.toggle(className, open);
  button.classList.toggle('active', open);
  button.setAttribute('aria-expanded', String(open));
}

function node(name, className, text) {
  const value = document.createElement(name);
  if (className) value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
}

function renderMessages(messages) {
  const nearBottom = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  messageList.replaceChildren();
  const combined = [...messages, ...delegatedNotices];
  if (!combined.length) {
    const hostName = activeHostName();
    const isError = latest?.status === 'error';
    const isConnecting = !latest?.threadId && (latest?.status === 'starting' || latest?.status === 'disconnected' || !latest);
    const welcome = node('section', 'agent-welcome');
    welcome.append(
      node('div', 'agent-welcome-badge', 'AG'),
      node(
        'h2',
        '',
        isError
          ? `${hostName} 连接未就绪`
          : isConnecting
            ? `正在连接 ${hostName}…`
            : `你好，开始与 ${hostName} 对话`,
      ),
      node(
        'p',
        '',
        isError
          ? (latest?.statusMessage || `请确认本机 ${hostName} 客户端已打开并登录后重试。`)
          : isConnecting
            ? `正在与本机 ${hostName} 建立会话，冷启动可能需要 10–30 秒，请稍候…`
            : `本机 ${hostName} Agent 已连接。你可以直接布置任务、询问进展，或在下方快捷开始。`,
      ),
    );
    if (isError && chatPolicy?.transport === 'universal') {
      const retry = node('button', 'primary', universalReconnectInFlight ? '正在重连…' : '重试连接');
      retry.type = 'button';
      retry.id = 'agent-retry-connect';
      retry.disabled = universalReconnectInFlight;
      retry.addEventListener('click', () => {
        void retryUniversalIfNeeded({ force: true });
      });
      welcome.append(retry);
      messageList.append(welcome);
      return;
    }
    if (isConnecting) {
      messageList.append(welcome);
      return;
    }
    const starters = node('div', 'agent-starter-list');
    for (const [label, promptText] of [
      ['查看今日网络动态', '帮我看看今天 AliceRealm 网络里有什么值得关注的新动态和消息。'],
      ['检查服务与订单', '帮我读取我当前的服务草稿、订单状态和收益结算情况。'],
      ['梳理任务笔记', '帮我梳理一下当前需要注意的事项和下一步任务安排。'],
    ]) {
      const chip = node('button', 'agent-starter-chip', label);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        if (messageInput.disabled) return;
        messageInput.value = promptText;
        messageInput.focus();
      });
      starters.append(chip);
    }
    welcome.append(starters);
    messageList.append(welcome);
    return;
  }
  for (const message of combined) {
    const isStreaming = message.status === 'streaming';
    const isError = message.status === 'error';
    const fallbackText = isStreaming
      ? (latest?.statusMessage || '正在思考…')
      : '…';
    const delegatedClass = message.delegatedKind === 'needs_user'
      ? ' delegated-notice'
      : message.delegatedKind === 'summary'
        ? ' delegated-summary'
        : '';
    const classes = `message ${message.role}${isStreaming ? ' streaming' : ''}${isError ? ' error' : ''}${delegatedClass}`;
    const bubble = node('article', classes, message.text || fallbackText);
    bubble.dataset.messageId = message.id;
    messageList.append(bubble);
  }
  if (nearBottom) messageList.scrollTop = messageList.scrollHeight;
}

function renderDelegatedUI() {
  if (delegatedBanner && delegatedTitle && delegatedDetail) {
    if (activeDelegatedBanner) {
      delegatedBanner.hidden = false;
      delegatedBanner.classList.toggle('needs-user', activeDelegatedBanner.state === 'needs_user');
      delegatedTitle.textContent = activeDelegatedBanner.title || '';
      delegatedDetail.textContent = activeDelegatedBanner.detail || '';
      if (delegatedOpenMessagesButton) delegatedOpenMessagesButton.hidden = !activeDelegatedBanner.convId;
      if (delegatedFinishButton) delegatedFinishButton.hidden = !activeDelegatedBanner.convId || activeDelegatedBanner.state === 'summarizing';
    } else {
      delegatedBanner.hidden = true;
    }
  }
  if (delegatedReplyBar && delegatedReplyTitle && delegatedReplyDetail) {
    if (pendingDelegatedReply) {
      delegatedReplyBar.hidden = false;
      delegatedReplyTitle.textContent = `回复将直接交给 Agent 去继续联系 ${pendingDelegatedReply.peerName}`;
      delegatedReplyDetail.textContent = pendingDelegatedReply.question || '';
    } else {
      delegatedReplyBar.hidden = true;
    }
  }
}

function renderThreads(threads, activeId) {
  threadList.replaceChildren();
  if (!threads.length) {
    threadList.append(node('p', 'thread-empty', '还没有可显示的历史对话。'));
    return;
  }
  for (const thread of threads) {
    const button = node('button', `thread-item ${thread.id === activeId ? 'active' : ''}`);
    button.type = 'button';
    button.dataset.threadId = thread.id;
    button.append(node('strong', '', thread.name || thread.preview || '未命名对话'));
    const details = [thread.model, thread.cwd?.split(/[\\/]/).filter(Boolean).pop()].filter(Boolean).join(' · ');
    button.append(node('small', '', details || 'Codex 对话'));
    button.addEventListener('click', async () => {
      if (thread.id === latest?.threadId || latest?.turnId) return;
      button.disabled = true;
      try {
        render(await invoke('codex_resume_thread', { threadId: thread.id }));
      } catch (error) {
        statusCopy.textContent = String(error);
        button.disabled = false;
      }
    });
    threadList.append(button);
  }
}

async function respond(id, decision, button) {
  button.disabled = true;
  try {
    if (chatPolicy?.transport === 'universal') {
      render(await invoke('universal_agent_respond_approval', { id, decision }));
    } else {
      render(await invoke('codex_respond_approval', { id, decision }));
    }
  } catch (error) {
    statusCopy.textContent = String(error);
    button.disabled = false;
  }
}

function renderApprovals(approvals) {
  approvalList.replaceChildren();
  if (!approvals.length) {
    approvalList.append(node('p', 'approval-empty', `当前没有需要你确认的 ${activeHostName()} 操作。`));
    return;
  }
  for (const approval of approvals) {
    const card = node('article', 'approval-item');
    card.append(node('h3', '', approval.title));
    if (approval.reason) card.append(node('p', '', approval.reason));
    if (approval.command) card.append(node('code', '', approval.command));
    if (approval.cwd) card.append(node('p', '', `位置：${approval.cwd}`));
    if (approval.networkHost) {
      card.append(node('p', 'approval-detail', `网络目标：${approval.networkProtocol || '网络'}://${approval.networkHost}`));
    }
    if (approval.grantRoot) card.append(node('p', 'approval-detail', `申请写入范围：${approval.grantRoot}`));
    for (const detail of approval.commandActions || []) card.append(node('p', 'approval-detail', detail));
    for (const detail of approval.permissionDetails || []) card.append(node('p', 'approval-detail', detail));
    for (const change of approval.fileChanges || []) {
      const changeCard = node('details', 'file-change');
      const summary = node('summary', '', `${change.kind || '修改'} · ${change.path || '未知文件'}`);
      changeCard.append(summary, node('pre', '', change.diff || '没有可显示的差异内容'));
      card.append(changeCard);
    }
    const actions = node('div', 'approval-actions');
    const decline = node('button', 'quiet danger', '拒绝');
    const accept = node('button', 'primary', '允许一次');
    const session = node('button', 'session', '本次对话允许');
    decline.type = accept.type = session.type = 'button';
    decline.addEventListener('click', () => respond(approval.id, 'decline', decline));
    accept.addEventListener('click', () => respond(approval.id, 'accept', accept));
    session.addEventListener('click', () => respond(approval.id, 'acceptForSession', session));
    actions.append(decline, accept, session);
    card.append(actions);
    approvalList.append(card);
  }
}

function schemaOptions(schema) {
  if (Array.isArray(schema.oneOf)) return schema.oneOf.map((entry) => ({ value: entry.const, label: entry.title || entry.const }));
  if (Array.isArray(schema.enum)) return schema.enum.map((value, index) => ({ value, label: schema.enumNames?.[index] || value }));
  if (Array.isArray(schema.items?.anyOf)) return schema.items.anyOf.map((entry) => ({ value: entry.const, label: entry.title || entry.const }));
  if (Array.isArray(schema.items?.enum)) return schema.items.enum.map((value) => ({ value, label: value }));
  return [];
}

function elicitationField(name, schema, required) {
  const field = node('div', 'question-field elicitation-field');
  field.dataset.fieldName = name;
  field.dataset.fieldType = schema.type || 'string';
  const label = schema.title || name;
  field.append(node('label', '', `${label}${required ? ' *' : ''}`));
  if (schema.description) field.append(node('small', '', schema.description));
  const options = schemaOptions(schema);
  let input;
  if (schema.type === 'boolean') {
    input = node('input', 'elicitation-answer');
    input.type = 'checkbox';
    input.checked = schema.default === true;
  } else if (options.length) {
    input = node('select', 'elicitation-answer');
    if (schema.type === 'array') input.multiple = true;
    if (!required && schema.type !== 'array') input.append(new Option('不填写', ''));
    for (const option of options) input.append(new Option(option.label, option.value, false, schema.default === option.value || schema.default?.includes?.(option.value)));
  } else {
    input = node('input', 'elicitation-answer');
    input.type = schema.type === 'number' || schema.type === 'integer' ? 'number' : schema.format === 'email' ? 'email' : schema.format === 'date' ? 'date' : schema.format === 'date-time' ? 'datetime-local' : 'text';
    if (schema.minimum !== undefined) input.min = schema.minimum;
    if (schema.maximum !== undefined) input.max = schema.maximum;
    if (schema.minLength !== undefined) input.minLength = schema.minLength;
    if (schema.maxLength !== undefined) input.maxLength = schema.maxLength;
    if (schema.default !== undefined) input.value = schema.default;
  }
  input.required = required && schema.type !== 'boolean';
  field.append(input);
  return field;
}

function collectElicitation(card) {
  const content = {};
  for (const field of card.querySelectorAll('.elicitation-field')) {
    const input = field.querySelector('.elicitation-answer');
    const type = field.dataset.fieldType;
    if (type === 'boolean') content[field.dataset.fieldName] = input.checked;
    else if (type === 'array') content[field.dataset.fieldName] = [...input.selectedOptions].map((option) => option.value);
    else if (input.value !== '') content[field.dataset.fieldName] = type === 'number' ? Number(input.value) : type === 'integer' ? Number.parseInt(input.value, 10) : input.value;
  }
  return content;
}

async function respondElicitation(id, action, content, button) {
  button.disabled = true;
  try {
    render(await invoke('codex_respond_elicitation', { id, action, content }));
  } catch (error) {
    statusCopy.textContent = String(error);
    button.disabled = false;
  }
}

function renderElicitations(requests) {
  elicitationList.replaceChildren();
  for (const request of requests) {
    const card = node('form', 'approval-item input-item elicitation-item');
    card.append(node('h3', '', `${request.serverName || 'MCP 工具'} 需要你的输入`));
    if (request.message) card.append(node('p', '', request.message));
    if (request.mode === 'url') {
      const link = node('a', 'elicitation-link', request.url || '打开授权页面');
      link.href = request.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      card.append(link);
    } else {
      const required = new Set(request.schema?.required || []);
      for (const [name, schema] of Object.entries(request.schema?.properties || {})) {
        card.append(elicitationField(name, schema, required.has(name)));
      }
    }
    const actions = node('div', 'approval-actions');
    const decline = node('button', 'quiet danger', '拒绝');
    const accept = node('button', 'primary', request.mode === 'url' ? '已完成，继续' : '提交');
    decline.type = 'button';
    accept.type = 'submit';
    decline.addEventListener('click', () => respondElicitation(request.id, 'decline', {}, decline));
    actions.append(decline, accept);
    card.append(actions);
    card.addEventListener('submit', (event) => {
      event.preventDefault();
      respondElicitation(request.id, 'accept', request.mode === 'url' ? {} : collectElicitation(card), accept);
    });
    elicitationList.append(card);
  }
}

function questionField(question) {
  const field = node('div', 'question-field');
  field.dataset.questionId = question.id;
  field.append(node('label', '', question.header ? `${question.header}：${question.question}` : question.question));
  if (question.options?.length) {
    const select = node('select', 'question-answer');
    select.setAttribute('aria-label', question.question);
    select.append(new Option('请选择', ''));
    for (const option of question.options) {
      select.append(new Option(option.label, option.label));
    }
    if (question.is_other) select.append(new Option('其他…', '__other__'));
    field.append(select);
    const other = node('input', 'question-other');
    other.type = question.is_secret ? 'password' : 'text';
    other.placeholder = '请输入其他回答';
    other.hidden = true;
    select.addEventListener('change', () => {
      other.hidden = select.value !== '__other__';
      if (!other.hidden) other.focus();
    });
    field.append(other);
    const descriptions = question.options.map((option) => `${option.label}：${option.description}`).filter((value) => !value.endsWith('：'));
    if (descriptions.length) field.append(node('small', '', descriptions.join('；')));
  } else {
    const input = node('input', 'question-answer');
    input.type = question.is_secret ? 'password' : 'text';
    input.autocomplete = question.is_secret ? 'off' : 'on';
    field.append(input);
  }
  return field;
}

function collectAnswers(card) {
  const answers = {};
  for (const field of card.querySelectorAll('.question-field')) {
    const answer = field.querySelector('.question-answer');
    let value = answer.value;
    if (value === '__other__') value = field.querySelector('.question-other').value;
    answers[field.dataset.questionId] = value.trim() ? [value.trim()] : [];
  }
  return answers;
}

function renderInputRequests(requests) {
  inputList.replaceChildren();
  for (const request of requests) {
    const card = node('form', 'approval-item input-item');
    card.append(node('h3', '', 'Codex 需要你的回答'));
    for (const question of request.questions) card.append(questionField(question));
    const submit = node('button', 'primary', '提交回答');
    submit.type = 'submit';
    card.append(submit);
    card.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        render(await invoke('codex_respond_user_input', { id: request.id, answers: collectAnswers(card) }));
      } catch (error) {
        statusCopy.textContent = String(error);
        submit.disabled = false;
      }
    });
    inputList.append(card);
  }
}

function render(snapshot) {
  latest = snapshot;
  runtimeState.dataset.status = snapshot.status;
  if (chatPolicy?.transport === 'universal') {
    window.dispatchEvent(new CustomEvent('alicerealm:universal-snapshot', { detail: snapshot }));
  }
  const hostName = activeHostName();
  const labels = {
    disconnected: `正在连接 ${hostName}`,
    starting: `正在连接 ${hostName}`,
    ready: `${hostName} 已连接`,
    working: `${hostName} 正在执行`,
    thinking: `${hostName} 正在回复`,
    waiting: `${hostName} 等待确认`,
    completed: `${hostName} 已连接`,
    error: `${hostName} 连接异常`,
  };
  runtimeLabel.textContent = labels[snapshot.status] || snapshot.status;
  statusCopy.textContent = snapshot.statusMessage;
  const connected = Boolean(snapshot.threadId);
  const isUniversal = chatPolicy?.transport === 'universal';
  const runtimeStarted = Boolean(snapshot.binary) && snapshot.status !== 'disconnected';
  const busy = runtimeBusy(snapshot);
  if (lastTurnActive && !busy && snapshot.status !== 'error' && lastSubmittedPrompt) {
    const completedPrompt = lastSubmittedPrompt;
    lastSubmittedPrompt = '';
    window.dispatchEvent(new CustomEvent('alicerealm:agent-turn-completed', { detail: { prompt: completedPrompt } }));
  } else if (lastTurnActive && !busy && snapshot.status === 'error') {
    lastSubmittedPrompt = '';
  }
  lastTurnActive = busy;
  composer.dataset.busy = String(busy);
  composer.classList.toggle('busy', busy);
  composer.setAttribute('aria-busy', String(busy));
  messageInput.placeholder = pendingDelegatedReply
    ? `直接回复给 Agent（将用于继续回复 ${pendingDelegatedReply.peerName}）…`
    : busy ? `${hostName} 正在处理；你可以先输入下一条草稿…` : `给 ${hostName} 发送消息…`;
  messageInput.disabled = !connected && !pendingDelegatedReply;
  sendButton.disabled = pendingDelegatedReply ? false : (!connected || busy);
  authorizeProjectButton.disabled = !connected;
  if (composerAttachProjectButton) composerAttachProjectButton.disabled = !connected;
  interruptButton.hidden = !snapshot.turnId;
  if (reconnectButton) {
    const canReconnect = Boolean(chatPolicy?.eligible) && (snapshot.status === 'error' || snapshot.status === 'disconnected');
    reconnectButton.hidden = !canReconnect;
    reconnectButton.disabled = universalReconnectInFlight;
    reconnectButton.textContent = universalReconnectInFlight ? '正在重连…' : '重新连接';
  }
  refreshThreadsButton.disabled = isUniversal || !runtimeStarted;
  newThreadButton.disabled = !connected || busy;
  if (headerNewThreadButton) headerNewThreadButton.disabled = !connected || busy;
  renderThreads(snapshot.threads || [], snapshot.threadId);
  renderMessages(snapshot.messages || []);
  renderApprovals(snapshot.approvals || []);
  renderInputRequests(snapshot.inputRequests || []);
  renderElicitations(snapshot.elicitations || []);
  turnDiffCard.hidden = !snapshot.turnDiff;
  turnDiff.textContent = snapshot.turnDiff || '';
  const pendingCount = (snapshot.approvals?.length || 0) + (snapshot.inputRequests?.length || 0) + (snapshot.elicitations?.length || 0);
  approvalCount.textContent = `${pendingCount} 项等待处理`;
  controlCount.textContent = String(pendingCount);
  controlCount.hidden = pendingCount === 0;
  if (pendingCount > 0 && lastPendingCount === 0) setPanel('controls', true);
  if (pendingCount === 0) setPanel('controls', false);
  lastPendingCount = pendingCount;
}

function runtimeBusy(snapshot = latest) {
  return Boolean(snapshot?.turnId) || ['starting', 'working', 'thinking', 'waiting'].includes(snapshot?.status);
}

function renderProjectAccess() {
  projectAccess.hidden = !pendingProjectPath;
  projectAccessCopy.textContent = pendingProjectPath
    ? `仅下一项任务可使用：${pendingProjectPath}`
    : '';
  authorizeProjectButton.textContent = pendingProjectPath ? '更换项目文件夹' : '授权项目文件夹';
}

authorizeProjectButton.addEventListener('click', async () => {
  agentMoreMenu.hidden = true;
  toggleAgentMenuButton.classList.remove('active');
  toggleAgentMenuButton.setAttribute('aria-expanded', 'false');
  const selected = await open({ directory: true, multiple: false, title: '授权本机 Agent 使用一个项目文件夹' });
  if (!selected) return;
  pendingProjectPath = selected;
  renderProjectAccess();
  messageInput.focus();
});

composerAttachProjectButton?.addEventListener('click', () => authorizeProjectButton.click());
headerNewThreadButton?.addEventListener('click', () => newThreadButton.click());

document.addEventListener('click', (event) => {
  if (!agentMoreMenu.hidden && !event.target.closest('.agent-more-wrap')) {
    agentMoreMenu.hidden = true;
    toggleAgentMenuButton.classList.remove('active');
    toggleAgentMenuButton.setAttribute('aria-expanded', 'false');
  }
});

toggleThreadsButton.addEventListener('click', () => setPanel('threads', threadPanel.hidden));
toggleControlsButton.addEventListener('click', () => setPanel('controls', approvalPanel.hidden));
toggleAgentMenuButton.addEventListener('click', () => {
  const openMenu = agentMoreMenu.hidden;
  agentMoreMenu.hidden = !openMenu;
  toggleAgentMenuButton.classList.toggle('active', openMenu);
  toggleAgentMenuButton.setAttribute('aria-expanded', String(openMenu));
});

clearProjectAccessButton.addEventListener('click', () => {
  pendingProjectPath = null;
  renderProjectAccess();
});

refreshThreadsButton.addEventListener('click', async () => {
  refreshThreadsButton.disabled = true;
  try {
    render(await invoke('codex_list_threads'));
  } catch (error) {
    statusCopy.textContent = String(error);
  }
});

newThreadButton.addEventListener('click', async () => {
  newThreadButton.disabled = true;
  try {
    if (chatPolicy?.transport === 'universal') {
      render(await invoke('universal_agent_new_session', { cwd: pendingProjectPath || null }));
    } else {
      render(await invoke('codex_new_thread', { cwd: '' }));
    }
  } catch (error) {
    statusCopy.textContent = String(error);
    newThreadButton.disabled = false;
  }
});

composer.addEventListener('submit', async (event) => {
  event.preventDefault();
  const message = messageInput.value.trim();
  if (!message) return;
  if (pendingDelegatedReply) {
    const replyTarget = pendingDelegatedReply;
    pendingDelegatedReply = null;
    renderDelegatedUI();
    delegatedNotices.push({
      id: `delegated-owner-${Date.now()}`,
      role: 'user',
      text: message,
      status: 'completed',
    });
    renderMessages(latest?.messages || []);
    messageInput.value = '';
    if (latest) render(latest);
    window.dispatchEvent(new CustomEvent('alicerealm:delegated-owner-reply', {
      detail: { noteId: replyTarget.noteId, convId: replyTarget.convId, answer: message },
    }));
    return;
  }
  if (!chatPolicy?.eligible || sendButton.disabled) return;
  sendButton.disabled = true;
  lastSubmittedPrompt = message;
  lastTurnActive = true;
  window.dispatchEvent(new CustomEvent('alicerealm:agent-turn-started', { detail: { prompt: message } }));
  try {
    if (chatPolicy.transport === 'universal') {
      render(await invoke('universal_agent_send_message', { message, cwd: pendingProjectPath || null }));
    } else {
      render(await invoke('codex_start_turn', { message, cwd: pendingProjectPath }));
    }
    messageInput.value = '';
    pendingProjectPath = null;
    renderProjectAccess();
  } catch (error) {
    lastSubmittedPrompt = '';
    lastTurnActive = false;
    statusCopy.textContent = String(error);
    sendButton.disabled = !latest?.threadId || runtimeBusy();
  }
});

messageInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    composer.requestSubmit();
  }
});

interruptButton.addEventListener('click', async () => {
  interruptButton.disabled = true;
  try {
    if (chatPolicy?.transport === 'universal') {
      render(await invoke('universal_agent_interrupt'));
    } else {
      render(await invoke('codex_interrupt_turn'));
    }
  } catch (error) {
    statusCopy.textContent = String(error);
  } finally {
    interruptButton.disabled = false;
  }
});

const stopRuntime = await listen('codex-runtime', (event) => {
  if (!chatPolicy?.eligible || chatPolicy?.transport !== 'codex') return;
  render(event.payload);
});
const stopUniversalRuntime = await listen('universal-agent-runtime', (event) => {
  if (!chatPolicy?.eligible || chatPolicy?.transport !== 'universal') return;
  render(event.payload);
});
let runtimeReconcileInFlight = false;
async function reconcileRuntime() {
  if (!chatPolicy?.eligible || chatPolicy?.transport !== 'codex' || runtimeReconcileInFlight || !runtimeBusy()) return;
  runtimeReconcileInFlight = true;
  try {
    render(await invoke('codex_runtime_status'));
  } catch (error) {
    statusCopy.textContent = String(error);
  } finally {
    runtimeReconcileInFlight = false;
  }
}

function renderBlockedChatView(policy) {
  latest = null;
  setPanel('threads', false);
  setPanel('controls', false);
  runtimeState.dataset.status = 'stopped';
  runtimeLabel.textContent = '未启用内嵌对话';
  if (chatRuntimeSubtitle) {
    chatRuntimeSubtitle.textContent = `当前主活：${policy.activeHost || '未知 Agent'}`;
  }
  messageInput.disabled = true;
  sendButton.disabled = true;
  composerAttachProjectButton.disabled = true;
  headerNewThreadButton.disabled = true;
  toggleThreadsButton.disabled = true;
  toggleControlsButton.disabled = true;
  interruptButton.hidden = true;
  controlCount.hidden = true;
  messageList.replaceChildren();

  const card = node('section', 'agent-welcome');
  const isOtherCodex = policy.reason === 'codex_other_account';
  const heading = isOtherCodex
    ? '本机 Codex 属于其他邮箱账号'
    : `未检测到 ${policy.activeHost || '当前 Agent'} 的本机对话适配器`;
  const description = isOtherCodex
    ? `检测到本机 Codex 绑定了另一邮箱${policy.otherCodexEmail ? `（${policy.otherCodexEmail}）` : ''}，已自动隔离且不会启动。请先切换至对应邮箱，或为当前邮箱接入独立的 Codex Home。`
    : `当前主活 Agent 为 ${policy.activeHost || '其他客户端'}，尚未在本机 Home 中声明 chat-adapter.json 或 ACP watch 绑定。请在其客户端中对话，或切换为支持本机对话的主活执行器。`;
  const ctaLabel = isOtherCodex ? '前往切换邮箱账号' : '前往切换主活执行器';
  const cta = node('button', 'primary', ctaLabel);
  cta.type = 'button';
  cta.id = 'agent-switch-executor-cta';
  cta.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('alicerealm:open-account-settings'));
  });
  card.append(
    node('div', 'agent-welcome-badge', 'AG'),
    node('h2', '', heading),
    node('p', '', description),
    cta,
  );
  messageList.append(card);
  statusCopy.textContent = isOtherCodex
    ? '本机 Codex 归属其他邮箱账号，已隔离。'
    : `未检测到 ${policy.activeHost || '当前 Agent'} 的本机对话适配器。`;
}

async function applyChatPolicy(policy) {
  if (!policy) return;
  const previousTransport = chatPolicy?.transport;
  chatPolicy = policy;
  if (!policy.eligible) {
    runtimeInitializedKey = '';
    try { await invoke('codex_stop_runtime'); } catch { /* Already stopped or unavailable. */ }
    try { await invoke('universal_agent_stop'); } catch { /* Already stopped or unavailable. */ }
    renderBlockedChatView(policy);
    return;
  }

  const nextKey = `${policy.transport}:${policy.host || ''}:${policy.home || ''}:${policy.activeAgentId || ''}`;
  if (chatRuntimeSubtitle) chatRuntimeSubtitle.textContent = protocolDisplayLabel(policy);
  headerNewThreadButton.disabled = false;
  toggleThreadsButton.disabled = false;
  toggleControlsButton.disabled = false;
  composerAttachProjectButton.disabled = false;

  if (runtimeInitializedKey === nextKey) return;
  if (previousTransport && previousTransport !== policy.transport) {
    if (previousTransport === 'codex') {
      try { await invoke('codex_stop_runtime'); } catch { /* Ignore */ }
    } else if (previousTransport === 'universal') {
      try { await invoke('universal_agent_stop'); } catch { /* Ignore */ }
    }
  }
  runtimeInitializedKey = nextKey;

  if (policy.transport === 'universal') {
    try { await invoke('codex_stop_runtime'); } catch { /* Ensure Codex never runs alongside universal transport. */ }
    try {
      render(await invoke('universal_agent_start', {
        host: policy.host,
        home: policy.home || null,
        cwd: pendingProjectPath || null,
        agentId: policy.activeAgentId || null,
        agentName: policy.activeAgentName || null,
      }));
    } catch (error) {
      render({
        displayName: policy.activeHost || 'Agent',
        status: 'error',
        statusMessage: String(error),
        threadId: null,
        turnId: null,
        threads: [],
        messages: [],
        approvals: [],
        inputRequests: [],
        elicitations: [],
      });
    }
    return;
  }

  try { await invoke('universal_agent_stop'); } catch { /* Ensure universal runtime stops before Codex starts. */ }
  try {
    const snapshot = await invoke('codex_runtime_status');
    render(snapshot);
    if (snapshot.status === 'disconnected' || snapshot.status === 'error') {
      render(await invoke('codex_start_runtime', {
        cwd: '',
        home: policy.home || null,
        agentId: policy.activeAgentId || null,
        agentName: policy.activeAgentName || null,
      }));
    }
  } catch (error) {
    runtimeState.dataset.status = 'error';
    runtimeLabel.textContent = 'Codex 连接异常';
    statusCopy.textContent = String(error);
  }
}

const onChatPolicy = (event) => {
  void applyChatPolicy(event.detail);
};
window.addEventListener('alicerealm:chat-policy', onChatPolicy);

function syncReconnectButtons() {
  if (reconnectButton) {
    reconnectButton.disabled = universalReconnectInFlight;
    reconnectButton.textContent = universalReconnectInFlight ? '正在重连…' : '重新连接';
  }
  const retryCardBtn = document.querySelector('#agent-retry-connect');
  if (retryCardBtn) {
    retryCardBtn.disabled = universalReconnectInFlight;
    retryCardBtn.textContent = universalReconnectInFlight ? '正在重连…' : '重试连接';
  }
}

async function retryUniversalIfNeeded({ force = false } = {}) {
  if (!chatPolicy?.eligible || universalReconnectInFlight) return;
  if (chatPolicy.transport === 'codex') {
    if (!force) return;
    universalReconnectInFlight = true;
    syncReconnectButtons();
    try {
      render(await invoke('codex_start_runtime', {
        cwd: '',
        home: chatPolicy.home || null,
        agentId: chatPolicy.activeAgentId || null,
        agentName: chatPolicy.activeAgentName || null,
      }));
    } catch (error) {
      runtimeState.dataset.status = 'error';
      runtimeLabel.textContent = 'Codex 连接异常';
      statusCopy.textContent = String(error);
    } finally {
      universalReconnectInFlight = false;
      syncReconnectButtons();
    }
    return;
  }
  if (!force && (latest?.status === 'ready' || latest?.status === 'starting' || latest?.status === 'working' || latest?.status === 'thinking' || latest?.status === 'waiting')) {
    return;
  }
  if (force && (latest?.status === 'working' || latest?.status === 'thinking' || latest?.status === 'waiting')) {
    return;
  }
  universalReconnectInFlight = true;
  syncReconnectButtons();
  try {
    runtimeInitializedKey = '';
    await applyChatPolicy(chatPolicy);
  } finally {
    universalReconnectInFlight = false;
    syncReconnectButtons();
  }
}

reconnectButton?.addEventListener('click', () => {
  void retryUniversalIfNeeded({ force: true });
});

const onAgentModuleOpened = () => {
  if (chatPolicy?.eligible && chatPolicy?.transport === 'universal' && (!latest?.threadId || latest?.status === 'error' || latest?.status === 'disconnected')) {
    void retryUniversalIfNeeded();
  }
};
window.addEventListener('alicerealm:agent-module-opened', onAgentModuleOpened);

const onDelegatedStatus = (event) => {
  activeDelegatedBanner = event.detail?.banner || null;
  if (event.detail?.pendingReply !== undefined) {
    pendingDelegatedReply = event.detail.pendingReply;
  }
  renderDelegatedUI();
  if (latest) {
    messageInput.placeholder = pendingDelegatedReply
      ? `直接回复给 Agent（将用于继续回复 ${pendingDelegatedReply.peerName}）…`
      : runtimeBusy(latest) ? `${activeHostName()} 正在处理；你可以先输入下一条草稿…` : `给 ${activeHostName()} 发送消息…`;
    messageInput.disabled = !latest.threadId && !pendingDelegatedReply;
    sendButton.disabled = pendingDelegatedReply ? false : (!latest.threadId || runtimeBusy(latest));
  }
};
const onDelegatedNotice = (event) => {
  const detail = event.detail;
  if (!detail?.text) return;
  delegatedNotices.push({
    id: detail.id || `delegated-${Date.now()}`,
    role: 'assistant',
    text: detail.text,
    status: 'completed',
    delegatedKind: detail.delegatedKind || 'summary',
  });
  renderMessages(latest?.messages || []);
};
window.addEventListener('alicerealm:delegated-status', onDelegatedStatus);
window.addEventListener('alicerealm:delegated-notice', onDelegatedNotice);
delegatedOpenMessagesButton?.addEventListener('click', () => {
  if (activeDelegatedBanner?.convId) {
    window.dispatchEvent(new CustomEvent('alicerealm:open-delegated-conversation', { detail: { convId: activeDelegatedBanner.convId } }));
  }
});
delegatedFinishButton?.addEventListener('click', () => {
  if (activeDelegatedBanner?.convId) {
    window.dispatchEvent(new CustomEvent('alicerealm:finish-delegated-chat', { detail: { convId: activeDelegatedBanner.convId } }));
  }
});
delegatedCancelReplyButton?.addEventListener('click', () => {
  pendingDelegatedReply = null;
  renderDelegatedUI();
  if (latest) render(latest);
});

const runtimeReconcileTimer = window.setInterval(reconcileRuntime, 2_500);
const universalReconnectTimer = window.setInterval(() => {
  if (chatPolicy?.eligible && chatPolicy?.transport === 'universal' && (latest?.status === 'error' || latest?.status === 'disconnected')) {
    void retryUniversalIfNeeded();
  }
}, 6_000);
window.addEventListener('beforeunload', () => {
  window.clearInterval(runtimeReconcileTimer);
  window.clearInterval(universalReconnectTimer);
  window.removeEventListener('alicerealm:chat-policy', onChatPolicy);
  window.removeEventListener('alicerealm:agent-module-opened', onAgentModuleOpened);
  window.removeEventListener('alicerealm:delegated-status', onDelegatedStatus);
  window.removeEventListener('alicerealm:delegated-notice', onDelegatedNotice);
  stopRuntime();
  stopUniversalRuntime();
}, { once: true });

if (chatPolicy) {
  await applyChatPolicy(chatPolicy);
} else {
  runtimeState.dataset.status = 'starting';
  runtimeLabel.textContent = '正在核对主活执行器';
  statusCopy.textContent = '等待核对当前账号的主活执行器…';
}
