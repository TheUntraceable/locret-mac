// Sealing, as the film shows it: on the first frame of the sealed view, the chat that was on screen a
// frame before is grains in its place; they close in on the view's lock and land on its pixels, and the
// app's own lock shows from then on. Grains live in the app's CSS px, so they move with the camera.

import { mix, smooth, span } from './camera.js';
import { flightEase } from './flight.js';
import { hash2 } from './random.js';
import { T } from './shots.js';

const WHITE = [0xfc, 0xfc, 0xfc];
// Grains set off over the first part, each flying for FLIGHT, so the last is in as the cue ends.
const FLIGHT = 0.5;
const LEAVE = [T.seal[0], T.seal[1] - FLIGHT];
// The rest of the sealed view comes up under the grains as they clear.
const REVEAL = [T.seal[0] + 0.1, T.seal[0] + 0.5];

export class Seal {
  /** The frame before the cue: the chat, as captured, is what breaks up. */
  static BEFORE = T.seal[0] - 1 / 60;

  /**
   * `before` and `after` are the window captured filling the frame (ImageData) just before and just after
   * the seal; `area` is the chat's pane and `lock` the sealed view's lock, both [x0, y0, x1, y1] in app
   * CSS px; `fill` takes app CSS px to frame px in those captures.
   */
  constructor(format, before, after, area, lock, fill) {
    const sample = (image, u, v) => {
      const capture = image.width / format.width;
      const [x, y] = fill(u, v);
      const at = (Math.round(y * capture) * image.width + Math.round(x * capture)) * 4;
      return [image.data[at], image.data[at + 1], image.data[at + 2]];
    };
    this.area = area;
    this.lock = lock;
    const centre = [(lock[0] + lock[2]) / 2, (lock[1] + lock[3]) / 2];
    const angle = ([u, v]) => Math.atan2(v - centre[1], u - centre[0]);
    const targets = [];
    for (let v = lock[1]; v < lock[3]; v += 0.5) {
      for (let u = lock[0]; u < lock[2]; u += 0.5) {
        const rgb = sample(after, u, v);
        if (rgb[0] + rgb[1] + rgb[2] > 90) targets.push({ at: [u, v], rgb, angle: angle([u, v]) });
      }
    }
    // Every lit pixel of the chat goes; its dark ground only thinly, so the pane reads as matter.
    this.grains = [];
    for (let v = area[1]; v < area[3]; v += 1) {
      for (let u = area[0]; u < area[2]; u += 1) {
        const [r, g, b] = sample(before, u, v);
        const light = (r + g + b) / 765;
        const seed = u * 4099 + v * 7;
        if (hash2(seed, 1) > (light * 2) ** 2) continue;
        this.grains.push({
          from: [u, v],
          rgb: [r, g, b],
          white: WHITE.map((value) => value * mix(0.6, 1, Math.min(1, light * 1.5))),
          angle: angle([u, v]),
          leaves: mix(LEAVE[0], LEAVE[1], hash2(seed, 2)),
        });
      }
    }
    // Each grain to a pixel of the lock in its own direction from it, so no paths cross.
    targets.sort((a, b) => a.angle - b.angle);
    this.grains.sort((a, b) => a.angle - b.angle);
    for (const [i, grain] of this.grains.entries()) {
      grain.to = targets[Math.floor((i * targets.length) / this.grains.length)];
    }
  }

  static active(t) {
    return t >= T.seal[0] && t < T.seal[1] + 1 / 60;
  }

  /** Draws the grains at t through `toScreen` (app CSS px to frame px), hiding the app under them. */
  draw(raster, t, toScreen) {
    raster.clear(0);
    const [ax, ay] = toScreen(this.area[0], this.area[1]);
    const [bx, by] = toScreen(this.area[2], this.area[3]);
    const k = (bx - ax) / (this.area[2] - this.area[0]);
    for (const grain of this.grains) {
      const moved = span(t, grain.leaves, grain.leaves + FLIGHT);
      const u = flightEase(moved);
      const [sx, sy] = toScreen(mix(grain.from[0], grain.to.at[0], u), mix(grain.from[1], grain.to.at[1], u));
      // Each starts as the pixel it was and whitens as it goes; near the lock it takes the colour and size
      // of the pixel it lands on, so what gathers there is the lock itself.
      const whiten = span(moved, 0, 0.25);
      const settle = smooth(span(u, 0.8, 1));
      const rgb = [0, 1, 2].map((c) => mix(mix(grain.rgb[c], grain.white[c], whiten), grain.to.rgb[c], settle));
      raster.square(sx, sy, mix(Math.max(2, k), 0.7 * k, settle), rgb);
    }
    raster.cover(ax, ay, bx, by, 1 - smooth(span(t, ...REVEAL)));
    const [lx, ly] = toScreen(this.lock[0], this.lock[1]);
    const [mx, my] = toScreen(this.lock[2], this.lock[3]);
    raster.cover(lx, ly, mx, my, 1);
    raster.show();
  }
}
