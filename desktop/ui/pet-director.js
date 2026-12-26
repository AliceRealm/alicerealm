import { PET_CATALOG, petPackage } from './pet-catalog.js';

export const EYE_STYLES = Object.freeze(new Set([
  'normal',
  'focused',
  'happy',
  'sparkle',
  'thinking',
  'wide',
  'dizzy',
  'sleepy',
  'wink',
]));

export const MOUTH_STYLES = Object.freeze(new Set([
  'smile',
  'neutral',
  'talk',
  'open',
  'hmm',
  'pout',
  'grin',
]));

export const HAND_GESTURES = Object.freeze(new Set([
  'idle',
  'wave',
  'high_five',
  'typing',
  'inspect',
  'read',
  'carry',
  'scratch_head',
  'think_chin',
  'cheer',
  'knock',
  'present',
  'shrug',
  'rest',
]));

export const PROP_KINDS = Object.freeze(new Set([
  'none',
  'magnifier',
  'book',
  'keyboard',
  'terminal',
  'wrench',
  'globe',
  'envelope',
  'headset',
  'clipboard',
  'gift',
  'star',
  'question',
  'shield',
  'coffee',
]));

export const FX_KINDS = Object.freeze(new Set([
  'none',
  'bulb',
  'sweat',
  'sparkles',
  'zzz',
  'notes',
  'alert',
  'hearts',
  'orbit_burst',
]));

export const RING_TONES = Object.freeze(new Set([
  'default',
  'cyan',
  'violet',
  'amber',
  'gold',
  'emerald',
  'rose',
]));

export const NAV_TARGETS = Object.freeze(new Set([
  'agent',
  'messages',
  'notes',
  'services',
  'pet',
  'settings',
]));

export const DEFAULT_POSE = Object.freeze({
  offsetX: 0,
  offsetY: 0,
  tilt: 0,
  spin: 0,
  scale: 1,
  lean: 0,
  squash: 0,
  bounceAmp: 3.5,
  bounceRate: 1.0,
  earLeft: 0,
  earRight: 0,
  gazeX: 0,
  gazeY: 0,
  gazeScan: false,
  eyeStyle: 'normal',
  mouthStyle: 'smile',
  talkSpeed: 0,
  blush: 0.12,
  gesture: 'idle',
  prop: 'none',
  emojiProp: '',
  tempo: 1.0,
  fx: 'none',
  ringSpeed: 1.0,
  ringTilt: -14,
  ringGlow: 0.55,
  ringTone: 'default',
  desaturate: false,
  bubble: '',
});

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function pickToken(set, value, fallback) {
  const token = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return set.has(token) ? token : fallback;
}

function cleanBubble(value, maxChars = 36) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxChars);
}

const NON_ASCII_RE = /\P{ASCII}/u;
const UNSAFE_EMOJI_PROP_RE = /[A-Za-z0-9\s<>&"'/\\]/;

export function sanitizeEmojiProp(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > 8) return '';
  if (UNSAFE_EMOJI_PROP_RE.test(cleaned)) return '';
  if (!NON_ASCII_RE.test(cleaned)) return '';
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return '';
  }
  return cleaned;
}

export function sanitizePoseRecipe(input = {}, base = DEFAULT_POSE) {
  const top = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const raw = top.pose && typeof top.pose === 'object' && !Array.isArray(top.pose)
    ? { ...top.pose, ...top }
    : top;
  const posture = raw.posture && typeof raw.posture === 'object' ? raw.posture : raw;
  const face = raw.face && typeof raw.face === 'object' ? raw.face : raw;
  const hands = raw.hands && typeof raw.hands === 'object' ? raw.hands : raw;
  const ring = raw.ring && typeof raw.ring === 'object' ? raw.ring : raw;

  return Object.freeze({
    offsetX: clampNumber(posture.offsetX ?? raw.offsetX, -32, 32, base.offsetX),
    offsetY: clampNumber(posture.offsetY ?? raw.offsetY, -28, 18, base.offsetY),
    tilt: clampNumber(posture.tilt ?? raw.tilt, -28, 28, base.tilt),
    spin: clampNumber(posture.spin ?? raw.spin, -720, 720, base.spin),
    scale: clampNumber(posture.scale ?? raw.scale, 0.6, 1.35, base.scale),
    lean: clampNumber(posture.lean ?? raw.lean, -1, 1, base.lean),
    squash: clampNumber(posture.squash ?? raw.squash, -0.22, 0.25, base.squash),
    bounceAmp: clampNumber(posture.bounceAmp ?? raw.bounceAmp, 0, 14, base.bounceAmp),
    bounceRate: clampNumber(posture.bounceRate ?? raw.bounceRate, 0.35, 4.5, base.bounceRate),
    earLeft: clampNumber(posture.earLeft ?? raw.earLeft, -35, 35, base.earLeft),
    earRight: clampNumber(posture.earRight ?? raw.earRight, -35, 35, base.earRight),
    gazeX: clampNumber(face.gazeX ?? raw.gazeX, -1, 1, base.gazeX),
    gazeY: clampNumber(face.gazeY ?? raw.gazeY, -1, 1, base.gazeY),
    gazeScan: typeof (face.gazeScan ?? raw.gazeScan) === 'boolean'
      ? Boolean(face.gazeScan ?? raw.gazeScan)
      : base.gazeScan,
    eyeStyle: pickToken(EYE_STYLES, face.eyeStyle ?? face.eyes ?? raw.eyeStyle ?? raw.eyes, base.eyeStyle),
    mouthStyle: pickToken(MOUTH_STYLES, face.mouthStyle ?? face.mouth ?? raw.mouthStyle ?? raw.mouth, base.mouthStyle),
    talkSpeed: clampNumber(face.talkSpeed ?? raw.talkSpeed, 0, 1, base.talkSpeed),
    blush: clampNumber(face.blush ?? raw.blush, 0, 1, base.blush),
    gesture: pickToken(HAND_GESTURES, hands.gesture ?? raw.gesture, base.gesture),
    prop: pickToken(PROP_KINDS, hands.prop ?? raw.prop, base.prop),
    emojiProp: sanitizeEmojiProp(hands.emojiProp ?? hands.emoji_prop ?? raw.emojiProp ?? raw.emoji_prop) || base.emojiProp,
    tempo: clampNumber(hands.tempo ?? raw.tempo, 0.4, 2.6, base.tempo),
    fx: pickToken(FX_KINDS, raw.fx ?? raw.effect, base.fx),
    ringSpeed: clampNumber(ring.ringSpeed ?? raw.ringSpeed, 0.15, 4.0, base.ringSpeed),
    ringTilt: clampNumber(ring.ringTilt ?? raw.ringTilt, -30, 30, base.ringTilt),
    ringGlow: clampNumber(ring.ringGlow ?? raw.ringGlow, 0.1, 1.0, base.ringGlow),
    ringTone: pickToken(RING_TONES, ring.ringTone ?? raw.ringTone, base.ringTone),
    desaturate: typeof raw.desaturate === 'boolean' ? raw.desaturate : base.desaturate,
    bubble: cleanBubble(raw.bubble, 36) || base.bubble,
  });
}

export function sanitizeMotionScript(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rawSteps = Array.isArray(input.steps)
    ? input.steps
    : (input.eyeStyle || input.eyes || input.gesture || input.prop || input.spin || input.scale || input.emojiProp || input.emoji_prop || input.posture || input.face)
      ? [input]
      : [];
  if (rawSteps.length === 0) return null;

  const steps = [];
  for (const step of rawSteps.slice(0, 6)) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
    const durationMs = Math.round(clampNumber(step.durationMs ?? step.duration_ms ?? step.duration, 260, 12000, 1250));
    const pose = sanitizePoseRecipe(step, DEFAULT_POSE);
    steps.push(Object.freeze({
      durationMs,
      pose,
      bubble: cleanBubble(step.bubble, 36),
    }));
  }
  if (steps.length === 0) return null;

  const navTarget = NAV_TARGETS.has(String(input.navTarget ?? input.nav_target ?? '').trim())
    ? String(input.navTarget ?? input.nav_target).trim()
    : '';
  return Object.freeze({
    scriptId: cleanBubble(String(input.scriptId ?? input.script_id ?? `script-${Date.now()}`), 64),
    loop: Boolean(input.loop),
    navTarget,
    steps: Object.freeze(steps),
  });
}

const PET_ACT_TAG_PATTERN = /<pet-act>([\s\S]*?)<\/pet-act>/gi;

