import dinner from '../replies/dinner.json';
import { mix, project, smooth, span } from './camera.js';
import { grainCamera, lineOf, riseFrame } from './flight.js';
import {
  fromFace,
  HALF_DEPTH,
  KEY_AIM,
  keyFrame,
  onSkeleton,
  SKELETON,
  shadeGrain,
  skeletonDistance,
  toFace,
} from './keycloud.js';
import { seeded } from './random.js';
import { RISE, T } from './shots.js';

// Every particle's place is a function of film time alone, so any frame renders without the ones before it.

export const STRIDE = 18;
export const MODE = { grain: 0, glyph: 1, word: 2, tile: 3 };

/**
 * The key's own ridge in the print as the terrain shader lights it once the scan has run in to it: cells
 * whose centre is within `outer` ridge spacings of the key's lines, full from `inner`, at `glow`.
 */
export const FIGURE = { outer: 0.17, inner: 0.11, glow: 0.85 };

/** Low from ahead and to the left of the camera's way in, so each ridge has a lit flank and a dark one. */
export const PRINT_LIGHT = (() => {
  const elevation = 0.36;
  return [-0.66 * Math.cos(elevation), -Math.sin(elevation), -0.75 * Math.cos(elevation)];
})();

/** The key's light drifts on the lock screen's clock, which has been running a while. */
export const keyTime = (t) => 40 + t;

/**
 * The end card's key reseeds its grain twelve times a second, as on the lock screen. The grain's key keeps
 * one seed: up close each grain is a character, which must not flicker.
 */
export const grainSeed = (t) => Math.floor(t * 12) % 240;
const KEY_SEED = 17;

const smoothstep = (a, b, x) => smooth(span(x, a, b));

/** The key's centre and size on screen for a camera, with its face's origin at `center`: where the shader draws it. */
export function keyPlacement(format, camera, center) {
  const [x, y, depth] = project(camera, center, format.width, format.height);
  return { center: [x, y], scale: (format.key.unit * format.focal) / depth, depth };
}

/** Writes one instance; returns the next index. */
function put(out, index, p, u, v, value, mode, glyph, flip, glyphMix, rect) {
  const o = index * STRIDE;
  out.set(p, o);
  out.set(u, o + 3);
  out.set(v, o + 6);
  out[o + 9] = value;
  out[o + 10] = mode;
  out[o + 11] = glyph;
  out[o + 12] = flip;
  out[o + 13] = glyphMix;
  out.set(rect ?? [0, 0, 0, 0], o + 14);
  return index + 1;
}

