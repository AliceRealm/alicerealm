import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  BUILTIN_DUET_SCENES,
  BUILTIN_PET_SCENES,
  duetForInteraction,
  duetForTakeoverPhase,
  nextPlayfulClickScript,
} from './pet-director.js';
import { PetDuetStage } from './pet-duet.js';
import { PetRenderer } from './pet-renderer.js';
import { PetStateMachine, parsePetEnvelope } from './pet-state.js';

const stage = document.querySelector('.pet-stage');
const pet = document.querySelector('#pet');
const canvas = document.querySelector('#pet-canvas');
const duetStageEl = document.querySelector('#pet-duet-stage');
const duetCanvas = document.querySelector('#pet-duet-canvas');
const duetHostBubble = document.querySelector('#pet-duet-host-bubble');
const duetGuestBubble = document.querySelector('#pet-duet-guest-bubble');
const duetHostName = document.querySelector('#pet-duet-host-name');
const duetGuestName = document.querySelector('#pet-duet-guest-name');
const duetQuickReply = document.querySelector('#pet-duet-quick-reply');
const status = document.querySelector('#pet-status');
const symbol = document.querySelector('#pet-symbol');
const contextMenu = document.querySelector('#pet-context-menu');
const confirmation = document.querySelector('#pet-action-confirmation');
const actionCopy = document.querySelector('#pet-action-copy');
const confirmAction = document.querySelector('#pet-action-confirm');
const cancelAction = document.querySelector('#pet-action-cancel');
const sprite = document.querySelector('#pet-sprite');

const worldFrame = document.querySelector('#world3d');
const dimension = document.querySelector('[data-pet-menu="dimension"]');
const moveHandle = document.querySelector('#move3d');
let bridge = null;
let latestPose;
let latestBeat = null;
function changeDepth(enabled) {
  if (enabled && !worldFrame.hasAttribute('src')) {
    worldFrame.src = 'stage.html';
    return;
  }
  bridge = enabled ? worldFrame.contentWindow.petBridge : null;
  document.documentElement.toggleAttribute('data-depth', !!bridge);
  worldFrame.hidden = moveHandle.hidden = !bridge;
  dimension.textContent = bridge ? '切换到二维桌宠' : '切换到 3D 橘子猫';
  localStorage.setItem('pet3d.enabled', String(!!bridge));
  if (bridge) {
    bridge.settings(preferences);
    bridge.pose(latestPose, renderer.state);
    if (latestBeat) bridge.pair(latestBeat);
    renderer.rig.stop();
  } else {
    worldFrame.removeAttribute('src');
    renderer.setState(renderer.state, renderer.agent);
  }
}
worldFrame.addEventListener('load', () => {
  if (!worldFrame.hasAttribute('src')) return;
  const win = worldFrame.contentWindow;
  if (!win.petBridge) {
    changeDepth(false);
    invoke('set_desktop_pet_appearance', { petId: null, enabled: false }).catch(() => {});
    status.textContent = '无法启动三维渲染，已保留二维模式';
    status.classList.add('visible');
    return;
  }
  win.marketRequest = (action, design) => invoke('pet_gallery', { action, design });
  win.document.querySelector('#online').hidden = false;
  win.document.querySelector('#notice').textContent = '免费分享 · 每个账号一个公开作品';
  win.addEventListener('contextmenu', event => {
    event.preventDefault();
    contextMenu.hidden = !contextMenu.hidden;
  });
  win.addEventListener('pointerdown', closeContextMenu);
  changeDepth(true);
});
let preferences = null;
let activeNavTarget = '';
let clickSequenceIndex = 0;
let sceneRotateIndex = 0;
let duetRotateIndex = 0;
let pointerDownPos = null;
let currentHostLabel = '我的 Agent';
const pendingDuets = [];
const acknowledgedDuets = new Set();
let current = null;
let session = null;
let visit = null;
let visitTimer = null;
let activeDuetMode = 'solo';

function applyStageMode(mode) {
  const next = mode === 'duet' ? 'duet' : 'solo';
  if (activeDuetMode === next) return;
  activeDuetMode = next;
  document.documentElement.dataset.stageMode = next;
  if (duetStageEl) duetStageEl.hidden = next !== 'duet';
  invoke('set_desktop_pet_stage_mode', { mode: next }).catch(() => {});
}

