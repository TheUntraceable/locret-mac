// The flight from the key to the window and, at the end, back. One straight line: the camera looks square
// on along the axis through the key's shaft and only moves along it. Distances are frame px at the key's
// resting size; the key's axis is the origin, z towards the camera, and the camera's centre of view stays
// on the key's place in the frame, so everything converges there.
//
// The field between key and window is single grains, the key's own, evenly random and finer and dimmer
// with distance. As the window comes, grains in sight fly straight to the lit pixels of the app's lines
// and become them, and the live app shows each line from then on.

import { clamp01, makeCamera, mix, span } from './camera.js';
import { hash2, seeded } from './random.js';
import { T } from './shots.js';

const WHITE = [0xfc, 0xfc, 0xfc];
const STEP = 1 / 1000;
// When the push into the key starts and the speed it reaches through the field; when it brakes to the
// drop's creep.
const PUSH = [T.dive[0], T.face];
const BRAKE = [T.face + 0.65, T.resolve[1]];
// When the window's place first shows, and how much smaller it is then than at the drop.
const SHOWS = T.face + 0.5;
const FAR = 16;
// The ending runs the flight backwards, faster: from the window at the pull's start to the key at rest.
const RETURN = [T.implode[0], T.locked];
const GRAINS = 220000;
// The window is at full brightness by the time the field round it has gone, so the frame never dims.
const LIT = T.resolve[0] + 0.7;

const smootherstep = (x) => x * x * x * (x * (x * 6 - 15) + 10);
const smoothstep = (x) => x * x * (3 - 2 * x);

/** cubic-bezier(.6, 0, .1, 1): slow to leave, fast through the middle, settling with no overshoot. */
export function flightEase(x) {
  const curve = (u, a, b) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (curve(mid, 0.6, 0.1) < x) lo = mid;
    else hi = mid;
  }
  return curve((lo + hi) / 2, 0, 1);
}

/**
 * The camera's distance from the key's front face plane along the line, as a table of 1 ms steps: still
 * until the dive, pushing in from rest to cross the face at its cue, at a steady speed through the field,
 * then braking to a creep. Returns the table and the window's distance behind the key, set so that the
 * window is FAR times smaller where its place first shows than at the drop.
 */
function buildLine(format, half) {
  const focal = format.focal;
  // The push covers the distance to the face, starting and ending smoothly: a smoothstep's area is half.
  const speed = focal / ((PUSH[1] - PUSH[0]) * 0.5);
  const solve = (creep) => {
    const table = [];
    let at = focal + half;
    for (let i = 0; i * STEP <= RETURN[1] + 1; i++) {
      const t = i * STEP;
      table.push(at);
      let v = 0;
      if (t >= PUSH[0] && t < PUSH[1]) v = speed * smoothstep(span(t, ...PUSH));
      else if (t >= PUSH[1]) v = mix(speed, creep, smootherstep(span(t, ...BRAKE)));
      at -= v * STEP;
    }
    const sample = (t) => table[Math.round(t / STEP)];
    const depth = (sample(SHOWS) - FAR * sample(T.drop)) / (FAR - 1);
    return { table, depth, arrival: sample(T.drop) + depth };
  };
  let line = solve(0);
  for (let i = 0; i < 3; i++) line = solve(format.drop.creep * line.arrival);
  return line;
}

export class Flight {
  constructor(format, key) {
    this.format = format;
    this.key = key;
    this.focal = format.focal;
    this.vanish = key.vanish;
    const { table, depth, arrival } = buildLine(format, key.half);
    this.table = table;
    // The window's plane, its scale (window frame px to line units) and its centre, which lands on the frame's.
    this.depth = depth;
    this.scale = (format.drop.size * arrival) / this.focal;
    this.centre = [
      ((format.width / 2 - this.vanish[0]) * arrival) / this.focal,
      ((format.height / 2 - this.vanish[1]) * arrival) / this.focal,
    ];
    this.field = this.buildField();
    this.lines = new Map();
  }

