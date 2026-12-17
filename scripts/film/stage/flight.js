import { clamp01, easeInOut, lookCamera, mix, smooth, span } from './camera.js';
import { keyFrame, keyPose } from './keycloud.js';
import { seeded } from './random.js';
import { T } from './shots.js';

// The dive as one piloted take: off the key's face, under its shaft and teeth, up through the bow and on
// down a tunnel lined with ciphertext that comes out facing the app. Position follows a spline at a speed
// that changes on purpose; the view leads the path and banks with the turns.

/** Where the app's plane sits: the far end of the tunnel. */
export const APP_DEPTH = -6400;

const TAU = Math.PI * 2;
const add = (a, b) => a.map((x, i) => x + b[i]);
const sub = (a, b) => a.map((x, i) => x - b[i]);
const scale = (a, k) => a.map((x) => x * k);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => scale(a, 1 / Math.hypot(...a));
const lerp = (a, b, t) => a.map((x, i) => mix(x, b[i], t));

export function preDiveZoom(t) {
  const push = 1 + 0.016 * t;
  // The turn lands at T.turn and the camera takes the knock with it.
  const knock = t > T.turn ? 0.012 * Math.exp(-(t - T.turn) / 0.1) * Math.cos((t - T.turn) * 26) : 0;
  return push + knock;
}

const cache = new WeakMap();

/** The flight's path, timing and tunnel for a format; built once. */
export function flightOf(format) {
  if (!cache.has(format)) cache.set(format, buildFlight(format));
  return cache.get(format);
}

function buildFlight(format) {
  const key = keyFrame(format, keyPose(T.dive[0]));
  const bow = key.point([-1.1, 0, 0]);
  const tip = key.point([1.51, 0, 0]);
  const face = unit(key.direction([0, 0, 1]));
  const teeth = unit(key.direction([0, -1, 0]));
  const along = unit(sub(bow, tip));
  const at = (point, back, under, side = 0) =>
    add(add(add(point, scale(along, -back)), scale(face, under)), scale(teeth, side));
  const start = [0, 0, format.focal / preDiveZoom(T.dive[0])];
  const shaft = lerp(tip, bow, 0.5);
  const hand = [
    start,
    lerp(start, at(tip, 160, 520), 0.5),
    at(tip, 300, 330, 40),
    at(tip, 60, 240, 70),
    at(shaft, 0, 230, 60),
    at(bow, 250, 220, 20),
    at(bow, 110, 170),
    at(bow, 30, 70),
    at(bow, 0, -40),
  ];
  const mouth = at(bow, 0, -110);
  const tube = tunnelLine(mouth, format);
  const points = [...hand, ...tube.samples.map(({ point }) => point), [0, 0, APP_DEPTH + format.focal]];
  const path = spline(points);
  const landmark = (index) => path.knots[index];
  const tubeStart = hand.length;
  const tubeAt = (fraction) => landmark(tubeStart + Math.round(fraction * (tube.samples.length - 1)));
  const timing = monotone([
    [T.dive[0], 0],
    [6.08, landmark(3)],
    [6.62, landmark(6)],
    [7.1, landmark(tubeStart)],
    [8.3, tubeAt(0.55)],
    [9.3, tubeAt(0.8)],
    [T.drop, path.length],
  ]);
  const ups = [
    [T.dive[0], [0, -1, 0]],
    [5.92, [0, -1, 0]],
    [6.2, scale(face, -1)],
    [6.6, scale(face, -1)],
    [7.08, scale(along, -1)],
    [8.6, unit(add(scale(along, -1), [0, -1, 0]))],
    [9.75, [0, -1, 0]],
  ];
  return { path, timing, ups, face, key, tube, centre: key.point([0, 0, 0]) };
}

/**
 * The tunnel's centre line, from just behind the bow's hole to the app: two bends out and back, ending
 * straight on and centred, since the app must fill the frame from straight on.
 */
function tunnelLine(mouth, format) {
  const end = APP_DEPTH + format.focal + 260;
  const count = 48;
  const samples = [];
  for (let i = 0; i <= count; i++) {
    const u = i / count;
    const settle = smooth(u);
    samples.push({
      u,
      point: [
        mix(mouth[0], 0, settle) + 760 * Math.sin(Math.PI * u) ** 2,
        mix(mouth[1], 0, settle) + 520 * Math.sin(TAU * u) * Math.sin(Math.PI * u),
        mix(mouth[2], end, u),
      ],
    });
  }
  return { samples, mouth, end };
}

