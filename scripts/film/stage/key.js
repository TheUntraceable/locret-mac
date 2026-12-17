// The key the storm builds, and the one the ending builds again: the lock screen's own solid key
// (keyshape.js), drawn as fine grain lit as the lock screen lights it, put together out of blocks
// (build.js). One per shot, each with its own size and place on the camera's line: large and centred on
// it at the start, smaller and above the name at the end.

import { Build } from './build.js';
import { mix, smooth, span } from './camera.js';
import { brightness, HALF_DEPTH, normalOf, placeOf, poseMatrix, shadeOf, surface, volume } from './keyshape.js';
import { RED } from './mark.js';
import { hash2 } from './random.js';
import { T } from './shots.js';
import { Storm } from './storm.js';

const WHITE = [0xfc, 0xfc, 0xfc];
// Times a second each grain draws its dither again, each at its own moment, so the grain lives as the
// lock screen's does without flickering all at once.
const RESEED = 4;
// The light on the key when no band is crossing it, and how much more it has while it is admired.
const REST = 0.3;
const ADMIRED = 0.35;
const LOOSE = 0.05;
// How far it turns while admired, from its pose at the clunk to where it breaks (radians), and how long its
// turn takes to get going.
const HERO_TURN = 0.52;
const HERO_EASE = 0.6;

export class Key {
  /**
   * `place`: the share of the frame's height the key fills at its final pose and where its centre is
   * (frame px from the middle); `schedule`: when its blocks lock, first and last, when its light
   * crosses it after, and, for the opening's, when it is admired, from the start to its break.
   */
  constructor(format, place, schedule) {
    const look = format.key;
    this.format = format;
    this.focal = format.focal;
    this.exposure = place.exposure ?? look.exposure;
    this.grain = look.grain;
    this.block = look.block;
    this.schedule = schedule;
    const outline = surface(0.03);
    const pose = poseMatrix(1, look.yaw, look.pitch);
    const placed = outline.map((point) => placeOf(pose, point.x, point.y, point.z));
    const xs = placed.map((point) => point[0]);
    const ys = placed.map((point) => point[1]);
    this.unit = (place.height * format.height) / (Math.max(...ys) - Math.min(...ys));
    // Centred on the line as it stands at the end; it turns about the lock screen's own centre of turn.
    this.centre = [-(Math.max(...xs) + Math.min(...xs)) / 2, -(Math.max(...ys) + Math.min(...ys)) / 2, 0].map(
      (v) => v * this.unit,
    );
    this.vanish = [format.width / 2 + place.at[0], format.height / 2 + place.at[1]];
    this.half = HALF_DEPTH * this.unit;
    this.rest = this.focal + this.half;
    this.spacing = (this.grain * 0.8) / (place.density ?? 1);
    this.points = packed(surface(this.spacing / this.unit));
    // A few grains stand off the surface by a px or a few, drifting, so the edge is a little loose.
    this.points.loose = Float32Array.from({ length: this.points.count }, (_, i) =>
      hash2(i, 41) < LOOSE ? this.grain * (0.6 + 3 * hash2(i, 42) ** 2) : 0,
    );
    this.inside = volume(Math.round(30000 * (this.unit / 250) ** 2));
    this.voxels = this.voxelise();
    this.build = new Build(this, {
      from: schedule.build[0],
      to: schedule.build[1],
      hot: schedule.hot,
      source: (block) => this.sourceOf(block),
    });
  }

