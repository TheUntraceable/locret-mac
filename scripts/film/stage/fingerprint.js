import { fbm, seeded } from './random.js';

const smoothstep = (a, b, x) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/**
 * A fingertip's ridges as grain cells on the z = 0 plane, in the same cell grid as the key so the two read
 * as one material. Ridges are level lines of a distance field around an elongated core (a loop), bent by
 * noise, running out flat towards the crease, and broken by phase vortices: each one adds a ridge ending
 * or a fork where it sits, which is what makes a pattern of lines read as a print and not a target.
 */
export function fingerprint(format) {
  const { grain, print, width, height } = format;
  const half = print.height / 2;
  const random = seeded(1847);
  const minutiae = Array.from({ length: 26 }, () => ({
    x: (random() * 2 - 1) * 0.55,
    y: (random() * 2 - 1) * 0.85,
    charge: random() < 0.5 ? -1 : 1,
  }));
  const period = 1 / 21;
  const cells = [];
  const [cx, cy] = print.center;
  const columns = Math.round(width / grain);
  const rows = Math.round(height / grain);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const x = (i + 0.5) * grain - width / 2;
      const y = (j + 0.5) * grain - height / 2;
      const px = (x - cx) / half;
      const py = (y - cy) / half;
      // The outline: a fingertip, round at the top, a little flatter where it meets the crease.
      const ry = py < 0 ? 1 : 0.96;
      const outline = Math.hypot(px / 0.7, py / ry) + 0.12 * Math.max(0, py - 0.55) ** 2;
      const edge = outline + 0.07 * (fbm(px * 3.1, py * 3.1, 3) - 0.5);
      const mask = smoothstep(1.0, 0.84, edge);
      if (mask <= 0) continue;
      const wx = px + 0.07 * (fbm(px * 1.7 + 4, py * 1.7, 1) - 0.5);
      const wy = py + 0.07 * (fbm(px * 1.7, py * 1.7 + 9, 2) - 0.5);
      // Distance to the core: a short vertical segment, so the innermost ridges make a loop.
      const sy = Math.min(Math.max(wy, -0.3), 0.02);
      const ring = Math.hypot(wx * 1.08, (wy - sy) * 0.92);
      // Below the delta the ridges run nearly level across the finger.
      const level = 0.62 + (wy - 0.42) * 1.05 + 0.08 * wx * wx;
      const toLevel = smoothstep(0.38, 0.72, wy + 0.22 * Math.abs(wx));
      let phase = ring + (level - ring) * toLevel;
      for (const m of minutiae) phase += ((m.charge * Math.atan2(wy - m.y, wx - m.x)) / (2 * Math.PI)) * period;
      const ridge = 0.5 + 0.5 * Math.cos((2 * Math.PI * phase) / period);
      const pressure = (0.62 + 0.38 * (1 - Math.min(outline, 1) ** 2)) * (0.82 + 0.36 * fbm(px * 2.3, py * 2.3, 5));
      const shade = smoothstep(0.3, 0.85, ridge) * pressure * mask;
      if (shade < 0.06) continue;
      cells.push({ x, y, shade: Math.min(shade, 1), radius: outline, flicker: random() });
    }
  }
  return cells;
}