  /** Where the camera is along the line at film time t (the ending reads the dive backwards). */
  at(t) {
    return this.table[Math.min(this.table.length - 1, Math.max(0, Math.round(t / STEP)))];
  }

  /** The dive's time the ending is at, at film time t. */
  static mirror(t) {
    return mix(T.drop, PUSH[0] - 0.25, span(t, ...RETURN));
  }

  /** A point (line units) to [screen x, screen y, scale] from camera distance `camera`, or null behind it. */
  project(camera, x, y, z) {
    const d = camera - z;
    if (d < 40) return null;
    const s = this.focal / d;
    return [this.vanish[0] + x * s, this.vanish[1] + y * s, s];
  }

  /** The app's camera (for its CSS and the pointer), from camera distance `camera`. */
  windowCamera(camera) {
    const { scale, centre, focal, format } = this;
    const distance = camera + this.depth;
    // The app's world is its window filling the frame at the focal distance; in it this camera sits back
    // and across by the window's own scale, and its view is shifted onto the key's place.
    return makeCamera({
      x: -centre[0] / scale,
      y: -centre[1] / scale,
      z: distance / scale,
      focal,
      shift: [this.vanish[0] - format.width / 2, this.vanish[1] - format.height / 2],
    });
  }

  /** A point of the window, frame px at the fill capture, to line units on its plane. */
  onWindow(fx, fy) {
    const { format } = this;
    return [
      this.centre[0] + (fx - format.width / 2) * this.scale,
      this.centre[1] + (fy - format.height / 2) * this.scale,
    ];
  }

  /**
   * Single grains through the whole depth from just behind the key to the window, more of them the nearer
   * the window, spread round the line more widely the farther from it, so the frame stays about as full
   * all the way in. Round the line they thin softly, never to an edge.
   */
  buildField() {
    const random = seeded(9127);
    const window = -this.depth;
    const length = -this.key.half - 120 - window;
    const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const field = { count: GRAINS };
    for (const name of ['x', 'y', 'z', 'size', 'shade', 'off']) field[name] = new Float32Array(GRAINS);
    for (let i = 0; i < GRAINS; i++) {
      const lead = 40 + (length - 40) * random() ** 1.6;
      const spread = lead + 900;
      field.z[i] = window + lead;
      field.x[i] = this.centre[0] + gauss() * spread * 0.9;
      field.y[i] = this.centre[1] + gauss() * spread * 0.55;
      // Mostly fine, a few larger.
      field.size[i] = 1.3 + 2 * random() ** 3;
      field.shade[i] = 0.45 + 0.55 * random();
      field.off[i] = Number.POSITIVE_INFINITY;
    }
    return field;
  }

  /**
   * Fits the app's lines to grains: for each line of text, grains in sight between the camera and the
   * window as the window comes, taken at random, each bound for one of the line's own lit pixels.
   */
  prepareLines(name, lines) {
    const start = T.resolve[0];
    const { field } = this;
    const camera = this.at(start);
    const pool = [];
    for (let i = 0; i < field.count; i++) {
      const at = this.project(camera, field.x[i], field.y[i], field.z[i]);
      if (at && at[0] > 0 && at[1] > 0 && at[0] < this.format.width && at[1] < this.format.height) pool.push(i);
    }
    pool.sort((a, b) => hash2(a, 17) - hash2(b, 17));
    const order = [...lines].sort((a, b) => a.y - b.y);
    const share = Math.floor(pool.length / Math.max(1, order.length));
    const bound = new Set();
    const landings = order.map((line, n) => {
      const leaves = start + (0.4 * n) / Math.max(1, order.length - 1);
      const grains = pool.slice(n * share, n * share + Math.min(share, line.pixels.length));
      for (const i of grains) bound.add(i);
      return {
        line,
        grains,
        leaves,
        lands: leaves + 0.45,
        targets: grains.map((_, g) => line.pixels[Math.floor((g * line.pixels.length) / grains.length)]),
      };
    });
    // Every grain not bound for a line goes out as the lines form, at a time of its own.
    for (let i = 0; i < field.count; i++) {
      if (!bound.has(i)) field.off[i] = mix(T.resolve[0] + 0.25, T.resolve[1], hash2(i, 3));
    }
    this.lines.set(name, landings);
  }

