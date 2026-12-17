// The key built out of blocks: a grid of small cubes through its volume, one wherever its surface passes.
// Each flies in on a curve, turns to line up and locks into place; the working edge climbs the key from
// the bottom of the bow, round the ring, up the shaft, to the teeth. A block is brightest as it locks; a
// moment after, its seams close and the key's own fine grain takes its place, in the same colour.

import { mix, smooth, span } from './camera.js';
import { normalOf, placeOf, shadeOf } from './keyshape.js';
import { RED } from './mark.js';
import { hash2 } from './random.js';

const WHITE = [0xfc, 0xfc, 0xfc];
// Seconds after locking that a block is at its brightest, then set with its seams, then the key's grain.
const HOT = 0.1;
const SEAMED = 0.1;
// The share of blocks that land on the finished part below their place and climb to it.
const CLIMBERS = 0.14;
// The share of its way a block comes as a plain grain before it takes on faces.
const FACES = 0.6;

/**
 * Where on its way up the key a block is, 0 to 1: the bow by its height in the frame, bottom first, so the
 * ring closes at its top; then the shaft from the bow out; the teeth last.
 */
function pathOrder(x, y, z, screenHeight) {
  if (Math.hypot(x + 1.1, y) < 0.95 && x < -0.3) return 0.48 * screenHeight;
  if (y < -0.2 && x > 0.92) return 0.86 + 0.14 * span(x, 0.92, 1.55) + 0.01 * (0.5 - z);
  return 0.48 + 0.38 * span(x, -0.3, 1.55);
}

export class Build {
  /**
   * `key` gives the voxels and poses; `from` and `to` when the first and last blocks lock; `source(block)`
   * where a block starts from and its speed then; `hot` whether blocks fly red.
   */
  constructor(key, { from, to, source, hot }) {
    this.key = key;
    this.from = from;
    this.to = to;
    this.source = source;
    this.hot = hot;
    const pose = key.poseAt(to);
    const placed = key.voxels.map((voxel) => placeOf(pose, voxel.x, voxel.y, voxel.z)[1]);
    const [top, bottom] = [Math.min(...placed), Math.max(...placed)];
    const blocks = key.voxels.map((voxel, index) => {
      const height = (bottom - placed[index]) / (bottom - top);
      // Neighbours in runs and clusters: a coarse field over the key moves whole patches earlier or later.
      const patch = hash2(
        Math.floor(voxel.x / 0.19) * 7 + 3,
        Math.floor(voxel.y / 0.19) * 11 + Math.floor(voxel.z / 0.3),
      );
      const order = pathOrder(voxel.x, voxel.y, voxel.z, height) + 0.05 * (patch - 0.5) + 0.006 * hash2(index, 5);
      return { voxel, index, order, seed: index * 13 + 5 };
    });
    blocks.sort((a, b) => a.order - b.order);
    // Slow enough at first to see single blocks arrive, then faster and faster to a rush at the end.
    for (const [rank, block] of blocks.entries()) {
      block.locks = mix(from, to, (rank / (blocks.length - 1)) ** (1 / 2.4));
      block.flight = mix(0.55, 0.3, span(block.locks, from, to));
      block.peels = block.locks - block.flight;
      block.turn = mix(1.2, 3, hash2(block.index, 6));
      block.axis = unit([hash2(block.index, 7) - 0.5, hash2(block.index, 8) - 0.5, hash2(block.index, 9) - 0.5]);
      block.climbs = rank > 40 && hash2(block.index, 10) < CLIMBERS;
    }
    // A climber lands on a finished block a little way back along the path and climbs from there.
    for (const [rank, block] of blocks.entries()) {
      if (!block.climbs) continue;
      const back = blocks[Math.max(0, rank - 12 - Math.floor(hash2(block.index, 11) * 30))];
      block.lands = block.locks - mix(0.12, 0.22, hash2(block.index, 12));
      block.peels = block.lands - block.flight;
      block.on = back;
    }
    this.blocks = blocks;
    this.byIndex = new Map(blocks.map((block) => [block.index, block]));
  }

