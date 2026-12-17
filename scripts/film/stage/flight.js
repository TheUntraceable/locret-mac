// The flight from the key to the window and, at the end, back. One straight line: the camera looks square
// on along the axis through the key and only moves along it. Distances are frame px at the key's resting
// size; the key's axis is the origin, z towards the camera, and the camera's centre of view stays on the
// key's place in the frame.
//
// There is no matter but the key's. The camera creeps while the key is admired and pushes in until the key
// is a little larger, whole in the frame; then the key bursts into its own grains, which come at the
// camera, a few tearing past the lens, and hang round it as a cloud, most of them far and dim, slowly
// turning. Then the app is painted out of them from its middle outwards: a front spreads from the composer
// to the edges, the cloud's grains each flying to a pixel of the app just behind it and becoming that
// pixel, and the live app shows wherever the front has passed. The ending runs it backwards to the cloud,
// which then builds the key.

import { clamp01, makeCamera, mix, span } from './camera.js';
import { FRAME } from './mark.js';
import { hash2 } from './random.js';
import { T } from './shots.js';

const WHITE = [0xfc, 0xfc, 0xfc];
const STEP = 1 / 1000;
const PUSH = [T.dive[0], T.face];
/** The key breaks up as the push reaches it, whole in the frame to the last; the face's own frame shows it whole. */
export const BURST = T.face + FRAME / 2;
// How much larger the key is at the face than at rest; the hero shot's creep before the push (a share of
// the key's distance a second, at full speed); and how quickly the camera's speed dies after the face
// (seconds to a third of it).
const CLOSER = 1.35;
const CREEP = 0.02;
const SETTLE = 0.3;
// The ending runs the flight backwards, faster: from the window at the pull's start to the key at rest.
const RETURN = [T.implode[0], T.locked];
// The share of grains thrown back past the lens, and the chance that a patch of surface goes as one chunk.
const PAST = 0.12;
const CHUNK = 0.004;
// Where the rest hang, by depth: up to each share of them, how far ahead of the camera (line units). Most
// are far, small and dim; a few are near, large and bright.
const DEPTHS = [
  [0.06, 150, 450],
  [0.3, 450, 1100],
  [1, 1100, 2600],
];
// The cloud's turn round the camera: radians a second from the burst, and how it gathers speed once the
// app starts to be painted (radians a second, a second on).
const SPIN = 0.18;
const SPIN_UP = 0.6;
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
 * The camera's distance from the key along the line, as a table of 1 ms steps: still until the key is
 * admired, then creeping (the opening only), the push growing out of the creep with no jolt to reach
 * CLOSER at the face, then losing its speed and drifting. Returns the table and the window's distance
 * behind the key, one focal length ahead of the camera at the drop.
 */
function buildLine(format, half, admired) {
  const { focal } = format;
  const rest = focal + half;
  const crept = (t) => (admired ? CREEP * rest * smoothstep(span(t, T.admire[0], T.admire[0] + 0.8)) : 0);
  const pushing = (t) => smoothstep(span(t, ...PUSH)) ** 2;
  let [byCreep, byPush] = [0, 0];
  for (let i = 0; i * STEP < PUSH[1]; i++) {
    byCreep += crept(i * STEP) * STEP;
    byPush += pushing(i * STEP) * STEP;
  }
  const speed = (rest * (1 - 1 / CLOSER) - byCreep) / byPush;
  const drift = format.drop.creep * focal;
  const table = [];
  let at = rest;
  for (let i = 0; i * STEP <= RETURN[1] + 1; i++) {
    const t = i * STEP;
    table.push(at);
    const v =
      t < PUSH[1]
        ? crept(t) + speed * pushing(t)
        : (crept(PUSH[1]) + speed) * Math.exp(-(t - PUSH[1]) / SETTLE) +
          drift * smoothstep(span(t, PUSH[1], PUSH[1] + 0.6));
    at -= v * STEP;
  }
  return { table, depth: focal - table[Math.round(T.drop / STEP)] };
}

export class Flight {
  constructor(format, key) {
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
    this.field = this.buildField();
    this.windows = new Map();
  }

  /** Where the camera is along the line at film time t (the ending reads the dive backwards). */
  at(t) {
    return this.table[Math.min(this.table.length - 1, Math.max(0, Math.round(t / STEP)))];
  }