  /** How much of the window the dark over it hides at dive time `tau`: none of it before its place shows. */
  static cover(tau) {
    if (tau < SHOWS) return 1;
    return mix(mix(1, 0.93, smoothstep(span(tau, SHOWS, SHOWS + 0.4))), 0, smoothstep(span(tau, T.resolve[0], LIT)));
  }

  /**
   * The field at film time t into `raster`, from camera distance `camera`, at dive time `tau` (the same as
   * t on the way in). `name` picks the capture whose lines the grains become; `band` is the title's.
   */
  draw(raster, t, tau, camera, name, band) {
    const landings = this.lines.get(name) ?? [];
    const { field } = this;
    const bound = new Uint8Array(field.count);
    for (const landing of landings) for (const i of landing.grains) bound[i] = 1;
    // The field gathers as the push starts; on the way back it goes into the key instead of fading.
    const gather = this.into ? 1 : smoothstep(span(tau, PUSH[0] + 0.05, PUSH[1] - 0.1));
    const gone = (i) => this.into && t >= this.into.leaves[i];
    const lit = (at, k, size, rgb) => {
      let light = k * gather * clamp01(at[2] * 2) ** 1.7;
      if (band) {
        // Kept dim just round the words, falling off softly from them.
        const [top, bottom] = band.range;
        const [left, right] = band.across;
        const dx = Math.max(0, left - at[0], at[0] - right) / 90;
        const dy = Math.max(0, top - at[1], at[1] - bottom) / 60;
        light *= 1 - 0.6 * band.strength * Math.exp(-(dx * dx + dy * dy));
      }
      drawGrain(raster, at, size, Math.min(light, 1), rgb);
    };
    for (let i = 0; i < field.count; i++) {
      if (bound[i] || gone(i)) continue;
      const out = span(tau, field.off[i], field.off[i] + 0.12);
      if (out >= 1) continue;
      const at = this.project(camera, ...this.grainAt(i, t));
      if (at) lit(at, field.shade[i] * (1 - out), field.size[i], WHITE);
    }
    for (const landing of landings) {
      if (tau >= landing.lands + 2 / 60) continue;
      for (const [g, i] of landing.grains.entries()) {
        if (gone(i)) continue;
        const target = landing.targets[g];
        const u = flightEase(span(tau, landing.leaves, landing.lands));
        const [wx, wy] = this.onWindow(target.x, target.y);
        const [fx, fy, fz] = this.grainAt(i, t);
        const at = this.project(camera, mix(fx, wx, u), mix(fy, wy, u), mix(fz, -this.depth, u));
        if (!at) continue;
        // Landing at the size and colour of the pixel it settles on.
        const rgb = target.rgb.map((value, c) => mix(WHITE[c], value, u));
        lit(at, mix(field.shade[i], 1, u), mix(field.size[i], 2 * this.scale, u), rgb);
      }
    }
  }

  /** Grain i of the field at film time t (line units): drifting a little, each its own way. */
  grainAt(i, t) {
    const { field } = this;
    return [field.x[i] + 5 * Math.sin(t * 0.9 + i * 0.37), field.y[i] + 5 * Math.cos(t * 0.7 + i * 0.61), field.z[i]];
  }

