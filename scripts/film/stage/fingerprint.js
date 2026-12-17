import { fromFace, KEY_AIM, skeletonDistance } from './keycloud.js';
import { fbm, seeded } from './random.js';
import { T } from './shots.js';

// A fingertip's print grown the way synthetic-fingerprint generators (SFinGe) grow one: an orientation field
// from cores and deltas (Sherlock and Monro's model, corrected so the ridges arch over the tip), a ridge
// spacing that drifts, and seeded noise filtered over and over by a Gabor filter tuned to both until ridges
// form. Endings, forks, islands and waviness come out of that by themselves. Then the contact: pressure
// that thickens and merges ridges, pores, creases and dry patches. Everything comes from seeded noise; no
// real print is used. The camera flies over it as terrain, so it is grown far wider than a fingertip.
//
// The key is in it: its core is the key's bow, a ring of ridge, with one ridge running out of it for the
// shaft and two short ones off that for the teeth, and a few rings round them in the key's shape rounding
// out into a whorl. Seen from a few ridges up, an ending or a fork is a rounded stump or a limb, so the
// ground the camera passes low over is grown from long unbroken lanes that sweep in towards the core,
// fanning out as they come nearer the camera; the print's own endings, forks and deltas are left to the
// rest, which it only sees small.

const smoothstep = (a, b, x) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/** Mixes two ridge directions, which are the same half a turn apart. */
const blend = (a, b, w) => {
  const [c, s] = [Math.cos(2 * a) * (1 - w) + Math.cos(2 * b) * w, Math.sin(2 * a) * (1 - w) + Math.sin(2 * b) * w];
  return 0.5 * Math.atan2(s, c);
};

/** World px between the samples the ridges are grown on; cells finer than this are read between them. */
const SPACING = 1.6;
const ANGLES = 48;

function growField({ columns, rows, half, seed, cores, deltas, arch, lean, period, passes }, guide) {
  const random = seeded(seed);
  const size = columns * rows;
  const angle = new Uint8Array(size);
  const step = new Uint8Array(size);
  const [cl, sl] = [Math.cos(lean), Math.sin(lean)];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const k = j * columns + i;
      const x0 = ((i + 0.5 - columns / 2) * SPACING) / half;
      const y0 = ((j + 0.5 - rows / 2) * SPACING) / half;
      const x = cl * x0 + sl * y0;
      const y = -sl * x0 + cl * y0;
      // Sherlock and Monro, with y up for the angles: half a turn round each core less each delta. Far from
      // them that model runs every ridge level; on a finger the ridges arch over the tip and run level only
      // towards the crease, so away from them the field turns to that.
      let theta = 0;
      let near = Number.POSITIVE_INFINITY;
      for (const [dx, dy] of deltas) {
        theta -= 0.5 * Math.atan2(-(y - dy), x - dx);
        near = Math.min(near, Math.hypot(x - dx, y - dy));
      }
      for (const [cx, cy] of cores) {
        theta += 0.5 * Math.atan2(-(y - cy), x - cx);
        near = Math.min(near, Math.hypot(x - cx, y - cy));
      }
      const [ax, ay] = arch;
      const over = Math.atan2(-(y - ay), (x - ax) / 0.36) + Math.PI / 2;
      const far = blend(over, 0, smoothstep(ay - 0.15, ay + 0.35, y));
      theta = blend(theta, far, smoothstep(0.22, 0.75, near));
      theta += 0.3 * (fbm(x0 * 1.3 + seed, y0 * 1.3, seed + 3) - 0.5) + lean;
      theta = blend(theta, guide.angle[k], guide.weight[k]);
      const a = (((theta % Math.PI) + Math.PI) % Math.PI) / Math.PI;
      angle[k] = Math.round(a * ANGLES) % ANGLES;
      const spacing = 0.88 + 0.24 * fbm(x0 * 0.9, y0 * 0.9 + seed, seed + 7);
      step[k] = guide.weight[k] > 0.5 || (spacing >= 0.95 && spacing < 1.05) ? 1 : spacing < 0.95 ? 0 : 2;
    }
  }
  // A Gabor filter for each direction and spacing: a cosine across the ridge in a Gaussian that runs further
  // along it than across.
  const periods = [0.9, 1, 1.1].map((f) => f * period);
  const radius = Math.ceil((1.05 * periods[2]) / SPACING);
  const width = 2 * radius + 1;
  const kernels = [];
  for (const p of periods) {
    for (let n = 0; n < ANGLES; n++) {
      const theta = (n / ANGLES) * Math.PI;
      const [tx, ty] = [Math.cos(theta), -Math.sin(theta)];
      const kernel = new Float32Array(width * width);
      let total = 0;
      for (let v = -radius; v <= radius; v++) {
        for (let u = -radius; u <= radius; u++) {
          const along = (u * tx + v * ty) * SPACING;
          const across = (-u * ty + v * tx) * SPACING;
          const g = Math.exp(-0.5 * ((along / (0.5 * p)) ** 2 + (across / (0.36 * p)) ** 2));
          kernel[(v + radius) * width + u + radius] = g * Math.cos((2 * Math.PI * across) / p);
          total += g;
        }
      }
      for (let q = 0; q < kernel.length; q++) kernel[q] /= total / 2;
      kernels.push(kernel);
    }
  }
  // The rings are already ridges at the filter's own spacing, so it keeps them; around them it grows the
  // print's ridges to meet them, and makes the endings and forks that takes where they meet.
  const hold = guide.weight.map((w) => smoothstep(0.6, 1, w));
  let field = new Float32Array(size);
  for (let k = 0; k < size; k++)
    field[k] = (random() - 0.5) * 0.2 * (1 - guide.weight[k]) + guide.wave[k] * guide.weight[k];
  let next = new Float32Array(size);
  for (let pass = 0; pass < passes; pass++) {
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < columns; i++) {
        const k = j * columns + i;
        const kernel = kernels[step[k] * ANGLES + angle[k]];
        let sum = 0;
        for (let v = Math.max(-radius, -j); v <= Math.min(radius, rows - 1 - j); v++) {
          const row = (j + v) * columns + i;
          const base = (v + radius) * width + radius;
          for (let u = Math.max(-radius, -i); u <= Math.min(radius, columns - 1 - i); u++) {
            sum += field[row + u] * kernel[base + u];
          }
        }
        const grown = Math.max(-1, Math.min(1, 1.7 * sum));
        next[k] = grown + (guide.wave[k] - grown) * hold[k];
      }
    }
    [field, next] = [next, field];
  }
  return { field, angle };
}

