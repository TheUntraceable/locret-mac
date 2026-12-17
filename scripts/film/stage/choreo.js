import dinner from '../replies/dinner.json';
import {
  clamp01,
  easeIn,
  easeInOut,
  easeOut,
  easeOutQuint,
  makeCamera,
  mix,
  project,
  smooth,
  span,
  toView,
  unproject,
} from './camera.js';
import { GLYPH_ASPECT } from './glyphs.js';
import { hash2, seeded } from './random.js';
import { T } from './shots.js';

// Every particle's place is a function of film time alone, so any frame renders without the ones before it.

export const STRIDE = 20;
export const MODE = { grain: 0, glyph: 1, word: 2, tile: 3 };
const TAU = Math.PI * 2;
const QUARTER = Math.PI / 2;

/** Where the app's plane sits behind the key: far enough for the dive to need its seconds. */
export const APP_DEPTH = -6400;

export function preDiveZoom(t) {
  const push = 1 + 0.016 * t;
  // The turn lands at T.turn and the camera takes the knock with it.
  const knock = t > T.turn ? 0.012 * Math.exp(-(t - T.turn) / 0.1) * Math.cos((t - T.turn) * 26) : 0;
  return push + knock;
}

// The dive's progress: an incomplete beta curve, slow off the key, fastest in the ciphertext, and a long
// settle onto the app so the last half second is nearly still.
const PROGRESS = (() => {
  const steps = 2000;
  const table = new Float64Array(steps + 1);
  let sum = 0;
  for (let i = 1; i <= steps; i++) {
    const u = (i - 0.5) / steps;
    sum += u ** 2 * (1 - u) ** 1.7;
    table[i] = sum;
  }
  return table.map((value) => value / sum);
})();

function progress(tau) {
  const u = clamp01((tau - T.dive[0]) / (T.dive[1] - T.dive[0])) * (PROGRESS.length - 1);
  const i = Math.min(Math.floor(u), PROGRESS.length - 2);
  return mix(PROGRESS[i], PROGRESS[i + 1], u - i);
}

/** The grain's camera at dive time tau, from the key at T.dive[0] to the app filling the frame at T.drop. */
export function diveCamera(format, tau) {
  const { focal } = format;
  const start = focal / preDiveZoom(T.dive[0]);
  const end = APP_DEPTH + focal;
  const s = progress(tau);
  const z = mix(start, end, s);
  // On the way in it drifts to a solid part of the key, so it falls into grain and not through the bow's hole.
  const crossing = start / (start - end);
  const aim = format.key.aim;
  const toward = s < crossing ? smooth(s / crossing) : 1 - smooth(clamp01((s - crossing) / (0.55 - crossing)));
  const roll = -0.3 * Math.sin(Math.PI * span(tau, 6.1, 9.7)) ** 2;
  return makeCamera({ x: aim[0] * toward, y: aim[1] * toward, z, roll, focal });
}

/** The dive's time for a film time: forwards from the key, or backwards from the app when it locks. */
export function diveTime(t) {
  if (t < T.drop) return t;
  const v = span(t, T.implode[0], T.implode[1]);
  return T.drop - (T.drop - T.dive[0]) * v * (1.6 - 0.6 * v);
}

export function grainCamera(format, t) {
  if (t < T.dive[0]) return makeCamera({ z: format.focal / preDiveZoom(t), focal: format.focal });
  if (t < T.implode[1]) return diveCamera(format, diveTime(t));
  // Locked: the key settles where the end card wants it, smaller and higher, as on the lock screen.
  const start = diveCamera(format, T.dive[0]);
  const settle = easeInOut(span(t, T.locked + 0.05, T.end + 0.45));
  const { end, key, focal } = format;
  const distance = mix(start.pos[2], (focal * key.unit) / end.keyUnit, settle);
  const lift = (end.key[1] - key.center[1]) * (distance / focal);
  return makeCamera({ x: 0, y: -lift * settle, z: distance, focal });
}