  /** The grid of blocks: one wherever the surface passes, with which grains of the surface it holds. */
  voxelise() {
    const { points, block } = this;
    const index = new Map();
    const voxels = [];
    points.voxel = new Int32Array(points.count);
    for (let i = 0; i < points.count; i++) {
      const cell = [points.x[i], points.y[i], points.z[i]].map((v) => Math.floor(v / block));
      const name = cell.join(',');
      if (!index.has(name)) {
        index.set(name, voxels.length);
        voxels.push({
          x: (cell[0] + 0.5) * block,
          y: (cell[1] + 0.5) * block,
          z: (cell[2] + 0.5) * block,
          normal: [0, 0, 0],
        });
      }
      const voxel = voxels[index.get(name)];
      voxel.normal[0] += points.nx[i];
      voxel.normal[1] += points.ny[i];
      voxel.normal[2] += points.nz[i];
      points.voxel[i] = index.get(name);
    }
    for (const voxel of voxels) {
      const length = Math.hypot(...voxel.normal) || 1;
      voxel.normal = voxel.normal.map((v) => v / length);
    }
    return voxels;
  }

  /** The storm the opening's key is built from; the ending's blocks come from round the key instead. */
  withStorm(mark) {
    this.storm = new Storm(this.format, mark, this, (index, t) =>
      this.build.centreAt(this.build.byIndex.get(index), t),
    );
    this.carriers = this.storm.feed(this.build.blocks.map((block) => [block.index, block.peels, block.locks]));
    return this;
  }

  /** The cloud of grains the ending's key is built from: every grain of it goes into a block. */
  withField(flight) {
    this.field = flight;
    this.carriers = flight.feedKey(this.build.blocks);
    return this;
  }

  /** Where a block starts and how fast it is going: out of a grain of the storm, or of the cloud. */
  sourceOf(block) {
    const carrier = this.carriers.get(block.index);
    if (this.storm) {
      const from = this.storm.leftFrom(carrier);
      return from
        ? [from.slice(0, 3), from.slice(3)]
        : [
            [0, 0, 0],
            [0, 0, 0],
          ];
    }
    return [this.field.cloudAt(carrier, block.peels), [0, 0, 0]];
  }

  /**
   * The pose at t: turning one way at a steady speed while it is built, dead still once it is home, and,
   * when it is admired, turning slowly back the other way from a standstill until it breaks.
   */
  poseAt(t) {
    const { yaw, pitch, turn } = this.format.key;
    const [from, to] = this.schedule.build;
    const pose = poseMatrix(this.unit, yaw - turn * (1 - span(t, from - 0.3, to)) - this.admiredTurn(t), pitch);
    pose.origin = pose.origin.map((v, k) => v + this.centre[k]);
    return pose;
  }

  admiredTurn(t) {
    if (!this.schedule.admire) return 0;
    const [from, to] = this.schedule.admire;
    // The distance a smoothstep's speed has covered by then, so the turn starts with no jolt.
    const u = span(t, from, from + HERO_EASE);
    const along = u < 1 ? HERO_EASE * (u ** 3 - u ** 4 / 2) : t - from - HERO_EASE / 2;
    return (HERO_TURN * along) / (to - from - HERO_EASE / 2);
  }

  /**
   * Where along the key's own length (key units) its light is at t: a front that strikes the teeth the
   * moment the key is home and runs down the shaft and round the bow, quick at first. Ahead of the teeth
   * before it, past the bow after.
   */
  frontAt(t) {
    const [from, to] = this.schedule.light;
    if (t < from) return Number.POSITIVE_INFINITY;
    if (t >= to) return Number.NEGATIVE_INFINITY;
    return mix(1.6, -2.3, 1 - (1 - span(t, from, to)) ** 2);
  }

  /** The light at a point `x` along the key's length with the front at `front`: brightest on the front. */
  lightAt(x, front, t = 0) {
    const admired = this.schedule.admire
      ? ADMIRED * smooth(span(t, this.schedule.admire[0], this.schedule.admire[0] + 1))
      : 0;
    const rest = REST + admired;
    return rest + (1 - rest) * Math.exp(-(((x - front) / 0.6) ** 2));
  }

  /**
   * Where grain `i`, `x` along the key's length, stands to the front: above 0 once struck, near 0 in its
   * band. The front is ragged, a few grains flipping well ahead of it.
   */
  struckBy(i, x, front) {
    const ahead = hash2(i, 51) < 0.04 ? 0.35 * hash2(i, 52) : 0;
    return x + 0.16 * (hash2(i, 53) - 0.5) + ahead - front;
  }