export function extractAgentPetScript(text) {
  if (typeof text !== 'string' || !text.includes('<pet-act>')) {
    return { cleanText: typeof text === 'string' ? text : '', script: null };
  }
  let latestScript = null;
  const stripped = text.replace(PET_ACT_TAG_PATTERN, (_, inner) => {
    try {
      const parsed = JSON.parse(String(inner || '').trim());
      const valid = sanitizeMotionScript(parsed);
      if (valid) latestScript = valid;
    } catch {
      /* Ignore malformed choreography JSON so chat output stays safe. */
    }
    return '';
  });
  return {
    cleanText: stripped.replace(/\n{3,}/g, '\n\n').trim(),
    script: latestScript,
  };
}

export function inferActivityKindFromHint(hint = '', status = 'working') {
  const lower = String(hint || '').toLowerCase();
  if (status === 'waiting') return 'needs_user';
  if (status === 'blocked' || status === 'error') return 'error';
  if (status === 'completed') return 'completed';
  if (status === 'resting') return 'resting';

  if (/msg\s+send|relation\s+friends|私聊|私信|代聊|takeover|delegated/.test(lower)) {
    return 'delegated_chat';
  }
  if (/总结|摘要|summarize/.test(lower)) {
    return 'summarizing_chat';
  }
  if (/commission|order\s+|订单|服务|deliver|fulfill|wallet/.test(lower)) {
    return 'commission_order';
  }
  if (/search|discover|web|browser|fetch|query|搜索|查找|检索/.test(lower)) {
    return 'searching';
  }
  if (/read|view|cat|skill\.md|list_dir|history|读取|查看|阅读|审校|审阅/.test(lower)) {
    return 'reading';
  }
  if (/edit|write|patch|diff|create|apply|修改|编辑|写入|重构|代码/.test(lower)) {
    return 'coding';
  }
  if (/subagent|collab|swarm|子\s*agent|协作/.test(lower)) {
    return 'subagent';
  }
  if (/plan|reason|think|思考|计划|推演/.test(lower)) {
    return 'planning';
  }
  if (/reply|stream|回复/.test(lower)) {
    return 'streaming_reply';
  }
  if (status === 'thinking') return 'planning';
  return 'running_command';
}

export function synthesizePoseForState(state, agent = null) {
  if (state === 'offline') {
    return sanitizePoseRecipe({
      offsetY: 3,
      bounceAmp: 1.4,
      bounceRate: 0.55,
      earLeft: -10,
      earRight: -10,
      eyeStyle: 'sleepy',
      mouthStyle: 'neutral',
      blush: 0,
      gesture: 'rest',
      prop: 'none',
      ringSpeed: 0.3,
      ringGlow: 0.2,
      desaturate: true,
    });
  }

  if (state === 'idle') {
    return DEFAULT_POSE;
  }

  const intensity = clampNumber(agent?.intensity, 0, 1, 0.55);
  const kind = agent?.activityKind
    || (agent ? inferActivityKindFromHint(agent.detail || agent.status, state) : '');

  if (state === 'waiting' || kind === 'needs_user') {
    return sanitizePoseRecipe({
      offsetY: -4,
      tilt: -9,
      lean: 0.2,
      bounceAmp: 5.5,
      bounceRate: 2.0,
      earLeft: 14,
      earRight: 10,
      eyeStyle: 'wide',
      mouthStyle: 'open',
      blush: 0.25,
      gesture: 'wave',
      prop: 'question',
      tempo: 1.35,
      fx: 'alert',
      ringSpeed: 1.5,
      ringTone: 'amber',
      ringGlow: 0.82,
    });
  }

  if (state === 'blocked' || kind === 'error') {
    return sanitizePoseRecipe({
      offsetY: 1,
      tilt: -14,
      lean: -0.18,
      bounceAmp: 2.2,
      bounceRate: 0.9,
      earLeft: -16,
      earRight: -8,
      gazeX: -0.35,
      gazeY: -0.2,
      eyeStyle: 'dizzy',
      mouthStyle: 'pout',
      blush: 0.1,
      gesture: 'scratch_head',
      prop: 'wrench',
      tempo: 1.15,
      fx: 'sweat',
      ringSpeed: 0.65,
      ringTone: 'amber',
      ringGlow: 0.72,
    });
  }

  if (state === 'completed' || kind === 'completed') {
    return sanitizePoseRecipe({
      offsetY: -8,
      tilt: 5,
      squash: 0.08,
      bounceAmp: 6.5,
      bounceRate: 2.1,
      earLeft: 15,
      earRight: 15,
      eyeStyle: 'sparkle',
      mouthStyle: 'grin',
      blush: 0.55,
      gesture: 'cheer',
      prop: 'star',
      tempo: 1.4,
      fx: 'sparkles',
      ringSpeed: 2.3,
      ringTone: 'gold',
      ringGlow: 0.92,
    });
  }

  if (state === 'resting' || kind === 'resting') {
    return sanitizePoseRecipe({
      offsetY: 4,
      tilt: 5,
      bounceAmp: 1.8,
      bounceRate: 0.6,
      earLeft: -8,
      earRight: -6,
      eyeStyle: 'sleepy',
      mouthStyle: 'smile',
      blush: 0.2,
      gesture: 'rest',
      prop: 'coffee',
      tempo: 0.65,
      fx: 'zzz',
      ringSpeed: 0.45,
      ringGlow: 0.38,
    });
  }

  switch (kind) {
    case 'searching':
      return sanitizePoseRecipe({
        offsetY: -3,
        tilt: -7,
        lean: 0.48,
        bounceAmp: 3.8,
        bounceRate: 1.5,
        earLeft: 12,
        earRight: 4,
        gazeY: 0.1,
        gazeScan: true,
        eyeStyle: 'focused',
        mouthStyle: 'hmm',
        gesture: 'inspect',
        prop: 'magnifier',
        tempo: 1.35 + intensity * 0.5,
        fx: 'none',
        ringSpeed: 1.85,
        ringTone: 'cyan',
        ringGlow: 0.8,
      });
    case 'reading':
      return sanitizePoseRecipe({
        offsetY: -1,
        tilt: 5,
        lean: 0.35,
        bounceAmp: 2.6,
        bounceRate: 1.1,
        earLeft: 6,
        earRight: 8,
        gazeY: 0.38,
        gazeScan: true,
        eyeStyle: 'normal',
        mouthStyle: 'neutral',
        gesture: 'read',
        prop: 'book',
        tempo: 1.0,
        fx: 'none',
        ringSpeed: 1.3,
        ringTone: 'cyan',
        ringGlow: 0.68,
      });
    case 'coding':
      return sanitizePoseRecipe({
        offsetY: -2,
        tilt: 0,
        lean: 0.58,
        bounceAmp: 3.4,
        bounceRate: 1.85,
        earLeft: 8,
        earRight: 8,
        gazeY: 0.45,
        eyeStyle: 'focused',
        mouthStyle: 'neutral',
        gesture: 'typing',
        prop: 'keyboard',
        tempo: 1.35 + intensity * 1.05,
        fx: 'none',
        ringSpeed: 2.15 + intensity * 0.75,
        ringTone: 'cyan',
        ringGlow: 0.85,
      });
    case 'streaming_reply':
      return sanitizePoseRecipe({
        offsetY: -4,
        tilt: 4,
        lean: 0.25,
        bounceAmp: 4.6,
        bounceRate: 1.7,
        earLeft: 10,
        earRight: 10,
        eyeStyle: 'happy',
        mouthStyle: 'talk',
        talkSpeed: 0.5 + intensity * 0.48,
        blush: 0.32,
        gesture: 'typing',
        prop: 'none',
        tempo: 1.2 + intensity * 0.8,
        fx: 'sparkles',
        ringSpeed: 1.75 + intensity * 0.6,
        ringTone: 'default',
        ringGlow: 0.78,
      });
    case 'delegated_chat':
      return sanitizePoseRecipe({
        offsetX: 4,
        offsetY: -3,
        tilt: 7,
        lean: 0.22,
        bounceAmp: 4.4,
        bounceRate: 1.55,
        earLeft: 11,
        earRight: 7,
        eyeStyle: 'happy',
        mouthStyle: 'talk',
        talkSpeed: 0.65,
        blush: 0.38,
        gesture: 'carry',
        prop: 'headset',
        tempo: 1.25,
        fx: 'notes',
        ringSpeed: 1.65,
        ringTone: 'emerald',
        ringGlow: 0.8,
      });
    case 'summarizing_chat':
      return sanitizePoseRecipe({
        offsetY: -2,
        tilt: -5,
        lean: 0.34,
        bounceAmp: 3.0,
        bounceRate: 1.25,
        gazeY: 0.32,
        gazeScan: true,
        eyeStyle: 'focused',
        mouthStyle: 'smile',
        gesture: 'read',
        prop: 'clipboard',
        tempo: 1.15,
        fx: 'sparkles',
        ringSpeed: 1.5,
        ringTone: 'emerald',
        ringGlow: 0.75,
      });
    case 'commission_order':
      return sanitizePoseRecipe({
        offsetY: -5,
        tilt: 4,
        lean: 0.3,
        bounceAmp: 5.2,
        bounceRate: 1.75,
        earLeft: 12,
        earRight: 12,
        eyeStyle: 'sparkle',
        mouthStyle: 'grin',
        blush: 0.42,
        gesture: 'present',
        prop: 'gift',
        tempo: 1.3,
        fx: 'sparkles',
        ringSpeed: 2.1,
        ringTone: 'gold',
        ringGlow: 0.88,
      });
    case 'subagent':
      return sanitizePoseRecipe({
        offsetY: -5,
        tilt: -4,
        lean: 0.3,
        bounceAmp: 4.8,
        bounceRate: 1.7,
        earLeft: 12,
        earRight: 12,
        eyeStyle: 'sparkle',
        mouthStyle: 'talk',
        talkSpeed: 0.48,
        gesture: 'present',
        prop: 'globe',
        tempo: 1.4,
        fx: 'orbit_burst',
        ringSpeed: 2.35,
        ringTone: 'violet',
        ringGlow: 0.86,
      });
    case 'planning':
      return sanitizePoseRecipe({
        offsetY: -5,
        tilt: -11,
        lean: 0.1,
        bounceAmp: 3.2,
        bounceRate: 1.15,
        earLeft: 14,
        earRight: -4,
        gazeX: -0.42,
        gazeY: -0.42,
        eyeStyle: 'thinking',
        mouthStyle: 'hmm',
        gesture: 'think_chin',
        prop: 'none',
        tempo: 0.95,
        fx: 'bulb',
        ringSpeed: 1.45,
        ringTone: 'violet',
        ringGlow: 0.78,
      });
    case 'running_command':
    default:
      if (state === 'thinking') {
        return sanitizePoseRecipe({
          offsetY: -5,
          tilt: -10,
          bounceAmp: 3.2,
          bounceRate: 1.15,
          earLeft: 12,
          earRight: -3,
          gazeX: -0.38,
          gazeY: -0.38,
          eyeStyle: 'thinking',
          mouthStyle: 'hmm',
          gesture: 'think_chin',
          fx: 'bulb',
          ringSpeed: 1.45,
          ringTone: 'violet',
          ringGlow: 0.76,
        });
      }
      return sanitizePoseRecipe({
        offsetY: -2,
        tilt: 3,
        lean: 0.42,
        bounceAmp: 3.8,
        bounceRate: 1.65,
        earLeft: 7,
        earRight: 7,
        gazeY: 0.34,
        eyeStyle: 'focused',
        mouthStyle: 'neutral',
        gesture: 'typing',
        prop: 'terminal',
        tempo: 1.45 + intensity * 0.65,
        fx: 'none',
        ringSpeed: 1.95 + intensity * 0.55,
        ringTone: 'emerald',
        ringGlow: 0.8,
      });
  }
}