  /** The dive's time the ending is at, at film time t. */
  static mirror(t) {
    return mix(T.drop, PUSH[0] - 0.25, span(t, ...RETURN));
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
   * The key's grains, from where they are on it as it breaks up to where they hang round the camera. Most
   * go ahead of where it comes to rest, spread over the frame with the key's own layout drawn in and
   * scattered, at the depths DEPTHS gives; the rest, and a few whole patches, go back past the lens.
   */
  buildField() {
    const { key, focal, format, vanish } = this;
    const matter = key.matterAt(this.at(BURST), BURST);
    const { count } = matter;
    const rest = this.at(T.resolve[0]);
    // How far the frame reaches from the key's place each way (left, right, up, down), per unit ahead.
    const reach = [vanish[0], format.width - vanish[0], vanish[1], format.height - vanish[1]].map((v) => v / focal);
    let [wide, tall] = [0, 0];
    for (let i = 0; i < count; i++) {
      wide = Math.max(wide, Math.abs(matter.x[i]));
      tall = Math.max(tall, Math.abs(matter.y[i]));
    }
    const gauss = (i, salt) =>
      Math.sqrt(-2 * Math.log(1 - 0.999 * hash2(i, salt))) * Math.cos(2 * Math.PI * hash2(i, salt + 1));
    const field = { count, start: matter, k: matter.k };
    for (const name of ['x', 'y', 'z', 'ahead', 'settle', 'size']) field[name] = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const patch = matter.patch[i];
      const chunk = patch >= 0 && hash2(patch, 91) < CHUNK;
      const [x0, y0] = [matter.x[i], matter.y[i]];
      field.size[i] = hash2(i, 92) < 0.06 ? mix(1.4, 2.2, hash2(i, 93)) : 1;
      if (chunk || hash2(i, 94) < PAST) {
        const h = (salt) => (chunk ? hash2(patch, salt) : hash2(i, salt));
        const out = mix(1.5, 4, h(95));
        // Sprayed sideways too, or a line of the key's surface tears outward as one beam.
        const spray = 0.6 * Math.hypot(x0, y0) + 20;
        field.x[i] = x0 * out + spray * gauss(i, 107);
        field.y[i] = y0 * out + spray * gauss(i, 109);
        field.z[i] = rest + mix(80, 600, h(96));
        field.ahead[i] = -1;
        field.settle[i] = mix(0.03, 0.07, h(97));
        continue;
      }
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
      const u0 = 0.55 * (x0 / wide) + 0.45 * gauss(i, 99);
      const v0 = 0.55 * (y0 / tall) + 0.45 * gauss(i, 101);
      // Warped a little, so the cloud is thicker in places and thinner in others, softly.
      const u = u0 + 0.2 * Math.sin(2.6 * v0 + 1.3);
      const v = v0 + 0.2 * Math.sin(2.9 * u0 + 0.7);
      field.x[i] = 1.1 * u * ahead * (u < 0 ? reach[0] : reach[1]);
      field.y[i] = 1.1 * v * ahead * (v < 0 ? reach[2] : reach[3]);
      field.z[i] = rest - ahead;
      field.ahead[i] = ahead;
      // The near settle round the camera at once; the far drift on into the depth for longer.
      field.settle[i] = mix(0.06, 0.3, clamp01(ahead / (focal + 230))) * mix(0.8, 1.2, hash2(i, 102));
    }
    return field;
  }

