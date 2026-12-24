import { DEFAULT_POSE, sanitizePoseRecipe } from './pet-director.js';

export const RIG_PALETTES = Object.freeze({
  'alice-orbit': Object.freeze({
    bodyTop: '#ffffff',
    bodyMid: '#e1f0ff',
    bodyBottom: '#8cc0fb',
    bodyStroke: 'rgba(54, 130, 230, 0.55)',
    earOuterTop: '#f9fcff',
    earOuterBottom: '#8cc0fb',
    earInner: 'rgba(130, 188, 255, 0.45)',
    pawFill: '#cce4ff',
    pawStroke: 'rgba(54, 130, 230, 0.48)',
    eyeMain: '#1361d6',
    eyeDeep: '#0a3a8c',
    eyeGlow: 'rgba(23, 105, 224, 0.35)',
    mouth: '#1357be',
    blush: 'rgba(255, 128, 168, 0.42)',
    core: '#1e75eb',
    ringPrimary: '#3689ff',
    ringSecondary: '#a7d4ff',
    shadow: 'rgba(16, 56, 118, 0.2)',
  }),
  'alice-blue': Object.freeze({
    bodyTop: '#f3faff',
    bodyMid: '#bde1ff',
    bodyBottom: '#579ef7',
    bodyStroke: 'rgba(31, 104, 212, 0.62)',
    earOuterTop: '#eef8ff',
    earOuterBottom: '#63a7f8',
    earInner: 'rgba(255, 255, 255, 0.5)',
    pawFill: '#a6d2ff',
    pawStroke: 'rgba(31, 104, 212, 0.5)',
    eyeMain: '#0b449e',
    eyeDeep: '#062760',
    eyeGlow: 'rgba(15, 86, 198, 0.38)',
    mouth: '#0b449e',
    blush: 'rgba(255, 122, 165, 0.44)',
    core: '#0e5cd0',
    ringPrimary: '#1a75f0',
    ringSecondary: '#d4ecff',
    shadow: 'rgba(12, 52, 116, 0.24)',
  }),
  'realm-night': Object.freeze({
    bodyTop: '#3c67b2',
    bodyMid: '#162f6b',
    bodyBottom: '#081330',
    bodyStroke: 'rgba(130, 175, 255, 0.65)',
    earOuterTop: '#3861a8',
    earOuterBottom: '#091534',
    earInner: 'rgba(126, 176, 255, 0.32)',
    pawFill: '#214588',
    pawStroke: 'rgba(130, 175, 255, 0.52)',
    eyeMain: '#eef6ff',
    eyeDeep: '#9dc4ff',
    eyeGlow: 'rgba(122, 169, 255, 0.55)',
    mouth: '#e0eeff',
    blush: 'rgba(244, 132, 194, 0.4)',
    core: '#82b2ff',
    ringPrimary: '#7aa9ff',
    ringSecondary: '#c7ddff',
    shadow: 'rgba(4, 11, 34, 0.42)',
  }),
});

const TONE_ACCENTS = Object.freeze({
  default: null,
  cyan: { primary: '#17b2e8', secondary: '#a7f0ff', core: '#13a8dc' },
  violet: { primary: '#8465ff', secondary: '#d4c6ff', core: '#7c5dfa' },
  amber: { primary: '#f29b1d', secondary: '#ffe1a6', core: '#e88b0c' },
  gold: { primary: '#f4b41a', secondary: '#fff0a8', core: '#eda40c' },
  emerald: { primary: '#17b884', secondary: '#aaf5db', core: '#12a876' },
  rose: { primary: '#ef5d93', secondary: '#ffc4da', core: '#e64c85' },
});

function createSpring(initial = 0, stiffness = 170, damping = 20) {
  return { value: initial, velocity: 0, target: initial, stiffness, damping };
}

function stepSpring(channel, dt) {
  const force = (channel.target - channel.value) * channel.stiffness;
  channel.velocity = (channel.velocity + force * dt) * Math.exp(-channel.damping * dt);
  channel.value += channel.velocity * dt;
  if (Math.abs(channel.target - channel.value) < 0.0005 && Math.abs(channel.velocity) < 0.0005) {
    channel.value = channel.target;
    channel.velocity = 0;
  }
  return channel.value;
}

function snapSpring(channel) {
  channel.value = channel.target;
  channel.velocity = 0;
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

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

function drawFivePointStar(ctx, cx, cy, outerR, innerR, rotation = -Math.PI / 2) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rotation);
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / 5;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.restore();
}