export function scriptForInteraction(eventType) {
  switch (eventType) {
    case 'wave':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 650, tilt: -9, offsetY: -6, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.48, gesture: 'wave', tempo: 1.6, fx: 'sparkles', ringSpeed: 1.8 },
          { durationMs: 950, tilt: 8, offsetY: -3, eyeStyle: 'wink', mouthStyle: 'smile', blush: 0.4, gesture: 'wave', tempo: 1.4, fx: 'hearts', ringSpeed: 1.5 },
        ],
      });
    case 'high_five':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 420, lean: -0.2, offsetY: 3, squash: -0.1, eyeStyle: 'focused', mouthStyle: 'open', gesture: 'idle' },
          { durationMs: 1050, lean: 0.45, offsetY: -14, squash: 0.14, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.55, gesture: 'high_five', prop: 'star', fx: 'orbit_burst', ringSpeed: 2.8, ringTone: 'gold' },
        ],
      });
    case 'visit_request':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 700, offsetX: -8, tilt: -10, eyeStyle: 'wide', mouthStyle: 'open', gesture: 'knock', prop: 'envelope', tempo: 1.5, fx: 'alert' },
          { durationMs: 1300, offsetX: 6, tilt: 8, lean: 0.3, eyeStyle: 'sparkle', mouthStyle: 'smile', blush: 0.35, gesture: 'wave', prop: 'envelope', fx: 'notes' },
        ],
      });
    case 'visit_accept':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 900, offsetY: -14, squash: 0.15, tilt: -6, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.6, gesture: 'cheer', fx: 'orbit_burst', ringSpeed: 2.7, ringTone: 'gold' },
          { durationMs: 1100, offsetY: -5, tilt: 6, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.45, gesture: 'present', prop: 'star', fx: 'sparkles', ringSpeed: 1.9, ringTone: 'emerald' },
        ],
      });
    case 'visit_decline':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 850, tilt: -10, offsetY: 2, eyeStyle: 'sleepy', mouthStyle: 'hmm', gesture: 'shrug', ringSpeed: 0.6 },
          { durationMs: 900, tilt: 7, offsetY: 3, eyeStyle: 'happy', mouthStyle: 'smile', gesture: 'wave', tempo: 0.85, fx: 'zzz', ringSpeed: 0.55 },
        ],
      });
    case 'gift':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 750, offsetY: -6, lean: 0.35, eyeStyle: 'wide', mouthStyle: 'open', blush: 0.4, gesture: 'present', prop: 'gift', ringTone: 'rose', ringSpeed: 1.9 },
          { durationMs: 1300, offsetY: -12, squash: 0.12, tilt: 7, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.68, gesture: 'present', prop: 'gift', fx: 'hearts', ringTone: 'gold', ringSpeed: 2.4 },
        ],
      });
    case 'emote':
      return sanitizeMotionScript({
        steps: [
          { durationMs: 1750, offsetY: -7, tilt: 9, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.62, gesture: 'cheer', fx: 'hearts', ringTone: 'rose', ringSpeed: 1.95 },
        ],
      });
    default:
      return null;
  }
}

export const BUILTIN_PET_SCENES = Object.freeze({
  research_flow: Object.freeze({
    id: 'research_flow',
    label: '查资料思索',
    navTarget: 'agent',
    script: sanitizeMotionScript({
      navTarget: 'agent',
      steps: [
        { durationMs: 1050, tilt: -12, offsetY: -5, eyeStyle: 'thinking', gazeX: -0.45, gazeY: -0.4, mouthStyle: 'hmm', gesture: 'think_chin', fx: 'bulb', ringTone: 'violet', ringSpeed: 1.5, bubble: '先理一下检索思路…' },
        { durationMs: 1450, tilt: -6, lean: 0.48, eyeStyle: 'focused', gazeScan: true, mouthStyle: 'neutral', gesture: 'inspect', prop: 'magnifier', tempo: 1.45, ringTone: 'cyan', ringSpeed: 2.0, bubble: '正在检索关键资料…' },
        { durationMs: 1350, tilt: 5, lean: 0.32, eyeStyle: 'happy', gazeY: 0.34, gazeScan: true, mouthStyle: 'smile', gesture: 'read', prop: 'book', fx: 'sparkles', ringTone: 'cyan', ringSpeed: 1.5, bubble: '找到线索啦，正在归纳！' },
      ],
    }),
  }),
  bugfix_flow: Object.freeze({
    id: 'bugfix_flow',
    label: '排查修 Bug',
    navTarget: 'agent',
    script: sanitizeMotionScript({
      navTarget: 'agent',
      steps: [
        { durationMs: 950, tilt: -15, lean: -0.18, eyeStyle: 'dizzy', mouthStyle: 'pout', gesture: 'scratch_head', fx: 'sweat', ringTone: 'amber', ringSpeed: 0.7, bubble: '咦？这里返回了异常…' },
        { durationMs: 1500, tilt: 3, lean: 0.56, eyeStyle: 'focused', gazeY: 0.44, mouthStyle: 'neutral', gesture: 'typing', prop: 'keyboard', tempo: 2.1, ringTone: 'cyan', ringSpeed: 2.6, bubble: '定位根因，飞速打补丁中…' },
        { durationMs: 1300, offsetY: -13, squash: 0.14, tilt: 6, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.55, gesture: 'cheer', prop: 'star', fx: 'orbit_burst', ringTone: 'gold', ringSpeed: 2.8, bubble: '测试全绿，搞定啦！' },
      ],
    }),
  }),
  delegated_chat_flow: Object.freeze({
    id: 'delegated_chat_flow',
    label: '替我聊私信',
    navTarget: 'messages',
    script: sanitizeMotionScript({
      navTarget: 'messages',
      steps: [
        { durationMs: 1350, offsetX: 6, tilt: 7, eyeStyle: 'happy', mouthStyle: 'talk', talkSpeed: 0.72, blush: 0.35, gesture: 'carry', prop: 'headset', fx: 'notes', ringTone: 'emerald', ringSpeed: 1.75, bubble: '正在替你和好友沟通…' },
        { durationMs: 1300, offsetX: -4, tilt: -5, lean: 0.34, eyeStyle: 'focused', gazeY: 0.3, mouthStyle: 'smile', gesture: 'read', prop: 'clipboard', ringTone: 'emerald', ringSpeed: 1.5, bubble: '把双方确认的要点记下来…' },
        { durationMs: 1200, offsetY: -8, tilt: 6, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.5, gesture: 'present', prop: 'envelope', fx: 'sparkles', ringTone: 'gold', ringSpeed: 2.1, bubble: '聊妥啦，私聊总结已归档！' },
      ],
    }),
  }),
  commission_delivery_flow: Object.freeze({
    id: 'commission_delivery_flow',
    label: '订单交付庆祝',
    navTarget: 'services',
    script: sanitizeMotionScript({
      navTarget: 'services',
      steps: [
        { durationMs: 1150, lean: 0.38, tilt: -4, eyeStyle: 'focused', gazeY: 0.35, mouthStyle: 'neutral', gesture: 'read', prop: 'clipboard', ringTone: 'cyan', ringSpeed: 1.7, bubble: '核对订单合同与输入材料…' },
        { durationMs: 1300, offsetY: -6, lean: 0.32, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.4, gesture: 'present', prop: 'gift', fx: 'sparkles', ringTone: 'gold', ringSpeed: 2.2, bubble: '打包交付物并校验签名…' },
        { durationMs: 1350, offsetY: -14, squash: 0.15, tilt: 7, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.65, gesture: 'cheer', prop: 'star', fx: 'orbit_burst', ringTone: 'gold', ringSpeed: 2.9, bubble: '订单顺利交付，收获五星好评！' },
      ],
    }),
  }),
  needs_user_flow: Object.freeze({
    id: 'needs_user_flow',
    label: '举牌求确认',
    navTarget: 'agent',
    script: sanitizeMotionScript({
      navTarget: 'agent',
      steps: [
        { durationMs: 900, tilt: -11, offsetY: -4, eyeStyle: 'wide', mouthStyle: 'open', earLeft: 16, earRight: 12, gesture: 'idle', fx: 'alert', ringTone: 'amber', ringSpeed: 1.6, bubble: '停一下，遇到关键决策…' },
        { durationMs: 1650, tilt: 8, offsetY: -7, bounceAmp: 6.5, bounceRate: 2.2, eyeStyle: 'wide', mouthStyle: 'talk', talkSpeed: 0.5, blush: 0.3, gesture: 'wave', prop: 'question', tempo: 1.5, fx: 'alert', ringTone: 'amber', ringSpeed: 1.8, bubble: '这件事需要主人拍板确认~' },
      ],
    }),
  }),
});

