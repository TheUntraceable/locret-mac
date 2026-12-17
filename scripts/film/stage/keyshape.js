// The lock screen's key (src/renderer/src/components/key-scene.ts) as a solid: the same glyph, extruded
// and rounded by the same signed distance field, set on the same diagonal, turned by the same yaw and
// pitch and lit by the same lights. The shader raymarches it per pixel; here its surface is sampled once
// as grains, each with its normal, and every frame they are turned, lit and dithered as the shader does.
// Key units, y up, z towards the viewer, as in the shader.

import { hash2 } from './random.js';

const SET = [0.8525, -0.5227];
const SHIFT = 0.26;
const SLAB = 0.3;
const ROUND = 0.04;
/** Half the key's thickness, key units. */
export const HALF_DEPTH = SLAB + ROUND;
// The shader's lights, in its y-up frame.
const KEY_LIGHT = normalise([-0.45, 0.85, 0.7]);
const FILL_LIGHT = normalise([0.8, -0.2, 0.5]);

function normalise([x, y, z]) {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

function box(x, y, bx, by) {
  const qx = Math.abs(x) - bx;
  const qy = Math.abs(y) - by;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
}

/** The shader's glyph: a ring for the bow, a long shaft, two teeth hanging off its end. */
export function glyph(x, y) {
  const bow = Math.abs(Math.hypot(x + 1.1, y) - 0.66) - 0.25;
  const shaft = box(x - 0.65, y, 0.86, 0.2);
  const tooth1 = box(x - 1.06, y + 0.36, 0.1, 0.24);
  const tooth2 = box(x - 1.4, y + 0.42, 0.11, 0.3);
  return Math.min(bow, shaft, tooth1, tooth2);
}

function gradient(x, y) {
  const e = 1e-4;
  const gx = glyph(x + e, y) - glyph(x - e, y);
  const gy = glyph(x, y + e) - glyph(x, y - e);
  const length = Math.hypot(gx, gy) || 1;
  return [gx / length, gy / length];
}

/** The shader's distance field, in the key's own frame. */
export function solid(x, y, z) {
  const wx = glyph(x, y);
  const wz = Math.abs(z) - SLAB;
  return Math.min(Math.max(wx, wz), 0) + Math.hypot(Math.max(wx, 0), Math.max(wz, 0)) - ROUND;
}

/**
 * Grains over the key's surface, `spacing` key units apart: the front face, and the sides with the
 * rounded rim between them. The back is never seen, as the key never turns more than a quarter.
 * Each grain: its place and normal in the key's frame, and a threshold for its dither.
 */
export function surface(spacing) {
  const points = [];
  const add = (x, y, z, nx, ny, nz, salt) => {
    const n = points.length;
    points.push({ x, y, z, nx, ny, nz, dither: hash2(n * 7 + 3, salt), seed: n });
  };
  const jitter = (i, j, salt) => (hash2(i * 92821 + salt, j * 68917 - salt) - 0.5) * spacing * 0.8;
  for (let i = -2.1 / spacing; i < 1.8 / spacing; i++) {
    for (let j = -1.2 / spacing; j < 1.2 / spacing; j++) {
      const x = i * spacing + jitter(i, j, 1);
      const y = j * spacing + jitter(i, j, 2);
      const g = glyph(x, y);
      if (g <= 0) add(x, y, HALF_DEPTH, 0, 0, 1, 1);
      // Near the outline: projected onto it, then the side and the rim from there.
      if (Math.abs(g) < spacing * 0.75) {
        const [gx, gy] = gradient(x, y);
        const cx = x - g * gx;
        const cy = y - g * gy;
        for (let k = 0; k * spacing <= 2 * SLAB; k++) {
          const z = -SLAB + k * spacing + jitter(i, k, 3) * 0.5;
          add(cx + ROUND * gx, cy + ROUND * gy, Math.min(SLAB, z), gx, gy, 0, 2);
        }
        const steps = Math.ceil(((Math.PI / 2) * ROUND * 1.4) / spacing);
        for (let k = 1; k < steps; k++) {
          const a = ((k + 0.5 * hash2(i, k)) / steps) * (Math.PI / 2);
          add(
            cx + ROUND * Math.cos(a) * gx,
            cy + ROUND * Math.cos(a) * gy,
            SLAB + ROUND * Math.sin(a),
            Math.cos(a) * gx,
            Math.cos(a) * gy,
            Math.sin(a),
            4,
          );
        }
      }
    }
  }
  return points;
}

/** Grains through the key's thickness, for the camera to pass through. */
export function volume(count) {
  const points = [];
  for (let n = 0; points.length < count; n++) {
    const x = -2.1 + 3.9 * hash2(n, 11);
    const y = -1.2 + 2.4 * hash2(n, 12);
    const z = -SLAB + 2 * SLAB * hash2(n, 13);
    if (solid(x, y, z) < 0) points.push({ x, y, z, shade: 0.4 + 0.3 * hash2(n, 14) });
  }
  return points;
}

/**
 * A pose: key frame to line units (x right, y down, z towards the viewer), `unit` line units per key unit,
 * turned by `yaw` and `pitch` as the shader turns it. Returns the matrix for places, the one for normals,
 * and where the key's own origin goes (the shader's centre of turn, on the camera's line).
 */
export function poseMatrix(unit, yaw, pitch) {
  const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
  // The shader turns world into key with pitch · yaw, then sets the diagonal; this is the way back.
  const turn = (v) => {
    const [x0, y0, z0] = v;
    const [x1, y1, z1] = [x0, cp * y0 + sp * z0, -sp * y0 + cp * z0];
    return [cy * x1 - sy * z1, y1, sy * x1 + cy * z1];
  };
  const toWorld = ([x, y, z]) => {
    const [c, s] = SET;
    return turn([c * x + s * y, -s * x + c * y, z]);
  };
  const columns = [toWorld([1, 0, 0]), toWorld([0, 1, 0]), toWorld([0, 0, 1])];
  const normal = [0, 1, 2].map((r) => columns.map((column) => (r === 1 ? -column[r] : column[r])));
  const place = normal.map((row) => row.map((value) => value * unit));
  const origin = place.map((row) => -row[0] * SHIFT);
  return { place, normal, origin };
}

/** A key-frame point to line units under a pose. */
export function placeOf({ place, origin }, x, y, z) {
  return [
    place[0][0] * x + place[0][1] * y + place[0][2] * z + origin[0],
    place[1][0] * x + place[1][1] * y + place[1][2] * z + origin[1],
    place[2][0] * x + place[2][1] * y + place[2][2] * z + origin[2],
  ];
}

export function normalOf({ normal }, x, y, z) {
  return [
    normal[0][0] * x + normal[0][1] * y + normal[0][2] * z,
    normal[1][0] * x + normal[1][1] * y + normal[1][2] * z,
    normal[2][0] * x + normal[2][1] * y + normal[2][2] * z,
  ];
}

/**
 * The shader's shade for a normal (line units, y down) seen along `view` (from the point to the eye),
 * with `light` its sheet of light (0 to 1) and `exposure` how far it is pushed towards white.
 */
export function shadeOf([nx, ny, nz], view, light, exposure) {
  const key = Math.max(0, nx * KEY_LIGHT[0] - ny * KEY_LIGHT[1] + nz * KEY_LIGHT[2]);
  const fill = Math.max(0, nx * FILL_LIGHT[0] - ny * FILL_LIGHT[1] + nz * FILL_LIGHT[2]);
  const facing = Math.max(0, nx * view[0] + ny * view[1] + nz * view[2]);
  const shade = 0.05 + 0.7 * key + 0.12 * fill + 0.25 * (1 - facing) ** 3;
  return Math.min(1, Math.max(0, shade * (0.85 + 0.5 * light) * exposure)) ** 1.7;
}

// The most of a face that is ever lit, so black shows between the grains even where the light is full.
const MOST = 0.8;

/** How bright a grain is: lit with the shade's probability, as the shader dithers, or all but dark. */
export const brightness = (shade, dither) => (dither < Math.min(shade, MOST) ? 1 : 0.05) * (0.22 + 0.78 * shade);
