// One camera for the grain (WebGL) and the app (CSS 3D), so the two line up exactly when one hands over
// to the other. World: x right, y down, z toward the viewer, in frame CSS px; the rest camera at
// (0, 0, focal) sees the z = 0 plane at 1:1.

export const clamp01 = (x) => Math.min(Math.max(x, 0), 1);
export const mix = (a, b, t) => a + (b - a) * t;
export const span = (t, from, to) => clamp01((t - from) / (to - from));
export const smooth = (x) => x * x * (3 - 2 * x);
/** Most of the way in the first eighth, then a long drift the rest of the way. */
export const punch = (x) => 0.86 * (1 - Math.exp(-x / 0.045)) + 0.14 * x;
export const easeInOut = (x) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);
export const easeOut = (x) => 1 - (1 - x) ** 3;
export const easeOutQuint = (x) => 1 - (1 - x) ** 5;
export const easeIn = (x) => x ** 3;

/** Rotation taking camera axes to world axes: yaw about y, then pitch about x, then roll about z. */
export function rotation(yaw, pitch, roll) {
  const [cy, sy, cp, sp, cr, sr] = [
    Math.cos(yaw),
    Math.sin(yaw),
    Math.cos(pitch),
    Math.sin(pitch),
    Math.cos(roll),
    Math.sin(roll),
  ];
  const Y = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
  const X = [1, 0, 0, 0, cp, -sp, 0, sp, cp];
  const Z = [cr, -sr, 0, sr, cr, 0, 0, 0, 1];
  return multiply(multiply(Y, X), Z);
}

function multiply(a, b) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++) out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return out;
}

export function makeCamera({ x = 0, y = 0, z, yaw = 0, pitch = 0, roll = 0, focal, shift = [0, 0] }) {
  return { pos: [x, y, z], rot: rotation(yaw, pitch, roll), focal, shift, flat: !yaw && !pitch && !roll };
}

/** A camera at `eye` looking along `forward`, with `up` towards the top of the frame, then rolled. */
export function lookCamera({ eye, forward, up, roll = 0, focal }) {
  const f = forward;
  const along = up[0] * f[0] + up[1] * f[1] + up[2] * f[2];
  let down = [f[0] * along - up[0], f[1] * along - up[1], f[2] * along - up[2]];
  const length = Math.hypot(...down);
  down = down.map((x) => x / length);
  const back = f.map((x) => -x);
  let right = [
    down[1] * back[2] - down[2] * back[1],
    down[2] * back[0] - down[0] * back[2],
    down[0] * back[1] - down[1] * back[0],
  ];
  const [c, s] = [Math.cos(roll), Math.sin(roll)];
  [right, down] = [right.map((x, i) => c * x + s * down[i]), down.map((x, i) => c * x - s * right[i])];
  return {
    pos: eye,
    rot: [right[0], down[0], back[0], right[1], down[1], back[1], right[2], down[2], back[2]],
    focal,
    shift: [0, 0],
    flat: false,
  };
}

/** World point to camera space: x right, y down, depth in front of the camera. */
export function toView(camera, p) {
  const [dx, dy, dz] = [p[0] - camera.pos[0], p[1] - camera.pos[1], p[2] - camera.pos[2]];
  const r = camera.rot;
  return [r[0] * dx + r[3] * dy + r[6] * dz, r[1] * dx + r[4] * dy + r[7] * dz, -(r[2] * dx + r[5] * dy + r[8] * dz)];
}

export function project(camera, p, width, height) {
  const [vx, vy, depth] = toView(camera, p);
  const k = camera.focal / depth;
  return [width / 2 + vx * k + camera.shift[0], height / 2 + vy * k + camera.shift[1], depth];
}

/** The world point at `depth` in front of the camera that lands on screen point (sx, sy). */
export function unproject(camera, sx, sy, depth, width, height) {
  const vx = ((sx - width / 2 - camera.shift[0]) * depth) / camera.focal;
  const vy = ((sy - height / 2 - camera.shift[1]) * depth) / camera.focal;
  const r = camera.rot;
  const v = [vx, vy, -depth];
  return [
    camera.pos[0] + r[0] * v[0] + r[1] * v[1] + r[2] * v[2],
    camera.pos[1] + r[3] * v[0] + r[4] * v[1] + r[5] * v[2],
    camera.pos[2] + r[6] * v[0] + r[7] * v[1] + r[8] * v[2],
  ];
}

/**
 * The CSS transform that shows a plane, placed in the world by `plane` (local CSS px to world: scale,
 * then offset), through `camera`. Flat cameras get a 2D matrix: Chromium rasterises 2D-scaled layers at
 * their on-screen size, but anything with perspective only at the device scale, which blurs a zoom.
 */
export function cssTransform(camera, plane, width, height) {
  const { scale, offset } = plane;
  if (camera.flat) {
    const k = camera.focal / (camera.pos[2] - offset[2]);
    const tx = width / 2 + (offset[0] - camera.pos[0]) * k + camera.shift[0];
    const ty = height / 2 + (offset[1] - camera.pos[1]) * k + camera.shift[1];
    return { perspective: false, shift: [0, 0], transform: `matrix(${k * scale}, 0, 0, ${k * scale}, ${tx}, ${ty})` };
  }
  // Local (u, v, 0) -> world -> camera view -> CSS space, whose eye sits at (W/2, H/2, focal). The
  // shift is applied after the projection, by the caller, as a 2D translate around the whole view.
  const r = camera.rot;
  const [vx, vy, depth] = toView(camera, offset);
  const origin = [vx + width / 2, vy + height / 2, camera.focal - depth];
  const columns = [r[0], r[1], r[2], 0, r[3], r[4], r[5], 0].map((v) => v * scale);
  columns.push(0, 0, 1, 0, origin[0], origin[1], origin[2], 1);
  return {
    perspective: true,
    shift: camera.shift,
    transform: `matrix3d(${columns.map((v) => v.toFixed(6)).join(',')})`,
  };
}
