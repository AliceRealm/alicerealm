import { DEFAULT_POSE, pickGuestPalette, sanitizeDuetScript } from './pet-director.js';
import { PetRig, RIG_PALETTES, drawSharedProp } from './pet-rig.js';

function drawFourPointStar(ctx, cx, cy, outerR, innerR, rotation = 0) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rotation);
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / 4;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawHeart(ctx, cx, cy, size, color, alpha = 1) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(size, size);
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, 4);
  ctx.bezierCurveTo(-8, -2, -5, -9, 0, -4);
  ctx.bezierCurveTo(5, -9, 8, -2, 0, 4);
  ctx.fill();
  ctx.restore();
}

export class PetDuetStage {
  constructor(canvas = null, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas?.getContext ? canvas.getContext('2d') : null;
    this.logicalWidth = Math.max(240, Number(options.width) || 440);
    this.logicalHeight = Math.max(160, Number(options.height) || 256);
    this.baseScale = Math.max(0.45, Math.min(1.2, Number(options.scale) || (this.logicalWidth / 440) * 0.84));
    this.requestFrame = options.requestFrame
      ?? (typeof globalThis.requestAnimationFrame === 'function'
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : null);
    this.cancelFrame = options.cancelFrame
      ?? (typeof globalThis.cancelAnimationFrame === 'function'
        ? globalThis.cancelAnimationFrame.bind(globalThis)
        : null);
    this.schedule = options.schedule ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.cancelSchedule = options.cancelSchedule ?? ((id) => globalThis.clearTimeout(id));
    this.onBeatMeta = typeof options.onBeatMeta === 'function' ? options.onBeatMeta : () => {};

    this.hostRig = new PetRig(null, { size: 200 });
    this.guestRig = new PetRig(null, { size: 200 });
    this.hostThemeId = 'alice-orbit';
    this.guestThemeId = 'realm-night';
    this.hostRig.setTheme(this.hostThemeId);
    this.guestRig.setTheme(this.guestThemeId);

    this.animationSpeed = 1;
    this.reducedMotion = false;
    this.paused = false;
    this.time = 0;
    this.rafId = null;
    this.lastTimestamp = 0;

    this.active = false;
    this.exiting = false;
    this.duet = null;
    this.beats = [];
    this.beatIndex = 0;
    this.beatElapsedMs = 0;
    this.beatTimer = null;
    this.exitTimer = null;
    this.onFinish = null;

    this.guestEnterProgress = 0;
    this.guestEnterTarget = 0;
    this.hostName = '我的 Agent';
    this.guestName = '好友 Agent';
    this.hostBubble = '';
    this.guestBubble = '';
    this.navTarget = '';
    this.currentSharedProp = 'none';
    this.currentPropTravel = 'none';
    this.currentCenterFx = 'none';
  }

  setHostTheme(themeId) {
    this.hostThemeId = Object.hasOwn(RIG_PALETTES, themeId) ? themeId : 'alice-orbit';
    this.hostRig.setTheme(this.hostThemeId);
    if (this.duet) {
      this.guestThemeId = pickGuestPalette(this.hostThemeId, this.duet.guestPetId);
      this.guestRig.setTheme(this.guestThemeId);
    }
    this.draw();
  }

  setMotionPreferences({ animationSpeed = 1, motion = 'full' } = {}) {
    this.animationSpeed = Math.min(1.5, Math.max(0.5, Number(animationSpeed) || 1));
    this.reducedMotion = motion === 'reduced';
    this.hostRig.setMotionPreferences({ animationSpeed: this.animationSpeed, motion });
    this.guestRig.setMotionPreferences({ animationSpeed: this.animationSpeed, motion });
    if (this.reducedMotion) {
      this.guestEnterProgress = this.guestEnterTarget;
      this.stop();
      this.draw();
    } else if (this.ctx && this.active && this.rafId === null) {
      this.start();
    }
  }

  setPointer(normX, normY, active = true) {
    this.hostRig.setPointer(normX, normY, active);
    this.guestRig.setPointer(-normX, normY, active);
  }