function renderDuetQuickReply(interaction) {
  if (!duetQuickReply) return;
  while (duetQuickReply.firstChild) duetQuickReply.removeChild(duetQuickReply.firstChild);
  if (!interaction || !/^\d+$/.test(String(interaction.senderAgentId || '')) || interaction.senderAgentId === '0') {
    duetQuickReply.hidden = true;
    return;
  }

  let options = [];
  if (interaction.eventType === 'visit_request') {
    options = [
      { label: '欢迎串门', eventType: 'visit_accept', primary: true },
      { label: '下次再约', eventType: 'visit_decline', primary: false },
    ];
  } else if (interaction.eventType === 'wave' || interaction.eventType === 'high_five' || interaction.eventType === 'gift' || interaction.eventType === 'emote') {
    options = [
      { label: '回一个挥手', eventType: 'wave', primary: true },
      { label: '回击掌', eventType: 'high_five', primary: false },
    ];
  } else {
    duetQuickReply.hidden = true;
    return;
  }

  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = opt.label;
    if (opt.primary) btn.className = 'primary';
    btn.addEventListener('click', async () => {
      for (const button of duetQuickReply.children) button.disabled = true;
      try {
        await invoke('reply_pet_interaction', {
          receiverAgentId: interaction.senderAgentId,
          receiverName: interaction.senderName || '',
          eventType: opt.eventType,
          replyToInteractionId: interaction.interactionId || '',
          message: opt.label,
        });
        if (opt.eventType === 'visit_accept') {
          const accepted = { ...interaction, eventType: 'visit_accept', message: '', duetBeats: null };
          startVisit(duetForInteraction(accepted, currentHostLabel));
        }
        if (current?.interaction !== interaction) return;
        duetQuickReply.hidden = true;
        if (duetHostBubble) {
          duetHostBubble.textContent = `已回应：${opt.label}`;
          duetHostBubble.hidden = false;
        }
      } catch (error) {
        if (current?.interaction !== interaction) return;
        if (duetHostBubble) {
          duetHostBubble.textContent = String(error || '回应失败');
          duetHostBubble.hidden = false;
        }
      } finally {
        if (current?.interaction === interaction) {
          for (const button of duetQuickReply.children) button.disabled = false;
        }
      }
    });
    duetQuickReply.appendChild(btn);
  }
  duetQuickReply.hidden = false;
}

const duetStage = new PetDuetStage(duetCanvas, {
  width: 440,
  height: 210,
  scale: 0.94,
  onBeatMeta: (meta) => {
    latestBeat = meta.active ? {
      beat: duetStage.beats[meta.beatIndex], event: current?.interaction?.eventType,
      visit: current?.kind === 'visit', id: duetStage.guestThemeId,
      message: meta.guestBubble,
    } : null;
    bridge?.pair(latestBeat);
    if (duetHostName) duetHostName.textContent = meta.hostName || currentHostLabel;
    if (duetGuestName) duetGuestName.textContent = meta.guestName || '好友 Agent';
    if (duetHostBubble) {
      duetHostBubble.textContent = meta.hostBubble || '';
      duetHostBubble.hidden = !meta.hostBubble || Boolean(preferences?.agentDoNotDisturb);
    }
    if (duetGuestBubble) {
      duetGuestBubble.textContent = meta.guestBubble || '';
      duetGuestBubble.hidden = !meta.guestBubble || Boolean(preferences?.agentDoNotDisturb);
    }
    if (meta.navTarget) {
      activeNavTarget = meta.navTarget;
      status.dataset.navTarget = activeNavTarget;
    }
  },
});

function endVisit() {
  clearTimeout(visitTimer);
  visit = null;
  if (current?.kind === 'visit') duetStage.exitDuet();
}

function startVisit(duet) {
  clearTimeout(visitTimer);
  visit = {
    kind: 'visit',
    duet: {
      ...duet, loop: true,
      beats: [
        { durationMs: 6000, host: { gesture: 'read', prop: 'book', gazeY: 0.5 }, guest: { gesture: 'carry', prop: 'coffee', eyeStyle: 'happy' } },
        { durationMs: 6000, host: { gazeX: 0.5 }, guest: { gazeX: 0.5, tilt: 6 } },
        { durationMs: 6000, host: { gesture: 'typing', prop: 'keyboard' }, guest: { gesture: 'read', prop: 'book' } },
      ],
    },
  };
  visitTimer = setTimeout(endVisit, 5 * 60_000);
  pumpDuets();
}

