export function adaptGesture(model, pose) {
  if (model === 'orbit') return pose;
  const lively = pose.gesture === 'cheer' || pose.gesture === 'wave';
  const resting = pose.gesture === 'rest' || pose.eyeStyle === 'sleepy';
  const spread = resting ? 21 : lively ? -8 : 0;
  const hop = model === 'rabbit' && pose.gesture === 'cheer';
  return {
    ...pose,
    earLeft: Math.max(-35, Math.min(35, pose.earLeft - spread)),
    earRight: Math.max(-35, Math.min(35, pose.earRight + spread)),
    bounceAmp: hop ? Math.max(5, pose.bounceAmp) : pose.bounceAmp,
    bounceRate: hop ? 3.4 : pose.bounceRate,
  };
}

function oval(ctx, x, y, rx, ry, fill, stroke, angle = 0) {
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, angle, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }
}

function catTail(ctx, p, rig) {
  const excited = rig.pose.gesture === 'cheer';
  const sway = rig.reducedMotion ? 0 : Math.sin(rig.time * (excited ? 7 : 2)) * (excited ? 13 : 6);
  ctx.beginPath();
  ctx.moveTo(30, 34);
  ctx.bezierCurveTo(76, 48, 54, -13, 72 + sway, -14);
  for (const [width, color] of [[18, p.bodyStroke], [14, p.bodyBottom]]) {
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  oval(ctx, 72 + sway, -14, 7, 7, p.bodyTop);
}

function ear(ctx, p, side, angle, rabbit) {
  ctx.save();
  ctx.translate(side * (rabbit ? 16 : 30), -27);
  ctx.rotate((side * (rabbit ? 13 : 21) + angle) * Math.PI / 180);
  if (rabbit) {
    oval(ctx, 0, -22, 12, 31, p.bodyMid, p.bodyStroke);
    oval(ctx, 0, -24, 6.5, 22, p.earInner);
  } else {
    ctx.beginPath();
    ctx.moveTo(-21, 6);
    ctx.quadraticCurveTo(-4, -45, 3, -31);
    ctx.quadraticCurveTo(14, -16, 17, 9);
    ctx.fillStyle = p.bodyBottom;
    ctx.fill();
    ctx.strokeStyle = p.bodyStroke;
    ctx.stroke();
    oval(ctx, 0, -10, 7, 13, p.earInner);
  }
  ctx.restore();
}

export function drawAnimal(ctx, model, p, rig, sx, sy) {
  const rabbit = model === 'rabbit';
  ctx.save();
  ctx.scale(sx, sy);
  ctx.lineCap = 'round';
  if (!rabbit) catTail(ctx, p, rig);
  ctx.lineWidth = 2;
  for (const side of [-1, 1]) {
    ear(ctx, p, side, rig.springs[side < 0 ? 'earLeft' : 'earRight'].value, rabbit);
    oval(ctx, side * 20, 43, 14, 9, p.pawFill, p.pawStroke);
  }
  const fur = ctx.createLinearGradient(0, -42, 0, 45);
  fur.addColorStop(0, rabbit ? p.bodyTop : p.bodyBottom);
  fur.addColorStop(0.65, p.bodyMid);
  fur.addColorStop(1, p.bodyBottom);
  oval(ctx, 0, 2, rabbit ? 43 : 52, rabbit ? 46 : 42, fur, p.bodyStroke);
  if (rabbit) {
    for (const side of [-1, 1]) oval(ctx, side * 10, 31, 12, 7, p.core, null, side * -0.35);
    oval(ctx, 0, 31, 5, 5, '#ffca62');
  } else {
    for (const i of [-1, 0, 1]) oval(ctx, i * 11, -32, 3, i ? 5 : 8, p.core, null, i * 0.28);
    for (const side of [-1, 1]) {
      for (const y of [4, 11]) {
        ctx.beginPath();
        ctx.moveTo(side * 36, y);
        ctx.lineTo(side * 56, y * 2 - 7);
        ctx.strokeStyle = p.mouth;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
    oval(ctx, 0, 32, 7, 7, '#ffd357', p.core);
    oval(ctx, 0, 34, 2, 2, p.mouth);
  }
  ctx.restore();
}
