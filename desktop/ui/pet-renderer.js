import {
  DEFAULT_PET_PREFERENCES,
  applyPetPreferences,
  normalizePetPreferences,
  petPackage,
} from './pet-catalog.js';

export class PetRenderer {
  constructor(root, pet, sprite, options = {}) {
    this.root = root;
    this.pet = pet;
    this.sprite = sprite;
    this.schedule = options.schedule ?? setInterval;
    this.cancelSchedule = options.cancelSchedule ?? clearInterval;
    this.timer = null;
    this.frameIndex = 0;
    this.state = 'offline';
    this.preferences = DEFAULT_PET_PREFERENCES;
    this.package = petPackage(this.preferences.petId);
    this.setPreferences(this.preferences);
  }

  setPreferences(value) {
    this.preferences = normalizePetPreferences(value);
    this.package = petPackage(this.preferences.petId);
    applyPetPreferences(this.root, this.preferences);
    this.sprite.style.backgroundImage = this.package.renderer === 'sprite-grid-v1'
      ? `url("${this.package.asset}")`
      : '';
    this.setState(this.state);
    return this.preferences;
  }

  setState(state) {
    this.stop();
    this.state = this.package.states[state] ? state : 'idle';
    this.pet.dataset.state = this.state;
    if (this.package.renderer !== 'sprite-grid-v1') return;

    const frames = this.package.states[this.state];
    this.frameIndex = 0;
    this.renderFrame(frames[0]);
    if (frames.length < 2 || this.preferences.motion === 'reduced') return;
    const delay = Math.max(120, this.package.frameDurationMs / this.preferences.animationSpeed);
    this.timer = this.schedule(() => {
      this.frameIndex = (this.frameIndex + 1) % frames.length;
      this.renderFrame(frames[this.frameIndex]);
    }, delay);
  }

  renderFrame(frame) {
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
  }
}
