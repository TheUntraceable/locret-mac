import dinner from '../replies/dinner.json';
import { easeInOut, easeOutQuint, makeCamera, mix, project, smooth, span, toView } from './camera.js';
import { APP_DEPTH, flightCamera, prediveCamera, terrainOf, tunnelFrame } from './flight.js';
import { keyFrame, keyPose, shadeGrain } from './keycloud.js';
import { hash2, seeded } from './random.js';
import { T } from './shots.js';

// Every particle's place is a function of film time alone, so any frame renders without the ones before it.

export const STRIDE = 18;
export const MODE = { grain: 0, glyph: 1, word: 2, tile: 3 };

/** The dive's time for a film time: forwards from the key, or backwards from the app when it locks. */
export function diveTime(t) {
  if (t < T.drop) return t;
  const v = span(t, T.implode[0], T.implode[1]);
  return T.drop - (T.drop - T.dive[0]) * v * (1.6 - 0.6 * v);
}

export function grainCamera(format, t) {
  if (t < T.dive[0]) return prediveCamera(format, t);
  if (t < T.implode[1]) return flightCamera(format, diveTime(t));
  // Locked: the key settles where the end card wants it, smaller and higher, as on the lock screen.
  const start = flightCamera(format, T.dive[0]);
  const settle = easeInOut(span(t, T.locked + 0.05, T.end + 0.45));
  const { end, key, focal } = format;
  const distance = mix(start.pos[2], (focal * key.unit) / end.keyUnit, settle);
  const lift = (end.key[1] - key.center[1]) * (distance / focal);
  return makeCamera({ x: 0, y: -lift * settle, z: distance, focal });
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

/** Writes one instance; returns the next index. */
function put(out, index, x, y, z, ux, uy, uz, vx, vy, vz, value, mode, glyph, flip, glyphMix, rect) {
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
  );
}

const smoothstep = (a, b, x) => smooth(span(x, a, b));

// The print's light, shared with the terrain shader in grain.js, which draws it: the same sums here give
// a grain the brightness it had on the ground as it lifts off.

/** Low from ahead and to the left of the drone's way in, so each ridge has a lit flank and a dark one. */
export const PRINT_LIGHT = (() => {
  const v = [-0.62, -0.34, -0.7];
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
})();

/** When the lifted cell at (i, j) leaves the ground: those under the drone (at `eye`) first, then on ahead. */
function departure(eye, x, z, i, j) {
  const far = Math.hypot(x - eye[0], z - eye[2]);
  return T.regroup[0] + 0.55 * smooth(Math.min(far / 520, 1)) + 0.2 * hash2(i, j);
}

function sampleTerrain(print, map, channel, u, v) {
  const { columns, rows, spacing } = print;
  const fx = Math.min(Math.max(u / spacing + columns / 2 - 0.5, 0), columns - 1.001);
  const fy = Math.min(Math.max(v / spacing + rows / 2 - 0.5, 0), rows - 1.001);
  const i = Math.floor(fx);
  const j = Math.floor(fy);
  const a = fx - i;
  const b = fy - j;
  const at = (di, dj) => map[((j + dj) * columns + i + di) * 4 + channel];
  return (at(0, 0) * (1 - a) + at(1, 0) * a) * (1 - b) + (at(0, 1) * (1 - a) + at(1, 1) * a) * b;
}

/** A point of the print's brightness at t, before its distance from the camera dims it. */
function terrainTone(format, print, u, v, t) {
  const { relief, core } = format.print;
  const { c, s } = terrainOf(format);
  const { surface, lit } = print;
  const field = (du, dv) => sampleTerrain(print, surface, 0, u + du, v + dv);
  const f = field(0, 0);
  const level = sampleTerrain(print, surface, 1, u, v);
  const ink = smoothstep(level - 0.2, level + 0.2, f) * sampleTerrain(print, surface, 2, u, v);
  const glow = sampleTerrain(print, surface, 3, u, v);
  const hu = (relief * 0.5 * (field(0.6, 0) - field(-0.6, 0))) / 1.2;
  const hv = (relief * 0.5 * (field(0, 0.6) - field(0, -0.6))) / 1.2;
  const n = [-(c * hu - s * hv), -1, -(s * hu + c * hv)];
  const length = Math.hypot(...n);
  const lambert = Math.max(0, (n[0] * PRINT_LIGHT[0] + n[1] * PRINT_LIGHT[1] + n[2] * PRINT_LIGHT[2]) / length);
  const crest = smoothstep(0.2, 0.95, f);
  let tone = ink * (0.06 + 1.3 * lambert + 0.45 * crest);
  const reached = sampleTerrain(print, lit, 0, u, v);
  tone *= 1 + 0.25 * smoothstep(reached, reached + 0.35, t);
  tone += currentAt(t - reached) * ink * (0.4 + crest);
  if (t > T.accepted) {
    const d = Math.hypot(u - core[0], v - core[1]);
    const ring =
      Math.exp(-(((d - (t - T.accepted) * RING_SPEED) / 16) ** 2)) * (1 - smoothstep(T.accepted, T.accepted + 0.8, t));
    tone += (0.9 * ink * crest + 0.2 * glow) * ring;
  }
  return tone;
}