/** The key's pose: [yaw, pitch, roll], in key-scene.ts's terms. */
export function keyPose(t) {
  const pitch = 0.16 * Math.sin(t / 6.1 + 1.2) + 0.05;
  if (t < T.locked - 0.4) {
    const yaw = -0.62 + 0.3 * smooth(span(t, T.regroup[0], T.dive[0]));
    return [yaw, pitch, -Math.PI / 4 + landing(t, T.turn, 0.3, +1)];
  }
  // Locking turns it back the way it came; then it idles, turning as it does on the lock screen.
  const yaw = -0.32 + 0.38 * easeIn(span(t, T.locked + 0.2, T.black)) * (T.black - T.locked);
  return [yaw, pitch, Math.PI / 4 + landing(t, T.locked, 0.28, -1)];
}

/** A quarter turn that speeds up into its stop and lands hard, with one small rebound. */
function landing(t, at, duration, direction) {
  if (t < at - duration) return 0;
  if (t < at) return direction * QUARTER * easeIn(span(t, at - duration, at)) ** 0.8;
  const after = t - at;
  return direction * (QUARTER - 0.07 * Math.exp(-after / 0.07) * Math.sin(after * 38));
}

/** The key's light drifts on the lock screen's clock, which has been running a while. */
export const keyTime = (t) => 40 + t;

/** Grain reseeds twelve times a second, as on the lock screen, and every frame while the key turns. */
export function grainSeed(t) {
  const turning = (t > T.turn - 0.3 && t < T.turn) || (t > T.locked - 0.28 && t < T.locked);
  // Kept small: the shader's hash loses its precision on large seeds and the dither goes flat.
  if (turning) return 200 + (Math.floor(t * 60) % 120);
  if (t >= T.implode[1]) return Math.floor(T.dive[0] * 12) + Math.floor((t - T.implode[1]) * 12);
  return Math.floor(t * 12);
}

/** The key's centre and size on screen for a camera: where the shader draws it. */
export function keyPlacement(format, camera) {
  const anchor = [format.key.center[0], format.key.center[1], 0];
  const [x, y, depth] = project(camera, anchor, format.width, format.height);
  return { center: [x, y], scale: (format.key.unit * format.focal) / depth, depth };
}

/** Grains read back from the key shader become world points on the rays through their cells. */
export function grainsFromKey(format, camera, readback) {
  const { cells, columns, rows } = readback;
  const { depth } = keyPlacement(format, camera);
  const out = [];
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const at = ((rows - 1 - j) * columns + i) * 4;
      if (cells[at + 3] === 0) continue;
      const sx = (i + 0.5) * format.grain;
      const sy = (j + 0.5) * format.grain;
      const [x, y, z] = unproject(camera, sx, sy, depth - cells[at + 1] * format.key.unit, format.width, format.height);
      out.push({ x, y, z, value: cells[at] });
    }
  }
  return out;
}

/** Writes one instance; returns the next index. */
function put(out, index, x, y, z, ux, uy, uz, vx, vy, vz, value, mode, glyph, flip, glyphMix, rect, chars) {
  const o = index * STRIDE;
  out[o] = x;
  out[o + 1] = y;
  out[o + 2] = z;
  out[o + 3] = ux;
  out[o + 4] = uy;
  out[o + 5] = uz;
  out[o + 6] = vx;
  out[o + 7] = vy;
  out[o + 8] = vz;
  out[o + 9] = value;
  out[o + 10] = mode;
  out[o + 11] = glyph;
  out[o + 12] = flip;
  out[o + 13] = glyphMix;
  out[o + 14] = rect ? rect[0] : 0;
  out[o + 15] = rect ? rect[1] : 0;
  out[o + 16] = rect ? rect[2] : 0;
  out[o + 17] = rect ? rect[3] : 0;
  out[o + 18] = chars;
  return index + 1;
}

/** A grain square facing the camera. */
function grainAt(out, index, camera, x, y, z, half, value, glyph = 0, glyphMix = 0) {
  const r = camera.rot;
  return put(
    out,
    index,
    x,
    y,
    z,
    r[0] * half,
    r[3] * half,
    r[6] * half,
    r[1] * half,
    r[4] * half,
    r[7] * half,
    value,
    MODE.grain,
    glyph,
    0,
    glyphMix,
    null,
    0,
  );
}