  /**
   * Grain i in the cloud at film time t: drifting a little its own way, the whole turning round the camera,
   * the near a little faster than the far; on the way back, the same turn unwound.
   */
  cloudAt(i, t) {
    const { field } = this;
    const tau = this.into ? Flight.mirror(t) : t;
    const sway = 2 + 0.015 * Math.max(0, field.ahead[i]);
    const x = field.x[i] + sway * Math.sin(t * 0.9 + i * 0.37);
    const y = field.y[i] + sway * Math.cos(t * 0.7 + i * 0.61);
    const late = Math.max(0, tau - LEAVING);
    const turn = SPIN * (tau - BURST) + SPIN_UP * late * late;
    const a = turn * mix(1.3, 0.7, clamp01(field.ahead[i] / DEPTHS.at(-1)[2]));
    return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a), field.z[i]];
  }

  /** Grain i at dive time `tau` and film time t on the way in: from the key, its speed dying, to the cloud. */
  burstAt(i, tau, t) {
    const { field } = this;
    const { start } = field;
    const u = 1 - Math.exp(-Math.max(0, tau - BURST) / field.settle[i]);
    const [x, y, z] = this.cloudAt(i, t);
    return [mix(start.x[i], x, u), mix(start.y[i], y, u), mix(start.z[i], z, u)];
  }

  /**
   * How bright grain i of the cloud is at frame px (x, y), `s` times its size at rest: by its depth, the far
   * dim and the near bright, lit from the upper left; right by the lens, out of focus, dimmer again.
   */
  cloudLight(i, x, y, s) {
    const { width, height } = this.format;
    const near = smoothstep(clamp01((s - 0.6) / 3.4));
    const lit = 1.1 - 0.4 * clamp01((x / width + y / height) / 2);
    return (0.1 + 0.8 * near) * lit * (0.75 + 0.25 * hash2(i, 104)) * Math.min(1, 6 / s);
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
    // Each grain by how soon the front would reach where it is when the app starts, a little shuffled.
    const camera = this.at(T.resolve[0]);
    const { k, ox, oy } = this.windowAt(camera);
    const pool = [];
    for (let i = 0; i < field.count; i++) {
      if (field.ahead[i] < 0) continue;
      const at = this.project(camera, ...this.cloudAt(i, start));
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
   * `name`, or that pixel, sharp, until the live app shows there. Those thrown back past the lens streak.
   * `band` is the title's.
   */
  draw(raster, t, tau, camera, name, band) {
    if (tau < BURST) return;
    const plan = this.windows.get(name);
    const { field, into } = this;
    const { grain } = this.key;
    const tearing = !into && tau < BURST + 0.4;
    const apart = into ? 1 : span(tau, BURST, BURST + 0.15);
    // From the light the grains had on the key to the cloud's own, by depth, once the burst is past.
    const calm = into ? 1 : span(tau, BURST, BURST + 0.1);
    for (let i = 0; i < field.count; i++) {
      if (into && t >= into.leaves[i]) continue;
      let [x, y, z] = into ? this.cloudAt(i, t) : this.burstAt(i, tau, t);
      let land = 0;
      let pixel = null;
      const p = plan ? plan.pixel[i] : -1;
      if (p >= 0 && tau >= plan.leaves[i]) {
        pixel = plan.pixels[p];
        if (tau >= pixel.front + HELD) continue;
        const u = span(tau, plan.leaves[i], plan.lands[i]);
        if (u >= 1) {
          const [wx, wy] = this.onWindow(pixel.fx, pixel.fy);
          const at = this.project(camera, wx, wy, -this.depth);
          raster.square(at[0], at[1], pixel.step * this.scale * at[2], pixel.rgb);
          continue;
        }
        // Faster and faster, so it is near the others only at the very end, swinging round to its own side.
        land = u ** 2.5;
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
      const past = field.ahead[i] < 0;
      // Thinned near the lens as the key's grains are at the break, none once the cloud has formed.
      const thin = mix(1.3, 0.4, apart) * (1 - calm);
      if (!past && land === 0 && s > 1.05 && hash2(i, 31) > (1.05 / s) ** thin) continue;
      const loose = grain * mix(Math.max(1, s), Math.min(4, Math.max(0.6, s)), calm) ** 0.4 * field.size[i];
      // The key's unlit grains catch the light once they are off its surface.
      const k = Math.max(field.k[i], apart * (0.15 + 0.35 * hash2(i, 103)));
      // Its back and inside show too once it is apart, so each grain is dimmer than on the whole key.
      const burst = 0.5 * k * (loose > 4 ? (4 / loose) ** 0.5 : 1);
      let light = mix(burst, this.cloudLight(i, at[0], at[1], s), calm);
      if (band) {
        // Kept dim just round the words, falling off softly from them.
        const [top, bottom] = band.range;
        const [left, right] = band.across;
        const dx = Math.max(0, left - at[0], at[0] - right) / 260;
        const dy = Math.max(0, top - at[1], at[1] - bottom) / 150;
        light *= 1 - 0.5 * band.strength * Math.exp(-(dx * dx + dy * dy));
      }
      if (!pixel && light <= 0.02) continue;
      let colour = WHITE.map((v) => v * light);
      // Its pixel's colour only in the last of its way, so grains about to land never stand in for the text.
      if (pixel) colour = colour.map((v, c) => mix(v, pixel.rgb[c], smoothstep(span(land, 0.85, 1))));
      if (tearing && past) {
        // As the shutter sees it, open for half a frame: the faster, the longer the trail behind.
        const before = this.project(camera, ...this.burstAt(i, tau - FRAME / 2, t));
        const length = before ? Math.hypot(at[0] - before[0], at[1] - before[1]) : 0;
        if (length > loose * 1.5) {
          const [ux, uy] = [(at[0] - before[0]) / length, (at[1] - before[1]) / length];
          raster.streak(
            at[0],
            at[1],
            ux,
            uy,
            Math.min(length, 120),
            loose * 0.5,
            colour.map((v) => v * 0.6),
          );
        }
      }
      raster.square(at[0], at[1], Math.max(loose, 1 / raster.scale), colour);
    }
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
    const back = mix(...RETURN, span(LEAVING, T.drop, PUSH[0] - 0.25)) + 0.05;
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

  /** The cloud's grains on their way into the key at t, through `view`; `blockAt(index, t)` is a block's place. */
  drawInto(raster, view, t, blockAt) {
    const { field, into } = this;
    const { grain } = this.key;
    for (let i = 0; i < field.count; i++) {
      if (t < into.leaves[i] || t >= into.arrives[i]) continue;
      const to = blockAt(into.block[i], t);
      if (!to) continue;
      const from = this.cloudAt(i, into.leaves[i]);
      // Faster and faster as it closes.
      const u = span(t, into.leaves[i], into.arrives[i]) ** 2;
      const at = view.project(from.map((v, k) => mix(v, to[k], u)));
      if (!at) continue;
      const side = grain * Math.min(4, Math.max(0.6, at[2])) ** 0.4 * field.size[i];
      const light = this.cloudLight(i, at[0], at[1], at[2]);
      raster.square(at[0], at[1], side, [WHITE[0] * light, WHITE[1] * light, WHITE[2] * light]);
    }
  }
}
