// The fingerprint mark that opens the film, drawn flat from above in fine grain; the touch, red running out
// along its strokes from the finger; and its obliteration into red particles. Every pixel and particle is a
// function of the time alone.

import { clamp01, easeOut, mix, span } from './camera.js';
import { hash2 } from './random.js';
import { T } from './shots.js';

export const FRAME = 1 / 60;
export const RED = [0xff, 0x45, 0x3a];
// Mark units: the mark is one unit tall, y down, from its centre. Strokes as wide as the gaps between them.
const SPACING = 0.046;
const HALF_WIDTH = SPACING / 4;
const GRID = 1500;
const BOUNDS = [-0.5, -0.58, 0.5, 0.58];
const GREY = [
  [0xa2, 0xa2, 0xa7],
  [0xdc, 0xdc, 0xe0],
];
// The grain: frame px a side at 1080, and the share of it that reseeds 12 times a second until the touch.
export const GRAIN = 2;
const RESEED = [0.08, 12];
// The shade a grain needs to stay lit on the frame the shading drops out; the rest go black.
const LIT = 0.3;
// Where the finger meets the mark: on the core, a little below its middle.
const FINGER = [0.0, 0.04];

/** An ellipse from one angle round to another (y down, so π/2 is its bottom), about its own centre. */
function arc({ x, y, a, b, from, to }) {
  const points = [];
  const turns = Math.ceil((Math.abs(to - from) * Math.max(a, b)) / 0.003);
  for (let i = 0; i <= turns; i++) {
    const angle = from + ((to - from) * i) / turns;
    points.push([x + a * Math.cos(angle), y + b * Math.sin(angle)]);
  }
  return points;
}

/** A ring broken at the given angles, each break `gap` units long, plus an opening from one angle to another. */
function ring({ x, y, a, b, breaks = [], open = null, gap = 0.042 }) {
  const mean = (a + b) / 2;
  const cuts = breaks.map((angle) => [angle - gap / mean / 2, angle + gap / mean / 2]);
  if (open) cuts.push(open);
  cuts.sort((p, q) => p[0] - q[0]);
  const pieces = [];
  for (let i = 0; i < cuts.length; i++) {
    const from = cuts[i][1];
    const to = i + 1 < cuts.length ? cuts[i + 1][0] : cuts[0][0] + 2 * Math.PI;
    if (to > from) pieces.push(arc({ x, y, a, b, from, to }));
  }
  return pieces;
}

/**
 * Strokes of one weight round a fingertip's oval: eight rings, each an ellipse kept the same distance from
 * the next all round, the innermost open at the bottom as the core's hook. The inner rings sit a little
 * lower and to the right, the whole leans, and the breaks wind out from the hook's opening, the outer
 * rings opening wider at the base where the finger goes on.
 */
function drawing() {
  const down = Math.PI / 2;
  const plan = {
    1: { open: [down - 0.75, down + 0.75] },
    2: { breaks: [0.35 * Math.PI] },
    3: { breaks: [1.78 * Math.PI] },
    4: { breaks: [0.78 * Math.PI] },
    5: { breaks: [0.04 * Math.PI, 1.3 * Math.PI] },
    6: { open: [down - 0.18, down + 0.36] },
    7: { open: [down - 0.34, down + 0.55], breaks: [1.16 * Math.PI] },
    8: { open: [down - 0.52, down + 0.78], breaks: [1.62 * Math.PI] },
  };
  const strokes = [];
  for (let k = 1; k <= 8; k++) {
    const inward = 8 - k;
    const { breaks, open } = plan[k];
    strokes.push(
      ...ring({
        x: 0.003 * inward,
        y: 0.004 * inward,
        a: 0.385 - inward * SPACING,
        b: 0.5 - inward * SPACING,
        breaks,
        open,
      }),
    );
  }
  const lean = -0.13;
  const [c, s] = [Math.cos(lean), Math.sin(lean)];
  return strokes.map((points) => points.map(([x, y]) => [x * c - y * s, x * s + y * c]));
}