/** The scan's light at a point of ridge, `since` seconds after it got there: a bright head, a short tail. */
const currentAt = (since) => 2.2 * Math.exp(-((since / 0.05) ** 2)) + (since > 0 ? 0.35 * Math.exp(-since / 0.25) : 0);

/** World px a second the accepted ring rolls out from the core. */
export const RING_SPEED = 900;

/** How the terrain dims with distance: dark underfoot, so the caption has clear ground, and black far off. */
const terrainDistance = (d) => smoothstep(560, 260, d) * mix(0.2, 1, smoothstep(35, 110, d));

/** A grain of the key's surface, lying on it, with its light; or nothing when it faces away. */
function keyGrain(out, index, format, camera, frame, grain, id, seed, half) {
  const p = frame.point(grain.q);
  const n = frame.direction(grain.n);
  const length = Math.hypot(n[0], n[1], n[2]);
  const value = shadeGrain([n[0] / length, n[1] / length, n[2] / length], p, camera.pos, id, seed);
  if (value === 0) return index;
  const depth = toView(camera, p)[2];
  if (depth < 6) return index;
  // Near the lens a grain is big enough to be seen for what it is: a character of the ciphertext. Only lit
  // ones are lifted to show it, so the dither, and with it the light, holds however close.
  const size = (format.grain * camera.focal) / depth;
  const glyphMix = smooth(span(size, 12, 30));
  const lifted = value > 0.2 ? Math.max(value, 0.6) : value;
  // Right at the lens a grain is a blur bigger than the frame's detail; it goes before it can glare.
  const shown = mix(value, lifted, glyphMix) * smooth(span(depth, 16, 90));
  const k = half / format.key.unit;
  const u = frame.direction(grain.u);
  const v = frame.direction(grain.v);
  return put(
    out,
    index,
    p[0],
    p[1],
    p[2],
    u[0] * k,
    u[1] * k,
    u[2] * k,
    v[0] * k,
    v[1] * k,
    v[2] * k,
    shown,
    MODE.grain,
    id % 64,
    0,
    glyphMix,
    null,
  );
}

/** The key's grains at t, those already in place; `arrival` holds when each lands, if it is still forming. */
export function writeKey(format, t, camera, pose, cloud, out, index, arrival) {
  const frame = keyFrame(format, pose);
  const seed = grainSeed(t);
  let next = index;
  for (let id = 0; id < cloud.grains.length; id++) {
    if (arrival && t < arrival[id]) continue;
    next = keyGrain(out, next, format, camera, frame, cloud.grains[id], id, seed, cloud.half);
  }
  return next;
}

/** Position along a Hilbert curve on a 1024 grid: points near each other on screen stay near in the order. */
function hilbert(x, y) {
  let d = 0;
  let [px, py] = [x, y];
  for (let s = 512; s > 0; s >>= 1) {
    const rx = (px & s) > 0 ? 1 : 0;
    const ry = (py & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        px = s - 1 - px;
        py = s - 1 - py;
      }
      [px, py] = [py, px];
    }
  }
  return d;
}

/**
 * Pairs print grains with the key grains that face the camera once it has formed, both taken in Hilbert
 * order across the frame so each grain's way is short. A sweep across the print sets off when each goes.
 */