  /** A view from camera distance `distance` along the line. */
  view(distance) {
    const { focal, vanish } = this;
    return {
      distance,
      project([x, y, z]) {
        const d = distance - z;
        if (d < 40) return null;
        const s = focal / d;
        return [vanish[0] + x * s, vanish[1] + y * s, s];
      },
    };
  }

  /**
   * The key's surface as grain: each grain turned with the key, lit and dithered as the lock screen does,
   * hidden by what is nearer. `shows(voxel)` says which parts are there yet. As the camera nears, the grains
   * thin out and grow more slowly than the space round them, so they come apart and the camera can pass.
   */
  drawSolid(raster, distance, t, shows = null) {
    const { points, focal, vanish, grain, exposure } = this;
    const pose = this.poseAt(t);
    const { place: m, normal: q, origin: o } = pose;
    const present = shows && new Uint8Array(this.voxels.length).map((_, v) => (shows(v) ? 1 : 0));
    const front = this.frontAt(t);
    for (let i = 0; i < points.count; i++) {
      if (present && !present[points.voxel[i]]) continue;
      const [qx, qy, qz] = [points.x[i], points.y[i], points.z[i]];
      const [ax, ay, az] = [points.nx[i], points.ny[i], points.nz[i]];
      const nx = q[0][0] * ax + q[0][1] * ay + q[0][2] * az;
      const ny = q[1][0] * ax + q[1][1] * ay + q[1][2] * az;
      const nz = q[2][0] * ax + q[2][1] * ay + q[2][2] * az;
      const off = points.loose[i] && points.loose[i] * (0.6 + 0.4 * Math.sin(t * mix(0.8, 1.9, hash2(i, 43)) + i));
      const x = m[0][0] * qx + m[0][1] * qy + m[0][2] * qz + o[0] + nx * off;
      const y = m[1][0] * qx + m[1][1] * qy + m[1][2] * qz + o[1] + ny * off;
      const z = m[2][0] * qx + m[2][1] * qy + m[2][2] * qz + o[2] + nz * off;
      const d = distance - z;
      if (d < 40 || nx * -x + ny * -y + nz * d <= 0) continue;
      const s = focal / d;
      if (s > 1.05 && hash2(i, 31) > (1.05 / s) ** 1.3) continue;
      // Seen close while it is being built, scattered off their rows, which at that size read as stripes.
      const scatter = present ? 1.5 * this.spacing * s * Math.min(1, s - 1) : 0;
      const sx = vanish[0] + x * s + (scatter > 0 ? scatter * (hash2(i, 81) - 0.5) : 0);
      const sy = vanish[1] + y * s + (scatter > 0 ? scatter * (hash2(i, 82) - 0.5) : 0);
      if (sx < -10 || sy < -10 || sx > this.format.width + 10 || sy > this.format.height + 10) continue;
      const length = Math.hypot(x, y, d);
      const shade = shadeOf([nx, ny, nz], [-x / length, -y / length, d / length], this.lightAt(qx, front, t), exposure);
      const side = grain * Math.max(1, s) ** 0.4;
      const dither = hash2(i, Math.floor(t * RESEED + points.dither[i]));
      const struck = this.struckBy(i, qx, front);
      // Brightest just struck, in the middle of the front's band.
      const flash = this.schedule.hot && struck >= 0 ? 1 + 0.6 * Math.exp(-((struck / 0.08) ** 2)) : 1;
      const k = brightness(shade, dither) * flash * (off ? 0.7 : 1) * (side > 4 ? (4 / side) ** 0.5 : 1);
      const rgb = this.schedule.hot && struck < 0 ? RED : WHITE;
      raster.solid(sx, sy, side, [rgb[0] * k, rgb[1] * k, rgb[2] * k], d);
    }
    // Inside it, for the camera to pass through once it is close; nothing there until it is built.
    const near = focal / (distance - this.half);
    if (near < 1.4 || shows) return;
    const fade = smooth(span(near, 1.4, 2.2));
    for (const point of this.inside) {
      const [x, y, z] = placeOf(pose, point.x, point.y, point.z);
      const d = distance - z;
      if (d < 40) continue;
      const s = focal / d;
      const side = grain * 1.2 * s ** 0.4;
      const k = point.shade * fade * (side > 4 ? (4 / side) ** 0.5 : 1);
      raster.solid(vanish[0] + x * s, vanish[1] + y * s, side, [WHITE[0] * k, WHITE[1] * k, WHITE[2] * k], d);
    }
  }