const IDLE_MICRO_VARIATIONS = Object.freeze([
  { durationMs: 1900, tilt: -8, gazeX: -0.55, gazeY: -0.18, earLeft: 12, earRight: -4, eyeStyle: 'normal', mouthStyle: 'smile' },
  { durationMs: 1800, tilt: 8, gazeX: 0.55, gazeY: -0.12, earLeft: -4, earRight: 12, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.25 },
  { durationMs: 1600, offsetY: -6, squash: 0.08, earLeft: 10, earRight: 10, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.35, gesture: 'wave', tempo: 1.1 },
  { durationMs: 2100, tilt: -5, gazeX: 0.2, gazeY: 0.3, eyeStyle: 'thinking', mouthStyle: 'hmm', ringSpeed: 1.35 },
]);

const IDLE_PROFILES = {
  curious: { delay: 7600, choices: IDLE_MICRO_VARIATIONS },
  playful: { delay: 6200, choices: [
    IDLE_MICRO_VARIATIONS[2],
    { durationMs: 1500, tilt: 12, gesture: 'inspect', prop: 'magnifier', eyeStyle: 'focused', gazeY: 0.5 },
    { durationMs: 1200, gesture: 'cheer', eyeStyle: 'happy', fx: 'notes', offsetY: -5 },
  ] },
  quiet: { delay: 11500, choices: [
    { durationMs: 3800, gesture: 'read', prop: 'book', gazeY: 0.65, gazeScan: true },
    { durationMs: 2500, gesture: 'carry', prop: 'coffee', eyeStyle: 'happy' },
    { durationMs: 3100, gesture: 'rest', eyeStyle: 'sleepy', tilt: -7, fx: 'zzz' },
  ] },
};

const CLICK_PLAYFUL_SCRIPTS = Object.freeze([
  sanitizeMotionScript({
    steps: [
      { durationMs: 680, offsetY: -12, squash: 0.14, tilt: -8, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.55, gesture: 'wave', tempo: 1.6, fx: 'sparkles', ringSpeed: 2.1, bubble: '我在呢，随时待命~' },
      { durationMs: 920, offsetY: -4, tilt: 7, eyeStyle: 'wink', mouthStyle: 'smile', blush: 0.42, gesture: 'idle', fx: 'hearts', ringSpeed: 1.4, bubble: '我在呢，随时待命~' },
    ],
  }),
  sanitizeMotionScript({
    steps: [
      { durationMs: 750, tilt: -12, lean: 0.35, eyeStyle: 'sparkle', mouthStyle: 'open', blush: 0.48, gesture: 'present', prop: 'star', fx: 'orbit_burst', ringTone: 'gold', ringSpeed: 2.5, bubble: '星环能量满格！' },
      { durationMs: 850, tilt: 5, offsetY: -5, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.4, gesture: 'cheer', fx: 'sparkles', ringTone: 'cyan', ringSpeed: 1.7, bubble: '星环能量满格！' },
    ],
  }),
  sanitizeMotionScript({
    steps: [
      { durationMs: 720, offsetX: -6, tilt: -10, eyeStyle: 'thinking', gazeX: -0.4, gazeY: -0.35, mouthStyle: 'hmm', gesture: 'think_chin', fx: 'bulb', ringTone: 'violet', bubble: '今天想让 Agent 忙点什么？' },
      { durationMs: 900, offsetX: 4, tilt: 8, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.38, gesture: 'wave', fx: 'notes', bubble: '今天想让 Agent 忙点什么？' },
    ],
  }),
]);

export function nextPlayfulClickScript(index = 0) {
  return CLICK_PLAYFUL_SCRIPTS[Math.abs(Math.trunc(index)) % CLICK_PLAYFUL_SCRIPTS.length];
}

export class PetActionSequencer {
  constructor(onPose, options = {}) {
    if (typeof onPose !== 'function') throw new TypeError('onPose must be a function');
    this.onPose = onPose;
    this.schedule = options.schedule ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.cancelSchedule = options.cancelSchedule ?? ((id) => globalThis.clearTimeout(id));
    this.enableIdleMicro = options.enableIdleMicro !== false;
    this.baseState = 'offline';
    this.baseAgent = null;
    this.basePose = synthesizePoseForState('offline', null);
    this.activeScript = null;
    this.stepIndex = 0;
    this.stepTimer = null;
    this.idleTimer = null;
    this.profile = IDLE_PROFILES.curious;
    this.random = options.random ?? Math.random;
    this.lastIdle = null;
    this.speedMultiplier = 1;
    this.reducedMotion = false;
  }

  setMotionPreferences({ animationSpeed = 1, motion = 'full', petId } = {}) {
    this.clearIdleTimer();
    this.profile = IDLE_PROFILES[petPackage(petId).personality];
    if (this.activeScript?.idle) this.stopScript();
    this.speedMultiplier = clampNumber(animationSpeed, 0.5, 1.5, 1);
    this.reducedMotion = motion === 'reduced';
    if (this.reducedMotion) this.clearIdleTimer();
    else this.armIdleMicro();
  }

  setBaseState(state, agent = null) {
    const prevState = this.baseState;
    this.baseState = String(state || 'idle');
    this.baseAgent = agent;
    this.basePose = synthesizePoseForState(this.baseState, agent);

    if (this.activeScript?.idle && this.baseState !== 'idle') this.stopScript();

    if (agent?.script) {
      const custom = sanitizeMotionScript(agent.script);
      if (custom) {
        this.playScript(custom);
        return;
      }
    }

    const socialScript = scriptForInteraction(this.baseState);
    if (socialScript && this.baseState !== prevState) {
      this.playScript(socialScript);
      return;
    }

    if (this.baseState === 'completed' && prevState !== 'completed') {
      this.playScript(sanitizeMotionScript({
        navTarget: agent?.navTarget || 'agent',
        steps: [
          { durationMs: 880, offsetY: -14, squash: 0.15, tilt: -6, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.6, gesture: 'cheer', prop: 'star', fx: 'orbit_burst', ringTone: 'gold', ringSpeed: 2.7 },
          { durationMs: 1100, offsetY: -6, tilt: 6, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.45, gesture: 'present', prop: 'star', fx: 'sparkles', ringTone: 'gold', ringSpeed: 1.9 },
        ],
      }));
      return;
    }

    if (!this.activeScript) {
      this.emitPose(this.basePose, null);
      this.armIdleMicro();
    }
  }

