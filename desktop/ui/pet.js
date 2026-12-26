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
const contextSubmenu = document.querySelector('#pet-context-submenu');
const PET_SWITCH_OPTIONS = [
  { id: '3d-orange', label: '🧊 3D 橘子猫', pet3d: true, petId: null },
  { id: 'alice-orbit', label: '✨ 2D Alice 星环', pet3d: false, petId: 'alice-orbit' },
  { id: 'alice-blue', label: '💧 2D Alice 蓝', pet3d: false, petId: 'alice-blue' },
  { id: 'realm-night', label: '🌙 2D Realm 夜色', pet3d: false, petId: 'realm-night' },
  { id: 'ginger-cat', label: '🐱 2D 橘子猫', pet3d: false, petId: 'ginger-cat' },
  { id: 'mint-bunny', label: '🐰 2D 薄荷兔', pet3d: false, petId: 'mint-bunny' },
];
const PET_INTERACT_ITEMS = [
  { action: 'pet', label: '🐾 摸摸' },
  { action: 'spin', label: '🔄 转一圈' },
  { action: 'jump', label: '⬆️ 跳一跳' },
  { action: 'ball', label: '🧶 抛球' },
  { action: 'fish', label: '🐟 喂鱼' },
  { action: 'nap', label: '😴 睡觉' },
  { action: 'stretch', label: '🧘 伸懒腰' },
  { action: 'room', label: '🏡 小屋' },
  { action: 'read', label: '🔍 查资料' },
  { action: 'work', label: '💻 写代码' },
  { action: 'chat', label: '💬 聊私信' },
  { action: 'ask', label: '🙋 求确认' },
  { action: 'done', label: '🎉 庆祝完成' },
  { action: 'demo', label: '▶️ 完整演示' },
  { action: 'reset', label: '🏠 归位' },
  { divider: '好友互动' },
  { action: 'duet_chase', label: '🏃 追逐' },
  { action: 'duet_hug', label: '🤗 拥抱' },
  { action: 'duet_share', label: '🎁 送礼' },
  { action: 'duet_collab', label: '🤝 协作交付' },
  { action: 'duet_visit', label: '🏡 好友串门' },
  { action: 'duet_high_five', label: '🙌 一起击掌' },
  { action: 'duet_lift', label: '🏆 举高高' },
  { action: 'duet_stop', label: '⏹ 结束互动' },
];
const confirmation = document.querySelector('#pet-action-confirmation');
const actionCopy = document.querySelector('#pet-action-copy');
const confirmAction = document.querySelector('#pet-action-confirm');
const cancelAction = document.querySelector('#pet-action-cancel');
const sprite = document.querySelector('#pet-sprite');

