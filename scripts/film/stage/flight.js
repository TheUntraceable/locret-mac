// The flight from the key to the window and, at the end, back. One straight line: the camera looks square
// on along the axis through the key and only moves along it. Distances are frame px at the key's resting
// size; the key's axis is the origin, z towards the camera, and the camera's centre of view stays on the
// key's place in the frame.
//
// There is no matter but the key's. The key springs back from us as it turns to face us, then the camera
// pushes in until the whole key is as large as the frame holds; then it cracks into pieces that fly apart,
// some at the camera and past the lens, shedding their grains as they go, and the grains spread on into
// a cloud round the camera: a haze of fine dust, thick in places and empty in others, with larger grains
// nearer, all turning round us, the nearest fastest. Then the app is painted out of them from its middle
// outwards: a front spreads from the composer to the edges, the cloud's grains each flying to a pixel of
// the app just behind it and becoming that pixel, and the live app shows wherever the front has passed.
// The ending runs it backwards to the cloud, which turns faster and faster and is drawn into the key.

import { clamp01, makeCamera, mix, snap, span } from './camera.js';
import { FRAME } from './mark.js';
import { hash2, seeded } from './random.js';
import { T } from './shots.js';

const WHITE = [0xfc, 0xfc, 0xfc];
const STEP = 1 / 1000;
// The opening's push, from the key's turn to face us to the face: from rest, gathering speed steadily.
// The ending's pull back reads the shorter PULLED backwards, to BACK_TO.
const PUSH = [T.dive[0], T.face];
const PULLED = [T.face - 1.75, T.face];
const BACK_TO = PULLED[0] - 0.25;
/** The key breaks up as the push reaches it, whole in the frame to the last; the face's own frame shows it whole. */
export const BURST = T.face + FRAME / 2;
// The share of its size the opening's key is left at as it springs back from us while it turns to face
// us; how much larger than at rest it is at the face: as large as it can be with the whole of it in the
// frame and black at least 8% of the frame deep at every edge (the bottom decides), so its cracking is
// seen whole. The ending's pull back covers as much as the push. Then how quickly the camera's speed
// dies after the face (seconds to a third).
const BACKED = 0.55;
const CLOSER = 1.39;
const SETTLE = 0.3;
// Before the burst the cracks race across the key from the teeth to the bow, over RACE seconds from
// CRACKS, and open to GAP (key units each side of the line) by the burst, the pieces still in place, the
// fresh edges either side catching the light. Then the pieces let go, gathering speed over about LETGO
// seconds and shedding nothing until then, so the key is first seen coming apart whole.
const CRACKS = BURST - 0.15;
const RACE = 0.1;
const GAP = 0.03;
const LETGO = 0.07;
// From the cracking on, faces seen at a slant keep only this cosine's share of their grains, which crowd
// there, so they carry the same grain as the rest instead of filling in smooth.
const SLANT = 0.85;
// When the pieces have gone past and the debris starts to be the cloud, and how much it is drawn in.
const CAUGHT = BURST + LETGO;
const GATHERED = 0.07;
// The ending runs the flight backwards, faster: from the window at the pull's start to the key at rest.
const RETURN = [T.implode[0], T.locked];
// The key cracks into PIECES pieces of the face the camera sees, of many sizes; this share of them comes
// at the camera and past the lens, the rest are blown on ahead, crumbling to grains as they go.
const PIECES = 60;
const PAST = 0.45;
// The share of a piece for the lens that it sheds on the way; the rest go past whole. And how squarely a
// grain faces the camera below which it is on a face seen edge on.
const SHED = 0.4;
const GRAZING = 0.3;
// Where the grains ahead of the camera hang, by depth: up to each share of them, how far ahead (line
// units). Most are far, small and dim; a few are near, large and bright.
const DEPTHS = [
  [0.05, 150, 450],
  [0.3, 450, 1100],
  [1, 1100, 2600],
];
// The cloud's turn round the camera, radians a second from the burst (the nearest grains six times as
// fast as the farthest, so they cross the frame), and how it gathers speed once the app starts to be
// painted (radians a second, a second on). The ending's gathers speed once the window is gone, by GATHER
// radians times the cube of the seconds since, as it is drawn into the key.
const SPIN = 0.6;
const SPIN_UP = 0.6;
const GATHER = 0.36;
// From when the ending's storm turns as one body, as it gathers speed to be drawn into the key.
const WOUND = RETURN[1] - 1.2;
// Gusts through the cloud, waves that carry its grains together and apart so it thickens and thins in
// places that drift, differently at each depth; and the most one gust bunches them.
const GUSTS = 4;
const BUNCH = 0.6;
// The front that paints the app: each grain lands up to ARRIVING after the front passes its pixel, after a
// flight of about FLIGHT; the live app shows up to REVEAL after that, so the front's edge is grain.
const ARRIVING = 0.18;
const FLIGHT = 0.4;
const REVEAL = 0.06;
const HELD = ARRIVING + REVEAL + 2 * FRAME;
// The first grain leaves the cloud for the app this long before the front starts.
const LEAVING = T.resolve[0] - FLIGHT * 1.25;
// The front's map of the window, in frame px at the fill capture.
const MAP_STEP = 2;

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
 * The camera's distance from the key along the line, as a table of 1 ms steps: still until the push, which
 * starts from rest and reaches CLOSER at the face, then losing its speed and drifting. In the opening the
 * key first springs back from the still camera as it turns to face us, and the push starts from there;
 * the ending's line reads back along the shorter PULLED. Returns the table and the window's distance
 * behind the key, one focal length ahead of the camera at the drop.
 */