/** For every cell of a grid over the mark: how far it is from the nearest stroke's line, which stroke, and where along it. */
function buildField(strokes) {
  const [x0, y0, x1, y1] = BOUNDS;
  const columns = Math.ceil((x1 - x0) * GRID);
  const rows = Math.ceil((y1 - y0) * GRID);
  const distance = new Float32Array(columns * rows).fill(1);
  const stroke = new Int16Array(columns * rows).fill(-1);
  const along = new Float32Array(columns * rows);
  const reach = 0.03;
  const lengths = [];
  strokes.forEach((points, id) => {
    let s = 0;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1];
      const [bx, by] = points[i];
      const dx = bx - ax;
      const dy = by - ay;
      const length = Math.hypot(dx, dy);
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - x0) * GRID));
      const c1 = Math.min(columns - 1, Math.ceil((Math.max(ax, bx) + reach - x0) * GRID));
      const r0 = Math.max(0, Math.floor((Math.min(ay, by) - reach - y0) * GRID));
      const r1 = Math.min(rows - 1, Math.ceil((Math.max(ay, by) + reach - y0) * GRID));
      for (let r = r0; r <= r1; r++) {
        const py = y0 + (r + 0.5) / GRID;
        for (let c = c0; c <= c1; c++) {
          const px = x0 + (c + 0.5) / GRID;
          const u = clamp01(((px - ax) * dx + (py - ay) * dy) / (length * length));
          const d = Math.hypot(px - ax - u * dx, py - ay - u * dy);
          const k = r * columns + c;
          if (d < distance[k]) {
            distance[k] = d;
            stroke[k] = id;
            along[k] = s + u * length;
          }
        }
      }
      s += length;
    }
    lengths.push(s);
  });
  return { columns, rows, distance, stroke, along, lengths };
}

/** Where along each stroke the finger meets it, and how far the red has to run from there. */
function touchPoints(strokes, lengths) {
  return strokes.map((points, id) => {
    let best = Number.POSITIVE_INFINITY;
    let at = 0;
    let s = 0;
    for (let i = 0; i < points.length; i++) {
      if (i > 0) s += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      const d = Math.hypot(points[i][0] - FINGER[0], points[i][1] - FINGER[1]);
      if (d < best) {
        best = d;
        at = s;
      }
    }
    return { at, reach: Math.max(at, lengths[id] - at) };
  });
}

/** The mark's size (frame px per unit) and stroke half-width (units) at t: a slow push, the press, the sink. */
function poseAt(format, t) {
  const push = 1 + 0.035 * span(t, 0, T.touch[0]);
  const press = easeOut(span(t, T.touch[0], T.touch[0] + 0.1));
  const sink = span(t, T.recoil[0], T.recoil[1]) ** 2;
  return {
    size: format.height * 0.63 * push * (1 - 0.025 * press) * (1 - 0.03 * sink),
    half: HALF_WIDTH * (1 + 0.12 * press),
  };
}

/** The grain cell's value, a share of cells reseeding 12 times a second; dead still from the end of the touch. */
export function grainValue(cx, cy, t) {
  const tick = Math.floor(Math.min(t, T.touch[1]) * RESEED[1]);
  for (let k = tick; k > tick - 48; k--) {
    if (hash2(cx * 977 + k, cy * 613 - k) < RESEED[0]) return hash2(cx + 31 * k, cy - 17 * k);
  }
  return hash2(cx, cy);
}

// Red's arrival a share `p` of the way out along its stroke: two frames after the touch, running fast and
// slowing, every stroke finishing together.
function redAt(p) {
  const from = T.touch[0] + 2 * FRAME;
  return from + (T.touch[1] - from) * (1 - Math.sqrt(1 - clamp01(p)));
}

// The obliteration's clock: frames since it began.
const frameOf = (t) => (t - T.obliterate[0]) / FRAME;
// Braking: 74% of the way by frame 5, hard to a stop at 9.
const front = (n) => (n <= 2 ? 0 : (1 - 2 ** (-4 * Math.min(1, (n - 2) / 7))) / (1 - 2 ** -4));