// The print: its ridges flicker like the key's static, a band of light reads them, and they pulse once
// when the print is accepted.
export function writePrint(format, t, print, out) {
  const half = format.grain / 2;
  const camera = grainCamera(format, t);
  const cy = format.print.center[1];
  const top = cy - format.print.height / 2 - 90;
  const bottom = cy + format.print.height / 2 + 90;
  const band = mix(top, bottom, easeInOut(span(t, T.scan[0], T.scan[1])));
  const scanning = t > T.scan[0] - 0.1 && t < T.scan[1] + 0.1;
  const pulse = span(t, T.accepted, T.accepted + 0.55);
  const ring = easeOut(pulse) * 1.25;
  const flash = t >= T.accepted ? Math.exp(-(t - T.accepted) / 0.16) : 0;
  let index = 0;
  for (const cell of print) {
    const { shade } = cell;
    let lift = 0;
    let boost = 0;
    if (scanning) {
      const g = Math.exp(-(((cell.y - band) / 46) ** 2));
      boost += 0.9 * g;
      lift += 10 * g;
    }
    // What the band has passed stays a little brighter: read.
    if (t > T.scan[0] && cell.y < band) boost += 0.12;
    if (pulse > 0 && pulse < 1) boost += 0.95 * Math.exp(-(((cell.radius - ring) / 0.07) ** 2)) * (1 - pulse);
    boost += 0.5 * flash;
    const level = Math.min(1, shade + (1 - shade) * Math.min(boost, 1));
    const slot = Math.floor(t * 10 + cell.flicker * 10);
    const lit = hash2(Math.round(cell.x * 7 + cell.y * 131), slot) < level;
    const value = lit ? 0.22 + 0.78 * level : 0.04 * level;
    index = grainAt(out, index, camera, cell.x, cell.y, lift, half, value);
  }
  return index;
}

/**
 * Pairs every print grain with a key grain, in order of angle round their centres so neighbours stay
 * neighbours and the regroup reads as one vortex rather than a cloud swapping places.
 */
export function pairGather(format, print, key) {
  const random = seeded(311);
  const [pcx, pcy] = format.print.center;
  const [kcx, kcy] = format.key.center;
  const angleOf = (x, y, cx, cy) => Math.atan2(y - cy, x - cx);
  const sources = print
    .map((cell) => ({ ...cell, angle: angleOf(cell.x, cell.y, pcx, pcy) }))
    .sort((a, b) => a.angle - b.angle);
  const targets = key
    .map((grain) => ({ ...grain, angle: angleOf(grain.x, grain.y, kcx, kcy) }))
    .sort((a, b) => a.angle - b.angle);
  const count = Math.max(sources.length, targets.length);
  const pairs = [];
  // Where one side has more grains, the extra pairs share a grain; only the first of them shows it, so the
  // print and the key keep their exact brightness at either end.
  let lastFrom = -1;
  let lastTo = -1;
  for (let i = 0; i < count; i++) {
    const fromIndex = Math.floor((i * sources.length) / count);
    const toIndex = Math.floor((i * targets.length) / count);
    const from = sources[fromIndex];
    const to = targets[toIndex];
    const r0 = Math.hypot(from.x - pcx, from.y - pcy);
    const r1 = Math.hypot(to.x - kcx, to.y - kcy);
    const a1 = Math.atan2(to.y - kcy, to.x - kcx);
    // Always the same way round, between a third and four thirds of a turn.
    let sweep = (((a1 - from.angle) % TAU) + TAU) % TAU;
    sweep += TAU / 3;
    const outer = Math.min(r0 / (format.print.height / 2), 1);
    const start = T.regroup[0] + 0.32 * (1 - outer) + 0.1 * random();
    pairs.push({
      from,
      to,
      r0,
      r1,
      a0: from.angle,
      sweep,
      start,
      end: T.regroup[1] - 0.04 * random(),
      fromValue: fromIndex === lastFrom ? 0 : 1,
      toValue: toIndex === lastTo ? 0 : to.value,
      lift: 120 + 260 * random(),
      seed: i,
    });
    lastFrom = fromIndex;
    lastTo = toIndex;
  }
  return pairs;
}