function buildLine(format, half, opening) {
  const { focal } = format;
  const rest = focal + half;
  const [from, to] = opening ? PUSH : PULLED;
  const far = opening ? rest / BACKED : rest;
  const near = opening ? rest / CLOSER : (rest * BACKED) / CLOSER;
  const pushing = (t) => (opening ? span(t, from, to) : smoothstep(span(t, from, to))) ** 2;
  let byPush = 0;
  for (let i = 0; i * STEP < to; i++) byPush += pushing(i * STEP) * STEP;
  const speed = (far - near) / byPush;
  const drift = format.drop.creep * focal;
  const table = [];
  let at = far;
  for (let i = 0; i * STEP <= RETURN[1] + 1; i++) {
    const t = i * STEP;
    table.push(opening && t < from ? mix(rest, far, snap(span(t, ...T.admire))) : at);
    const v =
      t < to ? speed * pushing(t) : speed * Math.exp(-(t - to) / SETTLE) + drift * smoothstep(span(t, to, to + 0.6));
    at -= v * STEP;
  }
  return { table, depth: focal - table[Math.round(T.drop / STEP)] };
}

export class Flight {
  /** `bursts`: whether the key is seen to burst, as the opening's is; the ending's cloud is only ever whole. */
  constructor(format, key, { bursts = true } = {}) {
    this.format = format;
    this.key = key;
    this.focal = format.focal;
    this.vanish = key.vanish;
    const { table, depth } = buildLine(format, key.half, Boolean(key.schedule.admire));
    this.table = table;
    // The window's plane; at the drop it is a focal length away, so its frame px there are line units
    // scaled by its size in the frame. Its centre lands on the frame's.
    this.depth = depth;
    this.scale = format.drop.size;
    this.centre = [format.width / 2 - this.vanish[0], format.height / 2 - this.vanish[1]];
    this.bursts = bursts;
    this.breaking = this.at(BURST);
    const random = seeded(2741);
    this.sheets = Array.from({ length: 3 }, () => {
      const a = random() * 2 * Math.PI;
      const length = (2 * Math.PI) / mix(0.8, 1.6, random());
      return { k: [Math.cos(a) * length, Math.sin(a) * length, mix(-2.5, 2.5, random())], phase: random() * 7 };
    });
    this.gusts = Array.from({ length: GUSTS }, () => {
      const across = random() * 2 * Math.PI;
      const length = (2 * Math.PI) / mix(0.5, 1.2, random());
      const way = random() * 2 * Math.PI;
      return {
        k: [Math.cos(across) * length, Math.sin(across) * length, mix(-2, 2, random())],
        way: [Math.cos(way), Math.sin(way)],
        size: (BUNCH / length) * mix(0.6, 1, random()),
        speed: mix(0.6, 1.4, random()),
        phase: random() * 7,
      };
    });
    this.field = this.buildField();
    this.windows = new Map();
  }

  /** Where the camera is along the line at film time t (the ending reads the dive backwards). */
  at(t) {
    return this.table[Math.min(this.table.length - 1, Math.max(0, Math.round(t / STEP)))];
  }

  /** The dive's time the ending is at, at film time t. */
  static mirror(t) {
    return mix(T.drop, BACK_TO, span(t, ...RETURN));
  }