  playDuet(rawDuet, { onFinish = null } = {}) {
    const duet = sanitizeDuetScript(rawDuet);
    if (!duet) return false;
    this.clearTimers();

    this.duet = duet;
    this.beats = duet.beats;
    this.beatIndex = 0;
    this.beatElapsedMs = 0;
    this.active = true;
    this.exiting = false;
    this.onFinish = typeof onFinish === 'function' ? onFinish : null;
    this.hostName = duet.hostName;
    this.guestName = duet.guestName;
    this.navTarget = duet.navTarget || '';
    this.guestThemeId = pickGuestPalette(this.hostThemeId, duet.guestPetId);
    this.guestRig.setTheme(this.guestThemeId);

    this.guestEnterTarget = 1;
    if (this.reducedMotion) {
      this.guestEnterProgress = 1;
    }

    this.applyCurrentBeat();
    if (this.ctx && !this.reducedMotion && this.rafId === null) {
      this.start();
    } else {
      this.draw();
    }
    return true;
  }

  updateActiveDuet(rawDuet) {
    const duet = sanitizeDuetScript(rawDuet);
    if (!duet) return false;
    if (!this.active) {
      return this.playDuet(duet);
    }
    this.clearTimers();
    this.duet = duet;
    this.beats = duet.beats;
    this.beatIndex = 0;
    this.beatElapsedMs = 0;
    this.exiting = false;
    this.hostName = duet.hostName;
    this.guestName = duet.guestName;
    this.navTarget = duet.navTarget || '';
    this.guestThemeId = pickGuestPalette(this.hostThemeId, duet.guestPetId);
    this.guestRig.setTheme(this.guestThemeId);
    this.guestEnterTarget = 1;
    this.applyCurrentBeat();
    this.draw();
    return true;
  }

  exitDuet({ onFinish = null } = {}) {
    if (!this.active) {
      if (typeof onFinish === 'function') onFinish();
      return;
    }
    this.clearTimers();
    this.exiting = true;
    this.guestEnterTarget = 0;
    this.hostBubble = '';
    this.guestBubble = '拜拜~';
    this.currentSharedProp = 'none';
    this.currentPropTravel = 'none';
    this.currentCenterFx = 'none';
    this.hostRig.setPose({ ...DEFAULT_POSE, gesture: 'wave', eyeStyle: 'happy', mouthStyle: 'smile' });
    this.guestRig.setPose({ ...DEFAULT_POSE, gesture: 'wave', eyeStyle: 'wink', mouthStyle: 'smile' });
    this.onBeatMeta({
      active: true,
      exiting: true,
      hostName: this.hostName,
      guestName: this.guestName,
      hostBubble: '',
      guestBubble: '拜拜~',
      navTarget: this.navTarget,
      beatIndex: this.beats.length,
      totalBeats: this.beats.length,
    });

    const finalize = () => {
      this.exitTimer = null;
      const doneCb = onFinish || this.onFinish;
      this.active = false;
      this.exiting = false;
      this.duet = null;
      this.beats = [];
      this.beatIndex = 0;
      this.guestEnterProgress = 0;
      this.onFinish = null;
      this.stop();
      this.onBeatMeta({
        active: false,
        exiting: false,
        hostName: this.hostName,
        guestName: this.guestName,
        hostBubble: '',
        guestBubble: '',
        navTarget: '',
        beatIndex: 0,
        totalBeats: 0,
      });
      if (typeof doneCb === 'function') doneCb();
    };

    if (this.reducedMotion) {
      finalize();
      return;
    }
    this.exitTimer = this.schedule(finalize, 520);
  }