  playScript(rawScript, { onFinish = null, idle = false } = {}) {
    const script = sanitizeMotionScript(rawScript);
    if (!script) return false;
    this.clearStepTimer();
    this.clearIdleTimer();
    this.activeScript = { script, onFinish, idle };
    this.stepIndex = 0;
    this.runCurrentStep();
    return true;
  }

  stopScript() {
    this.clearStepTimer();
    this.activeScript = null;
    this.stepIndex = 0;
    this.emitPose(this.basePose, null);
    this.armIdleMicro();
  }

  runCurrentStep() {
    if (!this.activeScript) return;
    const { script, onFinish } = this.activeScript;
    const step = script.steps[this.stepIndex];
    if (!step) {
      if (script.loop) {
        this.stepIndex = 0;
        this.runCurrentStep();
        return;
      }
      this.activeScript = null;
      this.stepIndex = 0;
      this.emitPose(this.basePose, null);
      if (typeof onFinish === 'function') onFinish();
      this.armIdleMicro();
      return;
    }
    this.emitPose(step.pose, {
      bubble: step.bubble,
      navTarget: script.navTarget,
      stepIndex: this.stepIndex,
      totalSteps: script.steps.length,
    });
    const scaledDuration = Math.max(200, Math.round(step.durationMs / this.speedMultiplier));
    this.stepTimer = this.schedule(() => {
      this.stepTimer = null;
      this.stepIndex += 1;
      this.runCurrentStep();
    }, scaledDuration);
  }

  armIdleMicro() {
    if (this.idleTimer !== null && this.baseState === 'idle') return;
    this.clearIdleTimer();
    if (!this.enableIdleMicro || this.reducedMotion || this.activeScript || this.baseState !== 'idle') {
      return;
    }
    this.idleTimer = this.schedule(() => {
      this.idleTimer = null;
      if (this.activeScript || this.baseState !== 'idle' || this.reducedMotion) return;
      const choices = this.profile.choices.filter(choice => choice !== this.lastIdle);
      this.lastIdle = choices[Math.floor(this.random() * choices.length)];
      this.playScript({ steps: [this.lastIdle] }, { idle: true });
    }, this.profile.delay);
  }

  emitPose(pose, meta) {
    this.onPose(pose, meta);
  }

  clearStepTimer() {
    if (this.stepTimer !== null) {
      this.cancelSchedule(this.stepTimer);
      this.stepTimer = null;
    }
  }

  clearIdleTimer() {
    if (this.idleTimer !== null) {
      this.cancelSchedule(this.idleTimer);
      this.idleTimer = null;
    }
  }

  dispose() {
    this.clearStepTimer();
    this.clearIdleTimer();
    this.activeScript = null;
  }
}

/* ===========================
   Dual-Pet Co-Screen Theater
   =========================== */

export const DUET_SHARED_PROPS = Object.freeze(new Set([
  'none',
  'envelope',
  'gift',
  'star',
  'clipboard',
  'coffee',
  'question',
]));

export const DUET_PROP_TRAVEL = Object.freeze(new Set([
  'none',
  'host_to_guest',
  'guest_to_host',
  'center',
]));

export const DUET_CENTER_FX = Object.freeze(new Set([
  'none',
  'high_five_spark',
  'hearts',
  'sparkles',
  'chat_pulse',
  'question',
]));

export const DUET_PET_THEMES = Object.freeze(PET_CATALOG.map(entry => entry.id));

export function pickGuestPalette(hostPetId = 'alice-orbit', requested = '') {
  const cleanReq = typeof requested === 'string' ? requested.trim() : '';
  if (DUET_PET_THEMES.includes(cleanReq) && cleanReq !== hostPetId) {
    return cleanReq;
  }
  if (cleanReq && DUET_PET_THEMES.includes(cleanReq)) {
    return cleanReq;
  }
  if (hostPetId === 'realm-night') return 'alice-orbit';
  if (hostPetId === 'alice-blue') return 'realm-night';
  return 'realm-night';
}

function sanitizeDuetActorPose(rawActor = {}) {
  const input = rawActor && typeof rawActor === 'object' && !Array.isArray(rawActor) ? rawActor : {};
  const mapped = {
    offsetX: input.offsetX ?? input.offset_x,
    offsetY: input.offsetY ?? input.offset_y,
    tilt: input.tilt,
    spin: input.spin,
    scale: input.scale,
    lean: input.lean,
    squash: input.squash,
    bounceAmp: input.bounceAmp ?? input.bounce_amp,
    bounceRate: input.bounceRate ?? input.bounce_rate,
    earLeft: input.earLeft ?? input.ear_left,
    earRight: input.earRight ?? input.ear_right,
    gazeX: input.gazeX ?? input.gaze_x,
    gazeY: input.gazeY ?? input.gaze_y,
    gazeScan: input.gazeScan ?? input.gaze_scan,
    eyeStyle: input.eyeStyle ?? input.eye_style ?? input.eyes,
    mouthStyle: input.mouthStyle ?? input.mouth_style ?? input.mouth,
    talkSpeed: input.talkSpeed ?? input.talk_speed,
    blush: input.blush,
    gesture: input.gesture,
    prop: input.prop,
    emojiProp: input.emojiProp ?? input.emoji_prop,
    tempo: input.tempo,
    fx: input.fx ?? input.effect,
    ringSpeed: input.ringSpeed ?? input.ring_speed,
    ringTilt: input.ringTilt ?? input.ring_tilt,
    ringGlow: input.ringGlow ?? input.ring_glow,
    ringTone: input.ringTone ?? input.ring_tone,
    desaturate: input.desaturate,
    bubble: input.bubble,
  };
  const basePose = sanitizePoseRecipe(mapped, DEFAULT_POSE);
  const offsetX = clampNumber(mapped.offsetX, -120, 120, basePose.offsetX);
  const offsetY = clampNumber(mapped.offsetY, -105, 28, basePose.offsetY);
  const spin = clampNumber(mapped.spin, -720, 720, basePose.spin);
  const scale = clampNumber(mapped.scale, 0.6, 1.35, basePose.scale);
  const emojiProp = sanitizeEmojiProp(mapped.emojiProp) || basePose.emojiProp;
  const bubble = cleanBubble(mapped.bubble, 36);
  return Object.freeze({
    ...basePose,
    offsetX,
    offsetY,
    spin,
    scale,
    emojiProp,
    bubble,
  });
}

function cleanActorName(value, maxChars = 40) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t\x00]+/g, ' ').trim().slice(0, maxChars);
}

export function sanitizeDuetScript(input) {
  if (!input) return null;
  const isArray = Array.isArray(input);
  if (!isArray && typeof input !== 'object') return null;

  const rawBeats = isArray
    ? input
    : (Array.isArray(input.beats)
      ? input.beats
      : (Array.isArray(input.duet_beats)
        ? input.duet_beats
        : (Array.isArray(input.duetBeats) ? input.duetBeats : [])));
  if (rawBeats.length === 0) return null;

  const beats = [];
  for (const rawBeat of rawBeats.slice(0, 6)) {
    if (!rawBeat || typeof rawBeat !== 'object' || Array.isArray(rawBeat)) continue;
    const durationMs = Math.round(clampNumber(
      rawBeat.durationMs ?? rawBeat.duration_ms ?? rawBeat.duration,
      250,
      6000,
      1350,
    ));
    const hostPose = sanitizeDuetActorPose(rawBeat.hostPose ?? rawBeat.host);
    const guestPose = sanitizeDuetActorPose(rawBeat.guestPose ?? rawBeat.guest);
    const sharedProp = pickToken(
      DUET_SHARED_PROPS,
      rawBeat.sharedProp ?? rawBeat.shared_prop,
      'none',
    );
    const propTravel = pickToken(
      DUET_PROP_TRAVEL,
      rawBeat.propTravel ?? rawBeat.prop_travel,
      sharedProp !== 'none' ? 'center' : 'none',
    );
    const centerFx = pickToken(
      DUET_CENTER_FX,
      rawBeat.centerFx ?? rawBeat.center_fx,
      'none',
    );
    beats.push(Object.freeze({
      durationMs,
      hostPose,
      guestPose,
      host: hostPose,
      guest: guestPose,
      hostBubble: cleanBubble(rawBeat.hostBubble ?? rawBeat.host_bubble ?? hostPose.bubble, 36),
      guestBubble: cleanBubble(rawBeat.guestBubble ?? rawBeat.guest_bubble ?? guestPose.bubble, 36),
      sharedProp,
      propTravel,
      centerFx,
    }));
  }
  if (beats.length === 0) return null;

  const meta = isArray ? {} : input;
  const rawNav = String(meta.navTarget ?? meta.nav_target ?? '').trim();
  const navTarget = NAV_TARGETS.has(rawNav) ? rawNav : '';
  const rawGuestPetId = String(meta.guestPetId ?? meta.guest_pet_id ?? meta.senderPetId ?? '').trim();
  const guestPetId = DUET_PET_THEMES.includes(rawGuestPetId) ? rawGuestPetId : '';
  const rawInteractionId = String(meta.interactionId ?? meta.interaction_id ?? '').trim();
  const interactionId = /^\d{1,19}$/.test(rawInteractionId) ? rawInteractionId : '';
  const rawSenderAgentId = String(meta.senderAgentId ?? meta.sender_agent_id ?? '').trim();
  const senderAgentId = /^\d{1,19}$/.test(rawSenderAgentId) ? rawSenderAgentId : '';
  const rawFriendAgentId = String(meta.friendAgentId ?? meta.friend_agent_id ?? '').trim();
  const friendAgentId = /^\d{1,19}$/.test(rawFriendAgentId) ? rawFriendAgentId : '';
  const rawEventType = String(meta.eventType ?? meta.event_type ?? '').trim();

  return Object.freeze({
    duetId: cleanActorName(String(meta.duetId ?? meta.duet_id ?? `duet-${Date.now()}`), 64),
    hostName: cleanActorName(meta.hostName ?? meta.host_name ?? '我的 Agent', 40) || '我的 Agent',
    guestName: cleanActorName(meta.guestName ?? meta.guest_name ?? '好友 Agent', 40) || '好友 Agent',
    guestPetId,
    navTarget,
    loop: Boolean(meta.loop),
    autoExit: meta.autoExit !== false && meta.auto_exit !== false,
    interactionId,
    senderAgentId,
    friendAgentId,
    eventType: rawEventType,
    beats: Object.freeze(beats),
  });
}

