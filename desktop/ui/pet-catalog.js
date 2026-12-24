export const PET_PACKAGE_VERSION = 1;

const INTERACTION_STATES = Object.freeze([
  'idle',
  'offline',
  'wave',
  'high_five',
  'visit_request',
  'visit_accept',
  'visit_decline',
  'gift',
  'emote',
  'working',
  'waiting',
  'completed',
  'blocked',
  'thinking',
  'resting',
]);

function parametricPackage(id, name, description, colors, extra = {}) {
  return Object.freeze({
    manifestVersion: PET_PACKAGE_VERSION,
    id,
    name,
    description,
    renderer: 'parametric-rig-v1',
    colors: Object.freeze(colors),
    states: Object.freeze(Object.fromEntries(INTERACTION_STATES.map((state) => [state, state]))),
    ...extra,
  });
}

export function legacyOrbitSpritePackage() {
  return Object.freeze({
    manifestVersion: PET_PACKAGE_VERSION,
    id: 'alice-orbit-sprite',
    name: 'Alice 星环（经典贴图）',
    description: '兼容 12 帧静态贴图序列渲染。',
    renderer: 'sprite-grid-v1',
    colors: Object.freeze(['#1769e0', '#e2f0ff']),
    asset: new URL('./pets/alice-orbit/sprites.png', import.meta.url).href,
    grid: Object.freeze({ columns: 4, rows: 3, cellWidth: 362, cellHeight: 362 }),
    frameDurationMs: 420,
    states: Object.freeze({
      idle: Object.freeze([0, 1, 11]),
      offline: Object.freeze([2]),
      wave: Object.freeze([3, 4]),
      high_five: Object.freeze([3, 5, 11]),
      visit_request: Object.freeze([11, 6, 11]),
      visit_accept: Object.freeze([0, 7, 11]),
      visit_decline: Object.freeze([11, 8, 11]),
      gift: Object.freeze([0, 9, 11]),
      emote: Object.freeze([0, 10, 11]),
      working: Object.freeze([1, 3, 1]),
      waiting: Object.freeze([11, 0, 11]),
      completed: Object.freeze([7, 9, 7]),
      blocked: Object.freeze([8, 2, 8]),
      thinking: Object.freeze([10, 1, 10]),
      resting: Object.freeze([2, 11, 2]),
    }),
  });
}

function orbitParametricPackage() {
  const legacy = legacyOrbitSpritePackage();
  return parametricPackage(
    'alice-orbit',
    'Alice 星环',
    '60fps 参数化星环骨骼形象，随 Agent 行为实时变化姿态与道具。',
    ['#1769e0', '#e2f0ff'],
    {
      asset: legacy.asset,
      grid: legacy.grid,
      frameDurationMs: legacy.frameDurationMs,
      states: legacy.states,
    },
  );
}

export const PET_CATALOG = Object.freeze([
  orbitParametricPackage(),
  parametricPackage('alice-blue', 'Alice 蓝', '明亮通透的晴空蓝参数化骨骼形象。', ['#0e5cd0', '#bde1ff']),
  parametricPackage('realm-night', 'Realm 夜色', '深蓝星光参数化骨骼形象，适合深色桌面。', ['#132a62', '#7aa9ff']),
]);

export const DEFAULT_PET_PREFERENCES = Object.freeze({
  petId: PET_CATALOG[0].id,
  size: 'medium',
  motion: 'full',
  animationSpeed: 1,
  agentLinkEnabled: true,
  agentController: 'auto',
  agentIdleTimeoutSeconds: 90,
  agentCompletionAlerts: true,
  agentDoNotDisturb: false,
  globalShortcutsEnabled: false,
});

const SIZES = new Set(['small', 'medium', 'large']);
const MOTION = new Set(['full', 'reduced']);

export function petPackage(id) {
  return PET_CATALOG.find((entry) => entry.id === id) ?? PET_CATALOG[0];
}

export function normalizePetPreferences(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const speed = Number(source.animationSpeed ?? source.animation_speed);
  const timeout = Number(source.agentIdleTimeoutSeconds ?? source.agent_idle_timeout_seconds);
  const controller = String(source.agentController ?? source.agent_controller ?? 'auto');
  return Object.freeze({
    petId: petPackage(source.petId ?? source.pet_id).id,
    size: SIZES.has(source.size) ? source.size : DEFAULT_PET_PREFERENCES.size,
    motion: MOTION.has(source.motion) ? source.motion : DEFAULT_PET_PREFERENCES.motion,
    animationSpeed: Number.isFinite(speed) && speed >= 0.5 && speed <= 1.5
      ? Math.round(speed * 100) / 100
      : DEFAULT_PET_PREFERENCES.animationSpeed,
    agentLinkEnabled: source.agentLinkEnabled ?? source.agent_link_enabled ?? DEFAULT_PET_PREFERENCES.agentLinkEnabled,
    agentController: controller === 'auto' || /^[A-Za-z0-9_.:-]{1,128}$/.test(controller)
      ? controller
      : DEFAULT_PET_PREFERENCES.agentController,
    agentIdleTimeoutSeconds: Number.isInteger(timeout) && timeout >= 15 && timeout <= 600
      ? timeout
      : DEFAULT_PET_PREFERENCES.agentIdleTimeoutSeconds,
    agentCompletionAlerts: source.agentCompletionAlerts ?? source.agent_completion_alerts ?? DEFAULT_PET_PREFERENCES.agentCompletionAlerts,
    agentDoNotDisturb: source.agentDoNotDisturb ?? source.agent_do_not_disturb ?? DEFAULT_PET_PREFERENCES.agentDoNotDisturb,
    globalShortcutsEnabled: Boolean(source.globalShortcutsEnabled ?? source.global_shortcuts_enabled ?? DEFAULT_PET_PREFERENCES.globalShortcutsEnabled),
  });
}

export function applyPetPreferences(root, value) {
  const preferences = normalizePetPreferences(value);
  const selectedPackage = petPackage(preferences.petId);
  root.dataset.petId = preferences.petId;
  root.dataset.petRenderer = selectedPackage.renderer;
  root.dataset.petSize = preferences.size;
  root.dataset.petMotion = preferences.motion;
  root.style.setProperty('--pet-hover-duration', `${3.2 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-blink-duration', `${5 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-pulse-duration', `${1.2 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-wave-duration', `${0.68 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-arm-duration', `${0.42 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-high-five-duration', `${0.5 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-knock-duration', `${0.46 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-celebrate-duration', `${0.6 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-gentle-no-duration', `${0.55 / preferences.animationSpeed}s`);
  root.style.setProperty('--pet-gift-duration', `${0.62 / preferences.animationSpeed}s`);
  return preferences;
}