export function writeGather(format, t, pairs, out) {
  const half = format.grain / 2;
  const camera = grainCamera(format, t);
  const [pcx, pcy] = format.print.center;
  const [kcx, kcy] = format.key.center;
  const frame = Math.floor(t * 60);
  let index = 0;
  for (const pair of pairs) {
    const u = span(t, pair.start, pair.end);
    const e = easeInOut(u);
    const cx = mix(pcx, kcx, e);
    const cy = mix(pcy, kcy, e);
    const angle = pair.a0 + pair.sweep * e;
    const radius = mix(pair.r0, pair.r1, e) * (1 - 0.3 * Math.sin(Math.PI * e));
    const x = u >= 1 ? pair.to.x : cx + Math.cos(angle) * radius;
    const y = u >= 1 ? pair.to.y : cy + Math.sin(angle) * radius;
    const z = u >= 1 ? pair.to.z : mix(0, pair.to.z, e) + pair.lift * Math.sin(Math.PI * e);
    let value;
    if (u <= 0) {
      const slot = Math.floor(t * 10 + pair.from.flicker * 10);
      value =
        hash2(Math.round(pair.from.x * 7 + pair.from.y * 131), slot) < pair.from.shade
          ? 0.22 + 0.78 * pair.from.shade
          : 0.04 * pair.from.shade;
      value *= pair.fromValue;
    } else if (u >= 1) {
      value = pair.toValue;
    } else {
      // In flight the grain churns like static, every frame.
      const churn = hash2(pair.seed, frame) < 0.55 ? 1 : 0.15;
      value = mix(0.6 * pair.fromValue, pair.toValue, e) * churn + 0.25 * Math.sin(Math.PI * e) * churn;
    }
    index = grainAt(out, index, camera, x, y, z, half, value);
  }
  return index;
}

/** Sheets of ciphertext hanging at many depths between the key and the app: what the vault holds. */
export function buildVolume() {
  const random = seeded(907);
  const glyphs = [];
  const sheets = 36;
  for (let k = 0; k < sheets; k++) {
    const z = mix(-260, -4700, (k + random() * 0.8) / sheets);
    const angle = random() * TAU;
    const reach = k % 5 === 0 ? 0 : 120 + random() ** 0.7 * 1100;
    const size = 15 + random() * 12;
    const columns = 24 + Math.floor(random() * 40);
    const lines = 8 + Math.floor(random() * 22);
    const yaw = (random() - 0.5) * 0.5;
    const pitch = (random() - 0.5) * 0.35;
    const ax = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const ay = [Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), Math.cos(yaw) * Math.sin(pitch)];
    const advance = size * GLYPH_ASPECT;
    const lineHeight = size * 1.8;
    const width = columns * advance;
    const height = lines * lineHeight;
    const ox = Math.cos(angle) * reach - width / 2;
    const oy = Math.sin(angle) * reach - height / 2;
    const tone = 0.55 + 0.45 * random();
    for (let line = 0; line < lines; line++) {
      // Ragged like paragraphs, so a sheet reads as an encrypted page and not a texture.
      const length = line === lines - 1 || random() < 0.18 ? Math.floor(columns * (0.3 + 0.6 * random())) : columns;
      for (let column = 0; column < length; column++) {
        const lx = column * advance;
        const ly = line * lineHeight;
        glyphs.push({
          x: ox + ax[0] * lx + ay[0] * ly,
          y: oy + ax[1] * lx + ay[1] * ly,
          z: z + ax[2] * lx + ay[2] * ly,
          ax,
          ay,
          size,
          value: tone * (0.45 + 0.55 * random()),
          glyph: Math.floor(random() * 64),
          churn: random(),
        });
      }
    }
  }
  return glyphs;
}

