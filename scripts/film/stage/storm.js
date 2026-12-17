// The storm: the blast's grains, still flying out, caught by a wind that turns round the camera's line,
// with fine sand far off and grains tearing past the lens. Then it tightens round the key's place and the
// key takes all of it, the last grains with the last tooth. Positions are line units (see flight.js): the camera on the axis at `rest`,
// looking along it; everything moves, the camera never does.
//
// The blast's grains are stepped through the wind from where the blast leaves them, so a frame depends on
// its time alone: the steps run on one fixed clock from the catch, and start again from it if asked for
// an earlier time.

import { clamp01, mix, smooth, span } from './camera.js';
import { FRAME, RED } from './mark.js';
import { hash2, seeded } from './random.js';
import { CAUGHT, T } from './shots.js';

const DT = 1 / 120;
// px a second the whole storm rises.
const RISE = 40;
const FAR = 45000;
// Fine sand, for each of the blast's grains, that the wind brings in round them, so the storm thickens.
const SHED = 7;
// Grains tearing past close to the lens, crossing the frame in a few frames each.
const NEAR = 500;
// From when the last of the storm is drawn into the key, so that none is left by the hit.
const SWALLOW = T.turn - 0.6;
// How far out from the line the storm reaches, and through what depth, for the blast's grains and the
// far sand; it closes in round the key as the key is built.
const REACH = { blast: [1500, -2200, 650], far: [3800, -5200, -900] };

/** How fast the storm turns, radians a second: from nothing as it catches, faster all the way to the key. */
function turning(t) {
  return 1.3 * smooth(span(t, CAUGHT, T.gather[0] + 0.25)) + 1.5 * span(t, T.gather[0] + 0.25, T.turn) ** 1.2;
}

export class Storm {
  /**
   * `mark` is the blast; `key` the key it builds, whose `vanish` is the line's place in the frame and
   * `rest` the camera's distance; `blockAt(index, t)` where a block is, for the grains flying to it.
   */
  constructor(format, mark, key, blockAt) {
    this.format = format;
    this.mark = mark;
    this.key = key;
    this.blockAt = blockAt;
    this.focal = format.focal;
    this.cam = key.rest;
    const random = seeded(4411);
    this.waves = Array.from({ length: 6 }, () => {
      const a = random() * 2 * Math.PI;
      const b = Math.acos(2 * random() - 1);
      const k = [Math.sin(b) * Math.cos(a), Math.sin(b) * Math.sin(a), Math.cos(b)];
      // Across the wave, so the gusts stir the sand without piling it into a point.
      let e = [k[1], -k[0], 0];
      if (Math.hypot(...e) < 0.2) e = [0, k[2], -k[1]];
      const m = Math.hypot(...e);
      const length = (2 * Math.PI) / mix(500, 1600, random());
      return { k: k.map((v) => v * length), e: e.map((v) => v / m), w: mix(0.6, 1.6, random()), phase: random() * 7 };
    });
    // The sheets: where a sum of a few waves, turning with the storm, is zero. Wavy, uneven surfaces that
    // the sand gathers on and sweeps round with.
    this.sheets = Array.from({ length: 4 }, () => {
      const a = random() * 2 * Math.PI;
      const b = Math.acos(2 * random() - 1);
      const length = (2 * Math.PI) / mix(700, 1500, random());
      const k = [Math.sin(b) * Math.cos(a), Math.sin(b) * Math.sin(a), Math.cos(b) * 0.6].map((v) => v * length);
      return { k, w: mix(-0.6, 0.6, random()), phase: random() * 7 };
    });
    this.build();
    this.reset();
  }

  /** The sum whose zero is the sheets, at a point, before the storm has turned. */
  sheetAt(x, y, z) {
    let n = 0;
    for (const sheet of this.sheets) n += Math.sin(sheet.k[0] * x + sheet.k[1] * y + sheet.k[2] * z + sheet.phase);
    return n;
  }

