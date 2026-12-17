import cues from '../cues.json';
import { easeInOut, makeCamera, mix, span } from './camera.js';

const cue = (id) => cues.cues.find((entry) => entry.id === id);
const range = (id) => [cue(id).at, cue(id).until];

// Film seconds where the picture changes hands, all read from the cue sheet the sound is cut to.
export const T = {
  scan: range('scan-start'),
  accepted: cue('accepted').at,
  regroup: range('regroup'),
  turn: cue('key-turn').at,
  dive: range('dive'),
  ciphertext: cue('ciphertext').at,
  decrypt: range('decrypt'),
  drop: cue('drop').at,
  type: range('type-start'),
  wifi: cue('wifi-off').at,
  send: cue('send').at,
  works: cue('still-works').at,
  recall: cue('cut-recall').at,
  search: cue('cut-search').at,
  voice: cue('cut-voice').at,
  sealed: cue('cut-sealed').at,
  security: cue('cut-security').at,
  lock: cue('lock').at,
  implode: range('implode'),
  locked: cue('locked').at,
  end: cue('end-card').at,
  fade: [cues.duration - 0.6, cues.duration - 0.05],
  black: cues.duration,
};

/** After a beat of the key lying lit in the print, it stands up off it, square to the camera on the clunk. */
export const RISE = [T.accepted + 0.35, T.turn];

export function phaseAt(t) {
  if (t < RISE[0]) return { name: 'print' };
  if (t < T.turn) return { name: 'rise' };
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

/**
 * Where the camera stands to show `center` (app CSS px) at `zoom` (1 = fill), placed at `at` (frame
 * fractions): always square on, moved rather than shifted, so going from one framing to the next is a
 * straight move.
 */
function cameraAt(format, { center, zoom, at }) {
  const s = planeScale(format);
  const distance = format.focal / zoom;
  const reach = distance / format.focal;
  return [
    (center[0] - format.window.width / 2) * s - (at[0] - 0.5) * format.width * reach,
    (center[1] - format.window.height / 2) * s - (at[1] - 0.5) * format.height * reach,
    distance,
  ];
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
    return {
      pos: cameraAt(format, { at: [0.5, 0.5], ...framing }),
      clip,
      caption: caption.baseline * format.height,
      fade: framing.fade,
    };
  }
  const [x0, y0, x1, y1] = framing.rect;
  const [ax0, ay0, ax1, ay1] = format.area;
  const reserve = caption.gap + caption.size * caption.line + (framing.below ?? 0);
  const scale = Math.min((ax1 - ax0) / (x1 - x0), (ay1 - ay0 - reserve) / (y1 - y0));
  const height = (y1 - y0) * scale + reserve;
  const top = (ay0 + ay1 - height) / 2;
  return {
    pos: cameraAt(format, {
      center: framing.center ?? [(x0 + x1) / 2, (y0 + y1) / 2],
      zoom: (scale * (framing.drift ?? 1)) / planeScale(format),
      at: [(ax0 + ax1) / 2 / format.width, (top + ((y1 - y0) * scale) / 2) / format.height],
    }),
    clip,
    caption: top + height,
    fade: framing.fade,
  };
}

/** Between keyframes `[time, framing]`: a repeated time is a cut. */
function framingAt(format, keys, t) {
  let index = keys.findIndex(([time]) => time > t);
  if (index === -1) index = keys.length;
  const before = keys[Math.max(index - 1, 0)];
  const after = keys[Math.min(index, keys.length - 1)];
  if (before === after || after[0] === before[0]) return resolve(format, before[1]);
  const u = easeInOut(span(t, before[0], after[0]));
  const a = resolve(format, before[1]);
  const b = resolve(format, after[1]);
  const lerp = (x, y) => x.map((value, i) => mix(value, y[i], u));
  return {
    pos: lerp(a.pos, b.pos),
    clip: a.clip.length === b.clip.length ? a.clip.map((rect, i) => lerp(rect, b.clip[i])) : a.clip,
    caption: mix(a.caption, b.caption, u),
    fade: a.fade,
  };
}

/** How far into its shot (from cut to cut) t is, 0 to 1, and whether the lock's pull back follows it. */
function shotAt(keys, scene, t) {
  const cuts = keys.filter(([time], i) => i > 0 && keys[i - 1][0] === time).map(([time]) => time);
  const bounds = [scene.from, ...cuts, scene.to];
  const next = Math.max(
    bounds.findIndex((time) => time > t),
    1,
  );
  return { u: span(t, bounds[next - 1], bounds[next]), last: bounds[next] === T.implode[0] };
}

/**
 * How an app scene is framed at t: its camera, the parts of the window shown, where the caption ends, and
 * how far (CSS px) the top and bottom of the first part fade out. Through every shot the camera also
 * pushes in at a steady speed, so no shot stands still, from `push` further back to the framing itself,
 * so nothing the framing shows is ever cut. The grain lands that far back for the first; the last comes
 * to rest, as the pull back starts from rest.
 */
export function appFraming(format, scene, t) {
  const keys = format.shots[scene.id];
  const { pos, clip, caption, fade } = framingAt(format, keys, t);
  const { u, last } = shotAt(keys, scene, t);
  const back = 1 + format.push * (last ? (1 - u) ** 2 : 1 - u);
  return {
    camera: makeCamera({ x: pos[0], y: pos[1], z: pos[2] * back, focal: format.focal }),
    clip,
    caption,
    fade,
  };
}