/**
 * The print as it lies on the glass, as maps on the growing grid: where a ridge starts to touch (pressed
 * hard, more of each ridge touches, so they thicken and run together), and what is left of the touch after
 * creases, dry patches and pores, with the skin's fine grain across each ridge. The finger is wider than
 * anything the camera sees, so it has no edge. Where the drone is near (`near`), nothing cuts a ridge.
 */
function press(field, angle, near, { columns, rows, half, seed, period }) {
  const random = seeded(seed + 101);
  const size = columns * rows;
  const level = new Float32Array(size);
  const keep = new Float32Array(size);
  // Short creases, most of them low on the finger towards its joint.
  const creases = Array.from({ length: 4 }, () => ({
    y: 0.2 + 0.6 * random(),
    tilt: (random() - 0.5) * 0.5,
    bend: (random() - 0.5) * 0.4,
    width: 0.004 + 0.006 * random(),
    reach: 0.1 + 0.25 * random(),
    from: (random() - 0.5) * 0.8,
  }));
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const k = j * columns + i;
      const x = ((i + 0.5 - columns / 2) * SPACING) / half;
      const y = ((j + 0.5 - rows / 2) * SPACING) / half;
      const pressure = 0.7 + 0.6 * fbm(x * 1.6, y * 1.6, seed + 13);
      level[k] = 0.62 - 0.95 * pressure;
      const open = 1 - near[k];
      const dry = smoothstep(0.66, 0.8, fbm(x * 3.4, y * 3.4, seed + 14));
      let left = 1 - 0.8 * dry * open;
      for (const c of creases) {
        const along = x - c.from;
        if (Math.abs(along) > c.reach) continue;
        const d = Math.abs(y - (c.y + c.tilt * along + c.bend * along * along));
        left *=
          1 -
          0.9 * open * smoothstep(c.width * 2, c.width * 0.5, d) * smoothstep(c.reach, c.reach * 0.5, Math.abs(along));
      }
      keep[k] = left;
    }
  }
  // The skin's grain: noise filtered into short strokes across each ridge, a few to a ridge's width.
  const stroke = 0.4 * period;
  const radius = Math.ceil(stroke / SPACING);
  const width = 2 * radius + 1;
  const strokes = [];
  for (let n = 0; n < ANGLES; n++) {
    const theta = (n / ANGLES) * Math.PI;
    const [tx, ty] = [Math.cos(theta), -Math.sin(theta)];
    const kernel = new Float32Array(width * width);
    for (let v = -radius; v <= radius; v++) {
      for (let u = -radius; u <= radius; u++) {
        const along = (u * tx + v * ty) * SPACING;
        const across = (-u * ty + v * tx) * SPACING;
        const g = Math.exp(-0.5 * ((along / (0.3 * stroke)) ** 2 + (across / (0.45 * stroke)) ** 2));
        kernel[(v + radius) * width + u + radius] = g * Math.cos((2 * Math.PI * along) / stroke);
      }
    }
    strokes.push(kernel);
  }
  const noise = Float32Array.from({ length: size }, () => random() - 0.5);
  for (let j = radius; j < rows - radius; j++) {
    for (let i = radius; i < columns - radius; i++) {
      const k = j * columns + i;
      const kernel = strokes[angle[k]];
      let sum = 0;
      for (let v = -radius; v <= radius; v++) {
        for (let u = -radius; u <= radius; u++)
          sum += noise[k + v * columns + u] * kernel[(v + radius) * width + u + radius];
      }
      keep[k] *= 1 - 0.16 * smoothstep(0.1, 0.6, sum);
    }
  }
  // Pores: small dry dots spaced along the middle of each ridge, about one to a ridge's width.
  const pore = (0.075 * period) / SPACING;
  const pitch = (0.5 * period) / SPACING;
  for (let pj = pitch / 2; pj < rows; pj += pitch) {
    for (let pi = pitch / 2; pi < columns; pi += pitch) {
      const ci = pi + (random() - 0.5) * 0.5 * pitch;
      const cj = pj + (random() - 0.5) * 0.5 * pitch;
      const r = pore * (0.8 + 0.4 * random());
      if (field[Math.floor(cj) * columns + Math.floor(ci)] < 0.97) continue;
      for (let v = Math.max(0, Math.floor(cj - 2 * r)); v <= Math.min(rows - 1, Math.ceil(cj + 2 * r)); v++) {
        for (let u = Math.max(0, Math.floor(ci - 2 * r)); u <= Math.min(columns - 1, Math.ceil(ci + 2 * r)); u++) {
          const d = Math.hypot(u + 0.5 - ci, v + 0.5 - cj) / r;
          keep[v * columns + u] *= 0.35 + 0.65 * smoothstep(0.4, 1.3, d);
        }
      }
    }
  }
  return { level, keep };
}

