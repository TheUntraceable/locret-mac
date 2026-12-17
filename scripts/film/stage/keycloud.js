import { easeIn, mix, smooth, span } from './camera.js';
import { hash2 } from './random.js';
import { T } from './shots.js';

// The lock screen's key as a solid made of grain: its surface sampled from every side, so the camera can
// fly under it and through its bow. Same shape, pose and light as key.js; that shader draws it from one
// viewpoint only, which is all the end card needs.

// key-scene.ts's mat2 SET: the glyph is drawn on a diagonal.
const [SC, SS] = [0.8525, -0.5227];
const SHIFT = 0.26;
// Half the slab's thickness, with the shader's 0.04 rounding.
const HALF_DEPTH = 0.34;
const KEY_LIGHT = normalize([-0.45, -0.85, 0.7]);
const FILL_LIGHT = normalize([0.8, 0.2, 0.5]);
// Light thrown up from below, which only the underside catches: the face is square to it.
const UNDER_LIGHT = normalize([0.1, 1, -0.1]);

function normalize(v) {
  const length = Math.hypot(...v);
  return v.map((x) => x / length);
}

function box(x, y, bx, by) {
  const qx = Math.abs(x) - bx;
  const qy = Math.abs(y) - by;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
}

/** key-scene.ts's glyph: a bow, a shaft and two teeth, in key units, y up; grown by the shader's rounding. */
function glyph(x, y) {
  const bow = Math.abs(Math.hypot(x + 1.1, y) - 0.66) - 0.25;
  const shaft = box(x - 0.65, y, 0.86, 0.2);
  const tooth1 = box(x - 1.06, y + 0.36, 0.1, 0.24);
  const tooth2 = box(x - 1.4, y + 0.42, 0.11, 0.3);
  return Math.min(bow, shaft, tooth1, tooth2) - 0.04;
}

function gradient(x, y) {
  const e = 1e-4;
  return normalize([glyph(x + e, y) - glyph(x - e, y), glyph(x, y + e) - glyph(x, y - e)]);
}

function onOutline([x, y]) {
  let [px, py] = [x, y];
  for (let i = 0; i < 6; i++) {
    const d = glyph(px, py);
    const [gx, gy] = gradient(px, py);
    px -= d * gx;
    py -= d * gy;
  }
  return [px, py];
}

/** Points along the outline through `seed`, `spacing` apart, once round. */
function trace(seed, spacing) {
  const first = onOutline(seed);
  const points = [first];
  let point = first;
  for (let i = 0; i < 20000; i++) {
    const [gx, gy] = gradient(...point);
    point = onOutline([point[0] - gy * spacing, point[1] + gx * spacing]);
    if (i > 8 && Math.hypot(point[0] - first[0], point[1] - first[1]) < spacing * 0.75) break;
    points.push(point);
  }
  return points;
}

/**
 * Grains over the key's whole surface, in glyph space: the two faces on a grid that is square to the frame
 * when the key is face on (so it lands on the lock screen's cells), and the walls round the outline. Each
 * carries its normal and the two edges of its square, oriented so a character drawn on it reads from outside.
 */
export function keyCloud(format) {
  const cell = format.grain / format.key.unit;
  const grains = [];
  const add = (q, n, u, v) => grains.push({ q, n, u, v });
  const toGlyph = (px, py) => [SC * px - SS * py + SHIFT, SS * px + SC * py];
  const across = [SC, SS, 0];
  const down = [-SS, SC, 0];
  for (let j = -140; j <= 140; j++) {
    for (let i = -140; i <= 140; i++) {
      const [x, y] = toGlyph((i + 0.5) * cell, (j + 0.5) * cell);
      if (glyph(x, y) > 0) continue;
      add(
        [x, y, HALF_DEPTH],
        [0, 0, 1],
        across,
        down.map((d) => -d),
      );
      add(
        [x, y, -HALF_DEPTH],
        [0, 0, -1],
        across.map((d) => -d),
        down.map((d) => -d),
      );
    }
  }
  // The walls: each outline walked once at the grain's spacing, so its squares neither gap nor pile up.
  const levels = Math.round((2 * HALF_DEPTH) / cell);
  for (const seed of [
    [-2.1, 0],
    [-0.7, 0],
  ]) {
    for (const [x, y] of trace(seed, cell)) {
      const [gx, gy] = gradient(x, y);
      for (let k = 0; k <= levels; k++) {
        const z = -HALF_DEPTH + (k * 2 * HALF_DEPTH) / levels;
        add([x, y, z], [gx, gy, 0], [-gy, gx, 0], [0, 0, -1]);
      }
    }
  }
  return { grains, half: format.grain / 2 };
}