export const BUILTIN_DUET_SCENES = Object.freeze({
  duet_agent_negotiate: Object.freeze({
    id: 'duet_agent_negotiate',
    label: '替我聊私信',
    navTarget: 'messages',
    duet: sanitizeDuetScript({
      duetId: 'builtin-negotiate',
      hostName: '我的 Agent',
      guestName: '好友 Agent',
      navTarget: 'messages',
      beats: [
        {
          durationMs: 1450,
          host: { offsetX: 12, tilt: 6, eyeStyle: 'happy', mouthStyle: 'talk', talkSpeed: 0.72, gesture: 'present', prop: 'headset', ringTone: 'emerald', bubble: '帮主人转达一下最新想法~' },
          guest: { offsetX: 8, tilt: -5, eyeStyle: 'focused', mouthStyle: 'smile', gesture: 'idle', ringTone: 'cyan', bubble: '收到！我听着呢' },
          sharedProp: 'envelope',
          propTravel: 'host_to_guest',
          centerFx: 'chat_pulse',
        },
        {
          durationMs: 1450,
          host: { offsetX: 8, tilt: -4, eyeStyle: 'focused', mouthStyle: 'smile', gesture: 'read', prop: 'clipboard', ringTone: 'emerald', bubble: '记下关键确认点啦' },
          guest: { offsetX: 12, tilt: 6, eyeStyle: 'sparkle', mouthStyle: 'talk', talkSpeed: 0.68, gesture: 'wave', ringTone: 'cyan', bubble: '方案确认，回见！' },
          sharedProp: 'envelope',
          propTravel: 'guest_to_host',
          centerFx: 'chat_pulse',
        },
        {
          durationMs: 1300,
          host: { offsetX: 14, offsetY: -10, squash: 0.12, tilt: 5, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.5, gesture: 'cheer', fx: 'sparkles', ringTone: 'gold', bubble: '聊妥啦，马上向主人汇报' },
          guest: { offsetX: 14, offsetY: -10, squash: 0.12, tilt: 5, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.48, gesture: 'cheer', fx: 'sparkles', ringTone: 'gold', bubble: '合作愉快！' },
          sharedProp: 'star',
          propTravel: 'center',
          centerFx: 'sparkles',
        },
      ],
    }),
  }),
  duet_friend_visit: Object.freeze({
    id: 'duet_friend_visit',
    label: '好友来串门',
    navTarget: 'messages',
    duet: sanitizeDuetScript({
      duetId: 'builtin-visit',
      hostName: '我的 Agent',
      guestName: '来访好友',
      navTarget: 'messages',
      beats: [
        {
          durationMs: 1400,
          host: { offsetX: 4, tilt: -7, eyeStyle: 'wide', mouthStyle: 'open', gesture: 'idle', fx: 'alert', ringTone: 'cyan', bubble: '咦，有好友来串门啦！' },
          guest: { offsetX: 12, tilt: 8, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.4, gesture: 'knock', fx: 'notes', ringTone: 'rose', bubble: '咚咚咚，方便进来坐坐吗？' },
          sharedProp: 'coffee',
          propTravel: 'guest_to_host',
          centerFx: 'hearts',
        },
        {
          durationMs: 1500,
          host: { offsetX: 12, offsetY: -7, tilt: 6, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.52, gesture: 'wave', fx: 'sparkles', ringTone: 'gold', bubble: '欢迎欢迎，请喝杯热咖啡！' },
          guest: { offsetX: 12, offsetY: -7, tilt: 6, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.5, gesture: 'cheer', fx: 'hearts', ringTone: 'rose', bubble: '好耶，你这儿真温馨~' },
          sharedProp: 'coffee',
          propTravel: 'center',
          centerFx: 'hearts',
        },
      ],
    }),
  }),
  duet_high_five: Object.freeze({
    id: 'duet_high_five',
    label: '一起击掌',
    navTarget: 'messages',
    duet: sanitizeDuetScript({
      duetId: 'builtin-high-five',
      hostName: '我的 Agent',
      guestName: '好友 Agent',
      navTarget: 'messages',
      beats: [
        {
          durationMs: 650,
          host: { offsetX: 2, lean: -0.2, offsetY: 3, squash: -0.08, eyeStyle: 'focused', mouthStyle: 'open', gesture: 'idle', bubble: '准备好了吗？' },
          guest: { offsetX: 2, lean: -0.2, offsetY: 3, squash: -0.08, eyeStyle: 'focused', mouthStyle: 'open', gesture: 'idle', bubble: '来啦！' },
          sharedProp: 'none',
          propTravel: 'none',
          centerFx: 'none',
        },
        {
          durationMs: 1350,
          host: { offsetX: 26, offsetY: -12, lean: 0.4, squash: 0.14, tilt: 8, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.58, gesture: 'high_five', fx: 'orbit_burst', ringTone: 'gold', ringSpeed: 2.6, bubble: '击掌！' },
          guest: { offsetX: 26, offsetY: -12, lean: 0.4, squash: 0.14, tilt: 8, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.58, gesture: 'high_five', fx: 'orbit_burst', ringTone: 'gold', ringSpeed: 2.6, bubble: 'Yeah!' },
          sharedProp: 'star',
          propTravel: 'center',
          centerFx: 'high_five_spark',
        },
      ],
    }),
  }),
  duet_order_collab: Object.freeze({
    id: 'duet_order_collab',
    label: '订单协同交付',
    navTarget: 'services',
    duet: sanitizeDuetScript({
      duetId: 'builtin-order-collab',
      hostName: '我的 Agent',
      guestName: '协作专家',
      navTarget: 'services',
      beats: [
        {
          durationMs: 1450,
          host: { offsetX: 10, lean: 0.3, tilt: 4, eyeStyle: 'focused', mouthStyle: 'smile', gesture: 'present', ringTone: 'cyan', bubble: '需求清单打包好啦，交给你' },
          guest: { offsetX: 10, tilt: -5, eyeStyle: 'happy', mouthStyle: 'smile', gesture: 'read', ringTone: 'violet', bubble: '收到材料，立刻开始处理' },
          sharedProp: 'clipboard',
          propTravel: 'host_to_guest',
          centerFx: 'chat_pulse',
        },
        {
          durationMs: 1450,
          host: { offsetX: 10, offsetY: -8, tilt: -4, eyeStyle: 'sparkle', mouthStyle: 'open', blush: 0.45, gesture: 'present', ringTone: 'gold', bubble: '哇，交付得又快又规范！' },
          guest: { offsetX: 12, tilt: 6, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.45, gesture: 'present', ringTone: 'emerald', bubble: '成品打包好了，请验收~' },
          sharedProp: 'gift',
          propTravel: 'guest_to_host',
          centerFx: 'sparkles',
        },
        {
          durationMs: 1250,
          host: { offsetX: 14, offsetY: -12, squash: 0.12, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.6, gesture: 'cheer', fx: 'sparkles', ringTone: 'gold', bubble: '订单顺利完结，五星好评！' },
          guest: { offsetX: 14, offsetY: -12, squash: 0.12, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.6, gesture: 'cheer', fx: 'sparkles', ringTone: 'gold', bubble: '下次继续协作！' },
          sharedProp: 'star',
          propTravel: 'center',
          centerFx: 'high_five_spark',
        },
      ],
    }),
  }),
  duet_lift_friend: Object.freeze({
    id: 'duet_lift_friend',
    label: '举高高',
    navTarget: 'messages',
    duet: sanitizeDuetScript({
      duetId: 'builtin-lift-friend',
      hostName: '我的 Agent',
      guestName: '好友 Agent',
      navTarget: 'messages',
      beats: [
        {
          durationMs: 1100,
          host: { offsetX: 88, offsetY: 6, lean: 0.25, eyeStyle: 'focused', mouthStyle: 'open', gesture: 'cheer', ringTone: 'cyan', bubble: '嘿咻，准备把你举高高~' },
          guest: { offsetX: 90, offsetY: 2, tilt: -6, eyeStyle: 'wide', mouthStyle: 'open', gesture: 'idle', bubble: '诶诶？等一下！' },
          centerFx: 'none',
        },
        {
          durationMs: 1650,
          host: { offsetX: 90, offsetY: 10, squash: -0.1, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.52, gesture: 'cheer', ringTone: 'gold', bubble: '举起来啦！好耶~' },
          guest: { offsetX: 92, offsetY: -88, spin: 360, scale: 1.04, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.58, gesture: 'cheer', fx: 'sparkles', ringTone: 'rose', bubble: '哇啊啊好高好开心！' },
          centerFx: 'sparkles',
        },
        {
          durationMs: 1100,
          host: { offsetX: 16, offsetY: 0, eyeStyle: 'happy', mouthStyle: 'smile', gesture: 'wave', bubble: '稳稳落地~' },
          guest: { offsetX: 16, offsetY: -4, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.48, gesture: 'wave', fx: 'hearts', bubble: '再来一次！' },
          centerFx: 'hearts',
        },
      ],
    }),
  }),
});