const worldFrame = document.querySelector('#world3d');
let bridge = null;
let latestPose;
let latestBeat = null;
function changeDepth(enabled) {
  if (enabled && !worldFrame.hasAttribute('src')) {
    // Give WebGL a real viewport before the stage initializes its camera.
    worldFrame.hidden = false;
    worldFrame.src = 'stage.html';
    return;
  }
  bridge = enabled ? worldFrame.contentWindow.petBridge : null;
  document.documentElement.toggleAttribute('data-depth', !!bridge);
  worldFrame.hidden = !bridge;
  localStorage.setItem('pet3d.enabled', String(!!bridge));
  if (bridge) {
    bridge.settings(preferences);
    bridge.pose(latestPose, renderer.state);
    if (latestBeat) bridge.pair(latestBeat);
    renderer.rig.stop();
  } else {
    worldFrame.removeAttribute('src');
    if (activeDuetMode === 'duet' && !duetStage.active) applyStageMode('solo');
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
  win.dragPet = (dx, dy) => {
    pendingDx += Math.round(dx);
    pendingDy += Math.round(dy);
    flushPetMove();
  };
  win.openPetChat = () => {
    closeContextMenu();
    invoke('pet_open_shell_module', { module: 'agent' }).catch(() => {});
  };
  win.onPairModeChange = (paired) => {
    if (!duetStage.active) applyStageMode(paired ? 'duet' : 'solo', { keepDuetElHidden: true });
  };
  win.addEventListener('keydown', e => {
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (/^(Arrow|Key[WASDEG]$|Space$|Digit[1-5]$|Shift|Escape$)/.test(e.code)) {
      keyboard.handleKeyDown(e);
    }
  });
  win.addEventListener('keyup', e => keyboard.handleKeyUp(e));
  win.addEventListener('blur', () => keyboard.releaseAll());
  win.addEventListener('pointerdown', (e) => {
    pauseWalk();
    if (e.button === 0) closeContextMenu();
  });
  win.marketRequest = (action, design) => invoke('pet_gallery', { action, design });
  win.document.querySelector('#online').hidden = false;
  win.document.querySelector('#notice').textContent = '免费分享 · 每个账号一个公开作品';
  win.addEventListener('contextmenu', event => {
    event.preventDefault();
    toggleContextMenu();
  });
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
let pendingOutgoingAction = null;
let activeDuetMode = 'solo';

function syncStagePowerState() {
  if (document.hidden) {
    renderer.setPaused(true);
    duetStage.setPaused(true);
    return;
  }
  const inDuet = activeDuetMode === 'duet';
  renderer.setPaused(inDuet);
  duetStage.setPaused(!inDuet);
}

function applyStageMode(mode, { keepDuetElHidden = false } = {}) {
  const next = mode === 'duet' ? 'duet' : 'solo';
  if (activeDuetMode === next) return;
  activeDuetMode = next;
  document.documentElement.dataset.stageMode = next;
  if (duetStageEl) duetStageEl.hidden = keepDuetElHidden || next !== 'duet';
  syncStagePowerState();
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
        const replyDuet = duetForOutgoingInteraction({
          eventType: opt.eventType,
          receiverName: interaction.senderName || '',
          message: opt.label,
        }, currentHostLabel);
        if (replyDuet) {
          playDuetTheater(replyDuet, { update: duetStage.active });
        } else if (duetHostBubble) {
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
  height: 256,
  scale: 0.84,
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
  pauseWalk();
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

let activeSubmenuKey = null;
let submenuCloseTimer = null;

function clearSubmenuCloseTimer() {
  if (submenuCloseTimer) {
    clearTimeout(submenuCloseTimer);
    submenuCloseTimer = null;
  }
}

function scheduleSubmenuClose() {
  clearSubmenuCloseTimer();
  submenuCloseTimer = setTimeout(closeContextSubmenu, 140);
}

function closeContextSubmenu() {
  clearSubmenuCloseTimer();
  activeSubmenuKey = null;
  contextSubmenu.hidden = true;
  contextSubmenu.replaceChildren();
  for (const trigger of contextMenu.querySelectorAll('[data-pet-submenu]')) {
    trigger.classList.remove('active');
    trigger.setAttribute('aria-expanded', 'false');
  }
}

function openContextSubmenu(groupKey, triggerEl) {
  clearSubmenuCloseTimer();
  if (groupKey !== 'switch' && groupKey !== 'interact') return;
  activeSubmenuKey = groupKey;
  contextSubmenu.replaceChildren();
  if (groupKey === 'switch') {
    const activePetId = preferences?.petId || 'alice-orbit';
    for (const opt of PET_SWITCH_OPTIONS) {
      const isSelected = opt.pet3d ? Boolean(bridge) : (!bridge && activePetId === opt.petId);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.petSwitch = opt.id;
      btn.classList.toggle('selected', isSelected);
      btn.textContent = isSelected ? `✓ ${opt.label}` : opt.label;
      btn.addEventListener('click', async () => {
        closeContextMenu();
        try {
          const saved = await invoke('set_desktop_pet_appearance', { petId: opt.petId, enabled: opt.pet3d });
          await refreshPreferences(saved);
        } catch (error) {
          status.textContent = String(error || '切换桌宠失败');
          status.classList.add('visible');
        }
      });
      contextSubmenu.appendChild(btn);
    }
  } else {
    for (const item of PET_INTERACT_ITEMS) {
      if (item.divider) {
        const divider = document.createElement('div');
        divider.className = 'submenu-divider';
        divider.setAttribute('role', 'presentation');
        divider.textContent = item.divider;
        contextSubmenu.appendChild(divider);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.petSubmenuAction = item.action;
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        closeContextMenu();
        runPresetAction(item.action);
      });
      contextSubmenu.appendChild(btn);
    }
  }
  const activeTrigger = triggerEl || contextMenu.querySelector(`[data-pet-submenu="${groupKey}"]`);
  for (const trigger of contextMenu.querySelectorAll('[data-pet-submenu]')) {
    const matched = trigger.dataset.petSubmenu === groupKey;
    trigger.classList.toggle('active', matched);
    trigger.setAttribute('aria-expanded', String(matched));
  }
  contextSubmenu.hidden = false;
  if (activeTrigger) {
    const desiredTop = activeTrigger.offsetTop + contextMenu.offsetTop - 5;
    const maxTop = Math.max(10, stage.clientHeight - contextSubmenu.offsetHeight - 10);
    contextSubmenu.style.top = `${Math.max(10, Math.min(desiredTop, maxTop))}px`;
  } else {
    contextSubmenu.style.top = '12px';
  }
}

function toggleContextMenu() {
  confirmation.hidden = true;
  const shouldOpen = contextMenu.hidden;
  contextMenu.hidden = !shouldOpen;
  closeContextSubmenu();
}

function closeContextMenu() {
  contextMenu.hidden = true;
  closeContextSubmenu();
}

function runPresetAction(action, enabled) {
  const key = String(action || '').trim();
  if (!key) return;
  if (key === 'roam') {
    roaming = Boolean(enabled);
    localStorage.setItem('pet.roam', roaming ? 'on' : 'off');
    updateRoamLabel();
    pauseWalk();
    if (roaming) {
      retrying = false;
      walkTimer = setTimeout(beginWalk, 1800);
    }
    return;
  }
  if (bridge?.perform) {
    const map3d = {
      chat: 'work',
      duet_chase: 'chase',
      duet_hug: 'hug',
      duet_share: 'share',
      duet_collab: 'collab',
      duet_visit: 'visit',
      duet_high_five: 'five',
      duet_lift: 'hug',
      duet_stop: 'idle',
      wardrobe: 'wardrobe',
    };
    bridge.perform(map3d[key] || key);
    return;
  }
  if (key === 'wardrobe') {
    status.textContent = '请先开启 3D 橘子猫模式';
    status.classList.add('visible');
    return;
  }
  if (key === 'duet_stop') {
    if (activeDuetMode === 'duet') duetStage.exitDuet();
    return;
  }
  const duetMap = {
    duet_chase: 'duet_chat',
    duet_hug: 'duet_visit',
    duet_share: 'duet_high_five',
    duet_collab: 'duet_deliver',
    duet_visit: 'duet_visit',
    duet_high_five: 'duet_high_five',
    duet_lift: 'duet_lift_friend',
  };
  if (duetMap[key]) {
    const scene = BUILTIN_DUET_SCENES[duetMap[key]];
    if (scene) playDuetTheater({ ...scene.duet, hostName: currentHostLabel });
    return;
  }
  if (activeDuetMode === 'duet') duetStage.exitDuet();
  const workMap = {
    read: 'research',
    work: 'debug',
    chat: 'takeover_chat',
    ask: 'confirm_needed',
    done: 'deliver',
    demo: 'deliver',
  };
  if (workMap[key]) {
    const scene = BUILTIN_PET_SCENES[workMap[key]];
    if (scene) machine.playScriptCue(scene.script, scene.label);
    return;
  }
  const soloScripts = {
    pet: { steps: [{ durationMs: 900, offsetY: -10, scale: 1.08, gesture: 'cheer', eyeStyle: 'happy', emojiProp: '💕', bubble: '呼噜噜~ 好舒服' }] },
    spin: { steps: [{ durationMs: 1000, offsetY: -22, spin: 360, scale: 1.1, gesture: 'cheer', emojiProp: '✨', bubble: '转一圈！' }] },
    jump: { steps: [{ durationMs: 700, offsetY: -44, scale: 1.08, gesture: 'cheer', bubble: '跳起来！' }] },
    ball: { steps: [{ durationMs: 950, offsetX: 18, offsetY: -28, spin: 180, gesture: 'high_five', emojiProp: '🧶', bubble: '追球球！' }] },
    fish: { steps: [{ durationMs: 1100, offsetY: -8, scale: 1.06, gesture: 'cheer', eyeStyle: 'sparkle', emojiProp: '🐟', bubble: '啊呜真香~' }] },
    stretch: { steps: [{ durationMs: 1100, offsetY: -16, scale: 1.12, gesture: 'rest', eyeStyle: 'sleepy', bubble: '伸个大懒腰~' }] },
    room: { steps: [{ durationMs: 800, offsetY: -6, gesture: 'inspect', emojiProp: '🏡', bubble: '3D 模式下可以打开小屋哦~' }] },
  };
  if (key === 'nap') {
    machine.playScriptCue({ steps: [{ durationMs: 2200, offsetY: 6, scale: 0.94, gesture: 'rest', eyeStyle: 'sleepy', emojiProp: '💤', bubble: '小睡一会~' }] }, '小睡一会~');
    return;
  }
  if (key === 'reset') {
    renderer.stopScript();
    status.textContent = '';
    status.classList.remove('visible');
    return;
  }
  if (soloScripts[key]) {
    machine.playScriptCue(soloScripts[key], soloScripts[key].steps[0].bubble);
  }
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
    pendingOutgoingAction = event.payload || null;
    actionCopy.textContent = `向 ${targetName} ${action}？`;
    confirmation.hidden = false;
  }),
  listen('pet-action-resolved', (event) => {
    confirmation.hidden = true;
    const sent = Boolean(event.payload?.sent);
    const resolvedAction = event.payload?.action || pendingOutgoingAction;
    pendingOutgoingAction = null;
    if (sent && resolvedAction) {
      const outgoingDuet = duetForOutgoingInteraction(resolvedAction, currentHostLabel);
      if (outgoingDuet) {
        playDuetTheater(outgoingDuet);
      } else {
        machine.react('wave', '互动已送出~');
      }
    }
  }),
  listen('pet-preferences', (event) => refreshPreferences(event.payload)),
  listen('pet-account-reset', (event) => {
    closeContextMenu();
    if (duetStage.active) duetStage.exitDuet();
    confirmation.hidden = true;
    if (duetQuickReply) duetQuickReply.hidden = true;
    pendingOutgoingAction = null;
    pendingDuetInteraction = null;
    currentHostLabel = event.payload?.agentName?.trim() || 'Alice';
    machine.setAgentSnapshot({ enabled: false });
    status.textContent = '';
    status.classList.remove('visible');
    refreshPreferences().catch(() => {});
  }),
  listen('pet-preset-action', (event) => {
    runPresetAction(event.payload?.action, event.payload?.enabled);
  }),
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
  listen('pet-global-shortcut', (event) => {
    const action = event.payload?.action;
    if (action === 'focus_keyboard') {
      pet?.focus?.();
      stage?.classList.add('keyboard-active');
      renderer.triggerTapImpulse();
      status.textContent = '键盘操控已就绪：WASD移动 · 空格跳 · 1-5动作 · G小剧场';
      status.classList.add('visible');
    } else if (action === 'play' || action === 'play_scene') {
      if (bridge?.perform) {
        const scenes3d = ['pet', 'spin', 'jump', 'ball', 'fish', 'read', 'work', 'done'];
        runPresetAction(scenes3d[sceneRotateIndex % scenes3d.length]);
        sceneRotateIndex += 1;
      } else {
        if (activeDuetMode === 'duet') duetStage.exitDuet();
        const scenes = Object.values(BUILTIN_PET_SCENES);
        const picked = scenes[sceneRotateIndex % scenes.length];
        sceneRotateIndex += 1;
        machine.playScriptCue(picked.script, picked.label);
      }
    } else if (action === 'duet' || action === 'toggle_duet') {
      if (bridge?.perform) {
        if (activeDuetMode === 'duet') {
          bridge.perform('idle');
        } else {
          const pairs3d = ['chase', 'hug', 'share', 'collab', 'visit', 'five'];
          bridge.perform(pairs3d[duetRotateIndex % pairs3d.length]);
          duetRotateIndex += 1;
        }
      } else if (activeDuetMode === 'duet') {
        duetStage.exitDuet();
      } else {
        const scenes = Object.values(BUILTIN_DUET_SCENES);
        const picked = scenes[duetRotateIndex % scenes.length];
        duetRotateIndex += 1;
        playDuetTheater({ ...picked.duet, hostName: currentHostLabel });
      }
    } else if (action === 'passthrough') {
      const enabled = Boolean(event.payload?.enabled);
      status.textContent = enabled
        ? '已开启鼠标穿透（Ctrl+Alt+T 恢复）'
        : '已恢复拖动与键盘操控';
      status.classList.add('visible');
    }
  }),
  listen('pet-3d-wardrobe', (event) => {
    if (bridge?.wardrobe && event.payload) {
      bridge.wardrobe(event.payload);
    }
  }),
]);

