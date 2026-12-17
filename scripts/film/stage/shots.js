import { easeInOut, makeCamera, mix, rotation, span } from './camera.js';

// Film seconds where the picture changes hands; cues.json has the same times.
export const T = {
  scan: [0.6, 2.2],
  accepted: 2.5,
  regroup: [3.0, 4.4],
  turn: 5.0,
  dive: [5.5, 10],
  ciphertext: 7.0,
  decrypt: [8.5, 9.75],
  drop: 10,
  lock: 31,
  implode: [31.2, 33.2],
  locked: 33.5,
  end: 34,
  black: 37,
};

export function phaseAt(t) {
  if (t < T.dive[0]) return { name: t < T.regroup[0] ? 'print' : 'gather' };
  if (t < T.drop) return { name: 'dive', capture: { scene: 'recruiter', name: 'arrive', at: T.drop } };
  if (t < T.implode[0]) return { name: 'app', app: true };
  if (t < T.implode[1]) return { name: 'implode', capture: { scene: 'security', name: 'depart', at: T.implode[0] } };
  return { name: 'end' };
}

/** The camera that shows the app's window filling the frame: where the grain lands and leaves from. */
export function fillCamera(format) {
  return makeCamera({ z: format.focal, focal: format.focal });
}

function planeScale(format) {
  return Math.min(format.width / format.window.width, format.height / format.window.height);
}

/** A framing: `center` (app CSS px) seen at `zoom` (1 = fill), placed at `at` (frame fractions), turned by `tilt`. */
export function framingCamera(format, { center, zoom, at = [0.5, 0.5], tilt = [0, 0, 0] }) {
  const s = planeScale(format);
  const target = [(center[0] - format.window.width / 2) * s, (center[1] - format.window.height / 2) * s, 0];
  const distance = format.focal / zoom;
  const r = rotation(tilt[0], tilt[1], tilt[2]);
  return makeCamera({
    x: target[0] + r[2] * distance,
    y: target[1] + r[5] * distance,
    z: target[2] + r[8] * distance,
    yaw: tilt[0],
    pitch: tilt[1],
    roll: tilt[2],
    focal: format.focal,
    shift: [(at[0] - 0.5) * format.width, (at[1] - 0.5) * format.height],
  });
}

/** Between keyframes `[time, framing, ease?]`: a repeated time is a cut. */
export function framingAt(keys, t) {
  let index = keys.findIndex(([time]) => time > t);
  if (index === -1) index = keys.length;
  const before = keys[Math.max(index - 1, 0)];
  const after = keys[Math.min(index, keys.length - 1)];
  if (before === after || after[0] === before[0]) return before[1];
  const u = (after[2] ?? easeInOut)(span(t, before[0], after[0]));
  const a = before[1];
  const b = after[1];
  const lerp = (x = [0, 0, 0], y = [0, 0, 0]) => x.map((value, i) => mix(value, y[i], u));
  return {
    center: lerp(a.center, b.center),
    zoom: Math.exp(mix(Math.log(a.zoom), Math.log(b.zoom), u)),
    at: lerp(a.at ?? [0.5, 0.5], b.at ?? [0.5, 0.5]),
    tilt: lerp(a.tilt, b.tilt),
  };
}

export function appCamera(format, scene, t) {
  const keys = format.shots[scene.id];
  return framingCamera(format, framingAt(keys, t));
}
