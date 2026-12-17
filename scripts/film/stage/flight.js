import { makeCamera, mix, smooth, span } from './camera.js';
import { HALF_DEPTH, KEY_AIM } from './keycloud.js';
import { T } from './shots.js';

// The grain's camera, from the first frame to the drop and from the lock to the end: square on, looking
// down one straight line (the world's z axis) and moving only along it, forward as far as the window and
// straight back after the lock, its speed changing only smoothly. Everything it sees is laid along that
// line: the print below it, tilted so that the line dips towards it; the key standing on the print; the
// field of ciphertext behind the key; and the window face on at the far end.

const cache = new WeakMap();

export function lineOf(format) {
  if (!cache.has(format)) cache.set(format, buildLine(format));
  return cache.get(format);
}

/**
 * ∫ of a velocity that eases up from rest over `rise` seconds and back down over the last `fall`, to `rest`
 * of its top speed.
 */
function glide(from, to, rise, fall, rest) {
  const steps = 4000;
  const table = new Float64Array(steps + 1);
  const speed = (t) => smooth(span(t, from, from + rise)) * (1 - (1 - rest) * smooth(span(t, to - fall, to)));
  for (let i = 1; i <= steps; i++) {
    const [a, b] = [from + ((i - 1) * (to - from)) / steps, from + (i * (to - from)) / steps];
    table[i] = table[i - 1] + ((speed(a) + speed(b)) / 2) * (b - a);
  }
  return (t) => {
    const f = span(t, from, to) * steps;
    const i = Math.min(Math.floor(f), steps - 1);
    return mix(table[i], table[i + 1], f - i);
  };
}

function buildLine(format) {
  const { line, key, focal, end, dive, print } = format;
  const { unit } = key;
  const [c, s] = [Math.cos(line.tilt), Math.sin(line.tilt)];
  const landing = line.landing * unit;
  // Over the print at a steady speed, slowing as the key lights, at rest as it lands square on.
  const slowing = [T.accepted - 0.3, T.turn];
  const settle = slowing[1] - slowing[0];
  const ahead = (t) => {
    if (t >= slowing[1]) return 0;
    const u = span(t, slowing[0], slowing[1]);
    const tail = settle * (0.5 - u + u ** 3 - u ** 4 / 2);
    return line.speed * (tail + Math.max(slowing[0] - t, 0));
  };
  // Through the key's face as the ciphertext is seen, on through the field, slowing to the first app
  // shot's push, square on the window and as far short of filling the frame with it as that push starts.
  // The slowing comes after the ciphertext, so the speed does not depend on where it ends.
  const flight = (rest) => glide(T.dive[0], T.drop, 1.25, 0.75, rest);
  const face = HALF_DEPTH * unit;
  const speed = (landing - face) / flight(0)(T.ciphertext);
  const fillDistance = focal * dive.window;
  const push = flight((fillDistance * format.push) / (T.type[0] - T.drop) / speed);
  const arrival = landing - speed * push(T.drop);
  const window = arrival - fillDistance * (1 + format.push);
  const fill = window + fillDistance;
  const departure = (focal * unit) / end.keyUnit;
  const z = (t) => {
    if (t <= T.dive[0]) return landing + ahead(t);
    if (t < T.implode[0]) return landing - speed * push(Math.min(t, T.drop));
    const v = span(t, T.implode[0], T.implode[1]);
    return mix(fill, departure, v ** 3 * (10 - 15 * v + 6 * v * v));
  };
  const ground = line.stand * unit;
  return {
    z,
    // World (the camera's axes) to the print's level and back: a turn about x by the tilt.
    toGround: ([x, y, w]) => [x, c * y - s * w, s * y + c * w],
    toWorld: ([x, y, w]) => [x, c * y + s * w, -s * y + c * w],
    groundRotation: [1, 0, 0, 0, c, -s, 0, s, c],
    ground,
    tilt: line.tilt,
    // Print units to the ground frame: the core under the key's aim, `h` above the print's level.
    fromPrint: (u, v, h = 0) => [u - print.core[0], ground - h, v - print.core[1]],
    // Where the key's face has its origin: for the dive with its aim on the line, and for the end card
    // where the lock screen has it.
    diveKey: [-KEY_AIM[0] * unit, KEY_AIM[1] * unit, 0],
    endKey: [(end.key[0] * departure) / focal, (end.key[1] * departure) / focal, 0],
    arrival,
    window,
    face,
  };
}

export function grainCamera(format, t) {
  return makeCamera({ z: lineOf(format).z(t), focal: format.focal });
}

/**
 * Key face coordinates (key units, from the aim) to world, `e` of the way through standing up: lying on the
 * print's crests round the core, top away from the camera, then turned up about the frame's x axis and
 * lifted, so at 1 it stands on the line square to the camera.
 */
export function riseFrame(format, e) {
  const { toWorld, ground } = lineOf(format);
  const { unit } = format.key;
  const angle = e * (Math.PI / 2 - format.line.tilt);
  const up = [0, -Math.sin(angle), -Math.cos(angle)];
  const out = [0, -Math.cos(angle), Math.sin(angle)];
  const pivot = [0, mix(ground - format.print.relief, 0, e), 0];
  return ([x, y, z]) =>
    toWorld([
      pivot[0] + unit * x,
      pivot[1] + unit * (y * up[1] + z * out[1]),
      pivot[2] + unit * (y * up[2] + z * out[2]),
    ]);
}