  /** Every grain: the blast's, from where they are at the catch, the sand they shed, and the far sand. */
  build() {
    const { mark, focal, cam } = this;
    const s0 = focal / cam;
    const [vx, vy] = this.key.vanish;
    const n = frameOf(CAUGHT);
    const blast = mark.grains().filter((grain) => !grain.lens);
    const shed = blast.length * SHED;
    const count = blast.length + shed + FAR;
    const arrays = ['x', 'y', 'z', 'vx', 'vy', 'vz', 'size', 'drag', 'far', 'shade', 'born', 'leaves'];
    for (const name of arrays) this[name] = new Float64Array(count);
    this.blasted = blast.length;
    for (const [i, grain] of blast.entries()) {
      const now = mark.grainAt(grain, n);
      const before = mark.grainAt(grain, n - 0.5);
      const h = (salt) => hash2(grain.seed, salt);
      this.x[i] = (now.x - vx) / s0;
      this.y[i] = (now.y - vy) / s0;
      this.z[i] = 0;
      this.vx[i] = ((now.x - before.x) * 2) / FRAME / s0;
      this.vy[i] = ((now.y - before.y) * 2) / FRAME / s0;
      this.vz[i] = (h(1) - 0.5) * 300;
      this.size[i] = now.side / s0;
      // Light grains go with the wind at once; heavy ones carry their throw longer.
      this.drag[i] = mix(4.2, 1.6, Math.min(1, (now.side - 2) / 8));
      this.shade[i] = 0.85 + 0.15 * h(6);
    }
    // Each somewhere of its own through the blast's reach, most of them on the sheets, so the gusts are
    // there from the start; coming into sight on its own time.
    for (let i = blast.length; i < blast.length + shed; i++) {
      const h = (salt) => hash2(i, salt);
      const [reach, deep, near] = REACH.blast;
      for (let attempt = 0; attempt < 8; attempt++) {
        const r = reach * Math.sqrt(h(5 + attempt * 10));
        const a = 2 * Math.PI * h(6 + attempt * 10);
        this.x[i] = Math.cos(a) * r;
        this.y[i] = Math.sin(a) * r;
        this.z[i] = mix(deep, near, h(7 + attempt * 10));
        if (h(8 + attempt * 10) < 0.15 + 0.85 * Math.exp(-(this.sheetAt(this.x[i], this.y[i], this.z[i]) ** 2))) break;
      }
      this.size[i] = mix(1.2, 2.6, h(1) ** 2) / s0;
      this.drag[i] = mix(3, 6, h(2));
      this.shade[i] = mix(0.6, 0.95, h(3));
      this.born[i] = mix(CAUGHT + 0.05, T.gather[1] - 0.2, h(4) ** 0.9);
    }
    const random = seeded(771);
    for (let i = blast.length + shed; i < count; i++) {
      const z = -mix(900, 5200, random());
      const d = cam - z;
      const r = REACH.far[0] * Math.sqrt(random());
      const a = random() * 2 * Math.PI;
      this.x[i] = Math.cos(a) * r;
      this.y[i] = Math.sin(a) * r;
      this.z[i] = z;
      this.size[i] = ((0.9 + 0.7 * random()) * d) / focal;
      this.drag[i] = 5;
      this.far[i] = 1;
      this.shade[i] = 0.5 + 0.35 * random();
    }
    this.leaves.fill(Number.POSITIVE_INFINITY);
    this.init = arrays.map((name) => this[name].slice());
    this.left = new Map();
    // More of them as the storm gathers speed, fewer as it is used up.
    const { width, height } = this.format;
    this.near = [];
    for (let i = 0; i < NEAR; i++) {
      const at = mix(CAUGHT + 0.08, SWALLOW, random());
      const often = span(at, CAUGHT, T.gather[1]) * 0.6 + 0.4 - 0.6 * span(at, T.gather[1] + 0.4, SWALLOW);
      if (random() > often) continue;
      const middle = [random() * width, random() * height];
      const a = Math.atan2(middle[1] - vy, middle[0] - vx) + (random() - 0.5) * 0.5;
      this.near.push({
        at,
        middle,
        way: [-Math.sin(a), Math.cos(a) - 0.15],
        frames: mix(4, 8, random()),
        size: mix(6, 12, random()),
        shade: mix(0.55, 0.9, random()),
      });
    }
  }