/**
 * Glyph space to world for a pose: key-scene.ts's roll about the shaft, the diagonal, then yaw and pitch,
 * all undone in the order the shader applies them, scaled to the key's size and flipped to y down.
 */
export function keyFrame(format, [yaw, pitch, roll]) {
  const unit = format.key.unit;
  const [cy, sy, cp, sp, cr, sr] = [
    Math.cos(yaw),
    Math.sin(yaw),
    Math.cos(pitch),
    Math.sin(pitch),
    Math.cos(roll),
    Math.sin(roll),
  ];
  const apply = ([x, y, z]) => {
    const ry = cr * y + sr * z;
    const rz = -sr * y + cr * z;
    const px = SC * x + SS * ry;
    const py = -SS * x + SC * ry;
    // Pitch transposed, then yaw transposed.
    const qy = cp * py + sp * rz;
    const qz = -sp * py + cp * rz;
    const wx = cy * px - sy * qz;
    const wz = sy * px + cy * qz;
    return [wx * unit, -qy * unit, wz * unit];
  };
  const [ox, oy] = format.key.center;
  const shift = apply([SHIFT, 0, 0]);
  return {
    point: (q) => {
      const p = apply(q);
      return [ox + p[0] - shift[0], oy + p[1] - shift[1], p[2] - shift[2]];
    },
    direction: apply,
  };
}

/**
 * The key's light on one grain, as the lock screen lights it, then dithered: lit or dark for this seed.
 * Back-facing grains return 0, which is what makes the cloud read as a solid.
 */
export function shadeGrain(n, position, eye, id, seed, exposure = 1.5) {
  const tx = eye[0] - position[0];
  const ty = eye[1] - position[1];
  const tz = eye[2] - position[2];
  const toward = (n[0] * tx + n[1] * ty + n[2] * tz) / Math.hypot(tx, ty, tz);
  if (toward <= 0) return 0;
  let shade =
    0.05 +
    0.7 * Math.max(n[0] * KEY_LIGHT[0] + n[1] * KEY_LIGHT[1] + n[2] * KEY_LIGHT[2], 0) +
    0.12 * Math.max(n[0] * FILL_LIGHT[0] + n[1] * FILL_LIGHT[1] + n[2] * FILL_LIGHT[2], 0) +
    0.4 * Math.max(n[0] * UNDER_LIGHT[0] + n[1] * UNDER_LIGHT[1] + n[2] * UNDER_LIGHT[2], 0) +
    0.08 * (1 - toward) ** 3;
  shade = Math.min(Math.min(shade * 1.15, 1) ** 1.7 * exposure, 1);
  // Never every grain lit, so a surface square to the light keeps its grain instead of going flat white;
  // and seen edge on, the grains crowd together, so they are let go dim.
  const lit = hash2(id, seed) < Math.min(shade, 0.78);
  return (lit ? 1 : 0.05) * (0.5 + 0.5 * shade) * smooth(span(toward, 0.02, 0.2));
}

/** How far round the key starts its turn: about its shaft, little enough that it already reads as a key. */
const EDGE = -0.87;
// Locking, it is face on as the camera comes back out of it, and turns once right round to land on the beat.
const ROUND = -Math.PI * 2;

/**
 * The key's pose: [yaw, pitch, roll], in key-scene.ts's terms. Both turns, unlocking and locking, end face
 * on, as the lock screen shows it when it opens: a round ring, a clear hole and both teeth.
 */
export function keyPose(t) {
  const locking = t >= T.dive[1];
  const at = locking ? T.locked : T.turn;
  const turn = landing(t, at, 0.3);
  const approach = locking ? 1 : smooth(span(t, T.regroup[0], at - 0.3));
  const idle = locking ? 0.09 * Math.sin((t - T.locked) * 1.3) * smooth(span(t, T.locked + 0.3, T.end + 0.6)) : 0;
  const yaw = (locking ? 0.03 : mix(-0.3 + 0.1 * approach, 0.03, Math.min(turn, 1))) + idle;
  // Locking, its sway picks up where the flight left it, so the grain's key and the end card's are one.
  const sway = locking ? T.dive[0] + t - T.implode[1] : t;
  const pitch = 0.04 * Math.sin(sway / 2.3 + 1.2);
  return [yaw, pitch, (locking ? ROUND : EDGE) * (1 - turn)];
}

/** A quarter turn's progress: it speeds up into its stop and lands hard, with one small rebound. */
function landing(t, at, duration) {
  if (t < at - duration) return 0;
  if (t < at) return easeIn(span(t, at - duration, at)) ** 0.8;
  const after = t - at;
  return 1 + 0.06 * Math.exp(-after / 0.07) * Math.sin(after * 38);
}
