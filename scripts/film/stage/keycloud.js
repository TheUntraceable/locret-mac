import { smooth, span } from './camera.js';
import { hash2 } from './random.js';

// The lock screen's key as a solid made of grain: its surface sampled from every side, so the camera can
// push through its face. Same shape and light as key.js, which draws it from one viewpoint only, for the
// end card. Its face's own coordinates (key units, x right, y up, z towards the viewer, origin where the
// lock screen centres it) are what the print, the grain and the shader share.

// key-scene.ts's mat2 SET: the glyph is drawn on a diagonal.
const [SC, SS] = [0.8525, -0.5227];
const SHIFT = 0.26;
// Half the slab's thickness, with the shader's 0.04 rounding.
export const HALF_DEPTH = 0.34;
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

/** Glyph space to the face: the diagonal the lock screen draws the key on. */
export const toFace = ([x, y]) => [SC * (x - SHIFT) + SS * y, -SS * (x - SHIFT) + SC * y];
export const fromFace = ([x, y]) => [SC * x - SS * y + SHIFT, SS * x + SC * y];

/**
 * The key as single lines, in glyph space: the bow's ring, the shaft through to its tip and a stub down for
 * each tooth, each with how far the solid key reaches either side of it. Grown thick by those widths it is
 * the glyph; drawn as one ridge each it is the key the print holds.
 */
export const SKELETON = [
  { ring: [-1.1, 0, 0.66], half: 0.29 },
  { from: [-0.44, 0], to: [1.4, 0], half: 0.24 },
  { from: [1.06, 0], to: [1.06, -0.5], half: 0.14 },
  { from: [1.4, 0], to: [1.4, -0.61], half: 0.15 },
];

/**
 * The skeleton's nearest point to (x, y): which line, how far along it, the signed distance across it, and
 * the point itself.
 */
export function onSkeleton(x, y) {
  let best = null;
  let start = 0;
  for (const [index, part] of SKELETON.entries()) {
    let along;
    let across;
    let length;
    let foot;
    if (part.ring) {
      const [cx, cy, r] = part.ring;
      const angle = Math.atan2(y - cy, x - cx);
      length = 2 * Math.PI * r;
      along = (((angle + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI)) * length;
      across = Math.hypot(x - cx, y - cy) - r;
      foot = [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
    } else {
      const [ax, ay] = part.from;
      const [bx, by] = part.to;
      length = Math.hypot(bx - ax, by - ay);
      const [tx, ty] = [(bx - ax) / length, (by - ay) / length];
      const s = Math.min(Math.max((x - ax) * tx + (y - ay) * ty, 0), length);
      const [px, py] = [ax + tx * s, ay + ty * s];
      along = s;
      across = Math.sign((x - ax) * -ty + (y - ay) * tx || 1) * Math.hypot(x - px, y - py);
      foot = [px, py];
    }
    if (!best || Math.abs(across) < Math.abs(best.across)) best = { part: index, along: start + along, across, foot };
    start += length + 1;
  }
  return best;
}

export const skeletonDistance = (x, y) => Math.abs(onSkeleton(x, y).across);

/** The same distance in GLSL, for the terrain shader that lights the line. */
export const SKELETON_GLSL = `
float segmentDistance(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
}
vec2 glyphOf(vec2 face) {
  return vec2(${SC} * face.x - (${SS}) * face.y + ${SHIFT}, ${SS} * face.x + ${SC} * face.y);
}
float skeleton(vec2 q) {
  float d = abs(length(q - vec2(${SKELETON[0].ring[0]}, ${SKELETON[0].ring[1]}.0)) - ${SKELETON[0].ring[2]});
${SKELETON.slice(1)
  .map(
    (part) =>
      `  d = min(d, segmentDistance(q, vec2(${part.from.map((v) => v.toFixed(3))}), vec2(${part.to.map((v) => v.toFixed(3))})));`,
  )
  .join('\n')}
  return d;
}`;

/** The middle of the face's extent: put on the camera's line it centres the key, and it lies on the bow's metal. */
export const KEY_AIM = (() => {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let y = -2.5; y <= 2.5; y += 0.01) {
    for (let x = -2.5; x <= 2.5; x += 0.01) {
      if (glyph(...fromFace([x, y])) > 0) continue;
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
    }
  }
  // The middle of the metal nearest the middle of the key, so the camera's line goes in through solid key.
  const centre = fromFace([(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]);
  return toFace(onSkeleton(...centre).foot);
})();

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
  const cell = format.grain / format.key.lockScreen;
  const grains = [];
  const add = (q, n, u, v) => grains.push({ q, n, u, v });
  const toGlyph = (px, py) => fromFace([px, py]);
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
      grains[grains.length - 1].at = [i, j];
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
  return { grains, half: cell / 2, cell, toGlyph };
}

/** Glyph space to world for the key standing square to the camera, its face's origin at `center`. */
export function keyFrame(format, center) {
  const { unit } = format.key;
  const direction = ([x, y, z]) => [(SC * x + SS * y) * unit, (SS * x - SC * y) * unit, z * unit];
  return {
    point: (q) => {
      const [x, y] = toFace(q);
      return [center[0] + x * unit, center[1] - y * unit, center[2] + q[2] * unit];
    },
    direction,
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
  const lit = hash2(id, seed) < Math.min(shade, 0.7);
  return (lit ? 1 : 0.05) * (0.5 + 0.5 * shade) * smooth(span(toward, 0.02, 0.2));
}