  /**
   * Sends every grain to a block, so the key takes the whole storm: `targets` are [block index, when it
   * peels out, when it locks]. The first grain for each block is the one it peels out of; the rest join it
   * on its way. Returns which grain that is.
   */
  feed(targets) {
    const count = this.x.length;
    this.to = new Int32Array(count);
    this.arrives = new Float64Array(count);
    const order = [...Array(count).keys()].sort((a, b) => hash2(a, 91) - hash2(b, 91));
    const carriers = new Map();
    for (let n = 0; n < count; n++) {
      const i = order[n];
      const [block, peels, locks] = targets[n % targets.length];
      this.to[i] = block;
      if (n < targets.length) {
        carriers.set(block, i);
        this.arrives[i] = peels;
        this.leaves[i] = peels;
        continue;
      }
      this.arrives[i] = mix(peels, locks, 0.25 + 0.7 * hash2(i, 92));
      // Off well before they are needed, and all that is left by SWALLOW off soon after it, so the end of
      // the storm is streaming in, not waiting round.
      const leaves = Math.max(peels - 0.15, this.arrives[i] - mix(0.45, 0.8, hash2(i, 93)));
      this.leaves[i] = leaves > SWALLOW ? SWALLOW + (leaves - SWALLOW) * 0.3 : leaves;
    }
    this.init[this.init.length - 1] = this.leaves.slice();
    this.reset();
    return carriers;
  }

  reset() {
    const names = ['x', 'y', 'z', 'vx', 'vy', 'vz', 'size', 'drag', 'far', 'shade', 'born', 'leaves'];
    for (const [k, name] of names.entries()) this[name].set(this.init[k]);
    this.time = CAUGHT;
    this.angle = 0;
    this.left.clear();
  }

  /** Steps the wind on to t, recording each grain as it leaves for its block. */
  advance(t) {
    if (t < this.time - 1e-9) this.reset();
    const stop = Math.min(t, T.turn);
    while (this.time + DT <= stop + 1e-9) {
      this.step(this.time);
      this.time += DT;
      for (let i = 0; i < this.x.length; i++) {
        if (this.leaves[i] <= this.time && !this.left.has(i)) {
          this.left.set(i, [this.x[i], this.y[i], this.z[i], this.vx[i], this.vy[i], this.vz[i]]);
        }
      }
    }
  }