/** cellHash in grain.js's terrain shader, bit for bit. */
function cellHash(x, y, salt) {
  let h = (Math.imul(x + 32768, 73856093) ^ Math.imul(y + 32768, 19349663) ^ Math.imul(salt + 64, 83492791)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return (h >>> 8) / 16777216;
}

/** The terrain shader's soft ceiling, short of white. */
const ceiling = (x) => (x < 0.7 ? x : 0.7 + 0.18 * (1 - Math.exp(-(x - 0.7) / 0.18)));

/**
 * The key's ridge as the terrain shader draws it at the moment the grain takes it over: every cell it
 * lights, with the same size, place and dithered value, worked out with the shader's own sums.
 */
function figureCells(format) {
  const { print, key, focal } = format;
  const line = lineOf(format);
  const eye = line.toGround(grainCamera(format, RISE[0]).pos);
  const period = print.pattern.period;
  const reach = FIGURE.outer * period;
  const distance = (u, v) =>
    skeletonDistance(
      ...fromFace([KEY_AIM[0] + (u - print.core[0]) / key.unit, KEY_AIM[1] - (v - print.core[1]) / key.unit]),
    ) * key.unit;
  const cells = new Map();
  const step = 0.06;
  for (let fy = -2; fy <= 1.2; fy += step / key.unit) {
    for (let fx = -2.3; fx <= 1.8; fx += step / key.unit) {
      const u = print.core[0] + (fx - KEY_AIM[0]) * key.unit;
      const v = print.core[1] - (fy - KEY_AIM[1]) * key.unit;
      if (distance(u, v) > reach + 1) continue;
      const g = line.fromPrint(u, v, print.relief);
      const ray = [g[0] - eye[0], g[1] - eye[1], g[2] - eye[2]];
      const length = Math.hypot(...ray);
      const level = Math.log2((((print.grain * length) / focal) * Math.max(ray[1] / length, 0.12) ** 0.35) / 0.5);
      const low = Math.floor(level);
      const coarse = 0.5 * 2 ** (low + 1);
      const pick = cellHash(Math.floor(u / coarse), Math.floor(v / coarse), low + 1) < level - low ? low + 1 : low;
      const size = 0.5 * 2 ** pick;
      const [cx, cy] = [Math.floor(u / size), Math.floor(v / size)];
      const id = `${pick} ${cx} ${cy}`;
      if (cells.has(id)) continue;
      cells.set(id, null);
      const centre = [(cx + 0.5) * size, (cy + 0.5) * size];
      const d = distance(...centre);
      if (d >= reach) continue;
      const glow = FIGURE.glow * smoothstep(reach, FIGURE.inner * period, d);
      const value = Math.floor(ceiling(glow) * 4 + cellHash(cx, cy, pick + 32)) / 4;
      if (value > 0) cells.set(id, { centre, size, value });
    }
  }
  return [...cells.values()].filter(Boolean);
}

/** Face coordinates (key units, from the aim) of a glyph-space direction, and of a glyph-space point. */
const faceDirection = ([x, y, z]) => {
  const [a, b] = toFace([x + 0.26, y]);
  const [o, p] = toFace([0.26, 0]);
  return [a - o, b - p, z];
};
const facePoint = ([x, y, z]) => {
  const [a, b] = toFace([x, y]);
  return [a - KEY_AIM[0], b - KEY_AIM[1], z];
};

/**
 * Pairs the lit ridge's grains with the key's. Each key grain is pressed back down across its line until
 * the line is as thin as the ridge, and goes to the ridge's cell it lands in; each cell's share starts as a
 * grid of finer grains tiling that cell exactly, so the first frame of the rise is the print's last, and
 * as the key grows every grain moves out from its line, never along it. A cell given no share fades as it
 * rises; a grain that lands on no cell comes in from nothing.
 */
export function buildRise(format, cloud) {
  const { key, print } = format;
  const line = lineOf(format);
  const eye = grainCamera(format, T.turn).pos;
  const frame = keyFrame(format, line.diveKey);
  const thin = (FIGURE.outer * print.pattern.period) / key.unit;
  const BUCKET = 0.04;
  const buckets = new Map();
  const cells = figureCells(format).map((cell) => {
    const [u, v] = cell.centre;
    const face = [(u - print.core[0]) / key.unit, -(v - print.core[1]) / key.unit, 0];
    const entry = { face, size: cell.size / key.unit, value: cell.value, share: [] };
    const r = entry.size / 2;
    for (let i = Math.floor((face[0] - r) / BUCKET); i <= Math.floor((face[0] + r) / BUCKET); i++) {
      for (let j = Math.floor((face[1] - r) / BUCKET); j <= Math.floor((face[1] + r) / BUCKET); j++) {
        const id = `${i} ${j}`;
        if (!buckets.has(id)) buckets.set(id, []);
        buckets.get(id).push(entry);
      }
    }
    return entry;
  });
  const cellAt = ([x, y]) => {
    let best = null;
    let distance = Infinity;
    const [i, j] = [Math.floor(x / BUCKET), Math.floor(y / BUCKET)];
    for (let a = i - 1; a <= i + 1; a++) {
      for (let b = j - 1; b <= j + 1; b++) {
        for (const cell of buckets.get(`${a} ${b}`) ?? []) {
          const d = Math.max(Math.abs(cell.face[0] - x), Math.abs(cell.face[1] - y)) - cell.size / 2;
          if (d < distance) [best, distance] = [cell, d];
        }
      }
    }
    return best;
  };
  const pairs = [];
  cloud.grains.forEach((grain, id) => {
    const p = frame.point(grain.q);
    const n = frame.direction(grain.n).map((x) => x / key.unit);
    const value = shadeGrain(n, p, eye, id, KEY_SEED);
    if (value === 0) return;
    const { part: index, foot } = onSkeleton(grain.q[0], grain.q[1]);
    const part = SKELETON[index];
    const [x, y] = grain.q;
    const k = thin / part.half;
    const lying = facePoint([foot[0] + (x - foot[0]) * k, foot[1] + (y - foot[1]) * k, 0]);
    const target = {
      face: facePoint(grain.q),
      axes: [faceDirection(grain.u).map((c) => c * cloud.half), faceDirection(grain.v).map((c) => c * cloud.half)],
      value,
      lying,
    };
    const cell = cellAt(lying);
    if (cell) cell.share.push(target);
    else pairs.push({ start: lying, axes: target.axes, value: 0, to: target });
  });
  for (const cell of cells) {
    const s = cell.size / 2;
    if (cell.share.length === 0) {
      const axes = [
        [s, 0, 0],
        [0, -s, 0],
      ];
      pairs.push({ start: cell.face, axes, value: cell.value, to: { face: cell.face, axes, value: 0 } });
      continue;
    }
    const side = Math.ceil(Math.sqrt(cell.share.length));
    const step = cell.size / side;
    const rows = [...cell.share].sort((a, b) => b.lying[1] - a.lying[1]);
    for (let row = 0; row * side < rows.length; row++) {
      const run = rows.slice(row * side, row * side + side).sort((a, b) => a.lying[0] - b.lying[0]);
      run.forEach((target, col) => {
        const start = [cell.face[0] + (col + 0.5) * step - s, cell.face[1] - (row + 0.5) * step + s, 0];
        const axes = [
          [step / 2, 0, 0],
          [0, -step / 2, 0],
        ];
        pairs.push({ start, axes, value: cell.value, to: target });
      });
    }
  }
  return { pairs };
}

/** The key's lit ridge standing up out of the print, straightening and thickening into the key as it rises. */
export function writeRise(format, t, rise, out) {
  const stand = smooth(span(t, RISE[0], RISE[1]));
  const grow = smooth(span(t, RISE[0] + 0.05, RISE[1] - 0.04));
  const frame = riseFrame(format, stand);
  const origin = frame([0, 0, 0]);
  const toWorld = (d) => frame(d).map((x, i) => x - origin[i]);
  let index = 0;
  for (const { start, axes, value: from, to } of rise.pairs) {
    const face = start.map((x, i) => mix(x, to.face[i], grow));
    const u = axes[0].map((x, i) => mix(x, to.axes[0][i], grow));
    const v = axes[1].map((x, i) => mix(x, to.axes[1][i], grow));
    const value = mix(from, to.value, grow);
    if (value <= 0.001) continue;
    index = put(out, index, frame(face), toWorld(u), toWorld(v), value, MODE.grain, 0, 0, 0, null);
  }
  return index;
}

/**
 * The key's face cut into tiles of TILE × TILE grains, each to be one character of the ciphertext: only
 * whole tiles, so the key's outline keeps its fine grain. `blockOf` gives each grain's tile, or -1.
 */
const TILE = 3;
export function keyTiles(cloud) {
  const tiles = new Map();
  const blockOf = new Int32Array(cloud.grains.length).fill(-1);
  cloud.grains.forEach((grain, id) => {
    if (!grain.at) return;
    const key = `${Math.floor(grain.at[0] / TILE)} ${Math.floor(grain.at[1] / TILE)}`;
    if (!tiles.has(key)) tiles.set(key, []);
    tiles.get(key).push(id);
  });
  const list = [];
  for (const [key, members] of tiles) {
    if (members.length < TILE * TILE) continue;
    const [bx, by] = key.split(' ').map(Number);
    const [x, y] = cloud.toGlyph((bx * TILE + TILE / 2) * cloud.cell, (by * TILE + TILE / 2) * cloud.cell);
    const { u, v } = cloud.grains[members[0]];
    for (const id of members) blockOf[id] = list.length;
    list.push({
      q: [x, y, cloud.grains[members[0]].q[2]],
      u,
      v,
      count: members.length,
      glyph: Math.floor(cellHash(bx, by, 9) * 64),
    });
  }
  return { list, blockOf, sums: new Float32Array(list.length) };
}

/**
 * The key's grains, square on to the camera with its face's origin at `center`. As the camera closes on
 * the face, each whole tile of grains is replaced in place by one character of the ciphertext, as bright on
 * average as the grains it replaces and brighter still nearer, so the face becomes a wall of lit characters
 * to go through; its sides go with it, as edge on they would streak past.
 */
export function writeKey(format, camera, center, cloud, tiles, out, index) {
  const { unit } = format.key;
  const frame = keyFrame(format, center);
  const face = camera.pos[2] - (center[2] + HALF_DEPTH * unit);
  const swap = smoothstep(170, 115, face);
  const level = 1 + 0.7 * smoothstep(110, 10, face);
  const k = cloud.half * unit;
  tiles.sums.fill(0);
  let next = index;
  cloud.grains.forEach((grain, id) => {
    const p = frame.point(grain.q);
    if (camera.pos[2] - p[2] < 1) return;
    const n = frame.direction(grain.n).map((x) => x / unit);
    const value = shadeGrain(n, p, camera.pos, id, KEY_SEED);
    const block = tiles.blockOf[id];
    if (block >= 0) tiles.sums[block] += value;
    const kept = grain.at && block < 0 ? 1 : 1 - swap;
    if (value * kept <= 0.001) return;
    const u = frame.direction(grain.u).map((x) => (x / unit) * k);
    const v = frame.direction(grain.v).map((x) => (x / unit) * k);
    next = put(out, next, p, u, v, value * kept, MODE.grain, 0, 0, 0, null);
  });
  if (swap === 0) return next;
  tiles.list.forEach((tile, i) => {
    const p = frame.point(tile.q);
    if (camera.pos[2] - p[2] < 1) return;
    // A character lights under half its cell; this much over the grains' tone keeps the average.
    const value = 2.4 * (tiles.sums[i] / tile.count) * level * swap;
    if (value <= 0.001) return;
    const u = frame.direction(tile.u).map((x) => (x / unit) * k * TILE);
    const v = frame.direction(tile.v).map((x) => (x / unit) * k * TILE);
    next = put(out, next, p, u, v, value, MODE.grain, tile.glyph, 0, 0.9, null);
  });
  return next;
}

/**
 * When the decrypt wave, running away from the camera well ahead of it, reaches depth z (world): it
 * leaves the camera as the decrypt begins and reaches the window with time for the window to follow.
 */
function waveAt(format, z) {
  const line = lineOf(format);
  const from = line.z(T.decrypt[0]);
  return mix(T.decrypt[0], waveEnd(), (from - z) / (from - line.window));
}

const waveEnd = () => mix(T.decrypt[0], T.decrypt[1], 0.35);

/**
 * The field behind the key: lines of the owner's chats, encrypted, hung upright and square on in layers
 * from the key's back to just short of where the camera stops, so a few layers are in sight at a time with
 * dark between them, the nearest passing close on every side. A line is kept only if, from everywhere on
 * the camera's way through, it never covers another line while both are bright, or the window (with a
 * margin of dark round each), so the window shows through them.
 * Each turns to plaintext as the wave passes it.
 */
export function buildField(format, rows) {
  const random = seeded(4242);
  const line = lineOf(format);
  const { focal, width, height } = format;
  const { layer, lines, tries, height: tall, hole, reach, bright } = format.dive.field;
  const view = [width / 2 / focal, height / 2 / focal];
  // The window as it lies at the end of the line: the app's frame, fitted to the film's.
  const fit = Math.min(width / format.window.width, height / format.window.height);
  const windowSize = [
    (fit * format.window.width * format.dive.window) / 2,
    (fit * format.window.height * format.dive.window) / 2,
  ];
  const kept = [{ p: [0, 0, line.window], half: windowSize, reach: 700 }];
  // Where it is on screen from z (half sizes and middle, over the focal length), with its margin; null
  // where it is too faint, too near to be sharp, or out of the frame.
  const seen = (item, z) => {
    const d = z - item.p[2];
    if (d < 30 || d > item.reach) return null;
    const [w, h] = item.half;
    // A line passing close is large and out of focus by then; it may sweep over the rest.
    if (item.passes && h / d > 0.0625) return null;
    const box = [item.p[0] / d, item.p[1] / d, (w + 0.25 * h) / d, (1.15 * h) / d];
    if (Math.abs(box[0]) - box[2] > view[0] || Math.abs(box[1]) - box[3] > view[1]) return null;
    return box;
  };
  const clear = (item) => {
    for (const other of kept) {
      if (Math.abs(other.p[2] - item.p[2]) > Math.max(item.reach, other.reach)) continue;
      const from = Math.max(item.p[2], other.p[2]) + 30;
      for (let z = from; z <= Math.min(line.face, from + item.reach); z += 3) {
        const a = seen(item, z);
        const b = a && seen(other, z);
        if (b && Math.abs(a[0] - b[0]) < a[2] + b[2] && Math.abs(a[1] - b[1]) < a[3] + b[3]) return false;
      }
    }
    return true;
  };
  const items = [];
  // In the order the camera meets them, to between where it stops and the window, so lines are still
  // round the window as it comes.
  for (let z = -line.face - 6; z > line.arrival - 110; z -= layer) {
    let placed = 0;
    for (let n = 0; n < tries && placed < lines; n++) {
      // Each layer first places one close above or below the line, to pass the camera large, clear of the
      // window ahead.
      const close = placed === 0 && n < tries / 4;
      const r = close ? mix(2.5 * hole, 6 * hole, random()) : hole * (reach / hole) ** random();
      const angle = close ? (random() < 0.5 ? 0.5 : 1.5) * Math.PI + (random() - 0.5) * 1.2 : random() * 2 * Math.PI;
      const row = rows[Math.floor(random() * rows.length)];
      const h = mix(tall[0], tall[1], random());
      const p = [1.6 * r * Math.cos(angle), r * Math.sin(angle), z + (random() - 0.5) * 0.3 * layer];
      // Only where it is bright: further off, dim and small, lines may cross.
      const item = { p, half: [(row.aspect * h) / 2, h / 2], reach: bright, passes: true };
      if (!clear(item)) continue;
      kept.push(item);
      placed++;
      items.push({
        p,
        width: row.aspect * h,
        height: h,
        rect: row.rect,
        flip: waveAt(format, p[2]),
        bright: 0.75 + 0.25 * random(),
        seed: items.length,
      });
    }
  }
  return items;
}

/** How far out of focus a character is, as a mip level, from its height on screen: the near ones are soft. */
const blurOf = (pixels) => Math.min(Math.max(Math.log2(pixels / 34), 0), 3.5);

/**
 * How much of the field and the window show: only while the camera is inside the key, as light adds up
 * and the key hides nothing behind it. Going in, from crossing its face; coming back out, gone as the face
 * closes over them.
 */
function presence(format, t, camera) {
  // Full as the face is crossed, so the last of the key's light gives straight onto the field.
  if (t < T.drop) return smooth(span(t, T.ciphertext - 0.1, T.ciphertext + 0.03));
  const { face } = lineOf(format);
  // Still full as the face is crossed, so the frame never empties between the field and the key.
  return 1 - smoothstep(face - 5, face + 45, camera.pos[2]);
}

export function writeField(format, t, field, out) {
  const camera = grainCamera(format, t);
  // The last lines, still round the window as the camera comes to rest, go as the name comes up, and
  // come back as the window breaks up after the lock.
  const shown =
    presence(format, t, camera) *
    (t < T.drop ? 1 - smooth(span(t, T.drop - 0.15, T.drop)) : smooth(span(t, T.implode[0], T.implode[0] + 0.3)));
  if (shown === 0) return 0;
  const { far } = format.dive.field;
  let index = 0;
  for (const item of field) {
    const depth = camera.pos[2] - item.p[2];
    if (depth < 2) continue;
    const pixels = (item.height * camera.focal) / depth;
    const blur = blurOf(pixels);
    const value =
      2.6 * item.bright * shown * smoothstep(3, 22, depth) * smoothstep(far, 0.6 * far, depth) * (1 / (1 + 0.3 * blur));
    if (value < 0.003) continue;
    // Locking, the chats are ciphertext again.
    const flip = t < T.drop ? span(t, item.flip, item.flip + 0.22) : 0;
    const [w, h] = [item.width / 2, item.height / 2];
    index = put(out, index, item.p, [w, 0, 0], [0, h, 0], value, MODE.word, item.seed, flip, blur, item.rect);
  }
  return index;
}

/**
 * The app's words and surfaces, already lying where the window will be, at the end of the camera's line:
 * ciphertext and grain until the wave reaches them, from the middle out, then the window itself.
 */
export function prepareAppParticles(format, pieces) {
  const { width, height } = format;
  const line = lineOf(format);
  const scale = format.dive.window;
  const random = seeded(77);
  return pieces.map((piece) => {
    const cx = piece.x + piece.width / 2 - width / 2;
    const cy = piece.y + piece.height / 2 - height / 2;
    const out = Math.hypot(cx / width, cy / height) / 0.71;
    return {
      ...piece,
      home: [cx * scale, cy * scale, line.window],
      flip: mix(waveEnd(), T.decrypt[1] - 0.35, out),
      lock: T.implode[0] + 0.05 + 0.3 * (1 - out),
      seed: Math.floor(random() * 1000),
    };
  });
}

export function writeApp(format, t, pieces, out) {
  const camera = grainCamera(format, t);
  const scale = format.dive.window;
  const depth = camera.pos[2] - lineOf(format).window;
  // Its words come into the field once the window is large enough to be made out as one.
  const shown = presence(format, t, camera) * smoothstep(700, 420, depth);
  if (shown === 0) return 0;
  let index = 0;
  for (const piece of pieces) {
    const flip = t < T.drop ? span(t, piece.flip, piece.flip + 0.2) : 1 - span(t, piece.lock, piece.lock + 0.2);
    const mode = piece.kind === 'word' ? MODE.word : MODE.tile;
    // The window's surfaces come with the wave: till then its words are only more lines in the field.
    // Lit a little over its own look as it comes, for the dark between the field and the name; the name's
    // dimming hides the step back.
    const lift = t < T.drop ? 2 : 1;
    const value = (mode === MODE.tile ? shown * flip : shown) * lift;
    const [w, h] = [(piece.width / 2) * scale, (piece.height / 2) * scale];
    index = put(
      out,
      index,
      piece.home,
      [w, 0, 0],
      [0, h, 0],
      value,
      mode,
      piece.seed,
      flip,
      piece.mean ?? 0,
      piece.rect,
    );
  }
  return index;
}

// What the vault's ciphertext holds: the owner's chats. The dinner reply is the recorded one the film shows
// later; the questions are the sample chats in the sidebar.
const reply = dinner.events
  .map(([, content]) => content)
  .join('')
  .replaceAll('**', '');
// Cut into runs of 12 to 30 characters, so each reads as a line of text.
export const PAGE_LINES = phrases(
  [
    reply,
    'If I use 500 g flour and want 75% hydration, how much water?',
    'Explain the Fourier transform like I know a little calculus.',
    'Make me a training plan for a 10K in eight weeks.',
    'Translate the lease into plain English, clause by clause.',
    'Summarise the bread-baking notes into one page.',
    'Prove there are infinitely many primes.',
    'Lisbon in four days, without hiring a car.',
    'Which laptop for photo editing under two thousand pounds?',
  ].join('\n'),
);

function phrases(text) {
  const out = [];
  for (const paragraph of text.split(/\n+/)) {
    const words = paragraph.split(' ').filter(Boolean);
    let run = [];
    for (const [i, word] of words.entries()) {
      run.push(word);
      const length = run.join(' ').length;
      if (length >= 12 + ((i * 7 + words.length) % 19) || (i === words.length - 1 && length >= 12)) {
        out.push(run.join(' '));
        run = [];
      }
    }
  }
  return out;
}