export class Mark {
  /**
   * `keep(x, y)`, when given, is the shape that survives: what of the print lies in it stays where it is
   * and everything else is blasted out past the lens, leaving no static.
   */
  constructor(format, keep = null) {
    this.format = format;
    this.keep = keep;
    this.strokes = drawing();
    this.field = buildField(this.strokes);
    this.touches = touchPoints(this.strokes, this.field.lengths);
    this.centre = [format.width / 2, format.height * 0.4];
    this.pieces = null;
  }

  /** The mark, into `raster`; `stark` is the frame the shading drops out: each grain fully lit red, or off. */
  draw(raster, t, stark = false) {
    const { format, field, touches, centre } = this;
    const { scale, width } = raster;
    const { size, half } = poseAt(format, t);
    const [x0, y0, x1, y1] = BOUNDS;
    const cell = GRAIN * scale;
    const unitsPerPixel = 1 / (size * scale);
    const top = Math.max(0, Math.floor((centre[1] + y0 * size) * scale));
    const bottom = Math.min(raster.height, Math.ceil((centre[1] + y1 * size) * scale));
    const left = Math.max(0, Math.floor((centre[0] + x0 * size) * scale));
    const right = Math.min(width, Math.ceil((centre[0] + x1 * size) * scale));
    for (let py = top; py < bottom; py++) {
      const fy = (((py + 0.5) / scale - centre[1]) / size - y0) * GRID - 0.5;
      const ry = Math.floor(fy);
      if (ry < 0 || ry + 1 >= field.rows) continue;
      const wy = fy - ry;
      const cy = Math.floor(py / cell);
      for (let px = left; px < right; px++) {
        const fx = (((px + 0.5) / scale - centre[0]) / size - x0) * GRID - 0.5;
        const rx = Math.floor(fx);
        if (rx < 0 || rx + 1 >= field.columns) continue;
        const k = ry * field.columns + rx;
        const wx = fx - rx;
        const d =
          (field.distance[k] * (1 - wx) + field.distance[k + 1] * wx) * (1 - wy) +
          (field.distance[k + field.columns] * (1 - wx) + field.distance[k + field.columns + 1] * wx) * wy;
        const cover = clamp01((half - d) / unitsPerPixel + 0.5);
        if (cover <= 0) continue;
        const cx = Math.floor(px / cell);
        const grain = grainValue(cx, cy, t);
        if (stark) {
          if (grain > LIT) raster.pixel(px, py, RED[0] * cover, RED[1] * cover, RED[2] * cover);
          continue;
        }
        const nearest = k + (wy > 0.5 ? field.columns : 0) + (wx > 0.5 ? 1 : 0);
        let red = 0;
        if (field.stroke[nearest] >= 0) {
          const { at, reach } = touches[field.stroke[nearest]];
          const p = Math.abs(field.along[nearest] - at) / reach;
          red = clamp01((t - redAt(0.94 * p + 0.06 * hash2(cx * 7 + 3, cy * 5 + 1))) / (2 * FRAME));
        }
        const shade = 0.84 + 0.16 * grain;
        raster.pixel(
          px,
          py,
          mix(mix(GREY[0][0], GREY[1][0], grain), RED[0] * shade, red) * cover,
          mix(mix(GREY[0][1], GREY[1][1], grain), RED[1] * shade, red) * cover,
          mix(mix(GREY[0][2], GREY[1][2], grain), RED[2] * shade, red) * cover,
        );
      }
    }
  }

  /** The point `s` units along a stroke. */
  strokePoint(id, s) {
    const points = this.strokes[id];
    let walked = 0;
    for (let i = 1; i < points.length; i++) {
      const step = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      if (walked + step >= s)
        return [points[i], [(points[i][0] - points[i - 1][0]) / step, (points[i][1] - points[i - 1][1]) / step]];
      walked += step;
    }
    return [points.at(-1), [1, 0]];
  }