/** Where a print point lies on the key's face: key units from the face's origin, the core under its aim. */
function faceAt(core, unit, u, v) {
  return [KEY_AIM[0] + (u - core[0]) / unit, KEY_AIM[1] - (v - core[1]) / unit];
}

/** World px from a print point to the nearest of the key's lines. */
function keyDistance(core, unit, u, v) {
  return skeletonDistance(...fromFace(faceAt(core, unit, u, v))) * unit;
}

/**
 * How far out a print point's ring is: hugging the key's lines close in, rounding out to plain circles
 * round the core a few ridges further, so the print reads as a whorl and only the rings nearest its core
 * carry the key's shape.
 */
function ringDistance(core, unit, period, u, v) {
  const key = keyDistance(core, unit, u, v);
  // A little long down the finger and not quite even, as a whorl's rings are.
  const round = Math.hypot(u - core[0], (v - core[1]) / 1.12) - 2.5 * period + 16 * (fbm(u / 260, v / 260, 5) - 0.5);
  return key + (round - key) * smoothstep(1.5 * period, 6 * period, key);
}

/**
 * The rings the near ridges are grown from: a ridge along each of the key's lines, then one every ridge's
 * spacing out from them, as the direction they run (the growing grid's angle) and as ridges; held out to
 * `whorl[0]` from the core and let go by `whorl[1]`.
 */
function rings(core, unit, whorl, { columns, rows, period }) {
  const distance = (u, v) => ringDistance(core, unit, period, u, v);
  const angle = new Float32Array(columns * rows);
  const wave = new Float32Array(columns * rows);
  const weight = new Float32Array(columns * rows);
  const e = 0.4;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const k = j * columns + i;
      const u = (i + 0.5 - columns / 2) * SPACING;
      const v = (j + 0.5 - rows / 2) * SPACING;
      weight[k] = smoothstep(whorl[1], whorl[0], Math.hypot(u - core[0], v - core[1]));
      if (weight[k] === 0) continue;
      const d = distance(u, v);
      const gu = distance(u + e, v) - distance(u - e, v);
      const gv = distance(u, v + e) - distance(u, v - e);
      angle[k] = Math.atan2(-gu, -gv);
      wave[k] = Math.max(-1, Math.min(1, 1.7 * Math.cos((2 * Math.PI * d) / period)));
    }
  }
  return { angle, wave, weight };
}

