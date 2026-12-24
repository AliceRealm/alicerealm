export const KEYBOARD_ACTION_SCENES = Object.freeze({
  Digit1: 'research_flow',
  Digit2: 'bugfix_flow',
  Digit3: 'delegated_chat_flow',
  Digit4: 'commission_delivery_flow',
  Digit5: 'needs_user_flow',
});

const MOVE_KEYS = Object.freeze({
  ArrowLeft: [-1, 0],
  KeyA: [-1, 0],
  ArrowRight: [1, 0],
  KeyD: [1, 0],
  ArrowUp: [0, -1],
  KeyW: [0, -1],
  ArrowDown: [0, 1],
  KeyS: [0, 1],
});

const SHIFT_CODES = Object.freeze(new Set(['ShiftLeft', 'ShiftRight']));

function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export class PetKeyboardController {
  constructor(handlers = {}, options = {}) {
    this.handlers = handlers && typeof handlers === 'object' ? handlers : {};
    this.tickMs = Math.max(16, Number(options.tickMs) || 33);
    this.stepPx = Math.max(2, Number(options.stepPx) || 12);
    this.dashMultiplier = Math.max(1, Number(options.dashMultiplier) || 1.75);
    this.schedule = options.schedule ?? ((fn, ms) => globalThis.setInterval(fn, ms));
    this.cancelSchedule = options.cancelSchedule ?? ((id) => globalThis.clearInterval(id));

    this.held = new Set();
    this.shiftHeld = false;
    this.moveTimer = null;
    this.lastMoveSignature = '0:0:0:0';
  }

  computeVector() {
    let x = 0;
    let y = 0;
    for (const code of this.held) {
      const dir = MOVE_KEYS[code];
      if (!dir) continue;
      x += dir[0];
      y += dir[1];
    }
    x = Math.max(-1, Math.min(1, x));
    y = Math.max(-1, Math.min(1, y));
    return { dirX: x, dirY: y, moving: x !== 0 || y !== 0, dash: this.shiftHeld };
  }

  emitMoveState() {
    const state = this.computeVector();
    const signature = `${state.moving ? 1 : 0}:${state.dirX}:${state.dirY}:${state.dash ? 1 : 0}`;
    if (signature === this.lastMoveSignature) return;
    this.lastMoveSignature = signature;
    if (typeof this.handlers.onMoveStateChange === 'function') {
      this.handlers.onMoveStateChange(state);
    }
  }

  stepMove() {
    const { dirX, dirY, moving, dash } = this.computeVector();
    if (!moving) {
      this.stopLoop();
      this.emitMoveState();
      return;
    }
    const len = Math.hypot(dirX, dirY) || 1;
    const speed = this.stepPx * (dash ? this.dashMultiplier : 1);
    const dx = Math.round((dirX / len) * speed);
    const dy = Math.round((dirY / len) * speed);
    if (typeof this.handlers.onMove === 'function') {
      this.handlers.onMove(dx, dy, { dirX, dirY, dash });
    }
  }

  ensureLoop() {
    if (this.moveTimer !== null) return;
    this.moveTimer = this.schedule(() => this.stepMove(), this.tickMs);
  }

  stopLoop() {
    if (this.moveTimer !== null) {
      this.cancelSchedule(this.moveTimer);
      this.moveTimer = null;
    }
  }

  handleKeyDown(event) {
    if (!event) return false;
    if (event.ctrlKey || event.altKey || event.metaKey) return false;
    if (isEditableTarget(event.target)) return false;

    const code = String(event.code || '');
    if (SHIFT_CODES.has(code)) {
      if (!this.shiftHeld) {
        this.shiftHeld = true;
        this.emitMoveState();
      }
      return this.held.size > 0;
    }

    if (MOVE_KEYS[code]) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const wasEmpty = this.held.size === 0;
      this.held.add(code);
      this.emitMoveState();
      if (wasEmpty) {
        this.stepMove();
      }
      this.ensureLoop();
      return true;
    }

    if (code === 'Space') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (!event.repeat && typeof this.handlers.onJump === 'function') {
        this.handlers.onJump();
      }
      return true;
    }

    const sceneKey = KEYBOARD_ACTION_SCENES[code];
    if (sceneKey) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (!event.repeat && typeof this.handlers.onScene === 'function') {
        this.handlers.onScene(sceneKey);
      }
      return true;
    }

    if (code === 'KeyE' || code === 'KeyQ') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (!event.repeat && typeof this.handlers.onWave === 'function') {
        this.handlers.onWave();
      }
      return true;
    }

    if (code === 'KeyG') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (!event.repeat && typeof this.handlers.onDuet === 'function') {
        this.handlers.onDuet();
      }
      return true;
    }

    if (code === 'Escape') {
      if (typeof this.handlers.onEscape === 'function') {
        this.handlers.onEscape();
      }
      return true;
    }

    return false;
  }

  handleKeyUp(event) {
    if (!event) return false;
    const code = String(event.code || '');
    if (SHIFT_CODES.has(code)) {
      this.shiftHeld = false;
      this.emitMoveState();
      return true;
    }
    if (MOVE_KEYS[code] && this.held.delete(code)) {
      if (this.held.size === 0) {
        this.stopLoop();
      }
      this.emitMoveState();
      return true;
    }
    return false;
  }

  releaseAll() {
    this.held.clear();
    this.shiftHeld = false;
    this.stopLoop();
    this.emitMoveState();
  }

  currentState() {
    const vector = this.computeVector();
    return {
      ...vector,
      heldKeys: [...this.held],
    };
  }

  dispose() {
    this.releaseAll();
  }
}
