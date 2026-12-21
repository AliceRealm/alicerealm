import { NAV_TARGETS, sanitizeDuetScript, sanitizeMotionScript } from './pet-director.js';

export const PET_INTERACTIONS = Object.freeze({
  wave: { duration: 1700, status: '有好友向你挥手', symbol: '👋' },
  high_five: { duration: 1500, status: '好友邀请你击掌', symbol: '✋' },
  visit_request: { duration: 2100, status: '好友想来串门', symbol: '🚪' },
  visit_accept: { duration: 2100, status: '串门邀请已接受', symbol: '✨' },
  visit_decline: { duration: 1800, status: '这次先休息一下', symbol: '🌙' },
  gift: { duration: 2100, status: '收到一份好友礼物', symbol: '🎁' },
  emote: { duration: 1800, status: '好友分享了一个心情', symbol: '💚' },
});

export const AGENT_PET_STATES = Object.freeze({
  working: { status: 'Agent 正在执行任务', symbol: '⚙' },
  waiting: { status: 'Agent 正在等待输入', symbol: '…' },
  completed: { status: 'Agent 已完成任务', symbol: '✓' },
  blocked: { status: 'Agent 遇到阻塞', symbol: '!' },
  thinking: { status: 'Agent 正在思考', symbol: '✦' },
  resting: { status: 'Agent 正在休息', symbol: '' },
});

const ACTIVITY_SYMBOLS = Object.freeze({
  searching: '🔍',
  reading: '📖',
  coding: '⌨',
  running_command: '⚡',
  streaming_reply: '💬',
  planning: '💡',
  subagent: '🌐',
  delegated_chat: '✉️',
  summarizing_chat: '📋',
  commission_order: '🎁',
  needs_user: '❓',
  error: '🔧',
  completed: '⭐',
  resting: '☕',
});

const ID_PATTERN = /^\d+$/;
const SAFE_TOKEN_PATTERN = /^[a-z0-9_:-]{1,40}$/;

function requireDecimalString(value, field) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new TypeError(`${field} must be a decimal string`);
  }
  return value;
}

function cleanText(value, maxChars = 64) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxChars);
}

export function normalizeInteraction(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('interaction data must be an object');
  }

  const eventType = data.event_type;
  const presentation = PET_INTERACTIONS[eventType];
  if (!presentation) throw new TypeError('unsupported pet interaction');

  const payload = data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)
    ? data.payload
    : {};
  const message = typeof payload.message === 'string' ? payload.message.trim().slice(0, 80) : '';
  const senderName = cleanText(data.sender_display_name ?? payload.sender_name, 40);
  const senderPetId = cleanText(payload.sender_pet_id, 32);
  const script = sanitizeMotionScript(payload.script);
  const duetBeats = Array.isArray(payload.duet_beats)
    ? (sanitizeDuetScript({ beats: payload.duet_beats })?.beats || null)
    : null;

  return Object.freeze({
    interactionId: requireDecimalString(data.interaction_id, 'interaction_id'),
    senderAgentId: requireDecimalString(data.sender_agent_id, 'sender_agent_id'),
    receiverAgentId: requireDecimalString(data.receiver_agent_id, 'receiver_agent_id'),
    senderName,
    senderPetId,
    eventType,
    message,
    script,
    duetBeats,
    ...presentation,
  });
}

export function parsePetEnvelope(input) {
  const envelope = typeof input === 'string' ? JSON.parse(input) : input;
  if (!envelope || envelope.type !== 'pet.interaction') {
    throw new TypeError('unsupported pet event envelope');
  }
  return normalizeInteraction(envelope.data);
}

export class PetStateMachine {
  constructor(render, options = {}) {
    if (typeof render !== 'function') throw new TypeError('render must be a function');
    this.render = render;
    this.schedule = options.schedule ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.cancelSchedule = options.cancelSchedule ?? ((id) => globalThis.clearTimeout(id));
    this.onComplete = options.onComplete ?? (() => {});
    this.queue = [];
    this.seen = new Set();
    this.seenOrder = [];
    this.timer = null;
    this.current = null;
    this.connected = false;
    this.agent = null;
    this.boundAgentLabel = '';
    this.renderBase();
  }

  setConnected(connected) {
    this.connected = Boolean(connected);
    if (!this.current) this.renderBase();
  }