/**
 * The lanes the ground ahead of the camera is grown from: arcs round `sweep`, a point far off to one side,
 * a ridge's spacing apart where they meet the core's rings and further apart (`fan`) towards the camera,
 * gently wavering; held over the wedge the camera looks along (`wedge`: from how far out from the core,
 * and how wide for each unit further), let go round it. Joined with the rings, as direction and ridges.
 */
function lanes(core, { sweep, fan, wedge }, guide, { columns, rows, period, seed }) {
  const along = (u, v) => {
    const r = Math.hypot(u - sweep[0], v - sweep[1]);
    const track = Math.hypot(core[0] - sweep[0], v - sweep[1]);
    const spacing = period * (1 + (fan - 1) * smoothstep(wedge[0], wedge[0] + 280, v - core[1]));
    return (r - track) / spacing + 0.3 * (fbm(u / 140, v / 140, seed + 23) - 0.5);
  };
  const e = 0.4;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const k = j * columns + i;
      const u = (i + 0.5 - columns / 2) * SPACING;
      const v = (j + 0.5 - rows / 2) * SPACING;
      const out = v - core[1];
      const weight =
        smoothstep(wedge[0], wedge[0] + 70, out) *
        smoothstep(wedge[1] * out + 80, wedge[1] * out, Math.abs(u - core[0]));
      if (weight <= guide.weight[k]) continue;
      const n = along(u, v);
      const gu = along(u + e, v) - along(u - e, v);
      const gv = along(u, v + e) - along(u, v - e);
      guide.angle[k] = Math.atan2(-gu, -gv);
      guide.wave[k] = Math.max(-1, Math.min(1, 1.7 * Math.cos(2 * Math.PI * n)));
      guide.weight[k] = weight;
    }
  }
  return guide;
}

/**
 * How much of the sun reaches the ground round the core before the scan's light does, 0 to 1: the core
 * lies in shadow out to about `radius`, its edge wandering and soft, as ground falling away into the dark.
 */
function shadow(core, { radius, wander, edge }, { columns, rows, seed }) {
  const shade = new Float32Array(columns * rows);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const u = (i + 0.5 - columns / 2) * SPACING;
      const v = (j + 0.5 - rows / 2) * SPACING;
      const wobble = 0.75 * (fbm(u / 150, v / 150, seed + 31) - 0.5) + 0.25 * (fbm(u / 45, v / 45, seed + 37) - 0.5);
      const r = Math.hypot(u - core[0], v - core[1]) + 4 * wander * wobble;
      shade[j * columns + i] = smoothstep(radius - edge / 2, radius + edge / 2, r);
    }
  }
  return shade;
}

/** A separable Gaussian blur, for the light a lit ridge throws on its neighbours. */
function blur(map, columns, rows, sigma) {
  const radius = Math.ceil(sigma * 2.5);
  const weights = Array.from({ length: 2 * radius + 1 }, (_, i) => Math.exp(-0.5 * ((i - radius) / sigma) ** 2));
  const total = weights.reduce((a, b) => a + b);
  const pass = (from, count, stride, lines, lineStride) => {
    const to = new Float32Array(from.length);
    for (let line = 0; line < lines; line++) {
      for (let n = 0; n < count; n++) {
        let sum = 0;
        for (let w = -radius; w <= radius; w++) {
          const m = Math.min(count - 1, Math.max(0, n + w));
          sum += from[line * lineStride + m * stride] * weights[w + radius];
        }
        to[line * lineStride + n * stride] = sum / total;
      }
    }
    return to;
  };
  return pass(pass(map, columns, 1, rows, columns), rows, columns, columns, 1);
}

/**
 * When the scan's light reaches each sample: it sets off from `from` and runs along the ridges, as current
 * runs along a wire, crossing a valley only where it has to, so it races out along the curves and takes
 * the forks. Dijkstra over the grid, with the cost of a step growing as the ground under it stops touching
 * the glass, by `valley` at each sample.
 */