  step(t) {
    const spin = turning(t);
    // How far round the sheets have turned: the storm's own angle, so the sand on them goes round with it.
    this.angle = (this.angle ?? 0) + spin * DT;
    const [ca, sa] = [Math.cos(this.angle), Math.sin(this.angle)];
    const stir = (50 + 80 * span(t, T.gather[0], T.turn)) * smooth(span(t, CAUGHT, T.gather[0] + 0.2));
    const tight = smooth(span(t, T.build[0] - 0.2, T.build[0] + 0.9));
    const { x, y, z, vx, vy, vz, drag, far, waves, sheets } = this;
    const count = x.length;
    for (let i = 0; i < count; i++) {
      if (this.leaves[i] <= t) continue;
      const px = x[i];
      const py = y[i];
      const pz = z[i];
      const r = Math.hypot(px, py) + 1e-3;
      const a = Math.atan2(py, px);
      // Gusts: the turn quickens and slackens round the circle, so the sand bunches and thins as it goes.
      const gust = 1 + 0.4 * Math.sin(2 * a - 1.1 * t + 1.3) + 0.2 * Math.sin(3 * a + 1.7 * t + 4.1);
      const along = spin * gust * r * (0.7 + 0.3 * (600 / (r + 600)));
      // Onto the nearest sheet, measured in the storm's turning frame.
      const qx = ca * px + sa * py;
      const qy = -sa * px + ca * py;
      let n = 0;
      let gx = 0;
      let gy = 0;
      let gz = 0;
      for (const sheet of sheets) {
        const phase = sheet.k[0] * qx + sheet.k[1] * qy + sheet.k[2] * pz + sheet.w * t + sheet.phase;
        n += Math.sin(phase);
        const c = Math.cos(phase);
        gx += c * sheet.k[0];
        gy += c * sheet.k[1];
        gz += c * sheet.k[2];
      }
      const g2 = gx * gx + gy * gy + gz * gz + 1e-9;
      const toSheet = (-n / g2) * 0.3;
      const [wx0, wy0] = [ca * gx - sa * gy, sa * gx + ca * gy];
      const [reach, deep, near] = far[i] ? REACH.far : REACH.blast;
      const back = mix(deep, far[i] ? deep : -500, tight);
      // Closing in round the key as it is built, and behind its face, so the key it builds shows in front.
      const bound = mix(reach, far[i] ? reach : 520, tight);
      const front = mix(near, far[i] ? near : -150, tight);
      const inward = r > bound ? -(r - bound) * 2.5 : 0;
      let wx = Math.cos(a) * inward - Math.sin(a) * along + wx0 * toSheet;
      let wy = Math.sin(a) * inward + Math.cos(a) * along + wy0 * toSheet - RISE;
      let wz = gz * toSheet + (pz < back ? (back - pz) * 2 : pz > front ? (front - pz) * 2 : 0);
      for (const wave of waves) {
        const g = stir * Math.sin(wave.k[0] * px + wave.k[1] * py + wave.k[2] * pz - wave.w * t + wave.phase);
        wx += wave.e[0] * g;
        wy += wave.e[1] * g;
        wz += wave.e[2] * g;
      }
      const pull = Math.min(1, drag[i] * DT);
      vx[i] += (wx - vx[i]) * pull;
      vy[i] += (wy - vy[i]) * pull;
      vz[i] += (wz - vz[i]) * pull;
      x[i] += vx[i] * DT;
      y[i] += vy[i] * DT;
      z[i] += vz[i] * DT;
    }
  }

  /** Where grain i was as it left, with its speed: a block starts from one. */
  leftFrom(i) {
    return this.left.get(i);
  }

  draw(raster, t) {
    this.advance(t);
    const lag = Math.max(0, t - this.time);
    const appear = smooth(span(t, CAUGHT, T.gather[0] + 0.35));
    // What waits round the key settles darker as it closes in, so the red key it builds stands out from it;
    // the grains on their way in stay bright.
    const settle = 1 - 0.5 * smooth(span(t, T.build[0] - 0.2, T.build[0] + 0.9));
    // And thinner still behind the key once it is being built, so its first blocks show against it.
    const clear = smooth(span(t, T.build[0], T.build[0] + 0.4));
    for (let i = 0; i < this.x.length; i++) {
      if (this.leaves[i] <= t) {
        this.drawFlying(raster, i, t);
        continue;
      }
      const k =
        settle * (i < this.blasted ? 1 : this.far[i] ? appear : smooth(span(t, this.born[i], this.born[i] + 0.3)));
      if (k <= 0) continue;
      this.drawGrain(
        raster,
        [this.x[i] + this.vx[i] * lag, this.y[i] + this.vy[i] * lag, this.z[i] + this.vz[i] * lag],
        [this.vx[i], this.vy[i], this.vz[i]],
        this.size[i],
        this.shade[i] * k,
        clear,
      );
    }
    for (const piece of this.near) this.drawNear(raster, piece, t);
  }

