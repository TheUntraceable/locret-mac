// The key the print's particles become, square on, in grain: its face is cells of one size, white once
// landed, and its thickness is filled with grains so the camera can pass through it. Two ways it forms:
// "gather", the static tightening into it, and "survive", a key-shaped remainder left behind when
// everything else is blasted away.

import { mix, span } from './camera.js';
import { glyph, HALF_DEPTH, keyCells, keyPlacement, landingAt } from './keyshape.js';
import { FRAME, RED } from './mark.js';
import { hash2 } from './random.js';
import { T } from './shots.js';

// The face's cells, frame px at rest; red grains are never smaller than this, so video keeps their colour.
export const CELL = 3;
const WHITE = [0xfc, 0xfc, 0xfc];
// Red, half way to white, white: a grain's three frames as it lands.
const LANDING = [RED, [0xff, 0xb3, 0xad], WHITE];
const FLIGHT = 0.26;
const MIN_FLIGHT = 0.22;

/** cubic-bezier(.6, 0, .1, 1): slow to leave, fast through the middle, settling with no overshoot. */
export function flight(x) {
  const [x1, y1, x2, y2] = [0.6, 0, 0.1, 1];
  const curve = (u, a, b) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (curve(mid, x1, x2) < x) lo = mid;
    else hi = mid;
  }
  return curve((lo + hi) / 2, y1, y2);
}

/** A grain's colour `frames` after it lands, shaded by `shade` once white. */
export function landed(frames, shade) {
  if (frames < 1) return LANDING[0];
  if (frames < 2) return LANDING[1];
  return WHITE.map((value) => value * shade);
}

export class Key {
  constructor(format, mark, mode) {
    this.format = format;
    this.mark = mark;
    this.mode = mode;
    this.placement = keyPlacement(format);
    this.vanish = this.placement.vanish;
    const half = HALF_DEPTH * this.placement.unit;
    this.half = half;
    this.cells = keyCells(this.placement, CELL).map((cell, index) => ({
      ...cell,
      index,
      shade: 0.84 + 0.16 * hash2(cell.i * 31 + 7, cell.j * 17 + 3),
      lands:
        mode === 'gather'
          ? landingAt(Math.min(1, 0.2 * cell.order + 0.8 * hash2(cell.i * 5 + 1, cell.j * 3 + 2)))
          : landingAt(cell.order) + (hash2(cell.i, cell.j) - 0.5) * 0.04,
    }));
    for (const cell of this.cells) cell.lands = Math.min(cell.lands, T.gather[1]);
    // Its thickness: grains through the glyph from the back face to just behind the front.
    this.volume = [];
    let n = 0;
    while (this.volume.length < 14000) {
      n++;
      const cell = this.cells[Math.floor(hash2(n, 1) * this.cells.length)];
      const x = cell.x + (hash2(n, 2) - 0.5) * CELL;
      const y = cell.y + (hash2(n, 3) - 0.5) * CELL;
      if (glyph(...this.placement.toKey(x, y)) > 0) continue;
      this.volume.push({
        cell,
        x,
        y,
        z: half - 2 * half * (0.04 + 0.96 * hash2(n, 4)),
        shade: 0.4 + 0.3 * hash2(n, 5),
      });
    }
    this.plan = null;
  }

  /** Whether a frame point lies on the key as it will stand. */
  covers(x, y) {
    return glyph(...this.placement.toKey(x - this.vanish[0], y - this.vanish[1])) < 0;
  }

  /**
   * The gather: every grain of the static in frame goes in a straight line from where it froze to a place
   * of its own on the key, all at once from wherever they lie, so the key condenses everywhere together.
   * Grains are dealt to cells at random, never by direction, so no stream or front can form; each flies
   * at least MIN_FLIGHT and lands with its cell.
   */
  gatherPlan() {
    const { width, height } = this.format;
    const inFrame = ({ x, y }) => x > -8 && x < width + 8 && y > -8 && y < height + 8;
    const stopped = this.mark.staticAt(T.gather[0]).filter(inFrame);
    stopped.sort((a, b) => hash2(a.grain.seed, 41) - hash2(b.grain.seed, 41));
    const plan = new Map();
    for (const [i, { grain }] of stopped.entries()) {
      const cell = this.cells[i % this.cells.length];
      const leaves = Math.min(
        mix(T.gather[0] + 0.08, T.gather[0] + 0.25, hash2(grain.seed, 43)),
        cell.lands - MIN_FLIGHT,
      );
      plan.set(grain, { cell, leaves });
    }
    return plan;
  }