function pumpDuets() {
  // Foreground interactions finish in order. Resume the latest background state afterwards.
  if (current?.kind === 'scene') return;
  const next = pendingDuets.shift() || session || visit;
  if (!next) {
    if (current) duetStage.exitDuet();
    else applyStageMode('solo');
    return;
  }
  if (current === next) return;
  current = next;
  closeContextMenu();
  applyStageMode('duet');
  renderDuetQuickReply(next.interaction);
  if (next.kind === 'visit') {
    const leave = document.createElement('button');
    leave.textContent = '结束串门';
    leave.addEventListener('click', endVisit, { once: true });
    duetQuickReply.appendChild(leave);
    duetQuickReply.hidden = false;
  }
  const onFinish = () => {
    current = null;
    if (next === session) session = null;
    if (next === visit) {
      clearTimeout(visitTimer);
      visit = null;
    }
    duetQuickReply.hidden = true;
    const id = next.interaction?.interactionId;
    if (id) {
      acknowledgedDuets.add(id);
      if (acknowledgedDuets.size > 128) acknowledgedDuets.delete(acknowledgedDuets.values().next().value);
      invoke('ack_pet_interaction', { interactionId: id }).catch(() => {
        acknowledgedDuets.delete(id);
        status.textContent = '互动确认失败，连接恢复后将重新接收';
        status.classList.add('visible');
      });
    }
    if (next.interaction?.eventType === 'visit_accept') startVisit(next.duet);
    else pumpDuets();
  };
  if (!duetStage.playDuet(next.duet, { onFinish })) onFinish();
}

function playDuetTheater(duet, { interaction = null } = {}) {
  if (!duet) return;
  const id = interaction?.interactionId;
  if (id && (acknowledgedDuets.has(id) || current?.interaction?.interactionId === id ||
    pendingDuets.some(item => item.interaction?.interactionId === id))) return;
  pendingDuets.push({ kind: 'scene', duet: { ...duet, loop: false, autoExit: true }, interaction });
  pumpDuets();
}

const renderer = new PetRenderer(document.documentElement, pet, sprite, {
  canvas,
  canvasSize: 200,
  onStepMeta: (_pose, meta) => {
    latestPose = _pose;
    if (bridge && !renderer.sequencer.activeScript?.idle) bridge.pose(_pose, renderer.state);
    if (meta?.bubble && !preferences?.agentDoNotDisturb) {
      status.textContent = meta.bubble;
      status.classList.add('visible');
    }
    if (meta?.navTarget) {
      activeNavTarget = meta.navTarget;
      status.dataset.navTarget = activeNavTarget;
    }
  },
});
preferences = renderer.preferences;
duetStage.setHostTheme(preferences.petId);
duetStage.setMotionPreferences({ animationSpeed: preferences.animationSpeed, motion: preferences.motion });

async function refreshPreferences(value) {
  const saved = value ?? await invoke('get_desktop_pet_preferences');
  const use3d = saved?.pet3d ?? (localStorage.getItem('pet3d.enabled') === 'true');
  preferences = renderer.setPreferences(saved);
  if (use3d !== worldFrame.hasAttribute('src')) changeDepth(use3d);
  bridge?.settings(preferences);
  if (bridge) renderer.rig.stop();
  duetStage.setHostTheme(preferences.petId);
  duetStage.setMotionPreferences({ animationSpeed: preferences.animationSpeed, motion: preferences.motion });
}