  /**
   * The ending: sends every grain of the field into the key's `blocks`, none left over. The first grain
   * for each block is the one it comes out of; the rest leave the field once every grain is back from the
   * window, and join their block on its way in. Returns which grain each block comes out of.
   */
  feedKey(blocks) {
    const { count } = this.field;
    const back = mix(...RETURN, span(T.resolve[0], T.drop, PUSH[0] - 0.25)) + 0.05;
    this.into = { block: new Int32Array(count), leaves: new Float32Array(count), arrives: new Float32Array(count) };
    const order = [...Array(count).keys()].sort((a, b) => hash2(a, 71) - hash2(b, 71));
    const carriers = new Map();
    for (const [n, i] of order.entries()) {
      const block = blocks[n % blocks.length];
      this.into.block[i] = block.index;
      if (n < blocks.length) {
        carriers.set(block.index, i);
        this.into.leaves[i] = block.peels;
        this.into.arrives[i] = block.peels;
        continue;
      }
      // Not before its block sets off, so it always has somewhere to go.
      const leaves = Math.max(back, mix(block.peels, block.locks - 0.15, hash2(i, 72)));
      this.into.leaves[i] = leaves;
      this.into.arrives[i] = mix(leaves, block.locks, mix(0.6, 0.95, hash2(i, 73)));
    }
    return carriers;
  }

  /** The field's grains on their way into the key at t, through `view`; `blockAt(index, t)` is a block's place. */
  drawInto(raster, view, t, blockAt) {
    const { field, into } = this;
    for (let i = 0; i < field.count; i++) {
      if (t < into.leaves[i] || t >= into.arrives[i]) continue;
      const to = blockAt(into.block[i], t);
      if (!to) continue;
      const from = this.grainAt(i, into.leaves[i]);
      // Faster and faster as it closes.
      const u = span(t, into.leaves[i], into.arrives[i]) ** 2;
      const at = view.project(from.map((v, k) => mix(v, to[k], u)));
      if (at) drawGrain(raster, at, field.size[i], field.shade[i] * clamp01(at[2] * 2) ** 1.7, WHITE);
    }
  }

  /**
   * Over each line not yet landed, its place without its text, as the app's own background shows it;
   * landed lines show the live app. `t` is dive time; `cover` the dark over the whole window.
   */
  drawUnlanded(raster, tau, camera, name, bare, cover) {
    const landings = this.lines.get(name) ?? [];
    const { scale: s0, focal } = this;
    const k = (focal * s0) / (camera + this.depth);
    const [ox, oy] = this.project(camera, this.centre[0], this.centre[1], -this.depth);
    const { width, height } = this.format;
    const { data, scale } = raster;
    const capture = bare.width / width;
    for (const landing of landings) {
      if (tau >= landing.lands + 2 / 60) continue;
      const { x, y, width: w, height: h } = landing.line.rect;
      const x0 = Math.max(0, Math.floor((ox + (x - width / 2) * k) * scale));
      const y0 = Math.max(0, Math.floor((oy + (y - height / 2) * k) * scale));
      const x1 = Math.min(raster.width, Math.ceil((ox + (x + w - width / 2) * k) * scale));
      const y1 = Math.min(raster.height, Math.ceil((oy + (y + h - height / 2) * k) * scale));
      for (let r = y0; r < y1; r++) {
        const fy = ((r + 0.5) / scale - oy) / k + height / 2;
        const cy = Math.min(bare.height - 1, Math.max(0, Math.floor(fy * capture)));
        for (let c = x0; c < x1; c++) {
          const fx = ((c + 0.5) / scale - ox) / k + width / 2;
          const cx = Math.min(bare.width - 1, Math.max(0, Math.floor(fx * capture)));
          const from = (cy * bare.width + cx) * 4;
          const to = (r * raster.width + c) * 4;
          for (let i = 0; i < 3; i++) data[to + i] = bare.data[from + i] * (1 - cover);
          data[to + 3] = 255;
        }
      }
    }
  }
}

/**
 * A grain seen at [x, y, scale]: it grows more slowly than the space round it, so near grains separate,
 * and the larger it is the dimmer, so nothing near the lens floods the frame.
 */
export function drawGrain(raster, [x, y, s], size, k, rgb) {
  const side = size * s ** 0.6;
  const dim = side > 4 ? (4 / side) ** 0.5 : 1;
  const light = k * dim;
  if (light <= 0.02) return;
  raster.square(x, y, Math.max(side, 1 / raster.scale), [rgb[0] * light, rgb[1] * light, rgb[2] * light]);
}
