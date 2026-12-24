import {
  DEFAULT_PET_PREFERENCES,
  applyPetPreferences,
  normalizePetPreferences,
  petPackage,
} from './pet-catalog.js';
import { PetActionSequencer } from './pet-director.js';
import { PetRig } from './pet-rig.js';

export class PetRenderer {
  constructor(root, pet, sprite, options = {}) {
    this.root = root;
    this.pet = pet;
    this.sprite = sprite;
    this.canvas = options.canvas ?? (typeof pet?.querySelector === 'function' ? pet.querySelector('canvas') : null);
    this.packageResolver = options.packageResolver ?? petPackage;
    this.onStepMeta = options.onStepMeta ?? null;
    this.schedule = options.schedule ?? ((fn, ms) => globalThis.setInterval(fn, ms));
    this.cancelSchedule = options.cancelSchedule ?? ((id) => globalThis.clearInterval(id));
    this.timeoutSchedule = options.timeoutSchedule ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.cancelTimeout = options.cancelTimeout ?? ((id) => globalThis.clearTimeout(id));
    this.timer = null;
    this.frameIndex = 0;
    this.state = 'offline';
    this.agent = null;
    this.paused = false;
    this.pointerActive = false;
    this.keyboardActive = false;
    this.preferences = DEFAULT_PET_PREFERENCES;

    this.rig = new PetRig(this.canvas, {
      size: options.canvasSize || 200,
      requestFrame: options.requestFrame,
      cancelFrame: options.cancelFrame,
    });
    this.sequencer = new PetActionSequencer(
      (pose, meta) => {
        this.rig.setPose(pose);
        this.updateAdaptiveFps();
        if (typeof this.onStepMeta === 'function') {
          this.onStepMeta(pose, meta);
        }
      },
      {
        schedule: this.timeoutSchedule,
        cancelSchedule: this.cancelTimeout,
        enableIdleMicro: options.enableIdleMicro !== false,
      },
    );

    this.package = this.packageResolver(this.preferences.petId);
    this.setPreferences(this.preferences);
  }

  setPreferences(value) {
    this.preferences = normalizePetPreferences(value);
    this.package = this.packageResolver(this.preferences.petId);
    applyPetPreferences(this.root, this.preferences);
    this.root.dataset.petRenderer = this.package.renderer;

    this.rig.setTheme(this.package.id);
    this.rig.setMotionPreferences(this.preferences);
    this.sequencer.setMotionPreferences(this.preferences);

    if (this.sprite?.style) {
      this.sprite.style.backgroundImage = this.package.renderer === 'sprite-grid-v1'
        ? `url("${this.package.asset}")`
        : '';
    }
    this.setState(this.state, this.agent);
    return this.preferences;
  }

  setView(view = {}) {
    const nextState = view.state || 'idle';
    const nextAgent = view.agent || null;
    this.setState(nextState, nextAgent);
    if (view.script && this.package.renderer === 'parametric-rig-v1') {
      this.playScript(view.script);
    }
  }

  setState(state, agent = null) {
    this.stop();
    this.agent = agent;
    this.state = this.package.states[state] ? state : 'idle';
    if (this.pet?.dataset) {
      this.pet.dataset.state = this.state;
      this.pet.dataset.activity = agent?.activityKind || '';
    }

    if (this.package.renderer === 'parametric-rig-v1') {
      this.sequencer.setBaseState(this.state, agent);
      this.updateAdaptiveFps();
      if (!this.paused && !this.rig.reducedMotion) this.rig.start();
      else if (!this.paused) this.rig.draw();
      return;
    }

    this.rig.stop();
    if (this.package.renderer !== 'sprite-grid-v1') return;

    const frames = this.package.states[this.state];
    this.frameIndex = 0;
    this.renderFrame(frames[0]);
    if (this.paused || frames.length < 2 || this.preferences.motion === 'reduced') return;
    const delay = Math.max(120, this.package.frameDurationMs / this.preferences.animationSpeed);
    this.timer = this.schedule(() => {
      this.frameIndex = (this.frameIndex + 1) % frames.length;
      this.renderFrame(frames[this.frameIndex]);
    }, delay);
  }

  updateAdaptiveFps() {
    const lowActivityState = this.state === 'idle' || this.state === 'offline' || this.state === 'resting';
    const calm = !this.sequencer.activeScript && !this.pointerActive && !this.keyboardActive && lowActivityState;
    this.rig.setTargetFps(calm ? 20 : 60);
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.rig.setPaused(this.paused);
    if (this.paused) {
      this.stop();
    } else if (this.package.renderer === 'sprite-grid-v1') {
      this.setState(this.state, this.agent);
    }
  }

  playScript(script, options = {}) {
    if (this.package.renderer !== 'parametric-rig-v1') return false;
    const ok = this.sequencer.playScript(script, options);
    if (ok) {
      this.updateAdaptiveFps();
      this.rig.triggerImpulse({ offsetY: -6, squash: 0.1 });
      if (!this.paused && !this.rig.reducedMotion) this.rig.start();
      else if (!this.paused) this.rig.draw();
    }
    return ok;
  }

  setPointer(normX, normY, active = true) {
    this.pointerActive = Boolean(active);
    this.rig.setPointer(normX, normY, active);
    this.updateAdaptiveFps();
  }

  setFacing(dir) {
    this.rig.setFacing(dir);
  }

  setKeyboardPose(pose) {
    if (this.package.renderer !== 'parametric-rig-v1') return;
    this.keyboardActive = true;
    this.rig.setPose(pose);
    this.updateAdaptiveFps();
    if (!this.paused && !this.rig.reducedMotion) this.rig.start();
    else if (!this.paused) this.rig.draw();
  }

  clearKeyboardPose() {
    if (this.package.renderer !== 'parametric-rig-v1') return;
    this.keyboardActive = false;
    if (!this.sequencer.activeScript) {
      this.rig.setPose(this.sequencer.basePose);
    }
    this.updateAdaptiveFps();
  }

  stopScript() {
    if (this.package.renderer !== 'parametric-rig-v1') return;
    this.sequencer.stopScript();
    this.updateAdaptiveFps();
  }

  triggerTapImpulse() {
    this.rig.setTargetFps(60);
    this.rig.triggerImpulse({ offsetY: -11, squash: 0.17 });
  }

  renderFrame(frame) {
    if (!this.sprite?.style || !this.package.grid) return;
    const { columns, rows } = this.package.grid;
    const column = frame % columns;
    const row = Math.floor(frame / columns);
    this.sprite.style.backgroundSize = `${columns * 100}% ${rows * 100}%`;
    this.sprite.style.backgroundPosition = `${column * 100 / (columns - 1)}% ${row * 100 / (rows - 1)}%`;
  }

  stop() {
    if (this.timer !== null) this.cancelSchedule(this.timer);
    this.timer = null;
  }

  dispose() {
    this.stop();
    this.sequencer.dispose();
    this.rig.dispose();
  }
}
