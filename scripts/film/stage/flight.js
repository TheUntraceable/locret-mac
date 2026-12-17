// The flight from the key to the window and, at the end, back. One straight line: the camera looks square
// on along the axis through the key's shaft and only moves along it. Distances are frame px at the key's
// resting size; the key's axis is the origin, z towards the camera, and the camera's centre of view stays
// on the key's place in the frame, so everything converges there.
//
// The field between key and window is bands of grain shaped like lines of writing. As the window comes,
// each band in reach flies straight to one line of the app's text and becomes it: its grains land on
// that line's own pixels, and the live app shows the line from then on.

import { clamp01, makeCamera, mix, span } from './camera.js';
import { hash2, seeded } from './random.js';
import { T } from './shots.js';

const WHITE = [0xfc, 0xfc, 0xfc];
const STEP = 1 / 1000;
// When the push into the key starts and the speed it reaches through the field; when it brakes to the
// drop's creep.
const PUSH = [T.dive[0], T.face];
const BRAKE = [4.15, 5.6];
// How much smaller the window is when its place first shows than at the drop.
const FAR = 16;
// The ending runs the flight backwards, faster: from the window at the pull's start to the key at rest.
const RETURN = [T.implode[0], T.locked];
// Frame px round the centre of view that the field keeps dark, so it never reads as a tunnel.
const CLEAR = [130, 240];
// The window is at full brightness by the time the field round it has gone, so the frame never dims.
const LIT = T.resolve[0] + 0.7;

const smootherstep = (x) => x * x * x * (x * (x * 6 - 15) + 10);
const smoothstep = (x) => x * x * (3 - 2 * x);