/** A centripetal Catmull-Rom spline through the points, tabulated by arc length. */
function spline(points) {
  const extended = [
    add(points[0], sub(points[0], points[1])),
    ...points,
    add(points.at(-1), sub(points.at(-1), points.at(-2))),
  ];
  const table = [];
  const knots = [];
  let length = 0;
  let previous = points[0];
  for (let i = 1; i < extended.length - 2; i++) {
    const [p0, p1, p2, p3] = extended.slice(i - 1, i + 3);
    knots.push(length);
    const steps = 48;
    for (let k = i === 1 ? 0 : 1; k <= steps; k++) {
      const point = catmullRom(p0, p1, p2, p3, k / steps);
      length += Math.hypot(...sub(point, previous));
      previous = point;
      table.push({ s: length, point });
    }
  }
  knots.push(length);
  return { table, knots, length };
}

function catmullRom(p0, p1, p2, p3, u) {
  const t0 = 0;
  const t1 = t0 + Math.hypot(...sub(p1, p0)) ** 0.5;
  const t2 = t1 + Math.hypot(...sub(p2, p1)) ** 0.5;
  const t3 = t2 + Math.hypot(...sub(p3, p2)) ** 0.5;
  const t = mix(t1, t2, u);
  const blend = (a, b, ta, tb) => lerp(a, b, (t - ta) / (tb - ta || 1));
  const a1 = blend(p0, p1, t0, t1);
  const a2 = blend(p1, p2, t1, t2);
  const a3 = blend(p2, p3, t2, t3);
  const b1 = blend(a1, a2, t0, t2);
  const b2 = blend(a2, a3, t1, t3);
  return blend(b1, b2, t1, t2);
}

function pointAt(path, s) {
  const { table } = path;
  if (s >= path.length) return table.at(-1).point;
  let lo = 0;
  let hi = table.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (table[mid].s < s) lo = mid;
    else hi = mid;
  }
  const a = table[lo];
  const b = table[hi];
  return lerp(a.point, b.point, clamp01((s - a.s) / (b.s - a.s || 1)));
}

/** Arc length against time through the keys, monotone, starting and ending at rest (Fritsch-Carlson). */
function monotone(keys) {
  const n = keys.length;
  const slopes = keys.slice(0, -1).map(([t0, s0], i) => (keys[i + 1][1] - s0) / (keys[i + 1][0] - t0));
  const tangents = keys.map((_, i) => {
    if (i === 0 || i === n - 1) return 0;
    const [a, b] = [slopes[i - 1], slopes[i]];
    if (a * b <= 0) return 0;
    const before = keys[i][0] - keys[i - 1][0];
    const after = keys[i + 1][0] - keys[i][0];
    const w1 = 2 * after + before;
    const w2 = after + 2 * before;
    return (w1 + w2) / (w1 / a + w2 / b);
  });
  return (t) => {
    if (t <= keys[0][0]) return keys[0][1];
    if (t >= keys[n - 1][0]) return keys[n - 1][1];
    const i = keys.findIndex(([time], index) => index > 0 && time >= t) - 1;
    const [t0, s0] = keys[i];
    const [t1, s1] = keys[i + 1];
    const h = t1 - t0;
    const u = (t - t0) / h;
    const h00 = 2 * u ** 3 - 3 * u ** 2 + 1;
    const h10 = u ** 3 - 2 * u ** 2 + u;
    const h01 = -2 * u ** 3 + 3 * u ** 2;
    const h11 = u ** 3 - u ** 2;
    return h00 * s0 + h10 * h * tangents[i] + h01 * s1 + h11 * h * tangents[i + 1];
  };
}

function upAt(ups, t) {
  const index = ups.findIndex(([time]) => time > t);
  if (index === -1) return ups.at(-1)[1];
  if (index === 0) return ups[0][1];
  const [t0, a] = ups[index - 1];
  const [t1, b] = ups[index];
  return unit(lerp(a, b, easeInOut(span(t, t0, t1))));
}

function positionAt(flight, tau) {
  return pointAt(flight.path, flight.timing(tau));
}

function focalAt(format, tau) {
  const wide = mix(1, 0.62, smooth(span(tau, 5.6, 6.4))) * mix(1, 0.86, smooth(span(tau, 6.6, 7.3)));
  return format.focal * mix(wide, 1, easeInOut(span(tau, 8.9, 9.95)));
}