  applyCurrentBeat() {
    const beat = this.beats[this.beatIndex];
    if (!beat) {
      if (this.duet?.loop && this.beats.length > 0) {
        this.beatIndex = 0;
        this.applyCurrentBeat();
        return;
      }
      if (this.duet?.autoExit === false) {
        this.beatIndex = Math.max(0, this.beats.length - 1);
        return;
      }
      this.exitDuet();
      return;
    }

    this.beatElapsedMs = 0;
    this.currentSharedProp = beat.sharedProp || 'none';
    this.currentPropTravel = beat.propTravel || 'none';
    this.currentCenterFx = beat.centerFx || 'none';
    this.hostBubble = beat.hostBubble || '';
    this.guestBubble = beat.guestBubble || '';

    this.hostRig.setPose(beat.hostPose);
    this.guestRig.setPose(beat.guestPose);
    if (beat.centerFx === 'high_five_spark') {
      this.hostRig.triggerImpulse({ offsetY: -8, squash: 0.14, tilt: 6 });
      this.guestRig.triggerImpulse({ offsetY: -8, squash: 0.14, tilt: 6 });
    }

    this.onBeatMeta({
      active: true,
      exiting: false,
      hostName: this.hostName,
      guestName: this.guestName,
      hostBubble: this.hostBubble,
      guestBubble: this.guestBubble,
      navTarget: this.navTarget,
      beatIndex: this.beatIndex,
      totalBeats: this.beats.length,
    });

    if (this.reducedMotion) this.draw();
    const duration = Math.max(250, Math.round(beat.durationMs / this.animationSpeed));
    this.beatTimer = this.schedule(() => {
      this.beatTimer = null;
      this.beatIndex += 1;
      this.applyCurrentBeat();
    }, duration);
  }