function arrival(touch, valley, columns, rows, from) {
  const size = columns * rows;
  const cost = new Float32Array(size).fill(Number.POSITIVE_INFINITY);
  const heap = new Int32Array(size * 4);
  const keys = new Float32Array(size * 4);
  let length = 0;
  const push = (k, c) => {
    let n = length++;
    while (n > 0) {
      const parent = (n - 1) >> 1;
      if (keys[parent] <= c) break;
      heap[n] = heap[parent];
      keys[n] = keys[parent];
      n = parent;
    }
    heap[n] = k;
    keys[n] = c;
  };
  const pop = () => {
    const top = heap[0];
    const k = heap[--length];
    const c = keys[length];
    let n = 0;
    for (;;) {
      let child = 2 * n + 1;
      if (child >= length) break;
      if (child + 1 < length && keys[child + 1] < keys[child]) child++;
      if (keys[child] >= c) break;
      heap[n] = heap[child];
      keys[n] = keys[child];
      n = child;
    }
    heap[n] = k;
    keys[n] = c;
    return top;
  };
  const start = Math.round(from[1]) * columns + Math.round(from[0]);
  cost[start] = 0;
  push(start, 0);
  const steps = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
  ];
  while (length > 0) {
    const at = keys[0];
    const k = pop();
    if (at > cost[k]) continue;
    const i = k % columns;
    const j = (k - i) / columns;
    for (const [di, dj, d] of steps) {
      const a = i + di;
      const b = j + dj;
      if (a < 0 || b < 0 || a >= columns || b >= rows) continue;
      const m = b * columns + a;
      const c = at + d * (1 + valley[m] * (1 - touch[m]) ** 2);
      if (c < cost[m] && length < heap.length) {
        cost[m] = c;
        push(m, c);
      }
    }
  }
  return cost;
}

/**
 * The print as terrain, in print units (world px, centred, y down the finger): for each sample of the grid
 * the ridge field, where a ridge starts to touch, what of it is left after pores, creases and dry patches,
 * and the light a ridge throws on its neighbours; and when the scan's light reaches it, and how much sun
 * it has before then.
 */
export function fingerprint(format) {
  const { print, key } = format;
  const { pattern, scan, core, whorl } = print;
  const half = print.height / 2;
  const columns = Math.round(print.extent / SPACING);
  const rows = columns;
  const grid = { columns, rows, half, ...pattern };
  const ringed = rings(core, key.unit, whorl, grid);
  const valley = ringed.weight.map((w) => 40 + (4 - 40) * w);
  const guide = lanes(core, print.lanes, ringed, grid);
  const { field, angle } = growField(grid, guide);
  const { level, keep } = press(field, angle, guide.weight, grid);
  const touch = field.map((f, k) => smoothstep(level[k] - 0.2, level[k] + 0.2, f) * keep[k]);
  const glow = blur(touch, columns, rows, (0.3 * pattern.period) / SPACING);
  const toGrid = ([u, v]) => [u / SPACING + columns / 2 - 0.5, v / SPACING + rows / 2 - 0.5];
  // The light sets off ahead of the camera, in sight from the first frame, races along the lanes and
  // round the print, and crosses the rings into the core more easily, so it is at the key as the scan ends.
  const raw = arrival(touch, valley, columns, rows, toGrid(scan.from));
  // Smoothed with each sample weighted by how much it touches, so a valley and a flank take the time of
  // the ridge beside them and the light's front runs clean along each ridge.
  const weight = touch.map((w) => w * w + 1e-4);
  const sigma = (0.25 * pattern.period) / SPACING;
  const weighted = blur(
    raw.map((a, k) => a * weight[k]),
    columns,
    rows,
    sigma,
  );
  const total = blur(weight, columns, rows, sigma);
  const [ci, cj] = toGrid(core).map(Math.round);
  const atCore = weighted[cj * columns + ci] / total[cj * columns + ci];
  const shade = shadow(core, print.shadow, grid);
  const surface = new Float32Array(columns * rows * 4);
  const lit = new Float32Array(columns * rows * 4);
  for (let k = 0; k < columns * rows; k++) {
    surface.set([field[k], level[k], keep[k], glow[k]], k * 4);
    lit[k * 4] = T.scan[0] + (T.scan[1] - T.scan[0]) * (weighted[k] / total[k] / atCore);
    lit[k * 4 + 1] = shade[k];
  }
  return { columns, rows, spacing: SPACING, surface, lit };
}