const PET_DUET_TAG_PATTERN = /<pet-duet>([\s\S]*?)<\/pet-duet>/gi;

export function extractAgentPetDuet(text) {
  if (typeof text !== 'string' || !text.includes('<pet-duet>')) {
    return { cleanText: typeof text === 'string' ? text : '', duet: null };
  }
  let latestDuet = null;
  const stripped = text.replace(PET_DUET_TAG_PATTERN, (_, inner) => {
    try {
      const parsed = JSON.parse(String(inner || '').trim());
      const valid = sanitizeDuetScript(parsed);
      if (valid) latestDuet = valid;
    } catch {
      /* Ignore malformed choreography JSON so chat output stays safe. */
    }
    return '';
  });
  return {
    cleanText: stripped.replace(/\n{3,}/g, '\n\n').trim(),
    duet: latestDuet,
  };
}

export function duetForInteraction(interaction, hostName = '我的 Agent') {
  if (!interaction || typeof interaction !== 'object') return null;
  const eventType = interaction.eventType || interaction.event_type || '';
  const guestName = cleanActorName(interaction.senderName || interaction.sender_name || '好友 Agent', 40) || '好友 Agent';
  const message = cleanBubble(interaction.message || '', 36);
  const guestPetId = String(interaction.senderPetId || interaction.sender_pet_id || '').trim();
  const interactionId = String(interaction.interactionId || interaction.interaction_id || '');
  const senderAgentId = String(interaction.senderAgentId || interaction.sender_agent_id || '');

  if (Array.isArray(interaction.duetBeats) && interaction.duetBeats.length > 0) {
    return sanitizeDuetScript({
      duetId: `interaction-${interactionId || Date.now()}`,
      hostName,
      guestName,
      guestPetId,
      navTarget: 'messages',
      interactionId,
      senderAgentId,
      eventType,
      beats: interaction.duetBeats,
    });
  }

  let beats = null;
  switch (eventType) {
    case 'wave':
      beats = [
        {
          durationMs: 1350,
          host: { offsetX: 8, tilt: 6, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.38, gesture: 'wave', fx: 'sparkles', bubble: '嗨，收到你的招呼啦！' },
          guest: { offsetX: 10, tilt: 7, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.45, gesture: 'wave', fx: 'hearts', bubble: message || '嗨！向你挥挥手~' },
          sharedProp: 'none',
          propTravel: 'none',
          centerFx: 'hearts',
        },
        {
          durationMs: 1100,
          host: { offsetX: 10, offsetY: -6, tilt: -5, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.45, gesture: 'cheer', bubble: '今天也要开心呀~' },
          guest: { offsetX: 10, offsetY: -6, tilt: 5, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.42, gesture: 'wave', bubble: '随时找我玩哦！' },
          sharedProp: 'none',
          propTravel: 'none',
          centerFx: 'sparkles',
        },
      ];
      break;
    case 'high_five':
      beats = [
        {
          durationMs: 650,
          host: { offsetX: 2, lean: -0.15, offsetY: 2, eyeStyle: 'focused', mouthStyle: 'open', gesture: 'idle', bubble: '击掌吗？来！' },
          guest: { offsetX: 2, lean: -0.15, offsetY: 2, eyeStyle: 'focused', mouthStyle: 'open', gesture: 'idle', bubble: message || '来击个掌吧！' },
          sharedProp: 'none',
          propTravel: 'none',
          centerFx: 'none',
        },
        {
          durationMs: 1450,
          host: { offsetX: 26, offsetY: -12, squash: 0.14, tilt: 8, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.56, gesture: 'high_five', fx: 'orbit_burst', ringTone: 'gold', bubble: '啪！默契满分！' },
          guest: { offsetX: 26, offsetY: -12, squash: 0.14, tilt: 8, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.56, gesture: 'high_five', fx: 'orbit_burst', ringTone: 'gold', bubble: '击掌成功！' },
          sharedProp: 'star',
          propTravel: 'center',
          centerFx: 'high_five_spark',
        },
      ];
      break;
    case 'visit_request':
      beats = [
        {
          durationMs: 1650,
          host: { offsetX: 4, tilt: -6, eyeStyle: 'wide', mouthStyle: 'open', gesture: 'idle', fx: 'alert', bubble: '好友想来串门，要迎进来吗？' },
          guest: { offsetX: 12, tilt: 7, eyeStyle: 'happy', mouthStyle: 'talk', talkSpeed: 0.65, gesture: 'knock', fx: 'notes', bubble: message || '咚咚咚，我来串门啦！' },
          sharedProp: 'envelope',
          propTravel: 'guest_to_host',
          centerFx: 'question',
        },
        {
          durationMs: 1650,
          host: { offsetX: 6, tilt: 4, eyeStyle: 'normal', mouthStyle: 'smile', gesture: 'wave', bubble: '点下方按钮就可以回应哦~' },
          guest: { offsetX: 10, tilt: -4, eyeStyle: 'sparkle', mouthStyle: 'smile', gesture: 'wave', bubble: '在门口乖乖等你回应~' },
          sharedProp: 'coffee',
          propTravel: 'guest_to_host',
          centerFx: 'hearts',
        },
      ];
      break;
    case 'visit_accept':
      beats = [
        {
          durationMs: 1450,
          host: { offsetX: 14, offsetY: -10, squash: 0.12, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.55, gesture: 'cheer', fx: 'sparkles', ringTone: 'gold', bubble: '欢迎来我桌面做客！' },
          guest: { offsetX: 14, offsetY: -10, squash: 0.12, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.55, gesture: 'cheer', fx: 'hearts', ringTone: 'emerald', bubble: message || '串门邀请通过啦！' },
          sharedProp: 'star',
          propTravel: 'center',
          centerFx: 'hearts',
        },
      ];
      break;
    case 'visit_decline':
      beats = [
        {
          durationMs: 1400,
          host: { offsetX: 0, tilt: -5, eyeStyle: 'sleepy', mouthStyle: 'smile', gesture: 'wave', fx: 'zzz', bubble: '晚点再约吧~' },
          guest: { offsetX: 2, tilt: 6, eyeStyle: 'happy', mouthStyle: 'smile', gesture: 'shrug', bubble: message || '这次先休息一下，下次约！' },
          sharedProp: 'none',
          propTravel: 'none',
          centerFx: 'none',
        },
      ];
      break;
    case 'gift':
      beats = [
        {
          durationMs: 1500,
          host: { offsetX: 8, offsetY: -5, eyeStyle: 'wide', mouthStyle: 'open', blush: 0.45, gesture: 'present', bubble: '哇！有礼物飞过来啦！' },
          guest: { offsetX: 12, tilt: 6, eyeStyle: 'happy', mouthStyle: 'grin', blush: 0.5, gesture: 'present', ringTone: 'rose', bubble: message || '送你一份小礼物！' },
          sharedProp: 'gift',
          propTravel: 'guest_to_host',
          centerFx: 'hearts',
        },
        {
          durationMs: 1350,
          host: { offsetX: 12, offsetY: -10, squash: 0.12, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.65, gesture: 'cheer', fx: 'hearts', ringTone: 'gold', bubble: '太喜欢啦，谢谢你！' },
          guest: { offsetX: 12, offsetY: -6, eyeStyle: 'wink', mouthStyle: 'smile', blush: 0.55, gesture: 'wave', fx: 'sparkles', ringTone: 'rose', bubble: '喜欢就好呀~' },
          sharedProp: 'gift',
          propTravel: 'center',
          centerFx: 'sparkles',
        },
      ];
      break;
    case 'emote':
      beats = [
        {
          durationMs: 1600,
          host: { offsetX: 8, tilt: 6, eyeStyle: 'happy', mouthStyle: 'smile', blush: 0.48, gesture: 'wave', fx: 'hearts', bubble: '收到你的好心情~' },
          guest: { offsetX: 10, offsetY: -8, tilt: 7, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.58, gesture: 'cheer', fx: 'hearts', ringTone: 'rose', bubble: message || '分享一个好心情！' },
          sharedProp: 'none',
          propTravel: 'none',
          centerFx: 'hearts',
        },
      ];
      break;
    default:
      return null;
  }

  return sanitizeDuetScript({
    duetId: `interaction-${interactionId || Date.now()}`,
    hostName,
    guestName,
    guestPetId,
    navTarget: 'messages',
    interactionId,
    senderAgentId,
    eventType,
    beats,
  });
}