  /** A grain on its way to its block: a curve on from its own speed, faster as it closes. */
  drawFlying(raster, i, t) {
    if (t >= this.arrives[i]) return;
    const from = this.left.get(i);
    if (!from) return;
    const span0 = this.arrives[i] - this.leaves[i];
    const u = clamp01((t - this.leaves[i]) / span0);
    const to = this.blockAt(this.to[i], t);
    if (!to) return;
    const c = [from[0] + (from[3] * span0) / 2, from[1] + (from[4] * span0) / 2, from[2] + (from[5] * span0) / 2];
    const at = [0, 1, 2].map((k) => (1 - u) ** 2 * from[k] + 2 * u * (1 - u) * c[k] + u * u * to[k]);
    const later = Math.min(1, u + 0.02);
    const ahead = [0, 1, 2].map(
      (k) => (1 - later) ** 2 * from[k] + 2 * later * (1 - later) * c[k] + later * later * to[k],
    );
    const velocity = ahead.map((v, k) => (v - at[k]) / (0.02 * span0));
    this.drawGrain(raster, at, velocity, this.size[i] * mix(1, 0.7, u), this.shade[i]);
  }

  /** A grain tearing past the lens: straight across the frame in a few frames, streaked along its way. */
  drawNear(raster, piece, t) {
    const age = (t - piece.at) / FRAME;
    if (age < 0 || age > piece.frames) return;
    const length = 1500;
    const along = length * (age / piece.frames - 0.5);
    const [ux, uy] = piece.way.map((v) => v / Math.hypot(...piece.way));
    const k = piece.shade;
    const trail = Math.min(150, (length / piece.frames) * 0.4);
    const at = [piece.middle[0] + ux * along, piece.middle[1] + uy * along];
    const rgb = [RED[0] * k, RED[1] * k, RED[2] * k];
    raster.streak(at[0], at[1], ux, uy, trail, piece.size * 0.35, rgb);
    raster.square(at[0], at[1], piece.size * 0.6, rgb);
  }

  /**
   * A grain at a point (line units), red, larger the nearer, drawn along its way over half a frame; by
   * `clear`, 0 to 1, dimmer behind the key.
   */
  drawGrain(raster, [x, y, z], [vx, vy, vz], size, k, clear = 0) {
    const d = this.cam - z;
    if (d < 60) return;
    const s = this.focal / d;
    const [cx, cy] = this.key.vanish;
    const sx = cx + x * s;
    const sy = cy + y * s;
    if (sx < -200 || sy < -200 || sx > this.format.width + 200 || sy > this.format.height + 200) return;
    if (raster.hidden(sx, sy, d)) return;
    const side = Math.max(size * s, 1);
    // Far grains thin into a haze; the largest are dimmer, so nothing near the lens floods the frame.
    const haze = clamp01(0.55 + 0.8 * s);
    const behind = z < 0 ? clear * Math.exp(-(((sx - cx) / 420) ** 2) - ((sy - cy) / 300) ** 2) : 0;
    const light = k * haze * (side > 6 ? (6 / side) ** 0.45 : 1) * (1 - 0.6 * behind);
    if (light <= 0.02) return;
    const rgb = [RED[0] * light, RED[1] * light, RED[2] * light];
    const ux = vx * s + (x * s * vz) / d;
    const uy = vy * s + (y * s * vz) / d;
    const speed = Math.hypot(ux, uy);
    // A crisp grain with a thin trail behind it as the shutter sees it, the faster the longer; the nearer
    // grains only, so the far sand stays sand.
    const reach = s > 0.5 ? Math.min(speed * FRAME * 0.3, 10 + 30 * clamp01(s - 0.6)) : 0;
    if (reach > side * 1.5) raster.streak(sx, sy, ux / speed, uy / speed, reach, Math.max(0.6, side * 0.45), rgb);
    raster.square(sx, sy, side, rgb);
  }
}

const frameOf = (t) => (t - T.obliterate[0]) / FRAME;