  /** When a voxel's fine grain shows: once its block has locked and closed its seams, or the build is done. */
  shows(voxel, t) {
    const block = this.byIndex.get(voxel);
    return t >= Math.min(block.locks + HOT + SEAMED, this.to);
  }

  /** A block's centre at t (line units), and the turn still to come out of it, or null before it peels. */
  centreAt(block, t) {
    if (t < block.peels) return null;
    const { key } = this;
    const home = (voxel, at) => placeOf(key.poseAt(at), voxel.x, voxel.y, voxel.z);
    const lands = block.lands ?? block.locks;
    if (t >= block.locks) return home(block.voxel, t);
    if (block.on && t >= lands) {
      // Climbing: over the finished part, lifted off it by a block, to its own place.
      const u = smooth(span(t, lands, block.locks));
      const from = home(block.on.voxel, t);
      const to = home(block.voxel, t);
      const normal = normalOf(key.poseAt(t), ...block.voxel.normal);
      const lift = key.block * key.unit * 0.9 * Math.sin(Math.PI * u);
      return from.map((v, k) => mix(v, to[k], u) + normal[k] * lift);
    }
    const target = home(block.on ? block.on.voxel : block.voxel, lands);
    const [start, velocity] = this.source(block);
    const duration = lands - block.peels;
    const normal = normalOf(key.poseAt(lands), ...block.voxel.normal);
    // In from outside and below the working edge, arriving at speed and stopping dead on its place.
    const approach = unit([normal[0], normal[1] + 0.7, normal[2]]);
    const reach = Math.hypot(...target.map((v, k) => v - start[k])) * 0.35;
    const c1 = start.map((v, k) => v + (velocity[k] * duration) / 3);
    const c2 = target.map((v, k) => v + approach[k] * reach);
    const u = span(t, block.peels, lands);
    return [0, 1, 2].map(
      (k) => (1 - u) ** 3 * start[k] + 3 * u * (1 - u) ** 2 * c1[k] + 3 * u * u * (1 - u) * c2[k] + u ** 3 * target[k],
    );
  }

  /** Every block between peeling out and giving way to the key's grain: a grain, then a cube. */
  draw(raster, view, t) {
    for (const block of this.blocks) {
      if (t < block.peels || t >= block.locks + HOT + SEAMED || t >= this.to) continue;
      const centre = this.centreAt(block, t);
      if (centre) this.drawCube(raster, view, block, centre, t);
    }
  }