  /**
   * What the mark breaks into: every grain lit on the stark frame, grouped into its stroke's segments of 30
   * to 90 px. Each segment flies out whole along a straight line and comes apart as it goes, its grains
   * leaving one by one and then all at once, each on along a line of its own; a few segments come at the
   * lens as large pieces, and 12% of the grains do too. A share go the other way, into the distance.
   * Where they stop is spread evenly over the frame.
   */
  breakUp() {
    const { format, field, centre } = this;
    const { size } = poseAt(format, T.obliterate[0]);
    const [x0, y0] = BOUNDS;
    const ends = this.strokes.map((_, id) => {
      const list = [0];
      while (list.at(-1) < field.lengths[id])
        list.push(list.at(-1) + (30 + 60 * hash2(id * 41 + 7, list.length * 13 + 5)) / size);
      return list;
    });
    const segments = new Map();
    const segmentOf = (id, index) => {
      const key = id * 1000 + index;
      if (!segments.has(key)) {
        const [[mx, my], [tx, ty]] = this.strokePoint(id, (ends[id][index - 1] + ends[id][index]) / 2);
        segments.set(key, {
          middle: [centre[0] + mx * size, centre[1] + my * size],
          round: Math.atan2(my, mx),
          tangent: [tx, ty],
          length: Math.min(38, (ends[id][index] - ends[id][index - 1]) * size),
          thickness: HALF_WIDTH * 2 * size,
          out: [Math.cos(Math.atan2(my, mx)), Math.sin(Math.atan2(my, mx))],
          throw: 20 + 120 * hash2(key, 11),
          distance: 0,
          weight: 0,
          breaks: 4.5 + 3 * hash2(key, 29),
          large: hash2(key, 19) < 0.035,
        });
      }
      return segments.get(key);
    };
    const grains = [];
    const cells = [Math.ceil(format.width / GRAIN), Math.ceil(format.height / GRAIN)];
    for (let cy = 0; cy < cells[1]; cy++) {
      const ry = Math.round((((cy + 0.5) * GRAIN - centre[1]) / size - y0) * GRID - 0.5);
      if (ry < 0 || ry >= field.rows) continue;
      for (let cx = 0; cx < cells[0]; cx++) {
        const rx = Math.round((((cx + 0.5) * GRAIN - centre[0]) / size - x0) * GRID - 0.5);
        if (rx < 0 || rx >= field.columns) continue;
        const k = ry * field.columns + rx;
        if (field.distance[k] > HALF_WIDTH * 1.12 || field.stroke[k] < 0) continue;
        if (grainValue(cx, cy, T.obliterate[0]) <= LIT) continue;
        const id = field.stroke[k];
        let index = 1;
        while (index < ends[id].length - 1 && ends[id][index] < field.along[k]) index++;
        const segment = segmentOf(id, index);
        if (segment.large) continue;
        // Two grains from some cells: the matter that fills the frame once it has stopped.
        for (let copy = 0; copy < (hash2(cx * 3 + 1, cy * 5 + 2) < 0.6 ? 2 : 1); copy++) {
          const h = (salt) => hash2(cx * 131 + salt + copy * 7177, cy * 71 - salt);
          const x = (cx + 0.5) * GRAIN;
          const y = (cy + 0.5) * GRAIN;
          const kind = h(1);
          const kept = Boolean(this.keep?.(x, y));
          const lens = !kept && (this.keep !== null || h(2) < 0.12);
          const deep = !lens && !kept && h(2) > 0.7;
          // Into the distance: a straight line to a point spread evenly over the frame.
          const radius = h(10) ** 0.8;
          const target = [
            format.width * (0.5 + 0.5 * radius * Math.cos(2 * Math.PI * h(11))) - x,
            format.height * (0.5 + 0.52 * radius * Math.sin(2 * Math.PI * h(11))) - y,
          ];
          const away = Math.atan2(y - centre[1], x - centre[0]);
          if (!lens && !deep && !kept) segment.weight++;
          grains.push({
            x,
            y,
            segment,
            dir: lens ? [Math.cos(away), Math.sin(away)] : deep ? target.map((v) => v / Math.hypot(...target)) : null,
            spin: (h(3) - 0.5) * 1.6,
            reach: 0.55 + 0.9 * h(4),
            distance: deep ? Math.hypot(...target) : 0,
            leaves: deep ? 2 : segment.breaks - 2 * h(5) ** 3,
            side: sizeOf(kind, h(6), deep),
            deep,
            lens,
            kept,
            near: this.keep ? 3 + 7 * h(12) : 14,
            off: h(7) < 0.25 ? 6 + 3 * h(8) : Number.POSITIVE_INFINITY,
            hops: h(9) < 1 / 3,
            seed: cx * 7919 + cy + copy * 104729,
          });
        }
      }
    }
    this.aim([...segments.values()].filter((segment) => !segment.large && segment.weight > 0));
    for (const grain of grains) {
      if (grain.dir) continue;
      const own = Math.atan2(grain.segment.out[1], grain.segment.out[0]) + grain.spin;
      grain.dir = [Math.cos(own), Math.sin(own)];
      grain.distance = grain.segment.distance * grain.reach;
    }
    return { grains, large: [...segments.values()].filter((segment) => segment.large) };
  }

