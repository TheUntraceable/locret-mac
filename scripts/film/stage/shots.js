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
  fade: [36.4, 36.95],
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

/**
 * A framing given as a rectangle of the app (CSS px) to show: it and the caption under it, as one group, as
 * large as the format's picture area holds them and centred in it; `below` keeps room between the two
 * (for the voice). `drift` scales the block about its centre for a slow move. With `clip`, a list of
 * rectangles, only those parts of the window are shown, so a block is seen whole and nothing round it is
 * cut. Every framing says where the caption's line ends, in frame px.
 */
function resolve(format, framing) {
  const clip = framing.clip ?? [[0, 0, format.window.width, format.window.height]];
  const { caption } = format;
  if (!framing.rect) {
    return { at: [0.5, 0.5], tilt: [0, 0, 0], ...framing, clip, caption: caption.baseline * format.height };
  }
  const [x0, y0, x1, y1] = framing.rect;
  const [ax0, ay0, ax1, ay1] = format.area;
  const reserve = caption.gap + caption.size * caption.line + (framing.below ?? 0);
  const scale = Math.min((ax1 - ax0) / (x1 - x0), (ay1 - ay0 - reserve) / (y1 - y0));
  const height = (y1 - y0) * scale + reserve;
  const top = (ay0 + ay1 - height) / 2;
  return {
    center: framing.center ?? [(x0 + x1) / 2, (y0 + y1) / 2],
    zoom: (scale * (framing.drift ?? 1)) / planeScale(format),
    at: [(ax0 + ax1) / 2 / format.width, (top + ((y1 - y0) * scale) / 2) / format.height],
    tilt: framing.tilt ?? [0, 0, 0],
    clip,
    caption: top + height,
  };
}

/** Between keyframes `[time, framing, ease?]`: a repeated time is a cut. */
function framingAt(format, keys, t) {
  let index = keys.findIndex(([time]) => time > t);
  if (index === -1) index = keys.length;
  const before = keys[Math.max(index - 1, 0)];
  const after = keys[Math.min(index, keys.length - 1)];
  if (before === after || after[0] === before[0]) return resolve(format, before[1]);
  const u = (after[2] ?? easeInOut)(span(t, before[0], after[0]));
  const a = resolve(format, before[1]);
  const b = resolve(format, after[1]);
  const lerp = (x = [0, 0, 0], y = [0, 0, 0]) => x.map((value, i) => mix(value, y[i], u));
  return {
    center: lerp(a.center, b.center),
    zoom: Math.exp(mix(Math.log(a.zoom), Math.log(b.zoom), u)),
    at: lerp(a.at, b.at),
    tilt: lerp(a.tilt, b.tilt),
    clip: a.clip.length === b.clip.length ? a.clip.map((rect, i) => lerp(rect, b.clip[i])) : a.clip,
    caption: mix(a.caption, b.caption, u),
  };
}

/** How an app scene is framed at t: pass it to framingCamera; `clip` and `caption` as `resolve` gives them. */
export function appFraming(format, scene, t) {
  return framingAt(format, format.shots[scene.id], t);
}