export function prepareDiveGrains(grains) {
  const random = seeded(4242);
  return grains.map((grain) => ({
    ...grain,
    spread: random() ** 1.6,
    drift: [random() - 0.5, random() - 0.5],
    glyph: Math.floor(random() * 64),
    glow: 0.3 + 0.6 * random(),
  }));
}

/** The app's words and surfaces, each with where it waits in the ciphertext and when it decrypts. */
export function prepareAppParticles(format, pieces) {
  const random = seeded(77);
  const { width, height } = format;
  const diagonal = Math.hypot(width / 2, height / 2);
  return pieces.map((piece) => {
    const cx = piece.x + piece.width / 2 - width / 2;
    const cy = piece.y + piece.height / 2 - height / 2;
    const reach = Math.hypot(cx, cy) / diagonal;
    const flip = T.decrypt[0] + (T.decrypt[1] - T.decrypt[0] - 0.12) * Math.min(1, reach ** 0.85 + 0.08 * random());
    const lift = 260 + 2000 * random() ** 1.5;
    const out = 0.3 + 0.9 * random();
    return {
      ...piece,
      home: [cx, cy, APP_DEPTH],
      start: [cx * (1 + out) + (random() - 0.5) * 160, cy * (1 + out) + (random() - 0.5) * 120, APP_DEPTH + lift],
      flip,
      leave: flip - 0.35 - 0.2 * random(),
      seed: Math.floor(random() * 1000),
    };
  });
}