export function pairGather(format, print, cloud) {
  const random = seeded(311);
  const formed = T.regroup[1] - 0.2;
  const camera = grainCamera(format, formed);
  const frame = keyFrame(format, keyPose(formed));
  const order = (x, y) =>
    hilbert(
      Math.max(0, Math.min(1023, Math.floor((x / format.width) * 1024))),
      Math.max(0, Math.min(1023, Math.floor((y / format.height) * 1024))),
    );
  const targets = [];
  cloud.grains.forEach((grain, id) => {
    const p = frame.point(grain.q);
    const n = frame.direction(grain.n);
    const facing = n[0] * (camera.pos[0] - p[0]) + n[1] * (camera.pos[1] - p[1]) + n[2] * (camera.pos[2] - p[2]);
    if (facing <= 0) return;
    const [sx, sy] = project(camera, p, format.width, format.height);
    targets.push({ id, order: order(sx, sy) });
  });
  targets.sort((a, b) => a.order - b.order);
  // The ground's grains in lifted cells, those lit enough to carry anything, near enough not to be lost in
  // the dark and in front of the drone as it lifts off.
  const place = terrainOf(format);
  const lift = format.print.lift;
  const liftOff = grainCamera(format, T.regroup[0]);
  const cameras = new Map();
  const cameraAt = (t) => {
    const key = Math.round(t * 120);
    if (!cameras.has(key)) cameras.set(key, grainCamera(format, key / 120));
    return cameras.get(key);
  };
  const [cu, cv] = place.toPrint(liftOff.pos[0], liftOff.pos[2]);
  const sources = [];
  for (let j = Math.floor((cv - 560) / lift); j <= (cv + 560) / lift; j++) {
    for (let i = Math.floor((cu - 560) / lift); i <= (cu + 560) / lift; i++) {
      const [u, v] = [(i + 0.5) * lift, (j + 0.5) * lift];
      if (Math.hypot(u - cu, v - cv) > 560) continue;
      const [x, , z] = place.toWorld(u, v);
      const leaves = departure(liftOff.pos, x, z, i, j);
      const eye = cameraAt(leaves);
      const f = sampleTerrain(print, print.surface, 0, u, v);
      const point = place.toWorld(u, v, format.print.relief * (0.5 + 0.5 * f));
      const view = toView(eye, point);
      if (view[2] < 8) continue;
      const tone = terrainTone(format, print, u, v, leaves) * terrainDistance(Math.hypot(...view));
      if (tone < 0.05) continue;
      const [sx, sy] = project(liftOff, point, format.width, format.height);
      sources.push({ point, tone, leaves, order: order(sx, sy) });
    }
  }
  sources.sort((a, b) => a.order - b.order);
  const arrival = new Float32Array(cloud.grains.length).fill(T.regroup[0] + 1.1);
  const count = Math.max(sources.length, targets.length);
  const pairs = [];
  let lastFrom = -1;
  let lastTo = -1;
  for (let i = 0; i < count; i++) {
    const fromIndex = Math.floor((i * sources.length) / count);
    const toIndex = Math.floor((i * targets.length) / count);
    const from = sources[fromIndex];
    const to = targets[toIndex].id;
    const start = from.leaves;
    const end = start + 0.45 + 0.15 * random();
    // Where one side has more grains, the extra pairs share one; only the first shows it.
    const leads = toIndex !== lastTo;
    if (leads) arrival[to] = end;
    pairs.push({
      from,
      to,
      start,
      end,
      fromValue: fromIndex === lastFrom ? 0 : 1,
      leads,
      rise: 50 + 110 * random(),
      swerve: [(random() - 0.5) * 140, (random() - 0.5) * 140, (random() - 0.5) * 140],
      seed: i,
    });
    lastFrom = fromIndex;
    lastTo = toIndex;
  }
  return { pairs, arrival };
}

/**
 * The ground's grains as the drone lifts off: each comes up off its ridge and streams ahead to its place in
 * the key, growing from the ground's grain to the key's. Until it leaves, the terrain shader draws it.
 */