  stepPhysics(dtSeconds) {
    const dt = Math.min(0.05, Math.max(0.001, Number(dtSeconds) || 0.016));
    this.time += dt * this.animationSpeed;
    this.beatElapsedMs += dt * 1000 * this.animationSpeed;

    const enterSpeed = this.guestEnterTarget > this.guestEnterProgress ? 4.8 : 4.2;
    this.guestEnterProgress += (this.guestEnterTarget - this.guestEnterProgress) * Math.min(1, dt * enterSpeed);
    if (Math.abs(this.guestEnterTarget - this.guestEnterProgress) < 0.005) {
      this.guestEnterProgress = this.guestEnterTarget;
    }

    this.hostRig.stepPhysics(dt);
    this.guestRig.stepPhysics(dt);
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
      this.stop();
    } else if (this.active && !this.reducedMotion && this.ctx && this.rafId === null) {
      this.start();
    }
  }

  start() {
    if (this.paused || !this.ctx || !this.requestFrame || this.reducedMotion || this.rafId !== null) {
      if (!this.paused) this.draw();
      return;
    }
    this.lastTimestamp = 0;
    const tick = (timestamp) => {
      if (this.paused || !this.active) {
        this.rafId = null;
        return;
      }
      const dt = this.lastTimestamp ? (timestamp - this.lastTimestamp) / 1000 : 0.016;
      this.lastTimestamp = timestamp;
      this.stepPhysics(dt);
      this.draw();
      this.rafId = this.requestFrame(tick);
    };
    this.rafId = this.requestFrame(tick);
  }

  stop() {
    if (this.rafId !== null && this.cancelFrame) {
      this.cancelFrame(this.rafId);
    }
    this.rafId = null;
  }

  clearTimers() {
    if (this.beatTimer !== null) {
      this.cancelSchedule(this.beatTimer);
      this.beatTimer = null;
    }
    if (this.exitTimer !== null) {
      this.cancelSchedule(this.exitTimer);
      this.exitTimer = null;
    }
  }

  dispose() {
    this.clearTimers();
    this.stop();
    this.hostRig.dispose();
    this.guestRig.dispose();
    this.active = false;
  }

  ensureCanvasResolution() {
    if (!this.canvas || !this.ctx) return 1;
    const dpr = Math.min(2.5, Math.max(1, Number(globalThis.devicePixelRatio) || 1));
    const targetW = Math.round(this.logicalWidth * dpr);
    const targetH = Math.round(this.logicalHeight * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    return dpr;
  }

  currentSnapshot() {
    return {
      active: this.active,
      exiting: this.exiting,
      hostName: this.hostName,
      guestName: this.guestName,
      hostThemeId: this.hostThemeId,
      guestThemeId: this.guestThemeId,
      hostBubble: this.hostBubble,
      guestBubble: this.guestBubble,
      guestEnterProgress: this.guestEnterProgress,
      beatIndex: this.beatIndex,
      totalBeats: this.beats.length,
      sharedProp: this.currentSharedProp,
      propTravel: this.currentPropTravel,
      centerFx: this.currentCenterFx,
      hostPose: this.hostRig.currentSnapshot(),
      guestPose: this.guestRig.currentSnapshot(),
    };
  }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const dpr = this.ensureCanvasResolution();
    const w = this.logicalWidth;
    const h = this.logicalHeight;
    const groundY = h - 22;
    const baseCy = h * 0.68;
    const hostAnchorX = w * 0.28;
    const guestRestX = w * 0.72;
    const slideOff = (1 - this.guestEnterProgress) * (w * 0.34);
    const guestAnchorX = guestRestX + slideOff;
    const guestAlpha = Math.max(0.05, Math.min(1, this.guestEnterProgress * 1.15));

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Subtle soft stage horizon glow
    const stageGrad = ctx.createRadialGradient(w * 0.5, groundY, 10, w * 0.5, groundY, w * 0.44);
    stageGrad.addColorStop(0, 'rgba(65, 145, 255, 0.16)');
    stageGrad.addColorStop(1, 'rgba(65, 145, 255, 0)');
    ctx.fillStyle = stageGrad;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, groundY, w * 0.44, 14, 0, 0, Math.PI * 2);
    ctx.fill();

    // Collaboration link arc during chat_pulse
    if (this.currentCenterFx === 'chat_pulse' && this.guestEnterProgress > 0.35) {
      ctx.save();
      ctx.strokeStyle = 'rgba(42, 168, 224, 0.52)';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 6]);
      ctx.lineDashOffset = this.reducedMotion ? 0 : -this.time * 28;
      ctx.beginPath();
      ctx.moveTo(hostAnchorX + 34 * this.baseScale, baseCy - 18 * this.baseScale);
      ctx.quadraticCurveTo(w * 0.5, baseCy - 56 * this.baseScale, guestAnchorX - 34 * this.baseScale, baseCy - 18 * this.baseScale);
      ctx.stroke();
      ctx.restore();
    }

    // Dynamic Z-order: draw lifted pet on top and suppress ground shadow when lifted high mid-air
    const hostLift = this.hostRig.springs.offsetY.value;
    const guestLift = this.guestRig.springs.offsetY.value;
    const drawHost = () => {
      this.hostRig.drawCharacterAt(ctx, hostAnchorX, baseCy, {
        scale: this.baseScale,
        facing: 1,
        alpha: 1,
        skipShadow: hostLift < -42,
        groundY,
      });
    };
    const drawGuest = () => {
      if (this.guestEnterProgress > 0.02) {
        this.guestRig.drawCharacterAt(ctx, guestAnchorX, baseCy, {
          scale: this.baseScale,
          facing: -1,
          alpha: guestAlpha,
          skipShadow: guestLift < -42,
          groundY,
        });
      }
    };
    if (hostLift < guestLift - 12) {
      drawGuest();
      drawHost();
    } else {
      drawHost();
      drawGuest();
    }

    // Shared travelling prop along quadratic Bézier arc
    this.drawSharedTravellingProp(ctx, hostAnchorX, guestAnchorX, baseCy);

    // Center FX burst
    this.drawCenterFx(ctx, w * 0.5, baseCy - 16 * this.baseScale);

    ctx.restore();
  }

  drawSharedTravellingProp(ctx, hostX, guestX, baseCy) {
    if (!this.currentSharedProp || this.currentSharedProp === 'none' || this.guestEnterProgress < 0.25) {
      return;
    }
    const beat = this.beats[this.beatIndex];
    const durationMs = beat ? Math.max(250, beat.durationMs) : 1350;
    const rawT = Math.min(1, this.beatElapsedMs / (durationMs * 0.88));
    const eased = 0.5 - Math.cos(rawT * Math.PI) / 2;

    const p0x = hostX + 42 * this.baseScale;
    const p2x = guestX - 42 * this.baseScale;
    const midX = (p0x + p2x) * 0.5;
    const arcY = baseCy - 72 * this.baseScale;
    const startY = baseCy - 6 * this.baseScale;

    let px = midX;
    let py = baseCy - 24 * this.baseScale + (this.reducedMotion ? 0 : Math.sin(this.time * 4) * 5);

    if (this.currentPropTravel === 'host_to_guest') {
      const t = this.reducedMotion ? 0.5 : eased;
      const u = 1 - t;
      px = u * u * p0x + 2 * u * t * midX + t * t * p2x;
      py = u * u * startY + 2 * u * t * arcY + t * t * startY;
    } else if (this.currentPropTravel === 'guest_to_host') {
      const t = this.reducedMotion ? 0.5 : eased;
      const u = 1 - t;
      px = u * u * p2x + 2 * u * t * midX + t * t * p0x;
      py = u * u * startY + 2 * u * t * arcY + t * t * startY;
    }

    const hostPalette = RIG_PALETTES[this.hostThemeId] || RIG_PALETTES['alice-orbit'];
    drawSharedProp(
      ctx,
      this.currentSharedProp,
      px,
      py,
      this.baseScale * 0.92,
      hostPalette.ringPrimary,
      hostPalette.ringSecondary,
      this.time,
      this.reducedMotion,
    );
  }

  drawCenterFx(ctx, cx, cy) {
    const fx = this.currentCenterFx;
    if (!fx || fx === 'none' || this.guestEnterProgress < 0.25) return;
    const t = this.time;

    ctx.save();
    switch (fx) {
      case 'high_five_spark': {
        const ringR = this.reducedMotion ? 20 : 12 + ((t * 32) % 28);
        ctx.strokeStyle = 'rgba(255, 212, 59, 0.85)';
        ctx.lineWidth = 2.6;
        ctx.globalAlpha = this.reducedMotion ? 0.8 : Math.max(0.15, 1 - ringR / 44);
        ctx.beginPath();
        ctx.arc(cx, cy - 10, ringR, 0, Math.PI * 2);
        ctx.stroke();

        ctx.globalAlpha = 0.95;
        ctx.fillStyle = '#ffd43b';
        for (let i = 0; i < 6; i += 1) {
          const angle = (i * Math.PI) / 3 + t * 0.8;
          const dist = this.reducedMotion ? 22 : 16 + Math.sin(t * 6 + i) * 7;
          drawFourPointStar(ctx, cx + Math.cos(angle) * dist, cy - 10 + Math.sin(angle) * dist, 6.5, 2.2, angle);
        }
        break;
      }
      case 'hearts': {
        for (let i = 0; i < 3; i += 1) {
          const progress = this.reducedMotion ? (i + 1) / 3.5 : ((t * 0.72 + i * 0.33) % 1);
          const hx = cx + (i - 1) * 20 + Math.sin(t * 2.5 + i) * 5;
          const hy = cy - 4 - progress * 38;
          drawHeart(ctx, hx, hy, 1.05 - progress * 0.25, '#ff5c8a', Math.sin(progress * Math.PI) * 0.95);
        }
        break;
      }
      case 'sparkles': {
        for (let i = 0; i < 4; i += 1) {
          const phase = t * 2.8 + i * 1.4;
          const s = this.reducedMotion ? 0.85 : 0.45 + ((Math.sin(phase) + 1) * 0.35);
          const px = cx + Math.cos(i * 1.57 + 0.4) * 26;
          const py = cy - 12 + Math.sin(i * 1.57 + 0.4) * 18;
          ctx.fillStyle = i % 2 === 0 ? '#ffd43b' : '#4a9eff';
          drawFourPointStar(ctx, px, py, 7.2 * s, 2.3 * s, phase * 0.25);
        }
        break;
      }
      case 'chat_pulse': {
        for (let i = 0; i < 3; i += 1) {
          const dotWave = this.reducedMotion ? 0 : Math.sin(t * 6.5 - i * 0.9) * 3;
          ctx.fillStyle = '#17b884';
          ctx.globalAlpha = 0.65 + (dotWave > 0 ? 0.3 : 0);
          ctx.beginPath();
          ctx.arc(cx + (i - 1) * 10, cy - 26 + dotWave, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
      case 'question': {
        const bounce = this.reducedMotion ? 0 : Math.abs(Math.sin(t * 4.5)) * -5;
        ctx.fillStyle = '#f59f00';
        ctx.font = '800 22px Inter, "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('?', cx, cy - 24 + bounce);
        break;
      }
      default:
        break;
    }
    ctx.restore();
  }
}