export function writeDive(format, t, scene, out) {
  const tau = diveTime(t);
  const camera = grainCamera(format, t);
  const half = format.grain / 2;
  const focal = format.focal;
  let index = 0;
  const opening = smooth(span(tau, 5.75, 6.95));
  const widening = smooth(span(tau, 5.95, 6.95));
  for (const grain of scene.grains) {
    const z = grain.z - grain.spread * 1150 * opening;
    const x = grain.x + grain.drift[0] * 240 * widening * grain.spread;
    const y = grain.y + grain.drift[1] * 240 * widening * grain.spread;
    const depth = toView(camera, [x, y, z])[2];
    if (depth < 12) continue;
    const size = (format.grain * focal) / depth;
    const glyphMix = smooth(span(size, 10, 26));
    const near = smooth(span(depth, 14, 70));
    const value = mix(grain.value, Math.max(grain.value, grain.glow), glyphMix) * near;
    if (value < 0.002) continue;
    index = grainAt(out, index, camera, x, y, z, half, value, grain.glyph, glyphMix);
  }
  const emerging = smooth(span(tau, 5.75, 6.45));
  const churnSlot = Math.floor(tau * 9);
  for (const glyph of scene.volume) {
    const depth = toView(camera, [glyph.x, glyph.y, glyph.z])[2];
    if (depth < 8 || depth > 3200) continue;
    const fog = smooth(span(depth, 3100, 1500)) * smooth(span(depth, 10, 80)) * emerging;
    if (fog < 0.003) continue;
    const s = glyph.size / 2;
    const w = s * 0.7;
    const code = glyph.churn < 0.08 ? (glyph.glyph + churnSlot) % 64 : glyph.glyph;
    index = put(
      out,
      index,
      glyph.x,
      glyph.y,
      glyph.z,
      glyph.ax[0] * w,
      glyph.ax[1] * w,
      glyph.ax[2] * w,
      glyph.ay[0] * s,
      glyph.ay[1] * s,
      glyph.ay[2] * s,
      glyph.value * fog,
      MODE.glyph,
      code,
      0,
      1,
      null,
      0,
    );
  }
  for (const piece of scene.app) {
    const e = easeOutQuint(span(tau, piece.leave, T.drop));
    const x = mix(piece.start[0], piece.home[0], e);
    const y = mix(piece.start[1], piece.home[1], e);
    const z = mix(piece.start[2], piece.home[2], e);
    const depth = toView(camera, [x, y, z])[2];
    if (depth < 10 || depth > 3200) continue;
    const fog = smooth(span(depth, 3100, 1700));
    const flip = span(tau, piece.flip, piece.flip + 0.2);
    const mode = piece.kind === 'word' ? MODE.word : MODE.tile;
    index = put(
      out,
      index,
      x,
      y,
      z,
      piece.width / 2,
      0,
      0,
      0,
      piece.height / 2,
      0,
      fog,
      mode,
      piece.seed,
      flip,
      piece.mean ?? 0,
      piece.rect,
      piece.chars ?? 0,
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
export const PAGE_LINES = [
  ...wrap(reply, 58),
  'If I use 500 g flour and want 75% hydration, how much water?',
  'Explain the Fourier transform like I know a little calculus.',
  'Make me a training plan for a 10K in eight weeks.',
  'Translate the lease into plain English, clause by clause.',
  'Summarise the bread-baking notes into one page.',
  'Prove there are infinitely many primes.',
  'Lisbon in four days, without hiring a car.',
  'Which laptop for photo editing under two thousand pounds?',
];

function wrap(text, width) {
  const lines = [];
  for (const paragraph of text.split(/\n+/)) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (line && line.length + word.length + 1 > width) {
        lines.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * The last stretch of ciphertext before the app: pages of the owner's chats that decrypt in a wave from the
 * middle of the frame and are thrown past the lens, so the camera arrives through readable text.
 */
export function buildPages(format, rows) {
  const random = seeded(1213);
  const lines = [];
  const sheets = 16;
  for (let k = 0; k < sheets; k++) {
    // Each sheet hangs a little ahead of where the camera is when the wave reaches it.
    const flipAt = T.decrypt[0] - 0.15 + 0.85 * ((k + random()) / sheets);
    const ahead = 500 + 1100 * random();
    const z = diveCamera(format, flipAt).pos[2] - ahead;
    const angle = random() * TAU;
    // Measured against the frame's half-width at the sheet's distance, so every sheet is seen.
    const reach = ((0.12 + 0.5 * random() ** 0.7) * ((format.width / 2) * ahead)) / format.focal;
    const height = 22 + random() * 14;
    const count = 4 + Math.floor(random() * 6);
    const first = Math.floor(random() * rows.length);
    const ox = Math.cos(angle) * reach;
    const oy = Math.sin(angle) * reach * 0.6;
    for (let i = 0; i < count; i++) {
      const row = rows[(first + i) % rows.length];
      const width = row.aspect * height;
      const x = ox + width * (0.5 - 0.5 * Math.max(0, -Math.cos(angle)));
      const y = oy + (i - count / 2) * height * 1.15;
      const flip = flipAt + 0.02 * i + 0.06 * random();
      lines.push({
        x,
        y,
        z,
        width,
        height,
        rect: row.rect,
        chars: row.chars,
        flip,
        // Gone before the app settles, whatever the wave's order.
        leave: Math.min(flip + 0.2 + 0.3 * random(), 9.3),
        throw: [
          Math.cos(angle) * (900 + 900 * random()),
          Math.sin(angle) * (700 + 700 * random()),
          1400 + 1600 * random(),
        ],
        seed: Math.floor(random() * 1000),
      });
    }
  }
  return lines;
}

export function writePages(format, t, pages, out) {
  const tau = diveTime(t);
  const camera = grainCamera(format, t);
  const arriving = smooth(span(tau, 7.4, 8.2));
  let index = 0;
  for (const line of pages) {
    const go = easeIn(span(tau, line.leave, line.leave + 0.45));
    const x = line.x + line.throw[0] * go;
    const y = line.y + line.throw[1] * go;
    const z = line.z + line.throw[2] * go;
    const depth = toView(camera, [x, y, z])[2];
    if (depth < 20 || depth > 3200) continue;
    const fog = smooth(span(depth, 3100, 1600)) * smooth(span(depth, 20, 160)) * arriving;
    if (fog < 0.003) continue;
    const flip = span(tau, line.flip, line.flip + 0.22);
    index = put(
      out,
      index,
      x,
      y,
      z,
      line.width / 2,
      0,
      0,
      0,
      line.height / 2,
      0,
      fog,
      MODE.word,
      line.seed,
      flip,
      0,
      line.rect,
      line.chars,
    );
  }
  return index;
}