export function writeGather(format, t, gather, cloud, out) {
  const camera = grainCamera(format, t);
  const frame = keyFrame(format, keyPose(t));
  const frameNumber = Math.floor(t * 60);
  let index = 0;
  for (const pair of gather.pairs) {
    const u = span(t, pair.start, pair.end);
    if (u <= 0 || u >= 1) continue;
    const e = easeInOut(u);
    const { point, tone } = pair.from;
    const to = frame.point(cloud.grains[pair.to].q);
    // Up off the ridge first, then on to the key: a curve through a point above where it lay.
    const bend = point.map((p, i) => p + pair.swerve[i] - (i === 1 ? pair.rise : 0));
    const [a, b, c] = [(1 - e) ** 2, 2 * (1 - e) * e, e * e];
    const p = point.map((x, i) => a * x + b * bend[i] + c * to[i]);
    // In flight the grain churns like static, every frame.
    const churn = hash2(pair.seed, frameNumber) < 0.55 ? 1 : 0.15;
    const value =
      mix(tone * pair.fromValue, pair.leads ? 0.8 : 0, e) * mix(1, churn, smooth(span(u, 0, 0.2))) +
      0.25 * Math.sin(Math.PI * e) * churn;
    const depth = Math.max(toView(camera, p)[2], 1);
    // Two CSS px as it leaves the ground, the key's grain as it lands, and never a blot near the lens.
    const size = Math.min(
      mix((format.print.grain * depth) / camera.focal, format.grain, smooth(span(u, 0.1, 0.9))),
      (4.5 * depth) / camera.focal,
    );
    index = grainAt(out, index, camera, p[0], p[1], p[2], size / 2, value);
  }
  return writeKey(format, t, camera, keyPose(t), cloud, out, index, gather.arrival);
}

/**
 * The app's words and surfaces, each waiting on the open end of the tunnel in the direction it lies from
 * the app's centre, so that peeling off the wall carries it straight home.
 */
export function prepareAppParticles(format, pieces, tunnel) {
  const random = seeded(77);
  const { width, height } = format;
  const { tube } = tunnel;
  // On the wall just ahead of the camera as they leave, so the light streams on into the window.
  const eye = flightCamera(format, 9.3).pos[2];
  return pieces.map((piece) => {
    const cx = piece.x + piece.width / 2 - width / 2;
    const cy = piece.y + piece.height / 2 - height / 2;
    const off = Math.hypot(cx, cy) || 1;
    const z = eye - 250 - 950 * random();
    const u = Math.min((z - tube.mouth[2]) / (tube.end - tube.mouth[2]), 0.995);
    const frame = tunnelFrame(tube, u);
    const radius = tunnel.radiusAt(u) * (0.92 + 0.12 * random());
    const [c, s] = [cx / off, -cy / off];
    const outward = frame.across.map((a, i) => c * a + s * frame.round[i]);
    let along = frame.across.map((a, i) => -s * a + c * frame.round[i]);
    if (along[0] < 0) along = along.map((a) => -a);
    const inward = outward.map((a) => -a);
    const up = [
      inward[1] * along[2] - inward[2] * along[1],
      inward[2] * along[0] - inward[0] * along[2],
      inward[0] * along[1] - inward[1] * along[0],
    ];
    return {
      ...piece,
      home: [cx, cy, APP_DEPTH],
      start: frame.point.map((p, i) => p + outward[i] * radius),
      axes: [along, up],
      flip: Math.min(tunnel.flipAt(u), T.decrypt[1] - 0.2),
      leave: 9.3 + 0.25 * random(),
      seed: Math.floor(random() * 1000),
    };
  });
}

export function writeDive(format, t, scene, cloud, out) {
  const tau = diveTime(t);
  const camera = grainCamera(format, t);
  const pose = keyPose(t < T.drop ? tau : t);
  let index = writeKey(format, t, camera, pose, cloud, out, 0);
  const { tunnel } = scene;
  const emerging = smooth(span(tau, 6.0, 6.5));
  if (emerging > 0) {
    const churn = Math.floor(tau * 9);
    for (const ring of tunnel.rings) {
      const p = ring.point;
      const depth = toView(camera, p)[2];
      if (depth < 8 || depth > 2800) continue;
      const fading = 1 - span(tau, ring.flip, ring.flip + 0.3);
      const value = 2 * reach(depth) * emerging * fading * tunnel.visible(camera.pos, p);
      if (value < 0.003) continue;
      const { around, along } = ring;
      const size = 9;
      index = put(
        out,
        index,
        p[0],
        p[1],
        p[2],
        around[0] * size * 0.7,
        around[1] * size * 0.7,
        around[2] * size * 0.7,
        -along[0] * size,
        -along[1] * size,
        -along[2] * size,
        value,
        MODE.glyph,
        (ring.glyph + (ring.glyph % 7 === 0 ? churn : 0)) % 64,
        0,
        1,
        null,
      );
    }
  }
  for (const piece of scene.app) {
    const e = easeOutQuint(span(tau, piece.leave, T.drop));
    const p = piece.start.map((x, i) => mix(x, piece.home[i], e));
    const depth = toView(camera, p)[2];
    if (depth < 10) continue;
    const shown = mix(reach(depth), 1, e);
    const flip = span(tau, piece.flip, piece.flip + 0.2);
    const mode = piece.kind === 'word' ? MODE.word : MODE.tile;
    const [along, up] = piece.axes;
    const u = [mix(along[0], 1, e), mix(along[1], 0, e), mix(along[2], 0, e)];
    const v = [mix(up[0], 0, e), mix(up[1], 1, e), mix(up[2], 0, e)];
    const lu = piece.width / 2 / Math.hypot(...u);
    const lv = piece.height / 2 / Math.hypot(...v);
    index = put(
      out,
      index,
      p[0],
      p[1],
      p[2],
      u[0] * lu,
      u[1] * lu,
      u[2] * lu,
      v[0] * lv,
      v[1] * lv,
      v[2] * lv,
      shown,
      mode,
      piece.seed,
      flip,
      piece.mean ?? 0,
      piece.rect,
    );
  }
  return index;
}

