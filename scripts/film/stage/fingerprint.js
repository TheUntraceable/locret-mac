import { fbm, seeded } from './random.js';

// A fingertip's print grown the way synthetic-fingerprint generators (SFinGe) grow one: an orientation field
// from cores and deltas (Sherlock and Monro's model, corrected so the ridges arch over the tip), a ridge
// spacing that drifts, and seeded noise filtered over and over by a Gabor filter tuned to both until ridges
// form. Endings, forks, islands and waviness come out of that by themselves. Then the contact: pressure
// that thickens and merges ridges, pores, creases and dry patches. Everything comes from seeded noise; no
// real print is used. The camera flies over it as terrain, so it is grown far wider than a fingertip.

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

function growField({ columns, rows, half, seed, cores, deltas, arch, lean, period, passes }) {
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
      const a = (((theta % Math.PI) + Math.PI) % Math.PI) / Math.PI;
      angle[k] = Math.round(a * ANGLES) % ANGLES;
      const spacing = 0.88 + 0.24 * fbm(x0 * 0.9, y0 * 0.9 + seed, seed + 7);
      step[k] = spacing < 0.95 ? 0 : spacing < 1.05 ? 1 : 2;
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
  let field = new Float32Array(size);
  for (let k = 0; k < size; k++) field[k] = (random() - 0.5) * 0.2;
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
        next[k] = Math.max(-1, Math.min(1, 1.7 * sum));
      }
    }
    [field, next] = [next, field];
  }
  return field;
}

/**
 * The print as it lies on the glass, as maps on the growing grid: where a ridge starts to touch (pressed
 * hard, more of each ridge touches, so they thicken and run together), and what is left of the touch after
 * creases, dry patches and pores. The finger is wider than anything the camera sees, so it has no edge.
 */
function press(field, { columns, rows, half, seed, period }) {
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
      const dry = smoothstep(0.66, 0.8, fbm(x * 3.4, y * 3.4, seed + 14));
      let left = 1 - 0.8 * dry;
      for (const c of creases) {
        const along = x - c.from;
        if (Math.abs(along) > c.reach) continue;
        const d = Math.abs(y - (c.y + c.tilt * along + c.bend * along * along));
        left *=
          1 - 0.9 * smoothstep(c.width * 2, c.width * 0.5, d) * smoothstep(c.reach, c.reach * 0.5, Math.abs(along));
      }
      keep[k] = left;
    }
  }
  // Pores: tiny dry dots here and there on the crests.
  const radius = (0.11 * period) / SPACING;
  const count = Math.round((size * SPACING ** 2) / (period * period * 2.2));
  for (let n = 0; n < count; n++) {
    const pi = random() * columns;
    const pj = random() * rows;
    const r = radius * (0.7 + 0.6 * random());
    if (field[Math.floor(pj) * columns + Math.floor(pi)] < 0.8) continue;
    for (let v = Math.max(0, Math.floor(pj - r)); v <= Math.min(rows - 1, Math.ceil(pj + r)); v++) {
      for (let u = Math.max(0, Math.floor(pi - r)); u <= Math.min(columns - 1, Math.ceil(pi + r)); u++) {
        const d = Math.hypot(u + 0.5 - pi, v + 0.5 - pj) / r;
        keep[v * columns + u] *= 0.1 + 0.9 * smoothstep(0.5, 1.15, d);
      }
    }
  }
  return { level, keep };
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
 * When the scan's light reaches each sample: it runs along the ridges from `from`, as current runs along a
 * wire, and crosses a valley only where it has to, so it races out along the curves and takes the forks. Dijkstra over the grid, with
 * the cost of a step growing as the ground under it stops touching the glass.
 */
function arrival(touch, columns, rows, from) {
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
      const c = at + d * (1 + 40 * (1 - touch[m]) ** 2);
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
 * and the light a ridge throws on its neighbours; and when the scan's light reaches it.
 */
export function fingerprint(format) {
  const { print } = format;
  const { pattern, scan } = print;
  const half = print.height / 2;
  const columns = Math.round(print.extent / SPACING);
  const rows = columns;
  const grid = { columns, rows, half, ...pattern };
  const field = growField(grid);
  const { level, keep } = press(field, grid);
  const touch = field.map((f, k) => smoothstep(level[k] - 0.2, level[k] + 0.2, f) * keep[k]);
  const glow = blur(touch, columns, rows, (0.3 * pattern.period) / SPACING);
  const toGrid = ([u, v]) => [u / SPACING + columns / 2 - 0.5, v / SPACING + rows / 2 - 0.5];
  // Smoothed with each sample weighted by how much it touches, so a valley and a flank take the time of
  // the ridge beside them and the light's front runs clean along each ridge.
  const raw = arrival(touch, columns, rows, toGrid(scan.from));
  const weight = touch.map((w) => w * w + 1e-4);
  const sigma = (0.25 * pattern.period) / SPACING;
  const weighted = blur(
    raw.map((a, k) => a * weight[k]),
    columns,
    rows,
    sigma,
  );
  const total = blur(weight, columns, rows, sigma);
  const reach = weighted.map((w, k) => w / total[k]);
  const [ci, cj] = toGrid(print.core).map(Math.round);
  const core = reach[cj * columns + ci];
  const surface = new Float32Array(columns * rows * 4);
  const lit = new Float32Array(columns * rows * 4);
  for (let k = 0; k < columns * rows; k++) {
    surface.set([field[k], level[k], keep[k], glow[k]], k * 4);
    lit[k * 4] = scan.at[0] + (scan.at[1] - scan.at[0]) * (reach[k] / core);
  }
  return { columns, rows, spacing: SPACING, surface, lit };
}
