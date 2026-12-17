// One canvas over the app for everything that is not the app: the mark, the particles, the key, the field
// and the dark round the window while it forms. Drawn on the CPU, pixel by pixel, so a frame depends on its
// time alone. Positions are frame CSS px; the buffer is at the render's scale.

export class Raster {
  constructor(host, format, scale) {
    this.scale = scale;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'raster';
    this.width = Math.round(format.width * scale);
    this.height = Math.round(format.height * scale);
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    host.append(this.canvas);
    this.context = this.canvas.getContext('2d');
    this.image = this.context.createImageData(this.width, this.height);
    this.data = this.image.data;
  }

  /** Forgets what is nearest: solid things drawn after this hide only one another. */
  clearDepth() {
    this.depth ??= new Float32Array(this.width * this.height);
    this.depth.fill(Number.POSITIVE_INFINITY);
  }

  hide() {
    this.canvas.style.visibility = 'hidden';
  }

  /** Opaque black, or with `cover` (0 to 1) black that far over what lies under the canvas. */
  clear(cover = 1) {
    const { data } = this;
    data.fill(0);
    const alpha = Math.round(255 * cover);
    for (let i = 3; i < data.length; i += 4) data[i] = alpha;
  }

  /** Sets how much of what is under the canvas a rectangle (frame px) hides, where nothing is drawn yet. */
  cover(x0, y0, x1, y1, amount) {
    const { data, width, scale } = this;
    const alpha = Math.round(255 * amount);
    const [c0, c1] = [Math.max(0, Math.round(x0 * scale)), Math.min(width, Math.round(x1 * scale))];
    const [r0, r1] = [Math.max(0, Math.round(y0 * scale)), Math.min(this.height, Math.round(y1 * scale))];
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        const o = (r * width + c) * 4;
        if (data[o] === 0 && data[o + 1] === 0 && data[o + 2] === 0) data[o + 3] = alpha;
      }
    }
  }

  show() {
    this.canvas.style.visibility = 'visible';
    this.context.putImageData(this.image, 0, 0);
  }

  /** Lightens one buffer pixel to `rgb` (0-255 floats); the lighter of the two wins, so nothing adds up to white. */
  pixel(c, r, red, green, blue) {
    const o = (r * this.width + c) * 4;
    const { data } = this;
    if (red > data[o]) data[o] = red;
    if (green > data[o + 1]) data[o + 1] = green;
    if (blue > data[o + 2]) data[o + 2] = blue;
    data[o + 3] = 255;
  }

  /**
   * A solid square grain `side` frame px across, centred on (x, y). Large ones are shaded as matter: lit
   * along the top and left, in shadow along the bottom and right.
   */
  square(x, y, side, [red, green, blue]) {
    const { scale, width, height } = this;
    const px = side * scale;
    const c0 = Math.round(x * scale - px / 2);
    const r0 = Math.round(y * scale - px / 2);
    const n = Math.max(1, Math.round(px));
    if (c0 >= width || r0 >= height || c0 + n <= 0 || r0 + n <= 0) return;
    const edge = n >= 8 ? Math.max(1, Math.round(n * 0.12)) : 0;
    for (let i = Math.max(0, -r0); i < n && r0 + i < height; i++) {
      for (let j = Math.max(0, -c0); j < n && c0 + j < width; j++) {
        let k = 1;
        if (edge) {
          if (i < edge || j < edge) k = 1.12;
          else if (i >= n - edge || j >= n - edge) k = 0.62;
        }
        this.pixel(c0 + j, r0 + i, red * k, green * k, blue * k);
      }
    }
  }

  /** A square grain of a solid thing at `depth` from the eye: drawn where nothing nearer is, over what is there. */
  solid(x, y, side, [red, green, blue], depth) {
    const { scale, width, height, data } = this;
    const px = side * scale;
    const c0 = Math.round(x * scale - px / 2);
    const r0 = Math.round(y * scale - px / 2);
    const n = Math.max(1, Math.round(px));
    for (let r = Math.max(0, r0); r < Math.min(height, r0 + n); r++) {
      for (let c = Math.max(0, c0); c < Math.min(width, c0 + n); c++) {
        const i = r * width + c;
        if (depth >= this.depth[i]) continue;
        this.depth[i] = depth;
        data[i * 4] = red;
        data[i * 4 + 1] = green;
        data[i * 4 + 2] = blue;
        data[i * 4 + 3] = 255;
      }
    }
  }

  /** Whether a point at `depth` from the eye is hidden by something solid there. */
  hidden(x, y, depth) {
    const c = Math.floor(x * this.scale);
    const r = Math.floor(y * this.scale);
    if (c < 0 || r < 0 || c >= this.width || r >= this.height) return false;
    return this.depth[r * this.width + c] < depth;
  }

  /**
   * A face of a solid: the parallelogram from `corner` along `u` and `v` (frame px) at `depth`, coloured
   * per point by `paint(u, v, edge)`, where u and v run 0 to 1 across it and edge is how many frame px
   * the point is from its nearest side; null leaves the point undrawn.
   */
  face([x0, y0], [ux, uy], [vx, vy], depth, paint) {
    const { scale, width, height, data } = this;
    const det = ux * vy - uy * vx;
    if (Math.abs(det) < 1e-6) return;
    const xs = [x0, x0 + ux, x0 + vx, x0 + ux + vx];
    const ys = [y0, y0 + uy, y0 + vy, y0 + uy + vy];
    const c0 = Math.max(0, Math.floor(Math.min(...xs) * scale));
    const c1 = Math.min(width - 1, Math.ceil(Math.max(...xs) * scale));
    const r0 = Math.max(0, Math.floor(Math.min(...ys) * scale));
    const r1 = Math.min(height - 1, Math.ceil(Math.max(...ys) * scale));
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    // Distance across the face from each pair of sides, per unit of u and v.
    const across = [Math.abs(det) / lv, Math.abs(det) / lu];
    for (let r = r0; r <= r1; r++) {
      const dy = (r + 0.5) / scale - y0;
      for (let c = c0; c <= c1; c++) {
        const dx = (c + 0.5) / scale - x0;
        const u = (dx * vy - dy * vx) / det;
        const v = (ux * dy - uy * dx) / det;
        if (u < 0 || u > 1 || v < 0 || v > 1) continue;
        const i = r * width + c;
        if (depth >= this.depth[i]) continue;
        const edge = Math.min(Math.min(u, 1 - u) * across[0], Math.min(v, 1 - v) * across[1]);
        const rgb = paint(u, v, edge);
        if (!rgb) continue;
        this.depth[i] = depth;
        data[i * 4] = rgb[0];
        data[i * 4 + 1] = rgb[1];
        data[i * 4 + 2] = rgb[2];
        data[i * 4 + 3] = 255;
      }
    }
  }

  /** A solid bar centred on (x, y), `length` along the unit direction (ux, uy) and `thickness` across it. */
  bar(x, y, ux, uy, length, thickness, [red, green, blue]) {
    const { scale, width, height } = this;
    const [hl, ht] = [(length * scale) / 2, (thickness * scale) / 2];
    const [cx, cy] = [x * scale, y * scale];
    const rx = Math.abs(ux) * hl + Math.abs(uy) * ht;
    const ry = Math.abs(uy) * hl + Math.abs(ux) * ht;
    const c0 = Math.max(0, Math.floor(cx - rx));
    const c1 = Math.min(width - 1, Math.ceil(cx + rx));
    const r0 = Math.max(0, Math.floor(cy - ry));
    const r1 = Math.min(height - 1, Math.ceil(cy + ry));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const dx = c + 0.5 - cx;
        const dy = r + 0.5 - cy;
        const along = dx * ux + dy * uy;
        const across = -dx * uy + dy * ux;
        if (Math.abs(along) <= hl && Math.abs(across) <= ht) this.pixel(c, r, red, green, blue);
      }
    }
  }

  /**
   * A grain as the shutter sees it moving: its head at (x, y), `thickness` across, and a trail `length`
   * frame px back along (ux, uy) that fades towards its tail.
   */
  streak(x, y, ux, uy, length, thickness, [red, green, blue]) {
    const { scale, width, height } = this;
    const [hl, ht] = [(length * scale) / 2, (thickness * scale) / 2];
    const [cx, cy] = [(x - (ux * length) / 2) * scale, (y - (uy * length) / 2) * scale];
    const rx = Math.abs(ux) * hl + Math.abs(uy) * ht;
    const ry = Math.abs(uy) * hl + Math.abs(ux) * ht;
    const c0 = Math.max(0, Math.floor(cx - rx));
    const c1 = Math.min(width - 1, Math.ceil(cx + rx));
    const r0 = Math.max(0, Math.floor(cy - ry));
    const r1 = Math.min(height - 1, Math.ceil(cy + ry));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const dx = c + 0.5 - cx;
        const dy = r + 0.5 - cy;
        const along = dx * ux + dy * uy;
        const across = -dx * uy + dy * ux;
        if (Math.abs(along) > hl || Math.abs(across) > ht) continue;
        const k = 0.12 + 0.88 * ((along + hl) / (2 * hl)) ** 2;
        this.pixel(c, r, red * k, green * k, blue * k);
      }
    }
  }
}