export function drawSharedProp(ctx, prop, x, y, scale, primary, secondary, time = 0, reducedMotion = false) {
  if (!prop || prop === 'none' || scale <= 0.05) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  switch (prop) {
    case 'keyboard': {
      ctx.fillStyle = 'rgba(18, 42, 88, 0.88)';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.5;
      roundedRectPath(ctx, -34, -8, 68, 20, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = secondary;
      for (let row = 0; row < 2; row += 1) {
        for (let col = 0; col < 6; col += 1) {
          const lit = !reducedMotion && ((Math.floor(time * 12) + row + col) % 5 === 0);
          ctx.globalAlpha = lit ? 1 : 0.48;
          roundedRectPath(ctx, -28 + col * 9.8, -4 + row * 7, 7.2, 4.5, 1.5);
          ctx.fill();
        }
      }
      break;
    }
    case 'book': {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(0, -8);
      ctx.quadraticCurveTo(-15, -13, -28, -8);
      ctx.lineTo(-26, 12);
      ctx.quadraticCurveTo(-13, 8, 0, 13);
      ctx.quadraticCurveTo(13, 8, 26, 12);
      ctx.lineTo(28, -8);
      ctx.quadraticCurveTo(15, -13, 0, -8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -8);
      ctx.lineTo(0, 13);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(23, 105, 224, 0.45)';
      ctx.lineWidth = 1.3;
      for (const side of [-1, 1]) {
        for (let l = 0; l < 3; l += 1) {
          ctx.beginPath();
          ctx.moveTo(side * 5, -3 + l * 4.5);
          ctx.lineTo(side * 21, -3 + l * 4.5);
          ctx.stroke();
        }
      }
      break;
    }
    case 'terminal': {
      ctx.fillStyle = 'rgba(11, 25, 52, 0.92)';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.6;
      roundedRectPath(ctx, -26, -13, 52, 30, 6);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#3ef0b4';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-18, -3);
      ctx.lineTo(-13, 1);
      ctx.lineTo(-18, 5);
      ctx.moveTo(-9, 5);
      ctx.lineTo(-1, 5);
      ctx.stroke();
      ctx.strokeStyle = secondary;
      ctx.beginPath();
      ctx.moveTo(4, -2);
      ctx.lineTo(18, -2);
      ctx.moveTo(-16, 10);
      ctx.lineTo(14, 10);
      ctx.stroke();
      break;
    }
    case 'clipboard': {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.7;
      roundedRectPath(ctx, -18, -15, 36, 34, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = primary;
      roundedRectPath(ctx, -8, -18, 16, 6, 2.5);
      ctx.fill();
      ctx.strokeStyle = '#17b884';
      ctx.lineWidth = 1.9;
      for (let r = 0; r < 3; r += 1) {
        const ry = -5 + r * 8;
        ctx.beginPath();
        ctx.moveTo(-11, ry);
        ctx.lineTo(-8.5, ry + 2.5);
        ctx.lineTo(-4.5, ry - 2);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(30, 90, 180, 0.45)';
        ctx.beginPath();
        ctx.moveTo(-1, ry);
        ctx.lineTo(11, ry);
        ctx.stroke();
        ctx.strokeStyle = '#17b884';
      }
      break;
    }
    case 'magnifier': {
      ctx.rotate(-0.35 + Math.sin(time * 2.5) * 0.14);
      ctx.strokeStyle = primary;
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(7, 9);
      ctx.lineTo(17, 20);
      ctx.stroke();

      ctx.fillStyle = 'rgba(180, 232, 255, 0.45)';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(0, 0, 8, Math.PI * 1.1, Math.PI * 1.55);
      ctx.stroke();
      break;
    }
    case 'wrench': {
      ctx.rotate(-0.5 + Math.sin(time * 6) * 0.28);
      ctx.fillStyle = secondary;
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.8;
      roundedRectPath(ctx, -3.5, -6, 7, 22, 3);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, -10, 7.5, 0.2 * Math.PI, 1.8 * Math.PI);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'globe': {
      ctx.fillStyle = 'rgba(140, 205, 255, 0.28)';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, -2, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(0, -2, 6, 13, 0, 0, Math.PI * 2);
      ctx.moveTo(-13, -2);
      ctx.lineTo(13, -2);
      ctx.stroke();
      break;
    }
    case 'envelope': {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.8;
      roundedRectPath(ctx, -15, -10, 30, 20, 3.5);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-14, -9);
      ctx.lineTo(0, 2);
      ctx.lineTo(14, -9);
      ctx.stroke();
      ctx.fillStyle = primary;
      ctx.beginPath();
      ctx.arc(0, 1, 3, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'gift': {
      ctx.fillStyle = '#ff6b98';
      ctx.strokeStyle = '#d93b6e';
      ctx.lineWidth = 1.6;
      roundedRectPath(ctx, -16, -10, 32, 24, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffd966';
      ctx.fillRect(-3.5, -10, 7, 24);
      ctx.fillRect(-16, -1, 32, 6);
      ctx.strokeStyle = '#f4b41a';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(-5, -13, 5, 3, -0.4, 0, Math.PI * 2);
      ctx.ellipse(5, -13, 5, 3, 0.4, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case 'star': {
      ctx.fillStyle = '#ffd43b';
      ctx.strokeStyle = '#e89b0c';
      ctx.lineWidth = 1.8;
      drawFivePointStar(ctx, 0, -4, 14, 6.2, -Math.PI / 2 + Math.sin(time * 3) * 0.15);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'question': {
      ctx.fillStyle = '#fff5d6';
      ctx.strokeStyle = '#f09414';
      ctx.lineWidth = 2;
      roundedRectPath(ctx, -13, -18, 26, 26, 8);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, -8.5, 4.2, Math.PI * 0.95, Math.PI * 2.15);
      ctx.quadraticCurveTo(4, -4.5, 0, -2.5);
      ctx.lineTo(0, -1);
      ctx.stroke();
      ctx.fillStyle = '#d97706';
      ctx.beginPath();
      ctx.arc(0, 3.2, 1.6, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'shield': {
      ctx.fillStyle = '#e3f2ff';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.lineTo(12, -9);
      ctx.quadraticCurveTo(12, 5, 0, 13);
      ctx.quadraticCurveTo(-12, 5, -12, -9);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'coffee': {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = primary;
      ctx.lineWidth = 1.8;
      roundedRectPath(ctx, -10, -4, 18, 15, 4);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(8, 3.5, 4.2, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(120, 175, 245, 0.65)';
      ctx.lineWidth = 1.5;
      const wisp = Math.sin(time * 2.4) * 2;
      ctx.beginPath();
      ctx.moveTo(-3, -7);
      ctx.quadraticCurveTo(-3 + wisp, -12, -1, -16);
      ctx.moveTo(3, -7);
      ctx.quadraticCurveTo(3 - wisp, -12, 4, -16);
      ctx.stroke();
      break;
    }
    default:
      break;
  }

  ctx.restore();
}

export class PetRig {
  constructor(canvas = null, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas?.getContext ? canvas.getContext('2d') : null;
    this.requestFrame = options.requestFrame
      ?? (typeof globalThis.requestAnimationFrame === 'function'
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : null);
    this.cancelFrame = options.cancelFrame
      ?? (typeof globalThis.cancelAnimationFrame === 'function'
        ? globalThis.cancelAnimationFrame.bind(globalThis)
        : null);
    this.logicalSize = options.size || 200;
    this.themeId = 'alice-orbit';
    this.facing = 1;
    this.animationSpeed = 1;
    this.reducedMotion = false;
    this.targetFps = 60;
    this.paused = false;
    this.lastDrawTimestamp = 0;
    this.pose = DEFAULT_POSE;
    this.pointer = { x: 0, y: 0, active: false };

    this.time = 0;
    this.ringPhase = 0.6;
    this.blinkTimer = 2.8;
    this.blinkProgress = 0;
    this.activeProp = 'none';
    this.targetProp = 'none';
    this.activeEmojiProp = '';
    this.targetEmojiProp = '';
    this.rafId = null;
    this.lastTimestamp = 0;

    this.springs = {
      offsetX: createSpring(0, 140, 16),
      offsetY: createSpring(0, 165, 15),
      tilt: createSpring(0, 150, 15),
      spin: createSpring(0, 115, 14),
      charScale: createSpring(1, 155, 16),
      lean: createSpring(0, 130, 16),
      squash: createSpring(0, 230, 15),
      earLeft: createSpring(0, 175, 14),
      earRight: createSpring(0, 175, 14),
      gazeX: createSpring(0, 180, 18),
      gazeY: createSpring(0, 180, 18),
      blush: createSpring(0.12, 90, 14),
      ringSpeed: createSpring(1, 90, 14),
      ringTilt: createSpring(-14, 110, 15),
      ringGlow: createSpring(0.55, 95, 14),
      handLX: createSpring(-50, 190, 17),
      handLY: createSpring(18, 190, 17),
      handRX: createSpring(50, 190, 17),
      handRY: createSpring(18, 190, 17),
      propScale: createSpring(0, 220, 17),
      emojiScale: createSpring(0, 220, 17),
    };

    this.setPose(DEFAULT_POSE);
  }

  setTheme(themeId) {
    this.themeId = RIG_PALETTES[themeId] ? themeId : 'alice-orbit';
    this.draw();
  }

  setFacing(dir) {
    const next = Number(dir) < 0 ? -1 : 1;
    if (this.facing === next) return;
    this.facing = next;
    this.draw();
  }

  setMotionPreferences({ animationSpeed = 1, motion = 'full' } = {}) {
    this.animationSpeed = Math.min(1.5, Math.max(0.5, Number(animationSpeed) || 1));
    this.reducedMotion = motion === 'reduced';
    if (this.reducedMotion) {
      for (const spring of Object.values(this.springs)) snapSpring(spring);
      this.stop();
      this.draw();
    } else if (this.ctx && this.rafId === null) {
      this.start();
    }
  }

  setPointer(normX, normY, active = true) {
    this.pointer.x = Math.max(-1, Math.min(1, Number(normX) || 0));
    this.pointer.y = Math.max(-1, Math.min(1, Number(normY) || 0));
    this.pointer.active = Boolean(active);
  }

  triggerImpulse({ offsetY = -10, squash = 0.16, tilt = 0 } = {}) {
    if (this.reducedMotion) return;
    this.springs.offsetY.velocity += offsetY * 14;
    this.springs.squash.value += squash;
    if (tilt) this.springs.tilt.velocity += tilt * 10;
  }

  setPose(nextPose) {
    const pose = sanitizePoseRecipe(nextPose, DEFAULT_POSE);
    this.pose = pose;
    this.springs.offsetX.target = pose.offsetX;
    this.springs.offsetY.target = pose.offsetY;
    this.springs.tilt.target = pose.tilt;
    this.springs.spin.target = pose.spin;
    this.springs.charScale.target = pose.scale;
    this.springs.lean.target = pose.lean;
    this.springs.squash.target = pose.squash;
    this.springs.earLeft.target = pose.earLeft;
    this.springs.earRight.target = pose.earRight;
    this.springs.blush.target = pose.blush;
    this.springs.ringSpeed.target = pose.ringSpeed;
    this.springs.ringTilt.target = pose.ringTilt;
    this.springs.ringGlow.target = pose.ringGlow;

    if (pose.prop !== this.targetProp) {
      this.targetProp = pose.prop;
      if (pose.prop === 'none') {
        this.springs.propScale.target = 0;
      } else {
        this.activeProp = pose.prop;
        this.springs.propScale.value = Math.min(this.springs.propScale.value, 0.35);
        this.springs.propScale.target = 1;
      }
    }

    const nextEmoji = typeof pose.emojiProp === 'string' ? pose.emojiProp : '';
    if (nextEmoji !== this.targetEmojiProp) {
      this.targetEmojiProp = nextEmoji;
      if (!nextEmoji) {
        this.springs.emojiScale.target = 0;
      } else {
        this.activeEmojiProp = nextEmoji;
        this.springs.emojiScale.value = Math.min(this.springs.emojiScale.value, 0.35);
        this.springs.emojiScale.target = 1;
      }
    }

    if (this.reducedMotion) {
      this.activeProp = pose.prop;
      this.activeEmojiProp = nextEmoji;
      this.springs.gazeX.target = pose.gazeX;
      this.springs.gazeY.target = pose.gazeY;
      this.updateHandTargets(0);
      for (const spring of Object.values(this.springs)) snapSpring(spring);
      this.draw();
    }
  }

  updateHandTargets(t) {
    const tempo = this.pose.tempo * this.animationSpeed;
    const phase = t * tempo * 6.2;
    let lx = -50;
    let ly = 18;
    let rx = 50;
    let ry = 18;

    switch (this.pose.gesture) {
      case 'wave':
        lx = -50;
        ly = 18 + Math.sin(phase * 0.4) * 2;
        rx = 54 + Math.sin(phase * 1.45) * 11;
        ry = -22 + Math.cos(phase * 1.45) * 6;
        break;
      case 'high_five':
        lx = -46;
        ly = 8;
        rx = 42;
        ry = -28 + Math.sin(phase * 0.9) * 3;
        break;
      case 'typing':
        lx = -24 + Math.cos(phase * 1.7) * 5;
        ly = 27 + Math.abs(Math.sin(phase * 2.4)) * -9;
        rx = 24 - Math.cos(phase * 1.7) * 5;
        ry = 27 + Math.abs(Math.cos(phase * 2.4)) * -9;
        break;
      case 'inspect':
        lx = -46;
        ly = 18;
        rx = 26 + Math.sin(phase * 0.55) * 16;
        ry = -2 + Math.cos(phase * 0.55) * 4;
        break;
      case 'read':
        lx = -24;
        ly = 22 + Math.sin(phase * 0.45) * 2;
        rx = 24;
        ry = 22 + Math.sin(phase * 0.45) * 2;
        break;
      case 'carry':
        lx = -30;
        ly = 16 + Math.sin(phase * 0.7) * 3;
        rx = 34;
        ry = 10 + Math.cos(phase * 0.7) * 4;
        break;
      case 'scratch_head':
        lx = -48;
        ly = 22;
        rx = 36 + Math.sin(phase * 1.6) * 5;
        ry = -38 + Math.cos(phase * 1.6) * 4;
        break;
      case 'think_chin':
        lx = -46;
        ly = 20;
        rx = 16 + Math.sin(phase * 0.45) * 2;
        ry = 11;
        break;
      case 'cheer':
        lx = -44 - Math.sin(phase * 1.3) * 5;
        ly = -26 + Math.abs(Math.sin(phase * 1.3)) * -7;
        rx = 44 + Math.sin(phase * 1.3) * 5;
        ry = -26 + Math.abs(Math.sin(phase * 1.3)) * -7;
        break;
      case 'knock':
        lx = -48;
        ly = 18;
        rx = 44 + Math.abs(Math.sin(phase * 1.8)) * 9;
        ry = -6;
        break;
      case 'present':
        lx = -26;
        ly = 12 + Math.sin(phase * 0.65) * 3;
        rx = 26;
        ry = 12 + Math.sin(phase * 0.65) * 3;
        break;
      case 'shrug':
        lx = -56;
        ly = 2;
        rx = 56;
        ry = 2;
        break;
      case 'rest':
        lx = -38;
        ly = 26;
        rx = 34;
        ry = 24;
        break;
      case 'idle':
      default:
        lx = -50 + Math.sin(t * 1.5) * 1.8;
        ly = 18 + Math.cos(t * 1.5) * 2.2;
        rx = 50 - Math.sin(t * 1.5) * 1.8;
        ry = 18 + Math.cos(t * 1.5) * 2.2;
        break;
    }

    this.springs.handLX.target = lx;
    this.springs.handLY.target = ly;
    this.springs.handRX.target = rx;
    this.springs.handRY.target = ry;
  }

  stepPhysics(dtSeconds) {
    const dt = Math.min(0.05, Math.max(0.001, Number(dtSeconds) || 0.016));
    const scaledDt = dt * this.animationSpeed;
    this.time += scaledDt;

    const scanOffset = this.pose.gazeScan ? Math.sin(this.time * 2.4) * 0.52 : 0;
    const pointerWeight = this.pointer.active && !this.pose.gazeScan ? 0.55 : (this.pointer.active ? 0.22 : 0);
    this.springs.gazeX.target = Math.max(
      -1,
      Math.min(1, (this.pose.gazeX + scanOffset) * (1 - pointerWeight) + this.pointer.x * pointerWeight),
    );
    this.springs.gazeY.target = Math.max(
      -1,
      Math.min(1, this.pose.gazeY * (1 - pointerWeight) + this.pointer.y * pointerWeight),
    );

    this.updateHandTargets(this.time);

    for (const spring of Object.values(this.springs)) {
      stepSpring(spring, dt);
    }

    if (this.targetProp === 'none' && this.springs.propScale.value < 0.04) {
      this.activeProp = 'none';
    }
    if (!this.targetEmojiProp && this.springs.emojiScale.value < 0.04) {
      this.activeEmojiProp = '';
    }

    this.ringPhase = (this.ringPhase + scaledDt * 1.35 * this.springs.ringSpeed.value) % (Math.PI * 2);

    this.blinkTimer -= dt;
    if (this.blinkTimer <= 0 && this.blinkProgress <= 0) {
      this.blinkProgress = 0.001;
      this.blinkTimer = 2.9 + ((Math.sin(this.time * 7.13) + 1) * 1.25);
    }
    if (this.blinkProgress > 0) {
      this.blinkProgress += dt * 7.4;
      if (this.blinkProgress >= 1) this.blinkProgress = 0;
    }
  }

  setTargetFps(fps) {
    const next = Math.min(60, Math.max(10, Number(fps) || 60));
    this.targetFps = next;
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    if (this.paused) {
      this.stop();
    } else if (!this.reducedMotion && this.ctx && this.rafId === null) {
      this.start();
    }
  }

  start() {
    if (this.paused || !this.ctx || !this.requestFrame || this.reducedMotion || this.rafId !== null) {
      if (!this.paused) this.draw();
      return;
    }
    this.lastTimestamp = 0;
    this.lastDrawTimestamp = 0;
    const tick = (timestamp) => {
      if (this.paused) {
        this.rafId = null;
        return;
      }
      if (this.targetFps < 60 && this.lastDrawTimestamp) {
        const minIntervalMs = 1000 / this.targetFps;
        if (timestamp - this.lastDrawTimestamp < minIntervalMs - 1) {
          this.rafId = this.requestFrame(tick);
          return;
        }
      }
      const dt = this.lastDrawTimestamp ? (timestamp - this.lastDrawTimestamp) / 1000 : 0.016;
      this.lastTimestamp = timestamp;
      this.lastDrawTimestamp = timestamp;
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

  dispose() {
    this.stop();
  }

  ensureCanvasResolution() {
    if (!this.canvas || !this.ctx) return 1;
    const dpr = Math.min(2.5, Math.max(1, Number(globalThis.devicePixelRatio) || 1));
    const targetPx = Math.round(this.logicalSize * dpr);
    if (this.canvas.width !== targetPx || this.canvas.height !== targetPx) {
      this.canvas.width = targetPx;
      this.canvas.height = targetPx;
    }
    return dpr;
  }

  currentSnapshot() {
    return {
      themeId: this.themeId,
      facing: this.facing,
      targetFps: this.targetFps,
      paused: this.paused,
      offsetX: this.springs.offsetX.value,
      offsetY: this.springs.offsetY.value,
      tilt: this.springs.tilt.value,
      spin: this.springs.spin.value,
      charScale: this.springs.charScale.value,
      lean: this.springs.lean.value,
      squash: this.springs.squash.value,
      gazeX: this.springs.gazeX.value,
      gazeY: this.springs.gazeY.value,
      handLX: this.springs.handLX.value,
      handLY: this.springs.handLY.value,
      handRX: this.springs.handRX.value,
      handRY: this.springs.handRY.value,
      activeProp: this.activeProp,
      activeEmojiProp: this.activeEmojiProp,
      propScale: this.springs.propScale.value,
      ringSpeed: this.springs.ringSpeed.value,
      eyeStyle: this.pose.eyeStyle,
      mouthStyle: this.pose.mouthStyle,
      fx: this.pose.fx,
    };
  }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const dpr = this.ensureCanvasResolution();
    const size = this.logicalSize;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    this.drawCharacterAt(ctx, size * 0.5, size * 0.56, {
      scale: 1,
      facing: this.facing,
      alpha: 1,
      skipShadow: false,
      groundY: size * 0.88,
    });

    ctx.restore();
  }

  drawCharacterAt(ctx, baseCx, baseCy, {
    scale = 1,
    facing = 1,
    alpha = 1,
    skipShadow = false,
    groundY = null,
  } = {}) {
    if (!ctx) return;
    const dir = facing < 0 ? -1 : 1;
    const baseCharScale = Math.max(0.2, Number(scale) || 1);
    const charScale = Math.max(0.18, baseCharScale * Math.max(0.55, Math.min(1.4, this.springs.charScale.value)));
    const palette = RIG_PALETTES[this.themeId] || RIG_PALETTES['alice-orbit'];
    const tone = TONE_ACCENTS[this.pose.ringTone] || null;
    const ringPrimary = tone ? tone.primary : palette.ringPrimary;
    const ringSecondary = tone ? tone.secondary : palette.ringSecondary;
    const coreColor = tone ? tone.core : palette.core;

    const bounceWave = this.reducedMotion
      ? 0
      : Math.sin(this.time * this.pose.bounceRate * 2.1) * this.pose.bounceAmp;
    const cx = baseCx + this.springs.offsetX.value * dir * baseCharScale;
    const cy = baseCy + (this.springs.offsetY.value - bounceWave) * baseCharScale;
    const tiltRad = ((this.springs.tilt.value + this.springs.spin.value) * dir * Math.PI) / 180;
    const lean = this.springs.lean.value;
    const squash = this.springs.squash.value;
    const scaleX = (1 - squash * 0.52) * (1 + Math.max(0, lean) * 0.04);
    const scaleY = (1 + squash * 0.68) * (1 + Math.max(0, lean) * 0.04);

    ctx.save();
    const baseAlpha = this.pose.desaturate ? 0.78 : 1;
    ctx.globalAlpha = ctx.globalAlpha * baseAlpha * Math.max(0, Math.min(1, alpha));

    // 1. Ground Shadow
    if (!skipShadow) {
      const shadowY = groundY !== null ? groundY : baseCy + 64 * charScale;
      const heightLift = Math.max(-12, (baseCy - cy) / charScale);
      const shadowScale = Math.max(0.55, 1 - heightLift * 0.014) * charScale;
      ctx.save();
      ctx.translate(cx, shadowY);
      ctx.scale(shadowScale, shadowScale * 0.32);
      const shadowGrad = ctx.createRadialGradient(0, 0, 4, 0, 0, 56);
      shadowGrad.addColorStop(0, palette.shadow);
      shadowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = shadowGrad;
      ctx.beginPath();
      ctx.arc(0, 0, 56, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Character Root Transform (mirror local X when facing left)
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(tiltRad);
    ctx.scale(charScale * dir, charScale);

    // 2. Back Aura + Back Half of Planetary Star-Ring
    this.drawOrbitRingHalf(ctx, true, ringPrimary, ringSecondary);

    // 3. Articulated Spirit Ears
    this.drawEars(ctx, palette, scaleX, scaleY);

    // 4. Plush Spherical Body
    this.drawBody(ctx, palette, scaleX, scaleY, lean);

    // 5. Trinity Chest Core Gems
    this.drawCore(ctx, coreColor, scaleX, scaleY, lean);

    // 6. Face Rig (2.5D parallax shift by gaze + lean)
    this.drawFace(ctx, palette, scaleX, scaleY, lean);

    // 7. Front Half of Planetary Star-Ring
    this.drawOrbitRingHalf(ctx, false, ringPrimary, ringSecondary);

    // 8. Headset wearable prop (drawn over ear/head before hands if active)
    if (this.activeProp === 'headset' && this.springs.propScale.value > 0.05) {
      this.drawHeadsetProp(ctx, ringPrimary, this.springs.propScale.value);
    }

    // 9. Articulated Hands & Modular Held Props
    this.drawHandsAndProps(ctx, palette, ringPrimary, ringSecondary, dir);

    // 10. Emotion FX Particles
    this.drawEmotionFx(ctx, ringPrimary, ringSecondary, dir);

    ctx.restore();
    ctx.restore();
  }

  drawOrbitRingHalf(ctx, isBack, primary, secondary) {
    const glow = this.springs.ringGlow.value;
    const ringTiltRad = (this.springs.ringTilt.value * Math.PI) / 180;
    const rx = 74;
    const ry = 22;

    ctx.save();
    ctx.translate(0, 8);
    ctx.rotate(ringTiltRad);

    ctx.beginPath();
    if (isBack) {
      ctx.ellipse(0, 0, rx, ry, 0, Math.PI, Math.PI * 2);
    } else {
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI);
    }
    ctx.strokeStyle = isBack ? secondary : primary;
    ctx.globalAlpha = (isBack ? 0.36 : 0.72) * (0.55 + glow * 0.45);
    ctx.lineWidth = isBack ? 3 : 4.2;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Orbiting star motes along the ellipse
    for (let i = 0; i < 3; i += 1) {
      const angle = (this.ringPhase + (i * Math.PI * 2) / 3) % (Math.PI * 2);
      const inBack = angle > Math.PI;
      if (inBack !== isBack) continue;
      const mx = Math.cos(angle) * rx;
      const my = Math.sin(angle) * ry;
      ctx.globalAlpha = (isBack ? 0.55 : 0.95) * (0.5 + glow * 0.5);
      ctx.fillStyle = i === 0 ? primary : secondary;
      drawFourPointStar(ctx, mx, my, isBack ? 4.2 : 6.2, isBack ? 1.6 : 2.3, this.time * 1.5);
    }

    ctx.restore();
  }

  drawEars(ctx, palette, scaleX, scaleY) {
    const earFollow = -this.springs.offsetY.velocity * 0.035;
    const leftAngle = ((-20 + this.springs.earLeft.value + earFollow) * Math.PI) / 180;
    const rightAngle = ((20 - this.springs.earRight.value - earFollow) * Math.PI) / 180;

    for (const [side, angle] of [[-1, leftAngle], [1, rightAngle]]) {
      ctx.save();
      ctx.translate(side * 30 * scaleX, -38 * scaleY);
      ctx.rotate(angle);

      const earGrad = ctx.createLinearGradient(0, -38, 0, 12);
      earGrad.addColorStop(0, palette.earOuterTop);
      earGrad.addColorStop(1, palette.earOuterBottom);
      ctx.fillStyle = earGrad;
      ctx.strokeStyle = palette.bodyStroke;
      ctx.lineWidth = 1.5;

      ctx.beginPath();
      ctx.moveTo(-13, 8);
      ctx.bezierCurveTo(-18, -18, -9, -40, 0, -42);
      ctx.bezierCurveTo(9, -40, 18, -18, 13, 8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = palette.earInner;
      ctx.beginPath();
      ctx.moveTo(-7, 4);
      ctx.bezierCurveTo(-9, -14, -5, -28, 0, -30);
      ctx.bezierCurveTo(5, -28, 9, -14, 7, 4);
      ctx.closePath();
      ctx.fill();

      ctx.restore();
    }
  }

  drawBody(ctx, palette, scaleX, scaleY, lean) {
    ctx.save();
    ctx.scale(scaleX, scaleY);

    const r = 49;
    const bodyGrad = ctx.createRadialGradient(-14, -18 + lean * 4, 5, 0, 4, r * 1.18);
    bodyGrad.addColorStop(0, palette.bodyTop);
    bodyGrad.addColorStop(0.52, palette.bodyMid);
    bodyGrad.addColorStop(1, palette.bodyBottom);

    ctx.fillStyle = bodyGrad;
    ctx.strokeStyle = palette.bodyStroke;
    ctx.lineWidth = 1.6;

    // Soft plush teardrop-sphere silhouette
    ctx.beginPath();
    ctx.moveTo(0, -47);
    ctx.bezierCurveTo(34, -47, 51, -24, 51, 5);
    ctx.bezierCurveTo(51, 33, 33, 48, 0, 48);
    ctx.bezierCurveTo(-33, 48, -51, 33, -51, 5);
    ctx.bezierCurveTo(-51, -24, -34, -47, 0, -47);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Specular forehead gloss highlight
    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.beginPath();
    ctx.ellipse(-17, -25, 11, 5.5, -0.42, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  drawCore(ctx, coreColor, scaleX, scaleY, lean) {
    const pulse = this.reducedMotion ? 0.85 : 0.65 + Math.sin(this.time * 3.4) * 0.35;
    ctx.save();
    ctx.translate(this.springs.gazeX.value * 3, (30 + lean * 3) * scaleY);
    ctx.scale(scaleX, 1);

    for (let i = -1; i <= 1; i += 1) {
      const localPulse = this.reducedMotion ? 1 : 0.8 + Math.sin(this.time * 3.6 - i * 0.7) * 0.22;
      ctx.fillStyle = coreColor;
      ctx.globalAlpha = 0.55 + pulse * 0.4;
      ctx.beginPath();
      ctx.arc(i * 9.5, 0, 2.7 * localPulse, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  drawFace(ctx, palette, scaleX, scaleY, lean) {
    const gx = this.springs.gazeX.value;
    const gy = this.springs.gazeY.value;

    ctx.save();
    ctx.translate(gx * 6.5 * scaleX, (-4 + gy * 4.5 + lean * 4.5) * scaleY);

    // Cheek blush
    const blushAlpha = this.springs.blush.value;
    if (blushAlpha > 0.02) {
      ctx.save();
      ctx.globalAlpha = blushAlpha;
      ctx.fillStyle = palette.blush;
      ctx.beginPath();
      ctx.ellipse(-26, 11, 7.5, 4.2, 0, 0, Math.PI * 2);
      ctx.ellipse(26, 11, 7.5, 4.2, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Blink closure factor (0 = open, 1 = closed)
    const blinkAmt = this.blinkProgress > 0
      ? Math.sin(Math.min(1, this.blinkProgress) * Math.PI)
      : 0;

    this.drawEye(ctx, -18, -1, true, palette, gx, gy, blinkAmt);
    this.drawEye(ctx, 18, -1, false, palette, gx, gy, blinkAmt);
    this.drawMouth(ctx, 0, 15, palette);

    ctx.restore();
  }

  drawEye(ctx, x, y, isLeft, palette, gx, gy, blinkAmt) {
    const style = this.pose.eyeStyle;
    ctx.save();
    ctx.translate(x, y);

    if (blinkAmt > 0.82 || style === 'happy' || (style === 'wink' && !isLeft)) {
      ctx.strokeStyle = palette.eyeMain;
      ctx.lineWidth = 2.8;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, 2, 7.2, Math.PI * 1.12, Math.PI * 1.88);
      ctx.stroke();
      ctx.restore();
      return;
    }

    if (style === 'dizzy') {
      ctx.strokeStyle = palette.eyeMain;
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.rotate((isLeft ? 1 : -1) * this.time * 4.2);
      ctx.beginPath();
      for (let a = 0; a < Math.PI * 3.1; a += 0.25) {
        const r = 1.2 + a * 0.85;
        const px = Math.cos(a) * r;
        const py = Math.sin(a) * r;
        if (a === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();
      return;
    }

    const openScale = (1 - blinkAmt * 0.9) * (style === 'sleepy' ? 0.48 : style === 'wide' ? 1.15 : 1);
    ctx.scale(1, Math.max(0.12, openScale));

    // Eye base iris oval
    const rx = style === 'wide' ? 7.6 : 6.8;
    const ry = style === 'wide' ? 10.2 : 9.6;

    ctx.fillStyle = palette.eyeMain;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();

    // Pupil shift inside eye
    ctx.fillStyle = palette.eyeDeep;
    ctx.beginPath();
    ctx.ellipse(gx * 2.1, gy * 2.2 + 1, rx * 0.58, ry * 0.55, 0, 0, Math.PI * 2);
    ctx.fill();

    if (style === 'sparkle') {
      ctx.fillStyle = '#ffffff';
      const pulse = this.reducedMotion ? 1 : 0.88 + Math.sin(this.time * 7) * 0.16;
      drawFourPointStar(ctx, gx * 1.4, gy * 1.4 - 1, 6.2 * pulse, 2.2 * pulse, 0);
      ctx.beginPath();
      ctx.arc(2.6, 3.6, 1.5, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Crisp dual anime catchlights
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(-2.1 + gx * 0.8, -3.2 + gy * 0.8, 2.3, 0, Math.PI * 2);
      ctx.arc(2.2 + gx * 0.6, 2.8 + gy * 0.6, 1.2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Focused / Thinking upper brow line
    if (style === 'focused') {
      ctx.strokeStyle = palette.eyeMain;
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      if (isLeft) {
        ctx.moveTo(-7, -11);
        ctx.lineTo(7, -8.2);
      } else {
        ctx.moveTo(-7, -8.2);
        ctx.lineTo(7, -11);
      }
      ctx.stroke();
    } else if (style === 'thinking') {
      ctx.strokeStyle = palette.eyeMain;
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.beginPath();
      if (isLeft) {
        ctx.moveTo(-6.5, -12.5);
        ctx.quadraticCurveTo(0, -15, 6.5, -11.5);
      } else {
        ctx.moveTo(-6.5, -10.5);
        ctx.lineTo(6.5, -10.5);
      }
      ctx.stroke();
    }

    ctx.restore();
  }

  drawMouth(ctx, x, y, palette) {
    const style = this.pose.mouthStyle;
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = palette.mouth;
    ctx.fillStyle = palette.mouth;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (style === 'talk') {
      const cadence = this.reducedMotion
        ? 0.5
        : (Math.sin(this.time * (9 + this.pose.talkSpeed * 11)) + 1) * 0.5;
      const h = 2.2 + cadence * 6.5;
      ctx.beginPath();
      ctx.ellipse(0, 1.5, 5.8, h, 0, 0, Math.PI * 2);
      ctx.fill();
    } else if (style === 'grin') {
      ctx.beginPath();
      ctx.arc(0, -1, 8.2, 0.08 * Math.PI, 0.92 * Math.PI);
      ctx.closePath();
      ctx.fill();
    } else if (style === 'open') {
      ctx.beginPath();
      ctx.ellipse(0, 2, 4.8, 5.8, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (style === 'hmm') {
      ctx.beginPath();
      ctx.moveTo(-5.5, 2);
      ctx.quadraticCurveTo(0, 0, 6.5, 3);
      ctx.stroke();
    } else if (style === 'pout') {
      ctx.beginPath();
      ctx.moveTo(-7, 3);
      ctx.quadraticCurveTo(-3.5, -0.5, 0, 2.5);
      ctx.quadraticCurveTo(3.5, 5.5, 7, 2);
      ctx.stroke();
    } else if (style === 'neutral') {
      ctx.beginPath();
      ctx.moveTo(-5.5, 2);
      ctx.lineTo(5.5, 2);
      ctx.stroke();
    } else {
      // gentle smile
      ctx.beginPath();
      ctx.arc(0, -1, 7.2, 0.18 * Math.PI, 0.82 * Math.PI);
      ctx.stroke();
    }

    ctx.restore();
  }

  drawHeadsetProp(ctx, accent, scale) {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(0, -8, 48, Math.PI * 1.12, Math.PI * 1.9);
    ctx.stroke();

    // Ear cup + mic boom
    ctx.fillStyle = accent;
    roundedRectPath(ctx, 41, -13, 11, 20, 5);
    ctx.fill();

    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(45, 5);
    ctx.quadraticCurveTo(36, 18, 17, 17);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(15, 17, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  drawHandsAndProps(ctx, palette, primary, secondary, facing = 1) {
    const lx = this.springs.handLX.value;
    const ly = this.springs.handLY.value;
    const rx = this.springs.handRX.value;
    const ry = this.springs.handRY.value;
    const prop = this.activeProp;
    const pScale = this.springs.propScale.value;

    // Stage props centered between/below paws (keyboard, book, terminal, clipboard, gift)
    const centerProps = new Set(['keyboard', 'book', 'terminal', 'clipboard', 'gift']);
    if (centerProps.has(prop) && pScale > 0.05) {
      this.drawProp(ctx, prop, (lx + rx) * 0.5, Math.max(ly, ry) + 5, pScale, primary, secondary, facing);
    }

    // Left & Right Paws
    for (const [hx, hy, angle] of [[lx, ly, 0.25], [rx, ry, -0.25]]) {
      ctx.save();
      ctx.translate(hx, hy);
      ctx.rotate(angle);
      ctx.fillStyle = palette.pawFill;
      ctx.strokeStyle = palette.pawStroke;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(0, 0, 10.5, 8.2, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Right-hand held props (magnifier, wrench, globe, envelope, star, question, shield, coffee)
    const rightHandProps = new Set(['magnifier', 'wrench', 'globe', 'envelope', 'star', 'question', 'shield', 'coffee']);
    if (rightHandProps.has(prop) && pScale > 0.05) {
      this.drawProp(ctx, prop, rx + 6, ry - 12, pScale, primary, secondary, facing);
    }

    // Custom single-Emoji held prop requested dynamically by Agent <pet-act>
    if (this.activeEmojiProp && this.springs.emojiScale.value > 0.05) {
      const eScale = this.springs.emojiScale.value;
      ctx.save();
      ctx.translate(rx + 8, ry - 16);
      if (facing < 0) ctx.scale(-1, 1);
      ctx.scale(eScale, eScale);
      const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, 20);
      glow.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
      glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(0, 0, 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = '26px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.activeEmojiProp, 0, 1);
      ctx.restore();
    }
  }

  drawProp(ctx, prop, x, y, scale, primary, secondary, facing = 1) {
    ctx.save();
    ctx.translate(x, y);
    if (facing < 0) ctx.scale(-1, 1);
    drawSharedProp(ctx, prop, 0, 0, scale, primary, secondary, this.time, this.reducedMotion);
    ctx.restore();
  }

  drawEmotionFx(ctx, primary, secondary, facing = 1) {
    const fx = this.pose.fx;
    if (!fx || fx === 'none') return;
    const t = this.time;

    ctx.save();
    switch (fx) {
      case 'bulb': {
        const pulse = this.reducedMotion ? 1 : 0.92 + Math.sin(t * 5) * 0.09;
        ctx.translate(42, -56);
        ctx.scale(pulse, pulse);
        ctx.fillStyle = '#ffe066';
        ctx.strokeStyle = '#f09f00';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(0, -4, 9.5, Math.PI * 0.8, Math.PI * 2.2);
        ctx.lineTo(4, 6);
        ctx.lineTo(-4, 6);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#9aa8bc';
        ctx.fillRect(-3.8, 6.5, 7.6, 3.5);
        ctx.strokeStyle = '#fab005';
        ctx.lineWidth = 1.8;
        ctx.lineCap = 'round';
        for (let i = 0; i < 5; i += 1) {
          const a = -Math.PI * 0.95 + (i * Math.PI * 0.9) / 4;
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * 13, -4 + Math.sin(a) * 13);
          ctx.lineTo(Math.cos(a) * 17, -4 + Math.sin(a) * 17);
          ctx.stroke();
        }
        break;
      }
      case 'sweat': {
        const dropY = this.reducedMotion ? 0 : ((t * 1.4) % 1) * 8;
        ctx.translate(40, -34 + dropY);
        ctx.fillStyle = '#6ec6ff';
        ctx.strokeStyle = '#1b7ced';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(0, -9);
        ctx.bezierCurveTo(6, -1, 6, 7, 0, 7);
        ctx.bezierCurveTo(-6, 7, -6, -1, 0, -9);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        break;
      }
      case 'sparkles':
      case 'orbit_burst': {
        const count = fx === 'orbit_burst' ? 5 : 3;
        for (let i = 0; i < count; i += 1) {
          const phase = t * 2.6 + i * 1.35;
          const s = this.reducedMotion ? 0.85 : 0.45 + ((Math.sin(phase) + 1) * 0.35);
          const px = (i % 2 === 0 ? -1 : 1) * (44 + (i * 7) % 16);
          const py = -44 + i * 13;
          ctx.fillStyle = i % 2 === 0 ? '#ffd43b' : primary;
          drawFourPointStar(ctx, px, py, 7.5 * s, 2.5 * s, phase * 0.25);
        }
        break;
      }
      case 'zzz': {
        ctx.fillStyle = primary;
        ctx.font = '700 12px Inter, "Segoe UI", sans-serif';
        for (let i = 0; i < 3; i += 1) {
          const progress = this.reducedMotion ? (i + 1) / 3 : ((t * 0.55 + i * 0.33) % 1);
          ctx.globalAlpha = Math.sin(progress * Math.PI) * 0.85;
          ctx.save();
          ctx.translate(34 + progress * 18, -32 - progress * 26);
          if (facing < 0) ctx.scale(-1, 1);
          ctx.fillText('z', 0, 0);
          ctx.restore();
        }
        break;
      }
      case 'notes': {
        ctx.strokeStyle = primary;
        ctx.fillStyle = primary;
        ctx.lineWidth = 1.8;
        for (let i = 0; i < 2; i += 1) {
          const lift = this.reducedMotion ? i * 10 : ((t * 0.8 + i * 0.5) % 1) * 20;
          ctx.globalAlpha = 0.88 - lift * 0.03;
          const nx = -48 - i * 8 + Math.sin(t * 2 + i) * 3;
          const ny = -24 - lift;
          ctx.beginPath();
          ctx.arc(nx, ny, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.moveTo(nx + 2.8, ny);
          ctx.lineTo(nx + 2.8, ny - 11);
          ctx.lineTo(nx + 8.5, ny - 8.5);
          ctx.stroke();
        }
        break;
      }
      case 'alert': {
        const bounce = this.reducedMotion ? 0 : Math.abs(Math.sin(t * 6)) * -5;
        ctx.translate(-44, -46 + bounce);
        ctx.fillStyle = '#ff9f1c';
        roundedRectPath(ctx, -3, -10, 6, 13, 3);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(0, 8, 3.1, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'hearts': {
        ctx.fillStyle = '#ff5c8a';
        for (let i = 0; i < 2; i += 1) {
          const lift = this.reducedMotion ? i * 10 : ((t * 0.75 + i * 0.5) % 1) * 22;
          ctx.globalAlpha = 0.92 - lift * 0.03;
          const hx = (i === 0 ? 44 : -44) + Math.sin(t * 2.2 + i) * 3;
          const hy = -30 - lift;
          ctx.save();
          ctx.translate(hx, hy);
          ctx.beginPath();
          ctx.moveTo(0, 4);
          ctx.bezierCurveTo(-8, -2, -5, -9, 0, -4);
          ctx.bezierCurveTo(5, -9, 8, -2, 0, 4);
          ctx.fill();
          ctx.restore();
        }
        break;
      }
      default:
        break;
    }
    ctx.restore();
  }
}