  drawCube(raster, view, block, centre, t) {
    const { key } = this;
    const pose = key.poseAt(t);
    const lands = block.lands ?? block.locks;
    const flying = span(t, block.peels, lands);
    const colour = this.hot ? RED : WHITE;
    const at = view.project(centre);
    if (!at) return;
    // A plain grain until the last of its way in, and at the start when it is near enough the lens to loom;
    // at the end no larger than the cloud's near grains. Near and in place at the end it is scattered
    // below, or the blocks' squares line up into stripes.
    const near = at[2] > 1.5;
    if (flying < FACES || (near && this.hot)) {
      const side = key.grain * (this.hot ? Math.max(1, at[2]) ** 0.6 : Math.min(4, Math.max(1, at[2])) ** 0.4);
      raster.solid(
        at[0],
        at[1],
        side,
        colour.map((v) => v * 0.85),
        view.distance - centre[2],
      );
      return;
    }
    // Taking on faces the last of the way in, growing to its size as it turns to line up.
    const grow = mix(0.35, 1, smooth(span(flying, FACES, 1)));
    const turn = t >= lands ? 0 : block.turn * (1 - flying) ** 2;
    const axes = [0, 1, 2].map((k) =>
      rotate(normalOf(pose, ...[0, 1, 2].map((j) => (j === k ? 1 : 0))), block.axis, turn),
    );
    const edge = key.block * key.unit * 0.94 * grow;
    // Seen large, and always at the end, where the camera leaves the key: fine grains scattered through
    // it, not faces of cells, which line up into stripes there.
    if (!this.hot || edge * at[2] > 7) {
      const count = Math.max(1, Math.min(60, Math.round(((edge * at[2]) / (2 * key.grain)) ** 2)));
      // Wider than the block at the end, so the rows it is built in do not show through.
      const spread = edge * (this.hot ? 1 : 3);
      for (let g = 0; g < count; g++) {
        const point = centre.map((v, k) => v + (hash2(block.index, 200 + g * 4 + k) - 0.5) * spread);
        const to = view.project(point);
        if (!to) continue;
        const level = 0.35 + 0.65 * hash2(block.index, 203 + g * 4);
        raster.solid(
          to[0],
          to[1],
          key.grain * Math.max(1, to[2]) ** 0.4,
          colour.map((v) => v * level),
          view.distance - point[2],
        );
      }
      return;
    }
    const state = t < block.locks ? 'flying' : t < block.locks + HOT ? 'hot' : 'set';
    const seam = state === 'set' ? 0.7 * (1 - span(t, block.locks + HOT, block.locks + HOT + SEAMED)) : 0.7;
    const eye = [0, 0, view.distance];
    for (let k = 0; k < 3; k++) {
      for (const sign of [1, -1]) {
        const n = axes[k].map((v) => v * sign);
        const middle = centre.map((v, j) => v + (n[j] * edge) / 2);
        const toEye = eye.map((v, j) => v - middle[j]);
        const length = Math.hypot(...toEye);
        if (n[0] * toEye[0] + n[1] * toEye[1] + n[2] * toEye[2] <= 0) continue;
        const a = axes[(k + 1) % 3];
        const b = axes[(k + 2) % 3];
        const corner = (p, q) => view.project(middle.map((v, j) => v + ((a[j] * p + b[j] * q) * edge) / 2));
        const c00 = corner(-1, -1);
        const c10 = corner(1, -1);
        const c01 = corner(-1, 1);
        if (!c00 || !c10 || !c01) continue;
        const shade = shadeOf(
          n,
          toEye.map((v) => v / length),
          key.lightAt(block.voxel.x, key.frontAt(t)),
          key.exposure,
        );
        const cells = Math.max(2, Math.round((edge * c00[2] * 1.4) / key.grain));
        const face = block.seed * 6 + k * 2 + (sign > 0 ? 0 : 1);
        // The working edge, coming in and just locked, the brightest red in the frame.
        const heat = state === 'set' ? 1 : 1.6;
        raster.face(
          c00,
          [c10[0] - c00[0], c10[1] - c00[1]],
          [c01[0] - c00[0], c01[1] - c00[1]],
          view.distance - middle[2],
          (u, v, inset) => {
            // Grain on a solid face: a lit grain or a darker one, never a hole, so each side reads as one tone.
            const lit = hash2(face, Math.floor(u * cells) * 97 + Math.floor(v * cells)) < shade ? 1 : 0.6;
            const level = Math.min(1, lit * (0.22 + 0.78 * shade) * heat + (heat > 1 ? 0.25 : 0));
            const k2 = inset < seam ? level * 0.15 : level;
            return [colour[0] * k2, colour[1] * k2, colour[2] * k2];
          },
        );
      }
    }
  }
}

function unit([x, y, z]) {
  const length = Math.hypot(x, y, z) || 1;
  return [x / length, y / length, z / length];
}

/** Rodrigues: `v` turned by `angle` about the unit `axis`. */
function rotate(v, axis, angle) {
  if (angle === 0) return v;
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const dot = v[0] * axis[0] + v[1] * axis[1] + v[2] * axis[2];
  const cross = [axis[1] * v[2] - axis[2] * v[1], axis[2] * v[0] - axis[0] * v[2], axis[0] * v[1] - axis[1] * v[0]];
  return v.map((value, k) => value * c + cross[k] * s + axis[k] * dot * (1 - c));
}