  /**
   * Every grain of the key at t, seen from `distance`, for the moment it breaks up: where each is (line
   * units), how bright, and the patch of surface it is in, so a patch can fly as one chunk. The surface
   * first, then the inside, whose grains have no patch.
   */
  matterAt(distance, t) {
    const { points, inside, exposure } = this;
    const pose = this.poseAt(t);
    const front = this.frontAt(t);
    const count = points.count + inside.length;
    const matter = { count, patch: new Int32Array(count).fill(-1) };
    for (const name of ['x', 'y', 'z', 'k']) matter[name] = new Float32Array(count);
    for (let i = 0; i < points.count; i++) {
      const [qx, qy, qz] = [points.x[i], points.y[i], points.z[i]];
      const [x, y, z] = placeOf(pose, qx, qy, qz);
      const d = distance - z;
      const length = Math.hypot(x, y, d);
      const normal = normalOf(pose, points.nx[i], points.ny[i], points.nz[i]);
      const shade = shadeOf(normal, [-x / length, -y / length, d / length], this.lightAt(qx, front, t), exposure);
      [matter.x[i], matter.y[i], matter.z[i]] = [x, y, z];
      matter.k[i] = brightness(shade, hash2(i, Math.floor(t * RESEED + points.dither[i])));
      matter.patch[i] =
        (Math.floor(qx / 0.12) + 40) * 4001 + (Math.floor(qy / 0.12) + 40) * 61 + Math.floor(qz / 0.12) + 30;
    }
    for (const [n, point] of inside.entries()) {
      const i = points.count + n;
      [matter.x[i], matter.y[i], matter.z[i]] = placeOf(pose, point.x, point.y, point.z);
      matter.k[i] = point.shade;
    }
    return matter;
  }

  /** The opening, from the catch to the dive: the storm, the build, the hit and the key admired, from `distance`. */
  drawForming(raster, mark, t, distance) {
    raster.clearDepth();
    if (t < T.gather[0]) mark.drawBreakUp(raster, t, (grain) => !grain.lens);
    this.storm.advance(t);
    const building = t < this.schedule.build[1];
    this.drawSolid(raster, distance, t, building ? (v) => this.build.shows(v, t) : null);
    if (building) this.build.draw(raster, this.view(distance), t);
    this.storm.draw(raster, t);
  }

  /** The key as the camera flies at it, from camera distance `distance`. */
  drawInFlight(raster, distance, t) {
    raster.clearDepth();
    this.drawSolid(raster, distance, t);
  }

  /** The ending: the key built again from white blocks, out of the cloud of grains, as the camera pulls back. */
  drawReturn(raster, distance, t) {
    raster.clearDepth();
    const building = t < this.schedule.build[1];
    const view = this.view(distance);
    this.drawSolid(raster, distance, t, building ? (v) => this.build.shows(v, t) : null);
    if (!building) return;
    this.build.draw(raster, view, t);
    this.field.drawInto(raster, view, t, (index, at) => this.build.centreAt(this.build.byIndex.get(index), at));
  }
}

/** Surface grains as flat arrays, which the loop over them every frame reads much faster than objects. */
function packed(points) {
  const out = { count: points.length };
  for (const name of ['x', 'y', 'z', 'nx', 'ny', 'nz', 'dither'])
    out[name] = Float32Array.from(points, (point) => point[name]);
  return out;
}
