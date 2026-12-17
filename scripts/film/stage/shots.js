import cues from '../cues.json';
import { makeCamera, mix, smooth, span } from './camera.js';

const cue = (id) => cues.cues.find((entry) => entry.id === id);
const range = (id) => [cue(id).at, cue(id).until];

// Film seconds where the picture changes hands, all read from the cue sheet the sound is cut to.
export const T = {
  touch: range('touch'),
  recoil: range('recoil'),
  obliterate: range('obliterate'),
  gather: range('gather'),
  build: range('build'),
  turn: cue('key-turn').at,
  admire: range('admire'),
  dive: range('dive'),
  face: cue('face').at,
  resolve: range('resolve'),
  hush: range('hush'),
  drop: cue('drop').at,
  type: range('type-start'),
  wifi: cue('wifi-off').at,
  send: cue('send').at,
  works: cue('still-works').at,
  recall: cue('cut-recall').at,
  search: cue('cut-search').at,
  voice: cue('cut-voice').at,
  sealed: cue('cut-sealed').at,
  seal: range('seal'),
  lock: cue('lock').at,
  implode: range('implode'),
  locked: cue('locked').at,
  end: cue('end-card').at,
  fade: [cues.duration - 0.6, cues.duration - 0.05],
  black: cues.duration,
};

/** When the storm's wind takes the blast: six frames in, while its grains are still braking. */
export const CAUGHT = T.obliterate[0] + 0.1;

export function phaseAt(t) {
  if (t < CAUGHT) return { name: 'mark' };
  if (t < T.dive[0]) return { name: 'key' };
  if (t < T.drop) return { name: 'dive', capture: { scene: 'recruiter', name: 'arrive', at: T.drop } };
  if (t < T.implode[0]) return { name: 'app', app: true };
  if (t < T.locked) return { name: 'implode', capture: { scene: 'sealed', name: 'depart', at: T.implode[0] } };
  return { name: 'end' };
}

/** The camera that shows the app's window filling the frame, as it is captured. */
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
 * (for the voice); `scale` (frame px per CSS px) sets its size instead. With `clip`, a list of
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
  const scale = framing.scale ?? Math.min((ax1 - ax0) / (x1 - x0), (ay1 - ay0 - reserve) / (y1 - y0));
  const height = (y1 - y0) * scale + reserve;
  const top = (ay0 + ay1 - height) / 2;
  return {
    pos: cameraAt(format, {
      center: framing.center ?? [(x0 + x1) / 2, (y0 + y1) / 2],
      zoom: scale / planeScale(format),
      at: [(ax0 + ax1) / 2 / format.width, (top + ((y1 - y0) * scale) / 2) / format.height],
    }),
    clip,
    caption: top + height,
    fade: framing.fade,
  };
}

/**
 * How an app scene is framed at t: one framing for the whole scene, pushed in at a steady speed from `push`
 * further back to the framing itself, so nothing it shows is ever cut; or, with `to`, moving to a second
 * framing. Either way it is one straight move of the camera, exponential in scale. A scene that `settles`
 * starts slowly and comes to rest at its end, as the pull back that follows starts from rest; with
 * `until`, it barely moves before then and makes nearly all its way after.
 */
export function appFraming(format, scene, t) {
  const shot = format.shots[scene.id];
  const a = resolve(format, shot.framing);
  const end = shot.to ? resolve(format, shot.to).pos : a.pos;
  const start = shot.to ? a.pos : [a.pos[0], a.pos[1], a.pos[2] * (1 + (shot.push ?? format.push))];
  const u = span(t, scene.from, scene.to);
  const rest = shot.until ? mix(smooth(u), smootherstep(span(t, shot.until, scene.to)), 0.95) : smooth(u);
  const e = shot.settles ? rest : u;
  // Along the straight line between the two, at the point where the scale has gone its share of the way.
  const z = start[2] ** (1 - e) * end[2] ** e;
  const along = start[2] === end[2] ? e : (start[2] - z) / (start[2] - end[2]);
  const pos = start.map((value, i) => mix(value, end[i], along));
  const clip = shot.clips ? shot.clips.findLast(([from]) => t >= from)[1] : a.clip;
  return {
    camera: makeCamera({ x: pos[0], y: pos[1], z: pos[2], focal: format.focal }),
    clip,
    caption: a.caption,
    fade: a.fade,
  };
}

const smootherstep = (x) => x * x * x * (x * (x * 6 - 15) + 10);
const STEP = 1 / 1000;

/** The camera that shows the app at `scale` screen px per app CSS px, app point p landing at scale * p + offset. */
function viewCamera(format, scale, offset) {
  const s = planeScale(format);
  return makeCamera({
    x: ((format.width / 2 - offset[0]) * s) / scale - (format.window.width / 2) * s,
    y: ((format.height / 2 - offset[1]) * s) / scale - (format.window.height / 2) * s,
    z: (s * format.focal) / scale,
    focal: format.focal,
  });
}

