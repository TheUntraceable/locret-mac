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
}