  /**
   * Where each segment stops, decided over all of them at once so the static lies evenly over the frame
   * however the hashes fall: taken in order round the mark, they share out the directions in proportion to
   * how much frame lies each way and to the grains they carry, and how far each goes is spread by its rank.
   * Never back across the mark: each stops beyond where it starts.
   */
  aim(segments) {
    const { format, centre } = this;
    const reach = (angle) => {
      const [ux, uy] = [Math.cos(angle), Math.sin(angle)];
      return (
        1.08 *
        Math.min(
          (ux > 0 ? format.width - centre[0] : centre[0]) / Math.max(Math.abs(ux), 1e-3),
          (uy > 0 ? format.height - centre[1] : centre[1]) / Math.max(Math.abs(uy), 1e-3),
        )
      );
    };
    const STEPS = 1440;
    const area = [0];
    for (let i = 0; i < STEPS; i++) area.push(area[i] + reach(-Math.PI + ((i + 0.5) * 2 * Math.PI) / STEPS) ** 2);
    segments.sort((a, b) => a.round - b.round);
    const total = segments.reduce((sum, segment) => sum + segment.weight, 0);
    let before = 0;
    for (const [rank, segment] of segments.entries()) {
      const share = ((before + segment.weight / 2) / total) * area[STEPS];
      before += segment.weight;
      let step = 0;
      while (area[step + 1] < share) step++;
      const angle = -Math.PI + ((step + (share - area[step]) / (area[step + 1] - area[step])) * 2 * Math.PI) / STEPS;
      const [mx, my] = segment.middle;
      const start = Math.hypot(mx - centre[0], my - centre[1]) + segment.throw + 20;
      const edge = Math.max(reach(angle), start);
      const r = Math.sqrt(start ** 2 + (edge ** 2 - start ** 2) * (0.03 + 0.97 * ((0.5 + rank * 0.618034) % 1)));
      const to = [centre[0] + r * Math.cos(angle) - mx, centre[1] + r * Math.sin(angle) - my];
      const length = Math.hypot(...to);
      segment.out = [to[0] / length, to[1] / length];
      segment.distance = Math.max(0, length - segment.throw);
    }
  }

  /** Where a segment is along its line by frame n: thrown whole over two frames, then out with the front. */
  static travel(segment, n) {
    return segment.throw * easeOut(clamp01(n / 2)) + segment.distance * front(n);
  }

  /**
   * Where a grain is at frame n and how fast it is going (px a frame): with its segment until it leaves it,
   * then on along its own line, braking with everything else; or, coming at the lens, straight out from
   * the middle and gone.
   */
  grainAt(grain, n) {
    const { segment } = grain;
    if (grain.kept) return { x: grain.x, y: grain.y, speed: 0, side: 3 };
    if (grain.lens) {
      const pass = clamp01((n - 1.5) / 3) ** 1.2;
      const d = Mark.travel(segment, Math.min(n, 2)) + 1700 * pass;
      return {
        x: grain.x + grain.dir[0] * d,
        y: grain.y + grain.dir[1] * d,
        speed: 500,
        side: mix(grain.side, grain.near, pass),
      };
    }
    const place = (m) => {
      const left = Math.min(m, grain.leaves);
      const whole = Mark.travel(segment, left);
      const own = grain.distance * (front(m) - front(left));
      return [
        grain.x + segment.out[0] * whole + grain.dir[0] * own,
        grain.y + segment.out[1] * whole + grain.dir[1] * own,
      ];
    };
    const [x, y] = place(n);
    const [px, py] = place(n - 1);
    return { x, y, speed: Math.hypot(x - px, y - py), side: n < grain.leaves ? GRAIN : grain.side };
  }