/** The grain's camera at dive time tau. */
export function flightCamera(format, tau) {
  const flight = flightOf(format);
  const eye = positionAt(flight, tau);
  const s = flight.timing(tau);
  const lead = mix(260, 420, smooth(span(tau, 7.0, 7.6)));
  const ahead =
    s + lead > flight.path.length
      ? add(pointAt(flight.path, flight.path.length), [0, 0, -(s + lead - flight.path.length)])
      : pointAt(flight.path, s + lead);
  // On the key as the move starts, the path taking over the view as it commits; then looking up at its
  // underside while skimming it.
  let forward = unit(sub(lerp(flight.centre, ahead, smooth(span(tau, 5.6, 6.1))), eye));
  const lookUp = 0.55 * smooth(span(tau, 5.85, 6.15)) * (1 - smooth(span(tau, 6.5, 6.8)));
  forward = unit(add(forward, scale(flight.face, -lookUp)));
  if (tau < 5.56) forward = [0, 0, -1];
  // Banked into the turn by the sideways pull, plus a roll as it climbs through the bow.
  const h = 0.06;
  const pull = sub(add(positionAt(flight, tau + h), positionAt(flight, tau - h)), scale(eye, 2)).map(
    (x) => x / (h * h),
  );
  const up = upAt(flight.ups, tau);
  const right = unit(cross(up, forward));
  const climb = 0.55 * Math.sin(Math.PI * span(tau, 6.55, 7.35));
  const settle = 1 - smooth(span(tau, 9.45, 9.9));
  const velocity = unit(sub(positionAt(flight, tau + h), positionAt(flight, tau - h)));
  const sideways = dot(sub(pull, scale(velocity, dot(pull, velocity))), right);
  const bank = (0.45 * Math.tanh(sideways / 12000) + climb) * settle;
  return lookCamera({ eye, forward, up, roll: bank, focal: focalAt(format, tau) });
}

/** Where the print lies: flat below the key, turned so the drone's way over it ends heading for the key. */
export function terrainOf(format) {
  if (!cache.has(format.print)) {
    const { print, focal } = format;
    const [, from, to] = print.flight.path;
    const turn = -Math.PI / 2 - Math.atan2(to[1] - from[1], to[0] - from[0]);
    const [c, s] = [Math.cos(turn), Math.sin(turn)];
    const z = focal / preDiveZoom(LANDED) + print.approach;
    const place = { c, s, x: -(c * to[0] - s * to[1]), z: z - (s * to[0] + c * to[1]), ground: print.ground };
    place.toWorld = (u, v, h = 0) => [place.x + c * u - s * v, place.ground - h, place.z + s * u + c * v];
    place.toPrint = (x, z) => [c * (x - place.x) + s * (z - place.z), -s * (x - place.x) + c * (z - place.z)];
    cache.set(format.print, place);
  }
  return cache.get(format.print);
}

/** When the drone is square on to the key, as the key's own shots have it until the dive. */
const LANDED = 4.5;

function keyCamera(format, t) {
  return lookCamera({
    eye: [0, 0, format.focal / preDiveZoom(t)],
    forward: [0, 0, -1],
    up: [0, -1, 0],
    focal: format.focal,
  });
}