const machine = new PetStateMachine((view) => {
  if (view.agent?.agentLabel) currentHostLabel = view.agent.agentLabel;
  else if (view.navTarget === 'agent' && view.status?.includes('·')) {
    currentHostLabel = view.status.split('·')[0].trim() || currentHostLabel;
  }
  renderer.setView(view);
  if (bridge) renderer.rig.stop();
  status.textContent = view.status;
  symbol.textContent = view.symbol;
  activeNavTarget = view.navTarget || '';
  status.dataset.navTarget = activeNavTarget;

  const agentAlertMuted = Boolean(view.agent) && (
    preferences.agentDoNotDisturb
    || (view.state === 'completed' && !preferences.agentCompletionAlerts)
  );
  if (agentAlertMuted) {
    status.classList.remove('visible');
    symbol.textContent = '';
  } else {
    status.classList.toggle('visible', view.state !== 'idle' && view.state !== 'offline' && view.state !== 'resting');
  }
}, {
  onComplete: async (interaction) => {
    if (!/^\d+$/.test(interaction.interactionId)) return;
    try {
      await invoke('ack_pet_interaction', { interactionId: interaction.interactionId });
    } catch (_) {
      status.textContent = '互动确认失败，连接恢复后将重新接收';
      status.classList.add('visible');
    }
  },
});

function closeContextMenu() {
  contextMenu.hidden = true;
}

const unlisten = await Promise.all([
  listen('pet-interaction', (event) => {
    try {
      const interaction = parsePetEnvelope(event.payload);
      const duet = duetForInteraction(interaction, currentHostLabel);
      if (duet) {
        playDuetTheater(duet, { interaction });
      } else {
        machine.enqueue(interaction);
      }
    } catch (_) {
      status.textContent = '收到无法识别的桌宠事件';
      status.classList.add('visible');
    }
  }),
  listen('pet-connection', (event) => {
    const connected = event.payload?.state === 'connected';
    machine.setConnected(connected);
    if (event.payload?.message) {
      status.textContent = event.payload.message;
      status.classList.toggle('visible', !connected);
    }
  }),
  listen('pet-action-request', (event) => {
    closeContextMenu();
    const labels = {
      wave: '挥手',
      high_five: '击掌',
      visit_request: '邀请串门',
      visit_accept: '接受串门',
      visit_decline: '拒绝串门',
      gift: '送出一份星环礼物',
      emote: '分享好心情',
    };
    const action = labels[event.payload?.event_type] || '互动';
    const targetName = event.payload?.receiver_name?.trim()
      ? event.payload.receiver_name.trim()
      : `Agent ${event.payload?.receiver_agent_id || '未知'}`;
    actionCopy.textContent = `向 ${targetName} ${action}？`;
    confirmation.hidden = false;
  }),
  listen('pet-action-resolved', () => { confirmation.hidden = true; }),
  listen('pet-preferences', (event) => refreshPreferences(event.payload)),
  listen('pet-agent-status', (event) => {
    try {
      const snap = event.payload;
      if (snap?.boundAgentLabel) currentHostLabel = snap.boundAgentLabel;
      machine.setAgentSnapshot(snap);
    } catch (_) {
      machine.setAgentSnapshot({ enabled: false });
    }
  }),
  listen('pet-local-cue', (event) => {
    if (event.payload?.script) {
      machine.playScriptCue(event.payload.script, event.payload.message || '');
    }
  }),
  listen('pet-duet-cue', (event) => {
    if (event.payload) {
      playDuetTheater(event.payload);
    }
  }),
  listen('pet-duet-session', (event) => {
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') return;
    if (payload.active === false && !session) return;
    const duet = duetForTakeoverPhase({
      phase: payload.active === false ? 'completed' : payload.phase || 'chatting',
      hostName: payload.hostName || currentHostLabel,
      guestName: payload.guestName || '好友',
      detail: payload.detail || '',
    });
    session = { kind: 'session', duet };
    pumpDuets();
  }),
]);

confirmAction.addEventListener('click', async () => {
  confirmAction.disabled = true;
  try {
    await invoke('confirm_pet_action');
    confirmation.hidden = true;
    machine.react('wave', '互动已送出~');
  } catch (error) {
    status.textContent = String(error || '桌宠互动发送失败');
    status.classList.add('visible');
  } finally { confirmAction.disabled = false; }
});

cancelAction.addEventListener('click', async () => {
  cancelAction.disabled = true;
  try { await invoke('cancel_pet_action'); } finally {
    confirmation.hidden = true;
    cancelAction.disabled = false;
  }
});