  /** The obliteration at t into `raster`: the fast front bright, what has slowed or stopped behind it darker. */
  drawBreakUp(raster, t, gone = () => false) {
    this.pieces ??= this.breakUp();
    const n = frameOf(t);
    for (const grain of this.pieces.grains) {
      if (n >= grain.off || gone(grain)) continue;
      const at = this.grainAt(grain, n);
      const [x, y] = this.hop(grain, at, n);
      const shade = grain.kept ? 1 : grain.deep ? 0.68 : 0.64 + 0.36 * Math.min(1, at.speed / 30);
      const rgb = [RED[0] * shade, RED[1] * shade, RED[2] * shade];
      // The fastest, early on, drawn a little long along their way.
      const reach = n < 5.5 && !grain.deep ? Math.min(at.side * 3, at.speed * 0.04) : 0;
      if (reach > 2) {
        const dir = grain.lens || n >= grain.leaves ? grain.dir : grain.segment.out;
        raster.bar(x - (dir[0] * reach) / 2, y - (dir[1] * reach) / 2, dir[0], dir[1], at.side + reach, at.side, rgb);
      } else raster.square(x, y, at.side, rgb);
    }
    for (const piece of this.pieces.large) this.drawLarge(raster, piece, n);
  }

  /** Grains that have left their segment and slowed jump about on a 2 px grid each frame: the static's churn. */
  hop(grain, at, n) {
    const whole = Math.floor(n);
    if (grain.kept) {
      return [
        at.x + Math.round((hash2(grain.seed, whole) - 0.5) * 2) * 3,
        at.y + Math.round((hash2(grain.seed + 1, whole * 3) - 0.5) * 2) * 3,
      ];
    }
    if (!grain.hops || n < grain.leaves || at.speed > 6) return [at.x, at.y];
    return [
      at.x + Math.round((hash2(grain.seed, whole) - 0.5) * 12) * 2,
      at.y + Math.round((hash2(grain.seed + 1, whole * 3) - 0.5) * 12) * 2,
    ];
  }

  /** A large piece of a stroke coming at the lens, frames 1 to 6: growing as it nears, gone off the frame. */
  drawLarge(raster, piece, n) {
    if (n < 1 || n > 7) return;
    const grow = 1 + 1.6 * clamp01((n - 1) / 5) ** 1.5;
    const away = [piece.middle[0] - this.centre[0], piece.middle[1] - this.centre[1]];
    const distance = Math.hypot(...away) || 1;
    const go = segmentThrow(piece, n) + 260 * (n - 1) ** 1.6;
    const x = this.centre[0] + away[0] * grow + (away[0] / distance) * go;
    const y = this.centre[1] + away[1] * grow + (away[1] / distance) * go;
    raster.bar(x, y, piece.tangent[0], piece.tangent[1], piece.length * grow, piece.thickness * grow, RED);
  }

  /** The static as it stands at t: where each grain that is left is, and how big. */
  staticAt(t) {
    this.pieces ??= this.breakUp();
    const out = [];
    for (const grain of this.pieces.grains) {
      const at = this.staticOf(grain, t);
      if (at) out.push({ grain, ...at });
    }
    return out;
  }

  /** Where one grain of the static is at t, or null if it is not part of it. */
  staticOf(grain, t) {
    const n = frameOf(t);
    if (grain.lens || n >= grain.off) return null;
    const at = this.grainAt(grain, n);
    const [x, y] = this.hop(grain, at, n);
    return { x, y, side: at.side };
  }
}

/** A grain's size from two draws: mostly fine, some chunks, a few large; those going far are never large. */
function sizeOf(kind, spread, deep) {
  if (deep) return kind < 0.6 ? 2 : kind < 0.9 ? 3 : 4 + 2 * spread;
  if (kind < 0.5) return 2;
  if (kind < 0.78) return 3;
  return kind < 0.93 ? 4 + 2 * spread : 8 + 6 * spread;
}

const segmentThrow = (segment, n) => segment.throw * easeOut(clamp01(n / 2));