/**
 * A take with no cut: from the window as the flight leaves it, the camera creeps in at the speed it arrived
 * with, about `level`, and makes its moves on top of the creep. Each move is
 * a zoom about one fixed point, so a straight line for the camera, exponential in scale with a long soft
 * start and end; between moves the creep goes on about the last one's point, and the point itself slides
 * over only while a move is still starting, so no speed ever jumps. Over `still` the creep eases off, so
 * the reply's lines keep inside the frame. Each of `pans` moves the view `by` app CSS px down the app (up
 * if negative), with the same soft start and end; overlapping ones add. Scale only grows. Returned as a
 * table of [scale, x, y] every 1 ms.
 */
function buildTake(format, take) {
  const { drop } = format;
  const fill = planeScale(format);
  const scale0 = fill * drop.size;
  const offset0 = [
    format.width / 2 - (scale0 * format.window.width) / 2,
    format.height / 2 - (scale0 * format.window.height) / 2,
  ];
  // smootherstep's slope: a move's share of its change per unit of its time.
  const bump = (u) => 30 * u * u * (1 - u) * (1 - u);
  const index = (t) => Math.round((t - take.from) / STEP);
  const simulate = (fixed, starts) => {
    const table = [];
    let k = scale0;
    let [ox, oy] = offset0;
    for (let i = 0; take.from + i * STEP <= take.to + STEP; i++) {
      const t = take.from + i * STEP;
      table.push([k, ox, oy]);
      let rate = drop.creep * (1 - smootherstep(span(t, ...(take.still ?? [take.to, take.to]))));
      let point = take.level;
      for (const [m, move] of take.moves.entries()) {
        if (t < move.from) break;
        const u = span(t, move.from, move.to);
        const slide = smootherstep(span(u, 0, 0.25));
        const before = m === 0 ? take.level : take.moves[m - 1].at;
        point = [mix(before[0], fixed[m][0], slide), mix(before[1], fixed[m][1], slide)];
        // Once landed, the creep goes on about what the move landed on, so it holds its place.
        const settle = smootherstep(span(t, move.to, move.to + 0.6));
        point = [mix(point[0], move.at[0], settle), mix(point[1], move.at[1], settle)];
        const length = move.to - move.from;
        if (u < 1) rate += ((Math.log((move.scale * fill) / starts[m]) - drop.creep * length) * bump(u)) / length;
      }
      let pan = 0;
      for (const { from, to, by } of take.pans ?? []) {
        if (t >= from && t < to) pan += (by * k * bump(span(t, from, to))) / (to - from);
      }
      k += rate * k * STEP;
      ox += rate * (ox - point[0]) * STEP;
      oy += (rate * (oy - point[1]) - pan) * STEP;
    }
    return table;
  };
  // Each move's fixed point (frame px), corrected until the move lands its framing: `point` (app CSS px)
  // at `at` (frame px), at `scale` times the fill.
  const fixed = take.moves.map((move) => [...move.at]);
  const starts = take.moves.map(() => scale0);
  let table = simulate(fixed, starts);
  for (let pass = 0; pass < 12; pass++) {
    for (const [m, move] of take.moves.entries()) {
      starts[m] = table[index(move.from)][0];
      const [k, ox, oy] = table[index(move.to)];
      const r = k / starts[m];
      fixed[m][0] -= (k * move.point[0] + ox - move.at[0]) / (1 - r);
      fixed[m][1] -= (k * move.point[1] + oy - move.at[1]) / (1 - r);
    }
    table = simulate(fixed, starts);
  }
  return table;
}

const takes = new Map();

/** The take's camera at t, and the parts of the window it shows. */
export function takeFraming(format, scene, t) {
  const take = format.takes[scene.id];
  // The creep from the drop is about the frame's centre, so the camera never rises.
  const level = [format.width / 2, format.height / 2];
  if (!takes.has(scene.id)) takes.set(scene.id, buildTake(format, { ...take, level }));
  const table = takes.get(scene.id);
  const [k, ox, oy] = table[Math.min(table.length - 1, Math.max(0, Math.round((t - take.from) / STEP)))];
  const framing = { camera: viewCamera(format, k, [ox, oy]), caption: format.caption.baseline * format.height };
  const rect = take.clips?.findLast(([from]) => t >= from)?.[1] ?? [0, 0, format.window.width, format.window.height];
  if (!take.fade || t < take.fade.from) return { ...framing, clip: [rect] };
  const [x0, y0, x1, y1] = rect;
  // From the frame's top edge down, so the fade is there and not at the window's top.
  const top = Math.max(y0, -oy / k);
  return {
    ...framing,
    clip: [[x0, top, x1, y1]],
    fade: [take.fade.top * smooth(span(t, take.fade.from, take.fade.from + 0.3)), 0],
  };
}

/** How an app scene is framed at t: by its take if it has one, else by its shots. */
export function framingOf(format, scene, t) {
  return format.takes?.[scene.id] ? takeFraming(format, scene, t) : appFraming(format, scene, t);
}