confirmAction.addEventListener('click', async () => {
  confirmAction.disabled = true;
  try {
    await invoke('confirm_pet_action');
    confirmation.hidden = true;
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

let lastFacing = 1;
let moveInFlight = false;
let pendingDx = 0;
let pendingDy = 0;

function flushPetMove() {
  if (moveInFlight || (pendingDx === 0 && pendingDy === 0)) return;
  const dx = Math.max(-80, Math.min(80, Math.round(pendingDx)));
  const dy = Math.max(-80, Math.min(80, Math.round(pendingDy)));
  pendingDx -= dx;
  pendingDy -= dy;
  moveInFlight = true;
  invoke('move_desktop_pet_by', { dx, dy })
    .catch(() => {})
    .finally(() => {
      moveInFlight = false;
      if (pendingDx !== 0 || pendingDy !== 0) flushPetMove();
    });
}

// Move the small native window, leaving the rest of the desktop clickable.
const roamItem = contextMenu.querySelector('[data-pet-menu="roam"]');
let roaming = localStorage.getItem('pet.roam') !== 'off';
let walkTimer;
let walking = false;
function updateRoamLabel() {
  if (roamItem) roamItem.textContent = roaming ? '暂停全屏漫游' : '开启全屏漫游';
}
function pauseWalk() {
  clearTimeout(walkTimer);
  if (walking) {
    walking = false;
    bridge?.stride(0);
    if (!bridge) renderer.clearKeyboardPose();
  }
  if (roaming) walkTimer = setTimeout(beginWalk, 9000 + Math.random() * 12000);
}
function canWalk() {
  const script = renderer.sequencer.activeScript;
  // Connection retries are background activity, even when the provider reports a blocked task.
  const retrying = ['thinking', 'blocked'].includes(renderer.state) &&
    /^(正在连接 |等待本机客户端)/.test(renderer.agent?.detail || '');
  return roaming && !document.hidden && preferences.motion !== 'reduced' &&
    !preferences.agentDoNotDisturb && activeDuetMode === 'solo' &&
    contextMenu.hidden && confirmation.hidden && !stage.matches(':hover') &&
    !keyboard.held.size && (!script || script.idle) &&
    (retrying || ['idle','offline'].includes(renderer.state)) &&
    (bridge ? bridge.canRoam(retrying) : !worldFrame.hasAttribute('src'));
}
function beginWalk() {
  if (!canWalk()) return pauseWalk();
  walking = true;
  let dx = Math.random() < .5 ? -3 : 3;
  let dy = Math.floor(Math.random() * 5) - 2;
  let prev;
  let facing;
  const end = performance.now() + 2200 + Math.random() * 2600;
  function step() {
    if (!walking || performance.now() >= end || !canWalk()) return pauseWalk();
    // Stay in the current work area during idle walks, including offset monitors.
    const { availLeft, availTop, availWidth, availHeight } = window.screen;
    if (window.screenX + dx < availLeft) dx = Math.abs(dx);
    else if (window.screenX + outerWidth + dx > availLeft + availWidth) dx = -Math.abs(dx);
    if (window.screenY + dy < availTop) dy = Math.abs(dy);
    else if (window.screenY + outerHeight + dy > availTop + availHeight) dy = -Math.abs(dy);
    if (bridge) bridge.stride(Math.sign(dx));
    else if (facing !== Math.sign(dx)) {
      facing = Math.sign(dx);
      renderer.setFacing(facing);
      renderer.setKeyboardPose({lean:.16,bounceAmp:4,bounceRate:2,gesture:'carry',gazeX:.5});
    }
    invoke('move_desktop_pet_by', { dx, dy }).then(pos => {
      if (!walking) return;
      if (prev && pos) {
        if (prev[0] === pos[0]) dx = -dx;
        if (prev[1] === pos[1]) dy = -dy;
      }
      prev = pos;
      walkTimer = setTimeout(step, 40);
    }).catch(pauseWalk);
  }
  step();
}
updateRoamLabel();
stage.addEventListener('pointerdown', pauseWalk);
const keyboard = new PetKeyboardController({
  onMove: (dx, dy, { dirX }) => {
    if (dirX) {
      lastFacing = dirX < 0 ? -1 : 1;
      renderer.setFacing(lastFacing);
    }
    pendingDx += dx;
    pendingDy += dy;
    flushPetMove();
  },
  onMoveStateChange: ({ moving, dirX, dirY, dash }) => {
    if (moving) pauseWalk();
    bridge?.stride(moving ? dirX || lastFacing : 0);
    stage?.classList.toggle('keyboard-active', moving);
    if (moving) {
      if (dirX) {
        lastFacing = dirX < 0 ? -1 : 1;
        renderer.setFacing(lastFacing);
      }
      renderer.setKeyboardPose({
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
      renderer.clearKeyboardPose();
    }
  },
  onJump: () => {
    if (bridge?.perform) {
      bridge.perform('jump');
      return;
    }
    renderer.triggerTapImpulse();
    machine.playScriptCue({
      steps: [
        {
          durationMs: 480,
          offsetY: -18,
          squash: 0.16,
          tilt: 4,
          eyeStyle: 'sparkle',
          mouthStyle: 'grin',
          blush: 0.5,
          gesture: 'cheer',
          prop: 'star',
          fx: 'orbit_burst',
          ringTone: 'gold',
          ringSpeed: 2.6,
          bubble: '起跳~！',
        },
        {
          durationMs: 360,
          offsetY: 0,
          squash: -0.06,
          eyeStyle: 'happy',
          mouthStyle: 'smile',
          gesture: 'idle',
        },
      ],
    }, '起跳~！', '⭐');
  },
  onScene: (sceneKey) => {
    if (bridge?.perform) {
      const sceneMap = {
        research: 'read',
        debug: 'work',
        takeover_chat: 'work',
        confirm_needed: 'ask',
        deliver: 'done',
      };
      bridge.perform(sceneMap[sceneKey] || 'work');
      return;
    }
    const scene = BUILTIN_PET_SCENES[sceneKey];
    if (!scene?.script) return;
    if (activeDuetMode === 'duet') duetStage.exitDuet();
    machine.playScriptCue(scene.script, scene.label);
  },
  onWave: () => {
    if (bridge?.perform) {
      bridge.perform('pet');
      return;
    }
    if (activeDuetMode === 'duet') duetStage.exitDuet();
    machine.playScriptCue({
      steps: [
        {
          durationMs: 750,
          tilt: -8,
          offsetY: -6,
          eyeStyle: 'happy',
          mouthStyle: 'grin',
          blush: 0.48,
          gesture: 'wave',
          tempo: 1.7,
          fx: 'sparkles',
          bubble: '嗨！收到键盘招呼啦~',
        },
      ],
    }, '嗨！收到键盘招呼啦~', '👋');
  },
  onDuet: () => {
    if (bridge?.perform) {
      if (activeDuetMode === 'duet') {
        bridge.perform('idle');
      } else {
        const pairs3d = ['chase', 'hug', 'share', 'collab', 'visit', 'five'];
        bridge.perform(pairs3d[duetRotateIndex % pairs3d.length]);
        duetRotateIndex += 1;
      }
      return;
    }
    if (activeDuetMode === 'duet') {
      duetStage.exitDuet();
      return;
    }
    const scenes = Object.values(BUILTIN_DUET_SCENES);
    const picked = scenes[duetRotateIndex % scenes.length];
    duetRotateIndex += 1;
    playDuetTheater({ ...picked.duet, hostName: currentHostLabel });
  },
  onEscape: () => {
    if (!contextMenu.hidden) {
      closeContextMenu();
      return;
    }
    if (bridge?.perform) {
      bridge.perform('idle');
      return;
    }
    if (activeDuetMode === 'duet') {
      duetStage.exitDuet();
      return;
    }
    renderer.stopScript();
    stage?.classList.remove('keyboard-active');
  },
});

pet.addEventListener('click', (event) => {
  closeContextMenu();
  pet.focus();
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

pet.addEventListener('dblclick', () => {
  closeContextMenu();
  invoke('pet_open_shell_module', { module: 'agent' }).catch(() => {});
});

duetStageEl?.addEventListener('click', () => {
  pet.focus();
});

pet.addEventListener('focus', () => {
  stage?.classList.add('keyboard-active');
});

pet.addEventListener('blur', () => {
  keyboard.releaseAll();
  stage?.classList.remove('keyboard-active');
});

// Right-click quick context menu
stage.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  toggleContextMenu();
});

document.addEventListener('pointerdown', (event) => {
  if (!contextMenu.hidden && !event.target.closest('#pet-context-menu, #pet-context-submenu')) {
    closeContextMenu();
  }
});

window.addEventListener('keydown', (event) => {
  keyboard.handleKeyDown(event);
});

window.addEventListener('keyup', (event) => {
  keyboard.handleKeyUp(event);
});

window.addEventListener('blur', () => {
  keyboard.releaseAll();
  stage?.classList.remove('keyboard-active');
});

document.addEventListener('visibilitychange', () => {
  syncStagePowerState();
});

for (const trigger of contextMenu.querySelectorAll('[data-pet-submenu]')) {
  const groupKey = trigger.dataset.petSubmenu;
  trigger.addEventListener('mouseenter', () => {
    openContextSubmenu(groupKey, trigger);
  });
  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (activeSubmenuKey === groupKey && !contextSubmenu.hidden) {
      closeContextSubmenu();
    } else {
      openContextSubmenu(groupKey, trigger);
    }
  });
}

contextSubmenu.addEventListener('mouseenter', clearSubmenuCloseTimer);
contextSubmenu.addEventListener('mouseleave', scheduleSubmenuClose);
contextMenu.addEventListener('mouseleave', scheduleSubmenuClose);

for (const item of contextMenu.querySelectorAll('[data-pet-menu]')) {
  item.addEventListener('mouseenter', () => {
    closeContextSubmenu();
  });
  item.addEventListener('click', async () => {
    const action = item.dataset.petMenu;
    closeContextMenu();
    try {
      if (action === 'roam') {
        roaming = !roaming;
        localStorage.setItem('pet.roam', roaming ? 'on' : 'off');
        updateRoamLabel();
        pauseWalk();
        if (roaming) {
          clearTimeout(walkTimer);
          walkTimer = setTimeout(beginWalk, 1800);
        }
      } else if (action === 'dimension') {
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
  clearTimeout(walkTimer);
  keyboard.dispose();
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
syncStagePowerState();