  /** Whether the window is hidden at dive time `tau` (1), or shows where the front has passed (0). */
  static cover(tau) {
    return tau < T.resolve[0] ? 1 : 0;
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

  /** The window's place from camera distance `camera`: where its centre is and frame px per fill px. */
  windowAt(camera) {
    const k = (this.focal * this.scale) / (camera + this.depth);
    const [ox, oy] = this.project(camera, this.centre[0], this.centre[1], -this.depth);
    return { k, ox, oy };
  }

  /**
   * The key's grains, from where they are on it as it breaks up to where they go. The face the camera sees
   * cracks into pieces (`crack`) that shed their grains as they fly, those for the lens only some of them,
   * the rest going past it whole; the key's back and inside come loose where they are. A loose grain goes
   * on along its piece's way for a moment, then spreads on outwards from where it is in the frame to its
   * place in the cloud, at the depth DEPTHS gives it. The ending's cloud is never seen burst, so it is laid
   * out over the frame with the key's layout faintly drawn in.
   */
  buildField() {
    const { key, focal, format, vanish, bursts } = this;
    const matter = key.matterAt(this.breaking, BURST);
    const { count } = matter;
    const rest = this.at(T.resolve[0]);
    // How far the frame reaches from the key's place each way (left, right, up, down), per unit ahead.
    const reach = [vanish[0], format.width - vanish[0], vanish[1], format.height - vanish[1]].map((v) => v / focal);
    let [wide, tall] = [0, 0];
    for (let i = 0; i < matter.count; i++) {
      wide = Math.max(wide, Math.abs(matter.x[i]));
      tall = Math.max(tall, Math.abs(matter.y[i]));
    }
    const gauss = (i, salt) =>
      Math.sqrt(-2 * Math.log(1 - 0.999 * hash2(i, salt))) * Math.cos(2 * Math.PI * hash2(i, salt + 1));
    // Most of the cloud on the sheets, so it is thick in places and empty in others, as the storm is: of a
    // few places in the frame (`place(n)`, px from the key's), the first on or near one, as line units at
    // its depth.
    const onSheet = (i, ahead, place) => {
      for (let n = 0; ; n++) {
        const [ox, oy] = place(n);
        const off = this.sheetAt(ox / (format.width / 2), oy / (format.width / 2), ahead / 1000);
        if (n === 7 || hash2(i, 120 + n) < 0.2 + 0.8 * Math.exp(-off * off))
          return [(ox * ahead) / focal, (oy * ahead) / focal];
      }
    };
    const pieces = bursts ? this.crack(matter) : null;
    const field = {
      count,
      start: matter,
      pieces,
      piece: new Int16Array(count).fill(-1),
      grazing: new Uint8Array(count),
    };
    for (const name of ['x', 'y', 'z', 'ahead', 'size', 'light', 'sheds', 'drift', 'dx', 'dy', 'dz', 'forming']) {
      field[name] = new Float32Array(count);
    }
    this.field = field;
    for (let i = 0; i < count; i++) {
      field.size[i] = mix(0.7, 1.3, hash2(i, 93)) * (hash2(i, 92) < 0.08 ? 1.8 : 1);
      const h = hash2(i, 98);
      let below = 0;
      let ahead = 0;
      for (const [upTo, near, far] of DEPTHS) {
        if (h < upTo) {
          ahead = mix(near, far, (h - below) / (upTo - below));
          break;
        }
        below = upTo;
      }
      field.ahead[i] = ahead;
      field.z[i] = rest - ahead;
      if (!bursts) {
        [field.x[i], field.y[i]] = onSheet(i, ahead, (n) => {
          const u0 = 0.35 * (matter.x[i] / wide) + 0.6 * gauss(i, 200 + 4 * n);
          const v0 = 0.35 * (matter.y[i] / tall) + 0.6 * gauss(i, 202 + 4 * n);
          const u = u0 + 0.2 * Math.sin(2.6 * v0 + 1.3);
          const v = v0 + 0.2 * Math.sin(2.9 * u0 + 0.7);
          return [1.1 * u * focal * (u < 0 ? reach[0] : reach[1]), 1.1 * v * focal * (v < 0 ? reach[2] : reach[3])];
        });
        continue;
      }
      const j = pieces.of[i];
      field.piece[i] = j;
      // The light it has on the key; its back and inside are unseen until they are loose.
      field.light[i] = j >= 0 && pieces.edge[i] >= GAP * key.unit ? matter.k[i] : 0;
      let sheds = mix(0.04, 0.2, hash2(i, 94));
      if (j >= 0) sheds = pieces.sheds[j] + pieces.shedding[j] * hash2(i, 94);
      // Faces seen edge on crumble at once, or they fly off as lines.
      const edge = j >= 0 && matter.facing[i] < GRAZING;
      if (edge) sheds = LETGO + 0.03 * hash2(i, 94);
      field.grazing[i] = edge ? 1 : 0;
      if (j >= 0 && !edge && pieces.past[j] && hash2(i, 96) > SHED) {
        field.sheds[i] = Number.POSITIVE_INFINITY;
        field.ahead[i] = -1;
        continue;
      }
      field.sheds[i] = BURST + sheds;
      field.drift[i] = mix(0.15, 0.35, hash2(i, 95));
      const carried = j >= 0 ? Math.exp(-sheds / pieces.drag[j]) * field.drift[i] : 0;
      const spray = mix(10, 50, hash2(i, 97)) * (edge ? 2 : 1);
      field.dx[i] = (j >= 0 ? pieces.vx[j] * carried : 0) + spray * gauss(i, 103);
      field.dy[i] = (j >= 0 ? pieces.vy[j] * carried : 0) + spray * gauss(i, 105);
      field.dz[i] = (j >= 0 ? pieces.vz[j] * carried : 0) + spray * gauss(i, 107);
      const [x, y, z] = this.heldAt(i, sheds);
      const s = focal / (this.at(field.sheds[i] + field.drift[i]) - z - field.dz[i]);
      [field.x[i], field.y[i]] = onSheet(i, ahead, (n) => [
        1.5 * (x + field.dx[i]) * s + 0.3 * gauss(i, 200 + 4 * n) * (format.width / 2),
        1.5 * (y + field.dy[i]) * s + 0.3 * gauss(i, 202 + 4 * n) * (format.height / 2),
      ]);
      // The near in place soon, the far drifting on into the depth for longer.
      field.forming[i] = mix(0.2, 0.5, clamp01(ahead / DEPTHS.at(-1)[2])) * mix(0.8, 1.2, hash2(i, 102));
    }
    return field;
  }

  /**
   * Cracks the face of the key the camera sees into PIECES pieces along ragged lines: each grain goes with
   * the nearest of PIECES seeds, some reaching further than others, so the pieces are of many sizes, and
   * keeps how far it is from its crack. Each is thrown out from the key's middle, those for the lens at
   * the camera, turning a little as it goes.
   */
  crack(matter) {
    const random = seeded(5309);
    const k = this.key.unit;
    const faces = [];
    for (let i = 0; i < matter.count; i++) if (matter.facing[i] > 0) faces.push(i);
    const seeds = Array.from({ length: PIECES }, () => faces[Math.floor(random() * faces.length)]);
    const reach = seeds.map(() => (0.144 * k * random()) ** 2);
    const of = new Int16Array(matter.count).fill(-1);
    const edge = new Float32Array(matter.count).fill(Number.POSITIVE_INFINITY);
    const sums = Array.from({ length: PIECES }, () => [0, 0, 0, 0]);
    for (const i of faces) {
      const [x, y, z] = [matter.x[i], matter.y[i], matter.z[i]];
      const wx = x + 0.057 * k * Math.sin(y / (0.094 * k) + 1.1) + 0.029 * k * Math.sin((z + x) / (0.07 * k));
      const wy = y + 0.057 * k * Math.sin(x / (0.111 * k) + 2.3) + 0.029 * k * Math.sin((y - z) / (0.078 * k));
      let [best, nearest, next, after] = [0, Number.POSITIVE_INFINITY, 0, Number.POSITIVE_INFINITY];
      for (const [j, seed] of seeds.entries()) {
        const d = (wx - matter.x[seed]) ** 2 + (wy - matter.y[seed]) ** 2 + (z - matter.z[seed]) ** 2 - reach[j];
        if (d < nearest) [next, after, best, nearest] = [best, nearest, j, d];
        else if (d < after) [next, after] = [j, d];
      }
      of[i] = best;
      // How far it is from its crack: the two nearest powers differ by twice that times their seeds' distance.
      const [a, b] = [seeds[best], seeds[next]];
      const apart = Math.hypot(matter.x[a] - matter.x[b], matter.y[a] - matter.y[b], matter.z[a] - matter.z[b]);
      if (apart > 0) edge[i] = (after - nearest) / (2 * apart);
      sums[best][0] += x;
      sums[best][1] += y;
      sums[best][2] += z;
      sums[best][3] += 1;
    }
    const pieces = { of, edge, past: new Uint8Array(PIECES) };
    for (const name of ['x', 'y', 'z', 'vx', 'vy', 'vz', 'spin', 'drag', 'sheds', 'shedding']) {
      pieces[name] = new Float32Array(PIECES);
    }
    for (const [j, [x, y, z, n]] of sums.entries()) {
      [pieces.x[j], pieces.y[j], pieces.z[j]] = [x, y, z].map((v) => v / Math.max(1, n));
      const past = random() < PAST;
      const r = Math.hypot(pieces.x[j], pieces.y[j]);
      const a = r > 30 ? Math.atan2(pieces.y[j], pieces.x[j]) : random() * 2 * Math.PI;
      // Speeds as shares a second of the camera's distance at the burst, so the pieces reach it in the same
      // time however far back it is.
      const out = this.breaking * (past ? mix(0.62, 1.72, random()) : mix(0.31, 1.09, random()));
      pieces.past[j] = past ? 1 : 0;
      pieces.vx[j] = Math.cos(a) * out;
      pieces.vy[j] = Math.sin(a) * out;
      pieces.vz[j] = this.breaking * (past ? mix(2.81, 4.68, random()) : -mix(0.16, 0.94, random()));
      pieces.spin[j] = (random() - 0.5) * 6;
      pieces.drag[j] = mix(0.25, 0.45, random());
      // Those for the lens shed a little on the way, before they reach it; the rest crumble away entirely.
      pieces.sheds[j] = LETGO + (past ? 0.02 : mix(0.02, 0.08, random()));
      pieces.shedding[j] = past ? 0.14 : 0.25;
    }
    return pieces;
  }

  /** Where grain i of the key is `e` seconds after the burst while it is still held in its piece. */
  heldAt(i, e) {
    const { start, pieces, piece } = this.field;
    const j = piece[i];
    if (j < 0) return [start.x[i], start.y[i], start.z[i]];
    const going = e - LETGO * (1 - Math.exp(-e / LETGO));
    const f = pieces.drag[j] * (1 - Math.exp(-going / pieces.drag[j]));
    const a = pieces.spin[j] * f;
    const [dx, dy] = [start.x[i] - pieces.x[j], start.y[i] - pieces.y[j]];
    return [
      pieces.x[j] + pieces.vx[j] * f + dx * Math.cos(a) - dy * Math.sin(a),
      pieces.y[j] + pieces.vy[j] * f + dx * Math.sin(a) + dy * Math.cos(a),
      start.z[i] + pieces.vz[j] * f,
    ];
  }

  /** How lit surface grain i of the key is at t, before the burst: 0 in an open crack, more along its edges. */
  cracked(i, t) {
    if (this.slanted(i, t)) return 0;
    const struck = CRACKS + RACE * span(this.key.points.x[i], 1.7, -2.4);
    if (!(t > struck)) return 1;
    const open = GAP * this.key.unit * mix(0.5, 1, smoothstep(span(t, struck, struck + 0.06)));
    const edge = this.field.pieces.edge[i];
    return edge < open ? 0 : 1 + 0.8 * Math.exp(-4 * ((edge - open) / open) ** 2);
  }

  /** Whether grain i of the key, on a face seen at a slant, is left out at t. */
  slanted(i, t) {
    const facing = this.field.start.facing[i];
    // One that has turned from the camera by the burst is still in sight from further back, where the key
    // hides its own far sides: left out here it would cut a side off square all the way in.
    if (facing <= 0) return t >= BURST;
    return facing < SLANT && hash2(i, 34) * SLANT * span(t, CRACKS, CRACKS + 0.05) > facing;
  }

  /** How far grain i, once loose, has gone on into the cloud at film time t, 0 to 1. */
  formed(i, t) {
    const { field } = this;
    const from = field.sheds[i] + 0.05;
    if (!(t > from)) return 0;
    return smoothstep(Math.min(1, (t - from) / field.forming[i]));
  }

  /** The sum whose zero is the sheets, at a point in shares of the frame's half width and depth / 1000. */
  sheetAt(u, v, w) {
    let n = 0;
    for (const sheet of this.sheets) n += Math.sin(sheet.k[0] * u + sheet.k[1] * v + sheet.k[2] * w + sheet.phase);
    return n;
  }

  /** How far the cloud has turned at film time t: on the way in from the burst, at the end from the pull. */
  turnAt(t) {
    if (this.into) return SPIN * (t - RETURN[0]) + GATHER * Math.max(0, t - RETURN[0] - 0.6) ** 3;
    const late = Math.max(0, t - LEAVING);
    return SPIN * (t - BURST) + SPIN_UP * late * late;
  }

  /**
   * Grain i in the cloud at film time t: carried by the gusts, which are measured in shares of the view at
   * its depth so near and far are stirred alike in the frame, and turning round the camera, the near
   * faster than the far. Those past the lens stay where they went.
   */
  cloudAt(i, t) {
    const { field } = this;
    const ahead = field.ahead[i];
    if (ahead < 0) return [field.x[i], field.y[i], field.z[i]];
    let [x, y] = [field.x[i], field.y[i]];
    const [u, v, w] = [x / ahead, y / ahead, ahead / 1000];
    // As the ending's storm is drawn in it turns as one body, and its gusts ease below the strength at
    // which they fold it over: either would draw it into thin arms as it gathers speed.
    const rough = this.into ? 1 - 0.6 * smoothstep(span(t, WOUND, WOUND + 0.4)) : 1;
    for (const gust of this.gusts) {
      const phase = gust.k[0] * u + gust.k[1] * v + gust.k[2] * w - gust.speed * t + gust.phase;
      const g = rough * gust.size * ahead * Math.sin(phase);
      x += gust.way[0] * g;
      y += gust.way[1] * g;
    }
    const faster = 0.7 + 3.5 * Math.exp(-(ahead - DEPTHS[0][1]) / 250);
    const wound = Math.min(t, WOUND);
    const a = this.into ? this.turnAt(wound) * faster + this.turnAt(t) - this.turnAt(wound) : this.turnAt(t) * faster;
    // Once the pieces have passed, drawn in a little as it settles, so the blast's spread does not leave
    // the middle of the frame empty.
    const k = this.into ? 1 : 1 - GATHERED * smoothstep(span(t, CAUGHT, CAUGHT + 0.5));
    return [k * (x * Math.cos(a) - y * Math.sin(a)), k * (x * Math.sin(a) + y * Math.cos(a)), field.z[i]];
  }

  /**
   * Grain i at film time t on the way in: held in its piece, then loose and slowing on its piece's way,
   * then going on into the cloud by `w`.
   */
  burstAt(i, t, w = this.formed(i, t)) {
    const { field } = this;
    const loose = t - field.sheds[i];
    const at = this.heldAt(i, loose > 0 ? field.sheds[i] - BURST : t - BURST);
    if (loose > 0) {
      const g = 1 - Math.exp(-loose / field.drift[i]);
      at[0] += field.dx[i] * g;
      at[1] += field.dy[i] * g;
      at[2] += field.dz[i] * g;
    }
    if (w === 0) return at;
    const to = this.cloudAt(i, t);
    return at.map((v, k) => mix(v, to[k], w));
  }

  /** How large grain i of the cloud is, `s` times its size at rest: the far fine, the near several px. */
  side(i, s) {
    return this.key.grain * (s < 1 ? Math.max(0.6, s) ** 0.4 : Math.min(8, s) ** 0.6) * this.field.size[i];
  }

  /**
   * How bright grain i of the cloud is at frame px (x, y), `s` times its size at rest: by its depth, the far
   * dim and the near bright, lit from the upper left; right by the lens, out of focus, dimmer again.
   */
  cloudLight(i, x, y, s) {
    const { width, height } = this.format;
    const near = smoothstep(clamp01((s - 0.6) / 3.4));
    const lit = 1.1 - 0.4 * clamp01((x / width + y / height) / 2);
    return (0.4 + 0.45 * near) * lit * (0.5 + 0.5 * hash2(i, 104)) * Math.min(1, 6 / s);
  }

  /**
   * Fits the app to the cloud. The front starts between the composer and the line above it and spreads out
   * to the window's edges, unevenly; every pixel of the app the grains make (the window's own, every other
   * frame px; its text, every px) has the moment the front passes it. Every grain ahead of the camera is
   * bound for one, the grains nearest the front's start (as the cloud stands when the app starts) for the
   * pixels it reaches first, so the middle clears first and the cloud is drawn in to the front.
   */
  prepareWindow(name, { frame, composer, lines }) {
    const { field, format } = this;
    const { rect } = frame;
    const below = composer ? composer.rect : rect;
    const above = lines.filter((line) => line.rect.y + line.rect.height <= below.y).sort((a, b) => b.y - a.y)[0];
    const origin = [
      below.x + below.width / 2,
      above ? (above.rect.y + above.rect.height / 2 + below.y + below.height / 2) / 2 : below.y + below.height / 2,
    ];
    // Uneven: lobes round the start and slow swells across the window, so it is never a circle.
    const reach = (fx, fy) => {
      const [dx, dy] = [fx - origin[0], fy - origin[1]];
      const angle = Math.atan2(dy, dx);
      const lobes = 1 + 0.12 * Math.sin(3 * angle + 1.1) + 0.08 * Math.sin(5 * angle + 2.3);
      const swells = 1 + 0.08 * Math.sin(fx / 97 + fy / 151) + 0.06 * Math.sin(fy / 63 - fx / 211);
      return Math.hypot(dx, dy) * lobes * swells;
    };
    const columns = Math.ceil(rect.width / MAP_STEP) + 1;
    const rows = Math.ceil(rect.height / MAP_STEP) + 1;
    const map = new Float32Array(columns * rows);
    let farthest = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) {
        map[r * columns + c] = reach(rect.x + c * MAP_STEP, rect.y + r * MAP_STEP);
        farthest = Math.max(farthest, map[r * columns + c]);
      }
    }
    const start = T.resolve[0];
    const spread = T.resolve[1] - HELD - start;
    const when = (distance) => start + spread * clamp01(distance / farthest) ** 0.85;
    for (let n = 0; n < map.length; n++) map[n] = when(map[n]);
    const pixels = [frame, ...(composer ? [composer] : []), ...lines].flatMap((part) =>
      part.pixels.map((pixel) => {
        const [fx, fy] = [pixel.x + part.step / 2, pixel.y + part.step / 2];
        return { fx, fy, step: part.step, rgb: pixel.rgb, front: when(reach(fx, fy)) };
      }),
    );
    pixels.sort((a, b) => a.front - b.front);
    // Each grain by how soon the front would reach where it is when the app starts (at the end, when it
    // is gone), a little shuffled.
    const camera = this.at(T.resolve[0]);
    const { k, ox, oy } = this.windowAt(camera);
    const starts = this.into ? mix(...RETURN, (T.drop - start) / (T.drop - BACK_TO)) : start;
    const pool = [];
    for (let i = 0; i < field.count; i++) {
      if (field.ahead[i] < 0) continue;
      const at = this.project(camera, ...this.cloudAt(i, starts));
      const soon = at
        ? reach((at[0] - ox) / k + format.width / 2, (at[1] - oy) / k + format.height / 2)
        : Number.POSITIVE_INFINITY;
      pool.push([i, soon * mix(0.9, 1.1, hash2(i, 17))]);
    }
    pool.sort((a, b) => a[1] - b[1]);
    const plan = {
      pixels,
      map: { x: rect.x, y: rect.y, columns, rows, front: map },
      rect,
      end: start + spread + HELD,
      pixel: new Int32Array(field.count).fill(-1),
      leaves: new Float32Array(field.count),
      lands: new Float32Array(field.count),
    };
    for (const [g, [i]] of pool.entries()) {
      const p = Math.floor((g * pixels.length) / pool.length);
      plan.pixel[i] = p;
      plan.lands[i] = pixels[p].front + ARRIVING * hash2(i, 20);
      plan.leaves[i] = plan.lands[i] - FLIGHT * mix(0.8, 1.25, hash2(i, 18));
    }
    this.windows.set(name, plan);
  }

  /**
   * The cloud at film time t into `raster`, from camera distance `camera`, at dive time `tau` (the same as
   * t on the way in): each grain where the burst has taken it, on its way to its pixel of the app named
   * `name`, or that pixel, sharp, until the live app shows there. `band` is the title's.
   */
  draw(raster, t, tau, camera, name, band) {
    if (!this.into && tau < BURST) return;
    const plan = this.windows.get(name);
    const { field, into } = this;
    const { grain } = this.key;
    const before = this.at(into ? Flight.mirror(t - FRAME / 2) : t - FRAME / 2);
    const placeAt = (i, when) => (into ? this.cloudAt(i, when) : this.burstAt(i, when));
    const caught = smoothstep(span(t, CAUGHT, CAUGHT + 0.3));
    if (!into) raster.clearDepth();
    const after = [];
    for (let i = 0; i < field.count; i++) {
      if (into && t >= into.leaves[i]) continue;
      const u = into ? 1 : this.formed(i, t);
      let [x, y, z] = into ? this.cloudAt(i, t) : this.burstAt(i, t, u);
      let land = 0;
      let pixel = null;
      const p = plan ? plan.pixel[i] : -1;
      if (p >= 0 && tau >= plan.leaves[i]) {
        pixel = plan.pixels[p];
        if (tau >= pixel.front + HELD) continue;
        const v = span(tau, plan.leaves[i], plan.lands[i]);
        if (v >= 1) {
          const [wx, wy] = this.onWindow(pixel.fx, pixel.fy);
          const at = this.project(camera, wx, wy, -this.depth);
          raster.square(at[0], at[1], pixel.step * this.scale * at[2], pixel.rgb);
          continue;
        }
        // Faster and faster, so it is near the others only at the very end, swinging round to its own side.
        land = v ** 2.5;
        const [wx, wy] = this.onWindow(pixel.fx, pixel.fy);
        const swing = Math.sin(Math.PI * land) * 0.3 * (hash2(i, 19) - 0.5);
        const [dx, dy] = [wx - x, wy - y];
        x += dx * land - dy * swing;
        y += dy * land + dx * swing;
        z = mix(z, -this.depth, land);
      }
      const at = this.project(camera, x, y, z);
      if (!at) continue;
      const s = at[2];
      // How much nearer a held grain is than at the break. Thinned near the lens as the key's grains are
      // there, more slowly as a piece comes on, and less in the cloud: what passes the lens is a few large,
      // bright grains.
      const nearer = u < 1 ? Math.max(1, (s * (this.breaking - field.start.z[i])) / this.focal) : 1;
      const keep = mix((1.05 / Math.max(1.05, s / nearer)) ** 1.3 / nearer ** 0.6, Math.min(1, 1.5 / s), u);
      if (land === 0 && hash2(i, 31) > keep) continue;
      if (!into && u < 1 && this.slanted(i, t)) continue;
      const loose = mix(u < 1 ? grain * Math.max(1, s) ** 0.4 * nearer ** 0.6 : 0, this.side(i, s), u);
      // White as it was on the key until it is well on its way.
      const lit = this.cloudLight(i, at[0], at[1], s);
      let held = Math.min(1, field.light[i] * nearer ** 0.4);
      // Faces seen edge on fade as the pieces let go, or the pieces' rush draws them out into lines.
      if (field.grazing[i]) held *= Math.exp(-(t - BURST) / 0.03);
      // Once the pieces have passed, the loose grains catch the light as the cloud's do, so the debris is
      // the cloud from the first and the frame never empties; the key's back and inside, as dim haze.
      if (!into && t > field.sheds[i]) held = mix(held, Math.max(held, field.piece[i] >= 0 ? lit : 0.5 * lit), caught);
      let light = mix(held, lit, u * u);
      if (band) {
        // Kept dim just round the words, falling off softly from them.
        const [top, bottom] = band.range;
        const [left, right] = band.across;
        const dx = Math.max(0, left - at[0], at[0] - right) / 260;
        const dy = Math.max(0, top - at[1], at[1] - bottom) / 150;
        light *= 1 - 0.5 * band.strength * Math.exp(-(dx * dx + dy * dy));
      }
      // Grains still in their piece are solid, as on the key: its dark grains hide the piece's own faces
      // behind them, so no face shows through another and doubles up into a fill.
      const side = Math.max(loose, 1 / raster.scale);
      const whole = !into && u === 0 && field.piece[i] >= 0 && t < field.sheds[i];
      if (whole) {
        raster.solid(
          at[0],
          at[1],
          side,
          WHITE.map((v) => v * light),
          this.focal / s,
        );
        continue;
      }
      if (!pixel && light <= 0.02) continue;
      let colour = WHITE.map((v) => v * light);
      // Its pixel's colour only in the last of its way, so grains about to land never stand in for the text.
      if (pixel) colour = colour.map((v, c) => mix(v, pixel.rgb[c], smoothstep(span(land, 0.85, 1))));
      // Only loose grains streak: side by side in a piece, their streaks would fill it in smooth.
      const was =
        !pixel && loose >= 2 && (into || t > field.sheds[i]) && this.project(before, ...placeAt(i, t - FRAME / 2));
      // The rest go over the pieces once they are all drawn, so the pieces hide none of the dust.
      after.push(at[0], at[1], side, colour[0], colour[1], colour[2], was ? was[0] : Number.NaN, was ? was[1] : 0);
    }
    for (let n = 0; n < after.length; n += 8) {
      const colour = [after[n + 3], after[n + 4], after[n + 5]];
      if (!Number.isNaN(after[n + 6]))
        this.streak(raster, after.slice(n, n + 2), after.slice(n + 6, n + 8), after[n + 2], colour);
      raster.square(after[n], after[n + 1], after[n + 2], colour);
    }
  }

  /**
   * The trail of a grain of side `side` from where it was half a frame ago, as the shutter sees it: short
   * and as thick as the grain, never a hairline; none if it has hardly moved.
   */
  streak(raster, at, was, side, colour) {
    const length = was ? Math.hypot(at[0] - was[0], at[1] - was[1]) : 0;
    if (length <= side) return;
    const [ux, uy] = [(at[0] - was[0]) / length, (at[1] - was[1]) / length];
    raster.streak(
      at[0],
      at[1],
      ux,
      uy,
      Math.min(length, 3 * side),
      side * 0.8,
      colour.map((v) => v * 0.7),
    );
  }

  /**
   * The dark of the window at dive time `tau`, under the grains: the live app shows wherever the front
   * has passed and its grains are all in, each px at its own moment just after, and is hidden elsewhere.
   */
  drawWindow(raster, tau, camera, name) {
    const plan = this.windows.get(name);
    const { width, height } = this.format;
    const { k, ox, oy } = this.windowAt(camera);
    const { rect, map } = plan;
    const left = ox + (rect.x - width / 2) * k;
    const top = oy + (rect.y - height / 2) * k;
    const right = ox + (rect.x + rect.width - width / 2) * k;
    const bottom = oy + (rect.y + rect.height - height / 2) * k;
    if (tau >= plan.end) {
      raster.cover(left, top, right, bottom, 0);
      return;
    }
    const { data, scale } = raster;
    const reveal = tau - ARRIVING - 2 * FRAME;
    for (let r = Math.max(0, Math.floor(top * scale)); r < Math.min(raster.height, Math.ceil(bottom * scale)); r++) {
      const fy = ((r + 0.5) / scale - oy) / k + height / 2;
      const row = Math.min(map.rows - 1, Math.max(0, Math.round((fy - map.y) / MAP_STEP)));
      for (let c = Math.max(0, Math.floor(left * scale)); c < Math.min(raster.width, Math.ceil(right * scale)); c++) {
        const fx = ((c + 0.5) / scale - ox) / k + width / 2;
        const column = Math.min(map.columns - 1, Math.max(0, Math.round((fx - map.x) / MAP_STEP)));
        if (map.front[row * map.columns + column] + REVEAL * hash2(c, r) > reveal) continue;
        const o = (r * raster.width + c) * 4;
        if (data[o] === 0 && data[o + 1] === 0 && data[o + 2] === 0) data[o + 3] = 0;
      }
    }
  }

  /**
   * The ending: sends every grain of the cloud into the key's `blocks`, none left over. The first grain
   * for each block is the one it comes out of; the rest leave the cloud once every grain is back from the
   * window, and join their block on its way in. Returns which grain each block comes out of.
   */
  feedKey(blocks) {
    const { count } = this.field;
    const back = mix(...RETURN, span(LEAVING, T.drop, BACK_TO)) + 0.05;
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

  /**
   * The storm's grains on their way into the key at t, through `view`: each on a curve from where it
   * leaves the storm, going on the way the storm carried it, into its block; `blockAt(index, t)` is a
   * block's place.
   */
  drawInto(raster, view, t, blockAt) {
    const { field, into } = this;
    const placeAt = (i, when) => {
      const to = blockAt(into.block[i], when);
      if (!to) return null;
      const [leaves, arrives] = [into.leaves[i], into.arrives[i]];
      const from = this.cloudAt(i, leaves);
      const on = this.cloudAt(i, leaves + 0.02);
      const bend = from.map((v, k) => v + ((on[k] - v) / 0.02) * ((arrives - leaves) / 2));
      // Faster and faster as it closes.
      const u = span(when, leaves, arrives) ** 2;
      return view.project(from.map((v, k) => (1 - u) ** 2 * v + 2 * u * (1 - u) * bend[k] + u * u * to[k]));
    };
    for (let i = 0; i < field.count; i++) {
      if (t < into.leaves[i] || t >= into.arrives[i]) continue;
      const at = placeAt(i, t);
      if (!at) continue;
      const side = this.side(i, at[2]);
      const light = this.cloudLight(i, at[0], at[1], at[2]);
      const colour = WHITE.map((v) => v * light);
      if (side >= 2) this.streak(raster, at, placeAt(i, t - FRAME / 2), side, colour);
      raster.square(at[0], at[1], side, colour);
    }
  }
}