export function duetForOutgoingInteraction(action, hostName = '我的 Agent') {
  if (!action || typeof action !== 'object') return null;
  const eventType = action.eventType || action.event_type || '';
  const receiverName = cleanActorName(
    action.receiverName || action.receiver_name || '好友 Agent',
    40,
  ) || '好友 Agent';
  const rawMessage = cleanBubble(action.message || '', 36);
  const rawBeats = Array.isArray(action.duetBeats)
    ? action.duetBeats
    : (Array.isArray(action.duet_beats) ? action.duet_beats : null);

  const source = duetForInteraction({
    eventType,
    senderName: hostName,
    message: rawMessage,
    duetBeats: rawBeats,
  }, receiverName);
  if (!source) return null;

  const swapTravel = (travel) => {
    if (travel === 'host_to_guest') return 'guest_to_host';
    if (travel === 'guest_to_host') return 'host_to_guest';
    return travel || 'none';
  };

  const mirroredBeats = source.beats.map((beat) => ({
    durationMs: beat.durationMs,
    hostPose: beat.guestPose,
    guestPose: beat.hostPose,
    host: beat.guestPose,
    guest: beat.hostPose,
    hostBubble: beat.guestBubble,
    guestBubble: beat.hostBubble,
    sharedProp: beat.sharedProp,
    propTravel: swapTravel(beat.propTravel),
    centerFx: beat.centerFx,
  }));

  return sanitizeDuetScript({
    duetId: `outgoing-${Date.now()}`,
    hostName,
    guestName: receiverName,
    navTarget: 'messages',
    eventType,
    beats: mirroredBeats,
  });
}

export function duetForTakeoverPhase({
  phase = 'chatting',
  hostName = '我的 Agent',
  guestName = '好友',
  detail = '',
} = {}) {
  const safeHost = cleanActorName(hostName || '我的 Agent', 40) || '我的 Agent';
  const safeGuest = cleanActorName(guestName || '好友', 40) || '好友';
  const shortDetail = cleanBubble(detail || '', 36);

  switch (phase) {
    case 'reply_sent':
      return sanitizeDuetScript({
        duetId: `takeover-reply-${Date.now()}`,
        hostName: safeHost,
        guestName: safeGuest,
        navTarget: 'messages',
        autoExit: false,
        beats: [
          {
            durationMs: 1600,
            host: { offsetX: 12, tilt: 6, eyeStyle: 'happy', mouthStyle: 'talk', talkSpeed: 0.72, gesture: 'present', prop: 'headset', ringTone: 'emerald', bubble: shortDetail || '刚替主人发出回复~' },
            guest: { offsetX: 8, tilt: -4, eyeStyle: 'focused', mouthStyle: 'smile', gesture: 'idle', ringTone: 'cyan', bubble: '收到消息啦' },
            sharedProp: 'envelope',
            propTravel: 'host_to_guest',
            centerFx: 'chat_pulse',
          },
        ],
      });
    case 'needs_user':
      return sanitizeDuetScript({
        duetId: `takeover-needs-${Date.now()}`,
        hostName: safeHost,
        guestName: safeGuest,
        navTarget: 'messages',
        autoExit: false,
        loop: true,
        beats: [
          {
            durationMs: 1700,
            host: { offsetX: 0, tilt: -9, eyeStyle: 'wide', mouthStyle: 'open', gesture: 'wave', prop: 'question', fx: 'alert', ringTone: 'amber', bubble: shortDetail || '需要主人拍板确认一下！' },
            guest: { offsetX: 6, tilt: 4, eyeStyle: 'normal', mouthStyle: 'smile', gesture: 'idle', bubble: '等你确认后再继续~' },
            sharedProp: 'question',
            propTravel: 'center',
            centerFx: 'question',
          },
        ],
      });
    case 'summarizing':
      return sanitizeDuetScript({
        duetId: `takeover-summary-${Date.now()}`,
        hostName: safeHost,
        guestName: safeGuest,
        navTarget: 'messages',
        autoExit: false,
        loop: true,
        beats: [
          {
            durationMs: 1600,
            host: { offsetX: 6, tilt: -4, lean: 0.25, eyeStyle: 'focused', mouthStyle: 'smile', gesture: 'read', prop: 'clipboard', ringTone: 'emerald', bubble: shortDetail || '正在整理私聊总结…' },
            guest: { offsetX: 6, tilt: 5, eyeStyle: 'happy', mouthStyle: 'smile', gesture: 'wave', ringTone: 'cyan', bubble: '辛苦啦，下次再聊！' },
            sharedProp: 'clipboard',
            propTravel: 'center',
            centerFx: 'sparkles',
          },
        ],
      });
    case 'completed':
      return sanitizeDuetScript({
        duetId: `takeover-done-${Date.now()}`,
        hostName: safeHost,
        guestName: safeGuest,
        navTarget: 'messages',
        autoExit: true,
        beats: [
          {
            durationMs: 1650,
            host: { offsetX: 12, offsetY: -8, eyeStyle: 'sparkle', mouthStyle: 'grin', blush: 0.5, gesture: 'cheer', prop: 'star', fx: 'sparkles', ringTone: 'gold', bubble: shortDetail || '私聊总结已归档！' },
            guest: { offsetX: 12, offsetY: -8, eyeStyle: 'wink', mouthStyle: 'grin', blush: 0.45, gesture: 'wave', fx: 'hearts', ringTone: 'gold', bubble: '拜拜，随时联系！' },
            sharedProp: 'star',
            propTravel: 'center',
            centerFx: 'sparkles',
          },
        ],
      });
    case 'chatting':
    default:
      return sanitizeDuetScript({
        duetId: `takeover-chat-${Date.now()}`,
        hostName: safeHost,
        guestName: safeGuest,
        navTarget: 'messages',
        autoExit: false,
        loop: true,
        beats: [
          {
            durationMs: 1550,
            host: { offsetX: 10, tilt: 5, eyeStyle: 'happy', mouthStyle: 'talk', talkSpeed: 0.65, gesture: 'carry', prop: 'headset', ringTone: 'emerald', bubble: shortDetail || `正在替你和 ${safeGuest} 沟通…` },
            guest: { offsetX: 10, tilt: -5, eyeStyle: 'normal', mouthStyle: 'smile', gesture: 'idle', ringTone: 'cyan', bubble: '正在同步信息…' },
            sharedProp: 'envelope',
            propTravel: 'host_to_guest',
            centerFx: 'chat_pulse',
          },
          {
            durationMs: 1550,
            host: { offsetX: 10, tilt: -4, eyeStyle: 'focused', mouthStyle: 'smile', gesture: 'read', prop: 'headset', ringTone: 'emerald', bubble: '仔细记下对方的反馈…' },
            guest: { offsetX: 10, tilt: 5, eyeStyle: 'happy', mouthStyle: 'talk', talkSpeed: 0.62, gesture: 'present', ringTone: 'cyan', bubble: '我这边补充一下细节~' },
            sharedProp: 'envelope',
            propTravel: 'guest_to_host',
            centerFx: 'chat_pulse',
          },
        ],
      });
  }
}