/** The tunnel's lines of text, in the page atlas: ciphertext until the wave passes, then the chats. */
export function writeTunnel(format, t, tunnel, out) {
  const tau = diveTime(t);
  const emerging = smooth(span(tau, 6.0, 6.5));
  if (emerging === 0) return 0;
  const camera = grainCamera(format, t);
  let index = 0;
  for (const line of tunnel.lines) {
    const e = line.leave ? easeInOut(span(tau, line.leave, line.leave + 0.55)) : 0;
    const p = e > 0 ? line.point.map((x, i) => mix(x, line.target[i], e)) : line.point;
    const depth = toView(camera, p)[2];
    if (depth < 8 || depth > 2800) continue;
    // The rows that stay on the wall go dark as the rest leave it, so only those streaming ahead are seen.
    const staying = line.leave ? 1 : 1 - smooth(span(tau, 9.3, 9.5));
    const seen = (e > 0 ? 1 - smooth(span(e, 0.5, 1)) : tunnel.visible(camera.pos, p)) * staying;
    const flip = span(tau, line.flip, line.flip + 0.22);
    // Ciphertext is thin strokes in a cell; it needs more light than the decrypted line to read as bright.
    const value = line.bright * mix(3, 2.2, flip) * reach(depth) * emerging * seen;
    if (value < 0.003) continue;
    // Flying to the window, a row turns to lie flat in it, upright.
    const u = mixAxis(line.along, [1, 0, 0], e);
    const v = mixAxis(line.around, [0, 1, 0], e);
    const w = line.width / 2;
    const h = line.height / 2;
    index = put(
      out,
      index,
      p[0],
      p[1],
      p[2],
      u[0] * w,
      u[1] * w,
      u[2] * w,
      v[0] * h,
      v[1] * h,
      v[2] * h,
      value,
      MODE.word,
      line.seed,
      flip,
      0,
      line.rect,
    );
  }
  return index;
}

function mixAxis(from, to, e) {
  if (e === 0) return from;
  const axis = from.map((x, i) => mix(x, to[i], e));
  const length = Math.hypot(...axis);
  return axis.map((x) => x / length);
}

/** Light falling off down the tunnel: the near wall close to full, the far end gone before it is a blur. */
function reach(depth) {
  return smooth(span(depth, 8, 40)) * smooth(span(depth, 2800, 1700)) * (1 / (1 + (depth / 1100) ** 1.6));
}

// What the vault's ciphertext holds: the owner's chats. The dinner reply is the recorded one the film shows
// later; the questions are the sample chats in the sidebar.
const reply = dinner.events
  .map(([, content]) => content)
  .join('')
  .replaceAll('**', '');
// Cut into phrases of a few words, so the tunnel's walls can be packed with them.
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

// Phrases from the same chats set large on the wall overhead, each where the camera is at its time, as
// the decrypt wave reaches it: there long enough to be read.
export const SIGNS = [
  [8.72, 'Lisbon in four days'],
  [8.98, 'Quick weeknight pasta'],
  [9.22, 'the Fourier transform'],
];

function phrases(text) {
  const out = [];
  for (const paragraph of text.split(/\n+/)) {
    const words = paragraph.split(' ').filter(Boolean);
    for (let i = 0; i < words.length; ) {
      const count = 3 + ((i * 7 + words.length) % 3);
      out.push(words.slice(i, i + count).join(' '));
      i += count;
    }
  }
  return out;
}