/** The drone's glide over the ridges: a Catmull-Rom curve through the path's points, in print units. */
function glideAt(path, t) {
  const [a, b, c] = path;
  const before = a.map((x, i) => 2 * x - b[i]);
  const after = c.map((x, i) => 2 * x - b[i]);
  const points = [before, a, b, c, after];
  const at = Math.min(Math.max(t / GLIDE, 0), 1) * 2;
  const k = Math.min(Math.floor(at), 1);
  const f = at - k;
  const [p0, p1, p2, p3] = points.slice(k, k + 4);
  return p1.map(
    (_, i) =>
      0.5 *
      (2 * p1[i] +
        (p2[i] - p0[i]) * f +
        (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * f * f +
        (3 * p1[i] - p0[i] - 3 * p2[i] + p3[i]) * f * f * f),
  );
}

const GLIDE = 2.5;

function droneEye(format, t) {
  const { flight } = format.print;
  const place = terrainOf(format);
  if (t <= GLIDE) return place.toWorld(...glideAt(flight.path, t), flight.height);
  // Lifting off: from the glide's end, at its speed, to the key's shot at its own.
  const h = 0.01;
  const start = place.toWorld(...glideAt(flight.path, GLIDE), flight.height);
  const before = place.toWorld(...glideAt(flight.path, GLIDE - h), flight.height);
  const span0 = LANDED - GLIDE;
  const v0 = scale(sub(start, before), span0 / h);
  const end = keyCamera(format, LANDED).pos;
  const v1 = scale(sub(end, keyCamera(format, LANDED - h).pos), span0 / h);
  const f = (t - GLIDE) / span0;
  const [a, b, c, d] = [
    2 * f ** 3 - 3 * f ** 2 + 1,
    f ** 3 - 2 * f ** 2 + f,
    -2 * f ** 3 + 3 * f ** 2,
    f ** 3 - f ** 2,
  ];
  return start.map((x, i) => a * x + b * v0[i] + c * end[i] + d * v1[i]);
}

/**
 * The opening as one drone take: low over the print's ridges, looking down across them at a grazing angle
 * and banking with its curve, then lifting off and levelling out to face the key as its grains gather.
 */
function droneCamera(format, t) {
  const { flight } = format.print;
  const eye = droneEye(format, t);
  // The way it is heading over the ground, read off the glide (it keeps its last heading as it lifts off).
  const yaw = (k) => {
    const g = Math.min(Math.max(k, 0.03), GLIDE - 0.03);
    const [p, q] = [droneEye(format, g - 0.02), droneEye(format, g + 0.02)];
    return Math.atan2(q[0] - p[0], -(q[2] - p[2]));
  };
  const heading = yaw(t);
  const down = [
    Math.sin(heading) * Math.cos(flight.pitch),
    Math.sin(flight.pitch),
    -Math.cos(heading) * Math.cos(flight.pitch),
  ];
  const level = easeInOut(span(t, flight.lift[0], flight.lift[1]));
  const forward = unit(lerp(down, [0, 0, -1], level));
  // Banked into the curve by how fast it is turning.
  const turning = (yaw(t + 0.05) - yaw(t - 0.05)) / 0.1;
  const roll = -flight.bank * turning * (1 - level);
  return lookCamera({ eye, forward, up: [0, -1, 0], roll, focal: format.focal });
}

export function prediveCamera(format, t) {
  return t < LANDED ? droneCamera(format, t) : keyCamera(format, t);
}

/** The tunnel's frame at arc position s along its centre line: point, along, and two axes round it. */
export function tunnelFrame(tube, u) {
  const { samples } = tube;
  const f = clamp01(u) * (samples.length - 1);
  const i = Math.min(Math.floor(f), samples.length - 2);
  const point = lerp(samples[i].point, samples[i + 1].point, f - i);
  const along = unit(sub(samples[i + 1].point, samples[i].point));
  const across = unit(sub([1, 0, 0], scale(along, along[0])));
  const round = cross(along, across);
  return { point, along, across, round };
}

/**
 * What lines the tunnel: lines of ciphertext running along it in rows all the way round, broken every so
 * often by a ring of characters round it. Each line decrypts when the wave from the far end reaches it.
 */
/** The tunnel's radius once open: wide enough that its wall's rows of text fill it round. */
const RADIUS = 190;
const LINE_HEIGHT = 23;
// Rings of single characters round the wall, this far apart, in gaps left in the rows.
const RING_EVERY = 480;
const RING_GAP = 18;

/**
 * The tunnel's wall: rows of ciphertext laid end to end along it, close enough round to make a surface;
 * rings of characters across them; and a few phrases set large where the decrypt wave meets the camera,
 * one word to a row of `signs` so each word can sit on the wall's curve.
 */
export function buildTunnel(format, rows, signs) {
  const { tube } = flightOf(format);
  const random = seeded(5150);
  const length = Math.abs(tube.end - tube.mouth[2]);
  const radiusAt = (u) => {
    const s = u * length;
    const open = mix(0.41 * format.key.unit + 6, RADIUS, smooth(span(s, 0, 420)));
    return open + 480 * smooth(span(s, length * 0.86, length)) ** 1.5;
  };
  const uAt = (z) => (z - tube.mouth[2]) / (tube.end - tube.mouth[2]);
  const flipAt = (u) => T.decrypt[0] + ((1 - u) * length) / 5600;
  const onWall = (u, angle, inset = 1) => {
    const frame = tunnelFrame(tube, u);
    const r = radiusAt(u) * inset;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const outward = add(scale(frame.across, c), scale(frame.round, s));
    return {
      point: add(frame.point, scale(outward, r)),
      outward,
      along: frame.along,
      around: add(scale(frame.across, -s), scale(frame.round, c)),
      r,
    };
  };
  // The end's rows peel off the wall ahead of the camera and stream into the app's window.
  const peel = uAt(flightCamera(format, 9.3).pos[2]) + 0.03;
  const lines = [];
  const rowsRound = Math.round((TAU * RADIUS) / (LINE_HEIGHT + 1.5));
  for (let k = 0; k < rowsRound; k++) {
    const angle = (k / rowsRound) * TAU;
    let s = 30 + random() * 160;
    while (s < length) {
      const row = rows[Math.floor(random() * rows.length)];
      const u0 = s / length;
      const height = LINE_HEIGHT * Math.min(radiusAt(u0) / RADIUS, 1);
      const width = row.aspect * height;
      const ring = Math.ceil(s / RING_EVERY) * RING_EVERY;
      if (s + width > ring - RING_GAP) {
        s = ring + RING_GAP;
        continue;
      }
      const u = (s + width / 2) / length;
      const wall = onWall(u, angle);
      const leaves = u > peel;
      lines.push({
        u,
        ...wall,
        width,
        height,
        rect: row.rect,
        flip: flipAt(u),
        seed: lines.length,
        // Some rows brighter than the rest, for rhythm.
        bright: random() < 0.15 ? 1.5 : 0.55 + 0.45 * random(),
        // Nearest first, so they go as one wave, all one way.
        leave: leaves ? 9.22 + 0.18 * span(u, peel, 1) : 0,
        target: leaves
          ? [
              wall.outward[0] * 880 * (0.25 + 0.75 * random()),
              wall.outward[1] * 480 * (0.25 + 0.75 * random()),
              APP_DEPTH,
            ]
          : null,
      });
      s += width + height * (0.3 + 0.4 * random());
    }
  }
  const rings = [];
  for (let s = RING_EVERY; s < length; s += RING_EVERY) {
    const u = s / length;
    const count = Math.round((TAU * radiusAt(u)) / 15);
    for (let k = 0; k < count; k++) {
      rings.push({ u, ...onWall(u, (k / count) * TAU), glyph: Math.floor(random() * 64), flip: flipAt(u) });
    }
  }
  return {
    lines: [...lines, ...signLines(format, signs, { uAt, onWall, tube })],
    rings,
    radiusAt,
    length,
    flipAt,
    tube,
    visible: (eye, p) => visibility(tube, radiusAt, uAt, eye, p),
  };
}

/**
 * Each sign's words round the wall overhead as the camera will be at its time, 380 px ahead, reading left
 * to right and upright from there. Their height runs along the wall, so it is drawn long to be seen square.
 */
function signLines(format, signs, { uAt, onWall }) {
  const height = 30;
  const stretch = 2.4;
  const lines = [];
  for (const sign of signs) {
    const camera = flightCamera(format, sign.at);
    const right = [camera.rot[0], camera.rot[3], camera.rot[6]];
    const up = [-camera.rot[1], -camera.rot[4], -camera.rot[7]];
    const u = uAt(camera.pos[2] - 380);
    const frame = tunnelFrame(flightOf(format).tube, u);
    const angle = Math.atan2(dot(up, frame.round), dot(up, frame.across));
    const wall = onWall(u, angle, 0.97);
    const turn = Math.sign(dot(wall.around, right)) || 1;
    const gap = height * 0.32;
    const widths = sign.words.map((row) => row.aspect * height);
    const total = widths.reduce((a, b) => a + b, 0) + gap * (widths.length - 1);
    let at = -total / 2;
    sign.words.forEach((row, index) => {
      const middle = at + widths[index] / 2;
      at += widths[index] + gap;
      const word = onWall(u, angle + (turn * middle) / wall.r, 0.97);
      const alongIsDown = onScreen(camera, add(word.point, word.along))[1] > onScreen(camera, word.point)[1];
      lines.push({
        u,
        point: word.point,
        along: scale(word.around, turn),
        around: scale(word.along, alongIsDown ? 1 : -1),
        width: widths[index],
        height: height * stretch,
        rect: row.rect,
        flip: Math.max(T.decrypt[0], sign.at - 0.4),
        seed: 9000 + lines.length,
        bright: 1.3,
        leave: 0,
        target: null,
      });
    });
  }
  return lines;
}

const onScreen = (camera, p) => {
  const d = sub(p, camera.pos);
  const r = camera.rot;
  const depth = -(r[2] * d[0] + r[5] * d[1] + r[8] * d[2]);
  return [(r[0] * d[0] + r[3] * d[1] + r[6] * d[2]) / depth, (r[1] * d[0] + r[4] * d[1] + r[7] * d[2]) / depth];
};

/** 1 where the wall at p is in sight of the eye, 0 where a bend's wall stands between them. */
function visibility(tube, radiusAt, uAt, eye, p) {
  let worst = 0;
  for (const k of [0.3, 0.55, 0.8]) {
    const q = lerp(eye, p, k);
    const u = uAt(q[2]);
    if (u < 0 || u > 1) continue;
    const frame = tunnelFrame(tube, u);
    const d = sub(q, frame.point);
    worst = Math.max(worst, Math.hypot(...sub(d, scale(frame.along, dot(d, frame.along)))) / radiusAt(u));
  }
  return 1 - smooth(span(worst, 0.97, 1.06));
}