  /** The key forming, from the obliteration to its landing; still and white from then on. */
  drawForming(raster, t) {
    if (this.mode === 'survive') return this.drawSurvive(raster, t);
    this.plan ??= this.gatherPlan();
    const [vx, vy] = this.vanish;
    this.mark.drawBreakUp(raster, t, (grain) => t >= (this.plan.get(grain)?.leaves ?? T.gather[0]));
    for (const cell of this.cells)
      if (t >= cell.lands) raster.square(vx + cell.x, vy + cell.y, CELL, this.lit(cell, t));
    for (const [grain, { cell, leaves }] of this.plan) {
      if (t < leaves || t >= cell.lands) continue;
      const from = this.mark.staticOf(grain, leaves);
      const u = flight(span(t, leaves, cell.lands));
      raster.square(mix(from.x, vx + cell.x, u), mix(from.y, vy + cell.y, u), mix(Math.max(from.side, 3), 3.5, u), RED);
    }
  }

  /** A landed cell's colour at t, with its edge's coverage. */
  lit(cell, t) {
    const [r, g, b] = landed((t - cell.lands) / FRAME, cell.shade);
    return [r * cell.cover, g * cell.cover, b * cell.cover];
  }

  /**
   * What is left of the print where the key will be stays, red, churning cell by cell as the rest fills
   * in round it, and each cell locks still and white in the key's landing order.
   */
  drawSurvive(raster, t) {
    const [vx, vy] = this.vanish;
    const frame = Math.floor((t - T.obliterate[0]) / FRAME);
    this.mark.drawBreakUp(raster, t, (grain) => grain.kept && t >= this.cellUnder(grain).lands);
    if (t < T.obliterate[0] + FRAME) return;
    for (const cell of this.cells) {
      if (t >= cell.lands) {
        raster.square(vx + cell.x, vy + cell.y, CELL, this.lit(cell, t));
        continue;
      }
      const fill = mix(0.15, 0.85, span(t, T.obliterate[0], cell.lands) ** 0.7);
      if (hash2(cell.index * 3 + 1, frame) > fill) continue;
      const dx = Math.round((hash2(cell.index, frame * 7) - 0.5) * 2) * CELL;
      const dy = Math.round((hash2(cell.index + 5, frame * 3) - 0.5) * 2) * CELL;
      const shade = 0.7 + 0.3 * hash2(cell.index, frame);
      raster.square(
        vx + cell.x + dx,
        vy + cell.y + dy,
        CELL,
        RED.map((value) => value * shade),
      );
    }
  }

  /** The cell a frame point falls in, or the nearest by landing order. */
  cellUnder(grain) {
    if (!grain.cell) {
      const x = grain.x - this.vanish[0];
      const y = grain.y - this.vanish[1];
      let best = this.cells[0];
      let distance = Number.POSITIVE_INFINITY;
      for (const cell of this.cells) {
        const d = (cell.x - x) ** 2 + (cell.y - y) ** 2;
        if (d < distance) {
          distance = d;
          best = cell;
        }
      }
      grain.cell = best;
    }
    return grain.cell;
  }

  /** When a cell lands at the end, bow first, then the shaft, the teeth last, on the locked cue. */
  endLands(cell) {
    return mix(T.locked - 0.95, T.locked, cell.order ** 1.2);
  }

  /**
   * The key assembling at the end, as the camera pulls back out of it: each cell's grain comes in from the
   * field behind and lands on the face.
   */
  drawReturn(raster, project, t, draw) {
    this.drawInFlight(raster, project, (cell) => t >= this.endLands(cell), draw);
    for (const cell of this.cells) {
      const lands = this.endLands(cell);
      if (t >= lands || t < lands - FLIGHT) continue;
      const u = flight(span(t, lands - FLIGHT, lands));
      const out = 1.3 + 0.4 * hash2(cell.index, 77);
      const at = project(
        mix(cell.x * out, cell.x, u),
        mix(cell.y * out, cell.y, u),
        mix(-300 - 500 * hash2(cell.index, 78), this.half, u),
      );
      if (at) draw(raster, at, CELL, cell.shade * cell.cover * mix(0.6, 1, u), WHITE);
    }
  }

  /**
   * The key seen by the camera in flight: `project(x, y, z)` takes a point at rest frame px from the axis
   * (z towards the camera) to [screen x, screen y, scale]. `present(cell)` says whether a face cell is
   * there yet; the grains behind it come with it.
   */
  drawInFlight(raster, project, present = () => true, draw) {
    for (const cell of this.cells) {
      if (!present(cell)) continue;
      // Solid at rest; as the camera nears, the cells come off their grid and read as grains.
      const at = project(cell.x, cell.y, this.half);
      if (at && at[2] > 1) {
        const loose = Math.min(1, (at[2] - 1) / 3) * CELL * at[2];
        at[0] += (hash2(cell.index, 41) - 0.5) * loose;
        at[1] += (hash2(cell.index, 43) - 0.5) * loose;
      }
      if (at) draw(raster, at, CELL, cell.shade * cell.cover, WHITE);
    }
    for (const grain of this.volume) {
      const at = project(grain.x, grain.y, grain.z);
      if (at && present(grain.cell)) draw(raster, at, CELL, grain.shade, WHITE);
    }
  }
}