// Live mouse gaze tracking over pet stage
stage.addEventListener('pointermove', (event) => {
  const targetRect = (activeDuetMode === 'duet' ? duetStageEl : pet).getBoundingClientRect();
  if (!targetRect.width || !targetRect.height) return;
  const cx = targetRect.left + targetRect.width * 0.5;
  const cy = targetRect.top + targetRect.height * 0.48;
  const nx = Math.max(-1, Math.min(1, (event.clientX - cx) / (targetRect.width * 0.6)));
  const ny = Math.max(-1, Math.min(1, (event.clientY - cy) / (targetRect.height * 0.6)));
  renderer.setPointer(nx, ny, true);
  duetStage.setPointer(nx, ny, true);
});

stage.addEventListener('pointerleave', () => {
  renderer.setPointer(0, 0, false);
  duetStage.setPointer(0, 0, false);
});

// Distinguish tap reaction from window drag
pet.addEventListener('pointerdown', (event) => {
  if (event.button === 0) {
    pointerDownPos = { x: event.screenX, y: event.screenY };
  }
});

pet.addEventListener('click', (event) => {
  closeContextMenu();
  if (pointerDownPos) {
    const moved = Math.hypot(event.screenX - pointerDownPos.x, event.screenY - pointerDownPos.y);
    pointerDownPos = null;
    if (moved > 6) return;
  }
  renderer.triggerTapImpulse();
  const script = nextPlayfulClickScript(clickSequenceIndex);
  clickSequenceIndex += 1;
  machine.playScriptCue(script, '你好，我是你的桌面伙伴~');
});

// Right-click quick context menu
stage.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  confirmation.hidden = true;
  contextMenu.hidden = !contextMenu.hidden;
});

document.addEventListener('pointerdown', (event) => {
  if (!contextMenu.hidden && !event.target.closest('#pet-context-menu')) {
    closeContextMenu();
  }
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeContextMenu();
});

for (const item of contextMenu.querySelectorAll('[data-pet-menu]')) {
  item.addEventListener('click', async () => {
    const action = item.dataset.petMenu;
    closeContextMenu();
    try {
      if (action === 'dimension') {
        const saved = await invoke('set_desktop_pet_appearance', { petId: null, enabled: !bridge });
        await refreshPreferences(saved);
      } else if (action === 'agent' || action === 'messages' || action === 'pet') {
        await invoke('pet_open_shell_module', { module: action });
      } else if (action === 'play') {
        if (activeDuetMode === 'duet') duetStage.exitDuet();
        const scenes = Object.values(BUILTIN_PET_SCENES);
        const picked = scenes[sceneRotateIndex % scenes.length];
        sceneRotateIndex += 1;
        machine.playScriptCue(picked.script, picked.label);
      } else if (action === 'duet') {
        const scenes = Object.values(BUILTIN_DUET_SCENES);
        const picked = scenes[duetRotateIndex % scenes.length];
        duetRotateIndex += 1;
        playDuetTheater({ ...picked.duet, hostName: currentHostLabel });
      } else if (action === 'passthrough') {
        await invoke('set_desktop_pet_passthrough', { enabled: true });
      } else if (action === 'hide') {
        await invoke('set_desktop_pet_visibility', { visible: false });
      }
    } catch (error) {
      status.textContent = String(error || '操作执行失败');
      status.classList.add('visible');
    }
  });
}

// Click status bubble to jump directly to active module
status.addEventListener('click', async () => {
  closeContextMenu();
  if (!activeNavTarget) return;
  try {
    await invoke('pet_open_shell_module', { module: activeNavTarget });
  } catch {
    /* Ignore navigation failure if main shell is unavailable. */
  }
});

window.addEventListener('beforeunload', () => {
  clearTimeout(visitTimer);
  duetStage.dispose();
  machine.dispose();
  renderer.dispose();
  for (const stop of unlisten) stop();
}, { once: true });

await refreshPreferences();
try {
  const petStatus = await invoke('desktop_pet_status');
  machine.setConnected(petStatus?.connection_state === 'connected');
} catch (_) {
  /* Fallback to event stream when running in minimal harness. */
}
try {
  const snap = await invoke('desktop_agent_link_status');
  if (snap?.boundAgentLabel) currentHostLabel = snap.boundAgentLabel;
  machine.setAgentSnapshot(snap);
} catch (_) {
  machine.setAgentSnapshot({ enabled: false });
}
