import dinner from '../replies/dinner.json';
import { mix, project, smooth, span } from './camera.js';
import { grainCamera, lineOf, riseFrame } from './flight.js';
import { fromFace, KEY_AIM, keyFrame, onSkeleton, SKELETON, shadeGrain, skeletonDistance, toFace } from './keycloud.js';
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
 * The key's grains, square on to the camera with its face's origin at `center`. Close to, each is big
 * enough to be seen for what it is, a character of the ciphertext, and they draw apart so what lies behind
 * the face shows between them; right at the lens they go before they can glare.
 */
export function writeKey(format, camera, center, cloud, out, index) {
  const frame = keyFrame(format, center);
  const across = 2 * cloud.half * format.key.unit;
  let next = index;
  cloud.grains.forEach((grain, id) => {
    const p = frame.point(grain.q);
    const n = frame.direction(grain.n).map((x) => x / format.key.unit);
    const value = shadeGrain(n, p, camera.pos, id, KEY_SEED);
    if (value === 0) return;
    const depth = camera.pos[2] - p[2];
    if (depth < 1) return;
    const size = (across * camera.focal) / depth;
    const glyphMix = smoothstep(6, 16, size);
    // Close to, only the face is characters; its sides, edge on, would streak past like a tunnel's walls.
    const facing = mix(1, smoothstep(0.6, 0.95, n[2] / Math.hypot(...n)), glyphMix);
    const shown = mix(value, 0.75 + 0.25 * value, glyphMix) * facing * (1 - smoothstep(70, 260, size));
    if (shown <= 0.001) return;
    const k = cloud.half * format.key.unit * mix(1, 0.85, glyphMix);
    const u = frame.direction(grain.u).map((x) => (x / format.key.unit) * k);
    const v = frame.direction(grain.v).map((x) => (x / format.key.unit) * k);
    next = put(out, next, p, u, v, shown, MODE.grain, Math.floor(cellHash(id, 0, 7) * 64), 0, glyphMix, null);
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

const waveEnd = () => mix(T.decrypt[0], T.decrypt[1], 0.6);

/**
 * The field behind the key: lines of the owner's chats, encrypted, hung at every depth from the key's back
 * to just short of where the camera stops, upright and square on, none on the camera's own line. Each
 * turns to plaintext as the wave passes it.
 */
export function buildField(format, rows) {
  const random = seeded(4242);
  const line = lineOf(format);
  const { count, reach } = format.dive.field;
  const [near, far] = [-line.face - 4, line.arrival + 20];
  const items = [];
  while (items.length < count) {
    const z = mix(near, far, random());
    const x = (random() * 2 - 1) * reach[0];
    const y = (random() * 2 - 1) * reach[1];
    if (Math.hypot(x / 1.6, y) < 18) continue;
    const row = rows[Math.floor(random() * rows.length)];
    const height = 3 + 5 * random() ** 2;
    items.push({
      p: [x, y, z],
      width: row.aspect * height,
      height,
      rect: row.rect,
      flip: waveAt(format, z),
      bright: 0.6 + 0.4 * random(),
      seed: items.length,
    });
  }
  return items;
}

/** How far out of focus a character is, as a mip level, from its height on screen: the near ones are soft. */
const blurOf = (pixels) => Math.min(Math.max(Math.log2(pixels / 34), 0), 3.5);

/**
 * How much of the field and the window show: from going through the key's face (the key hides nothing,
 * as light adds up, so nothing behind it may show before), to the end card.
 */
function presence(t) {
  if (t < T.drop) return smooth(span(t, T.ciphertext - 0.05, T.ciphertext + 0.15));
  return 1 - smooth(span(t, T.implode[1] - 0.7, T.implode[1] - 0.15));
}

export function writeField(format, t, field, out) {
  const camera = grainCamera(format, t);
  const shown = presence(t);
  if (shown === 0) return 0;
  let index = 0;
  for (const item of field) {
    const depth = camera.pos[2] - item.p[2];
    if (depth < 2) continue;
    const pixels = (item.height * camera.focal) / depth;
    const blur = blurOf(pixels);
    const value =
      1.7 * item.bright * shown * smoothstep(3, 22, depth) * smoothstep(1000, 450, depth) * (1 / (1 + 0.3 * blur));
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
      flip: waveEnd() + (T.decrypt[1] - 0.2 - waveEnd()) * out,
      lock: T.implode[0] + 0.05 + 0.3 * (1 - out),
      seed: Math.floor(random() * 1000),
    };
  });
}

export function writeApp(format, t, pieces, out) {
  const camera = grainCamera(format, t);
  const scale = format.dive.window;
  const depth = camera.pos[2] - lineOf(format).window;
  const shown = presence(t) * smoothstep(1500, 900, depth);
  if (shown === 0) return 0;
  let index = 0;
  for (const piece of pieces) {
    const flip = t < T.drop ? span(t, piece.flip, piece.flip + 0.2) : 1 - span(t, piece.lock, piece.lock + 0.2);
    const mode = piece.kind === 'word' ? MODE.word : MODE.tile;
    // The window's surfaces come with the wave: till then its words are only more lines in the field.
    const value = mode === MODE.tile ? shown * flip : shown;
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
// Cut into runs of one to five words, so the field holds lines of every length.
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
    for (let i = 0; i < words.length; ) {
      const count = 1 + ((i * 7 + words.length) % 5);
      out.push(words.slice(i, i + count).join(' '));
      i += count;
    }
  }
  return out;
}