/** cubic-bezier(.6, 0, .1, 1), as the key's grains fly. */
function flightEase(x) {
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
    const depth = (sample(4.0) - FAR * sample(T.drop)) / (FAR - 1);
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
    this.bands = this.buildBands();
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
   * Bands of grain like lines of writing: 3 to 7 words of ragged length with word gaps between, each word
   * a loose block of grains thinning to its edges, the band some depth thick. Spread through the field
   * from just behind the key to the window, those nearest the window drawn in closer to it.
   */
  buildBands() {
    const random = seeded(9127);
    const bands = [];
    const back = -this.key.half - 120;
    const window = -this.depth;
    for (let b = 0; b < 340; b++) {
      // The last eighty just short of the window and close round it, to become its lines or stay in sight
      // while they form.
      const last = b >= 260;
      const z = last ? mix(window + 600, window + 60, random()) : mix(back, window + 600, random() ** 0.85);
      const near = last ? mix(0.16, 0.4, (z - window - 60) / 540) : mix(0.4, 1, clamp01((z - window) / 2600));
      let x;
      let y;
      do {
        x = (random() * 2 - 1) * 1350 * near;
        y = (random() * 2 - 1) * 800 * near;
      } while (Math.hypot(x, y / 0.8) < 330 * near);
      const height = 15 + 5 * random();
      const words = [];
      let cursor = 0;
      for (let w = 0, n = 3 + Math.floor(random() * 5); w < n; w++) {
        const width = 12 + 52 * random() ** 1.4;
        words.push([cursor, width]);
        cursor += width + 7 + 4 * random();
      }
      const grains = [];
      const length = cursor;
      for (const [start, width] of words) {
        const count = Math.round(width * height * 0.12);
        for (let g = 0; g < count; g++) {
          // Denser in the middle of the word, no hard edge.
          const u = (random() + random() + random()) / 3;
          const v = (random() + random()) / 2;
          grains.push({
            x: x - length / 2 + start + u * width,
            y: y + (v - 0.5) * height * 1.3,
            z: z + (random() - 0.5) * 40,
            size: 2.2 + random() * 0.8,
            shade: 0.55 + 0.4 * random(),
            seed: Math.floor(random() * 1e9),
          });
        }
      }
      bands.push({ z, x, grains, index: b });
    }
    // Taken in pairs by depth, the two on opposite sides of the axis, so no stretch of the flight is heavier
    // on one side.
    const byDepth = [...bands].sort((a, b) => a.z - b.z);
    for (let i = 1; i < byDepth.length; i += 2) {
      const band = byDepth[i];
      if (Math.sign(band.x) !== Math.sign(byDepth[i - 1].x)) continue;
      for (const grain of band.grains) grain.x -= 2 * band.x;
      band.x = -band.x;
    }
    return bands;
  }

  /**
   * Fits the app's lines to bands: the bands that are still ahead of the camera as the window comes, the
   * farthest first, one per line of text, each grain bound for one of the line's own lit pixels.
   */
  prepareLines(name, lines) {
    const start = T.resolve[0];
    const ahead = this.bands
      .filter((band) => band.z < this.at(start) - 300)
      .sort((a, b) => a.z - b.z)
      .slice(0, lines.length);
    const order = [...lines].sort((a, b) => a.y - b.y);
    const landings = order.map((line, i) => {
      const band = ahead[i % ahead.length];
      const leaves = start + (0.4 * i) / Math.max(1, order.length - 1);
      const targets = line.pixels;
      return {
        line,
        band,
        leaves,
        lands: leaves + 0.45,
        targets: band.grains.map((_, g) => targets[Math.floor((g * targets.length) / band.grains.length)]),
      };
    });
    const bound = new Set(landings.map((landing) => landing.band));
    // Every band not bound for a line switches off as the lines form, nearest the window first.
    const spare = this.bands.filter((band) => !bound.has(band));
    for (const band of spare) band.off = mix(T.resolve[0] + 0.25, T.resolve[1], hash2(band.index, 3));
    this.lines.set(name, landings);
  }

  /** How much of the window the dark over it hides at dive time `tau`: none of it before its place shows. */
  static cover(tau) {
    if (tau < 4.0) return 1;
    return mix(mix(1, 0.93, smoothstep(span(tau, 4.0, 4.4))), 0, smoothstep(span(tau, T.resolve[0], LIT)));
  }

  /**
   * The field at film time t into `raster`, from camera distance `camera`, at dive time `tau` (the same as
   * t on the way in). `name` picks the capture whose lines the bands become; `bare` is how each line's
   * place looks without its text, drawn over it until it lands; `key` draws the key as it stands.
   */
  draw(raster, t, tau, camera, name, band) {
    const landings = this.lines.get(name) ?? [];
    const byBand = new Map(landings.map((landing) => [landing.band, landing]));
    const frame = Math.floor(t * 30);
    const sheet = -300 - 1100 * (tau - T.face);
    for (const fieldBand of this.bands) {
      const landing = byBand.get(fieldBand);
      if (!landing && tau >= (fieldBand.off ?? Number.POSITIVE_INFINITY)) continue;
      if (landing && tau >= landing.lands + 2 / 60) continue;
      const still = landing && tau >= landing.leaves;
      for (const [g, grain] of fieldBand.grains.entries()) {
        let { x, y, z } = grain;
        if (!still) {
          // Churning, on a grid of a little under a grain, until the band sets off.
          x += Math.round((hash2(grain.seed, frame) - 0.5) * 2) * 1.6;
          y += Math.round((hash2(grain.seed + 9, frame) - 0.5) * 2) * 1.6;
        }
        let rgb = WHITE;
        let shade = grain.shade;
        let size = grain.size;
        if (still) {
          const target = landing.targets[g];
          if (!target) continue;
          const u = flightEase(span(tau, landing.leaves, landing.lands));
          const [wx, wy] = this.onWindow(target.x, target.y);
          x = mix(x, wx, u);
          y = mix(y, wy, u);
          z = mix(z, -this.depth, u);
          // Landing at the size and colour of the pixel it settles on.
          const pixel = 2 * this.scale;
          size = mix(size, pixel, u);
          rgb = target.rgb.map((value, c) => mix(WHITE[c], value, u));
          shade = mix(shade, 1, u);
        }
        const at = this.project(camera, x, y, z);
        if (!at) continue;
        const [sx, sy] = at;
        const off = Math.hypot(sx - this.vanish[0], sy - this.vanish[1]);
        let k = shade * (still ? 1 : smoothstep(span(off, ...CLEAR)));
        // The field gathers as the push starts.
        k *= smoothstep(span(tau, PUSH[0] + 0.05, PUSH[1] - 0.1));
        // Far grains fade into the dark; the one sheet of light lifts those it passes through.
        k *= clamp01(at[2] * 2.2);
        k *= 1 + 0.6 * Math.exp(-(((z + 0.35 * x - sheet) / 160) ** 2));
        if (band && sy > band.range[0] - 60 && sy < band.range[1] + 160) k *= 1 - 0.65 * band.strength;
        drawGrain(raster, at, size, Math.min(k, 1), rgb);
      }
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
