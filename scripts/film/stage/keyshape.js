// The lock screen's key (src/renderer/src/components/key-scene.ts), flat and square on: its glyph's signed
// distance field, on the diagonal the lock screen sets it, in key units with y up. Where it stands in the
// frame is the end card's place for it, and the camera's one line runs through its shaft.

import { T } from './shots.js';

const [SC, SS] = [0.8525, -0.5227];
const SHIFT = 0.26;
/** Half the key's thickness, key units. */
export const HALF_DEPTH = 0.34;
/** The glyph point the camera's line passes through: in the shaft, next to the bow. */
const AXIS = [-0.1, 0];

function box(x, y, bx, by) {
  const qx = Math.abs(x) - bx;
  const qy = Math.abs(y) - by;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
}

/** The glyph: a bow, a shaft and two teeth, in glyph units; which part is nearest goes with it. */
export function glyph(x, y) {
  const bow = Math.abs(Math.hypot(x + 1.1, y) - 0.66) - 0.25;
  const shaft = box(x - 0.65, y, 0.86, 0.2);
  const tooth1 = box(x - 1.06, y + 0.36, 0.1, 0.24);
  const tooth2 = box(x - 1.4, y + 0.42, 0.11, 0.3);
  return Math.min(bow, shaft, tooth1, tooth2) - 0.04;
}

const toGlyph = ([x, y]) => [SC * x - SS * y + SHIFT, SS * x + SC * y];
const toFace = ([x, y]) => [SC * (x - SHIFT) + SS * y, -SS * (x - SHIFT) + SC * y];

/**
 * Bow first, then the shaft out to its tip, then the teeth: 0 to 1 over the key, the order it forms in
 * (and, from its far end, comes apart in).
 */
export function partOrder(x, y) {
  const along = Math.max(0, (x + 2.1) / 3.6);
  const tooth = y < -0.26 && x > 0.9;
  return tooth ? 0.86 + 0.14 * Math.min(1, (-y - 0.26) / 0.5) : Math.min(0.84, along * 0.84);
}

/**
 * Where the key sits: `unit` frame px per key unit at the camera's resting distance, its bounding box
 * centred on the end card's place; and the frame point its line through the shaft lands on, which is
 * where everything the camera flies past converges.
 */
export function keyPlacement(format) {
  const unit = format.end.keyUnit;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let gy = -1.2; gy <= 1.2; gy += 0.02) {
    for (let gx = -2.2; gx <= 1.8; gx += 0.02) {
      if (glyph(gx, gy) > 0) continue;
      const [fx, fy] = toFace([gx, gy]);
      x0 = Math.min(x0, fx);
      x1 = Math.max(x1, fx);
      y0 = Math.min(y0, fy);
      y1 = Math.max(y1, fy);
    }
  }
  const centre = [format.width / 2 + format.end.key[0], format.height / 2 + format.end.key[1]];
  const middle = [(x0 + x1) / 2, (y0 + y1) / 2];
  const [ax, ay] = toFace(AXIS);
  const vanish = [centre[0] + (ax - middle[0]) * unit, centre[1] - (ay - middle[1]) * unit];
  // Frame px from the vanishing point to key units (y up) and back.
  const toKey = (dx, dy) => toGlyph([ax + dx / unit, ay - dy / unit]);
  const fromKey = (gx, gy) => {
    const [fx, fy] = toFace([gx, gy]);
    return [(fx - ax) * unit, -(fy - ay) * unit];
  };
  const reach = Math.max(x1 - x0, y1 - y0) * unit;
  return { unit, vanish, toKey, fromKey, reach, half: HALF_DEPTH * unit };
}

/**
 * The key's grain cells on its face: every `cell` frame px square (at rest) whose centre is inside the
 * glyph, as offsets from the vanishing point, with its order and its coverage of the cell for the edge.
 */
export function keyCells(placement, cell) {
  const { toKey, reach } = placement;
  const cells = [];
  const n = Math.ceil(reach / cell) + 2;
  for (let i = -n; i <= n; i++) {
    for (let j = -n; j <= n; j++) {
      const x = (j + 0.5) * cell;
      const y = (i + 0.5) * cell;
      const [gx, gy] = toKey(x, y);
      const d = glyph(gx, gy) * placement.unit;
      if (d > cell * 0.5) continue;
      cells.push({ x, y, i, j, order: partOrder(gx, gy), cover: Math.min(1, 0.5 - d / cell) });
    }
  }
  return cells;
}

/** Landing order of the gather: the first at 2.0, half in by 2.2, the last at 2.46. */
export const landingAt = (order) => T.gather[0] + 0.25 + (T.gather[1] - T.gather[0] - 0.25) * order ** 1.2;