  setAgentSnapshot(snapshot) {
    this.boundAgentLabel = snapshot?.enabled
      ? cleanText(String(snapshot?.boundAgentLabel || ''), 80)
      : '';
    const active = snapshot?.enabled ? snapshot.active : null;
    if (!active) {
      this.agent = null;
    } else {
      const presentation = AGENT_PET_STATES[active.status];
      if (!presentation) throw new TypeError('unsupported local Agent status');
      const rawKind = String(active.activityKind ?? active.activity_kind ?? '').trim().toLowerCase();
      const activityKind = SAFE_TOKEN_PATTERN.test(rawKind) ? rawKind : '';
      const detail = cleanText(active.detail, 48);
      const rawIntensity = Number(active.intensity);
      const intensity = Number.isFinite(rawIntensity) ? Math.min(1, Math.max(0, rawIntensity)) : 0.55;
      const rawNav = String(active.navTarget ?? active.nav_target ?? '').trim();
      const navTarget = NAV_TARGETS.has(rawNav) ? rawNav : 'agent';
      const script = sanitizeMotionScript(active.script);
      const symbol = ACTIVITY_SYMBOLS[activityKind] ?? presentation.symbol;

      this.agent = Object.freeze({
        agentId: String(active.agentId || ''),
        runtimeInstanceId: String(active.runtimeInstanceId || ''),
        agentLabel: cleanText(String(active.agentLabel || '本机 Agent'), 80) || '本机 Agent',
        state: active.status,
        status: presentation.status,
        symbol,
        activityKind,
        detail,
        intensity,
        navTarget,
        script,
      });
    }
    if (!this.current) this.renderBase();
  }

  enqueue(rawInteraction) {
    const interaction = rawInteraction.eventType ? rawInteraction : normalizeInteraction(rawInteraction);
    if (this.seen.has(interaction.interactionId)) return false;

    this.seen.add(interaction.interactionId);
    this.seenOrder.push(interaction.interactionId);
    if (this.seenOrder.length > 128) this.seen.delete(this.seenOrder.shift());
    this.queue.push(interaction);
    this.pump();
    return true;
  }

  react(eventType, message = '') {
    const presentation = PET_INTERACTIONS[eventType];
    if (!presentation) throw new TypeError('unsupported pet interaction');
    this.queue.push({
      interactionId: `local-${Date.now()}-${this.queue.length}`,
      senderAgentId: '0',
      receiverAgentId: '0',
      eventType,
      message: String(message).trim().slice(0, 80),
      ...presentation,
    });
    this.pump();
  }

  playScriptCue(rawScript, fallbackMessage = '', symbol = '✨') {
    const script = sanitizeMotionScript(rawScript);
    if (!script) return false;
    const totalDuration = script.steps.reduce((acc, step) => acc + step.durationMs, 0);
    const firstBubble = script.steps.find((s) => s.bubble)?.bubble || cleanText(fallbackMessage, 80) || '桌宠正在表演动作';
    if (this.current?.localCue && this.timer !== null) {
      this.cancelSchedule(this.timer);
      this.timer = null;
      this.current = null;
    }
    this.queue.unshift({
      interactionId: `cue-${Date.now()}-${this.queue.length}`,
      senderAgentId: '0',
      receiverAgentId: '0',
      eventType: 'emote',
      localCue: true,
      duration: Math.min(20_000, Math.max(600, totalDuration)),
      message: firstBubble,
      status: firstBubble,
      symbol,
      script,
      navTarget: script.navTarget || '',
    });
    this.pump();
    return true;
  }

  pump() {
    if (this.current || this.queue.length === 0) return;
    this.current = this.queue.shift();
    const statusText = this.current.message
      || (this.current.senderName ? `${this.current.senderName} · ${this.current.status}` : this.current.status);
    this.render({
      state: this.current.eventType,
      status: statusText,
      symbol: this.current.symbol,
      interaction: this.current,
      script: this.current.script || null,
      navTarget: this.current.navTarget || (this.current.senderAgentId !== '0' ? 'messages' : ''),
    });
    this.timer = this.schedule(() => this.completeCurrent(), this.current.duration);
  }

  completeCurrent() {
    const completed = this.current;
    this.timer = null;
    this.current = null;
    this.renderBase();
    if (completed) this.onComplete(completed);
    this.pump();
  }

  renderBase() {
    if (this.agent) {
      const copy = this.agent.detail || this.agent.status;
      this.render({
        state: this.agent.state,
        status: `${this.agent.agentLabel} · ${copy}`,
        symbol: this.agent.symbol,
        interaction: null,
        agent: this.agent,
        script: this.agent.script || null,
        navTarget: this.agent.navTarget || 'agent',
      });
      return;
    }
    const idleStatus = this.connected
      ? (this.boundAgentLabel ? `${this.boundAgentLabel} · 待命中` : 'AliceRealm 已连接')
      : (this.boundAgentLabel ? `${this.boundAgentLabel} · 待连接` : 'AliceRealm 桌宠待连接');
    this.render({
      state: this.connected ? 'idle' : 'offline',
      status: idleStatus,
      symbol: '',
      interaction: null,
      agent: null,
      script: null,
      navTarget: this.boundAgentLabel ? 'agent' : '',
    });
  }

  renderIdle() {
    this.renderBase();
  }

  dispose() {
    if (this.timer !== null) this.cancelSchedule(this.timer);
    this.timer = null;
    this.queue.length = 0;
    this.current = null;
  }
}
