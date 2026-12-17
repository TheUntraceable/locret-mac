export const SR = 48000;
const TAU = 2 * Math.PI;

export const secs = (t) => Math.round(t * SR);
export const db = (d) => 10 ** (d / 20);
export const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);

// One generator per sound, seeded by its name, so adding or retuning one sound never reshuffles another.
export function seeded(name) {
  let a = 2166136261;
  for (const ch of name) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  a >>>= 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const between = (rng, lo, hi) => lo + (hi - lo) * rng();
export const pick = (rng, list) => list[Math.floor(rng() * list.length)];

export function stereo(n) {
  return { l: new Float32Array(n), r: new Float32Array(n) };
}

// Equal power, scaled so a centred mono source keeps unity in each channel.
function panGains(pan) {
  const a = ((pan + 1) * Math.PI) / 4;
  return [Math.SQRT2 * Math.cos(a), Math.SQRT2 * Math.sin(a)];
}

export function place(dest, src, at, gain = 1, pan = 0) {
  const start = secs(at);
  const [gl, gr] = panGains(pan);
  const l = src.l ?? src;
  const r = src.r ?? src;
  const end = Math.min(l.length, dest.l.length - start);
  for (let i = Math.max(0, -start); i < end; i++) {
    dest.l[start + i] += l[i] * gain * gl;
    dest.r[start + i] += r[i] * gain * gr;
  }
}

export function biquad(type, hz, q = Math.SQRT1_2, gainDb = 0) {
  const w = (TAU * hz) / SR;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const A = 10 ** (gainDb / 40);
  let b;
  let a;
  switch (type) {
    case 'lowpass':
      b = [(1 - cos) / 2, 1 - cos, (1 - cos) / 2];
      a = [1 + alpha, -2 * cos, 1 - alpha];
      break;
    case 'highpass':
      b = [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
      a = [1 + alpha, -2 * cos, 1 - alpha];
      break;
    case 'bandpass':
      b = [alpha, 0, -alpha];
      a = [1 + alpha, -2 * cos, 1 - alpha];
      break;
    case 'peak':
      b = [1 + alpha * A, -2 * cos, 1 - alpha * A];
      a = [1 + alpha / A, -2 * cos, 1 - alpha / A];
      break;
    case 'highshelf': {
      const s = 2 * Math.sqrt(A) * alpha;
      b = [A * (A + 1 + (A - 1) * cos + s), -2 * A * (A - 1 + (A + 1) * cos), A * (A + 1 + (A - 1) * cos - s)];
      a = [A + 1 - (A - 1) * cos + s, 2 * (A - 1 - (A + 1) * cos), A + 1 - (A - 1) * cos - s];
      break;
    }
    default:
      throw new Error(`unknown filter ${type}`);
  }
  return { b0: b[0] / a[0], b1: b[1] / a[0], b2: b[2] / a[0], a1: a[1] / a[0], a2: a[2] / a[0] };
}

export function filter(buf, c) {
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = c.b0 * x + z1;
    z1 = c.b1 * x - c.a1 * y + z2;
    z2 = c.b2 * x - c.a2 * y;
    buf[i] = y;
  }
  return buf;
}

// Topology-preserving state variable filter: stays stable and click-free while its cutoff moves every sample.
export function svf(buf, cutoff, q = Math.SQRT1_2, mode = 'low') {
  const hz = typeof cutoff === 'function' ? cutoff : () => cutoff;
  const k = 1 / q;
  let ic1 = 0;
  let ic2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const g = Math.tan((Math.PI * Math.min(Math.max(hz(i), 10), SR * 0.45)) / SR);
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = buf[i] - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    buf[i] = mode === 'low' ? v2 : mode === 'band' ? v1 : buf[i] - k * v1 - v2;
  }
  return buf;
}

function blep(t, dt) {
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

export function saw(n, hz, phase = 0) {
  const out = new Float32Array(n);
  const f = typeof hz === 'function' ? hz : () => hz;
  let ph = phase;
  for (let i = 0; i < n; i++) {
    const dt = f(i) / SR;
    out[i] = 2 * ph - 1 - blep(ph, dt);
    ph += dt;
    if (ph >= 1) ph -= 1;
  }
  return out;
}

export function noise(rng, n) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = rng() * 2 - 1;
  return out;
}

export function saturate(buf, drive) {
  const norm = Math.tanh(drive);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.tanh(buf[i] * drive) / norm;
  return buf;
}

export function scale(buf, gain) {
  for (let i = 0; i < buf.length; i++) buf[i] *= gain;
  return buf;
}

export function fade(buf, inSecs, outSecs) {
  const a = secs(inSecs);
  const b = secs(outSecs);
  for (let i = 0; i < a && i < buf.length; i++) buf[i] *= Math.sin(((i / a) * Math.PI) / 2) ** 2;
  for (let i = 0; i < b && i < buf.length; i++) buf[buf.length - 1 - i] *= Math.sin(((i / b) * Math.PI) / 2) ** 2;
  return buf;
}

export function hann(i, n) {
  return Math.sin((Math.PI * i) / n) ** 2;
}

export const smooth = (x) => x * x * (3 - 2 * x);
export const ramp = (t, from, to) => Math.min(1, Math.max(0, (t - from) / (to - from)));

// Events of a Poisson process whose rate follows the music; grains placed on a grid sound mechanical.
export function scatter(rng, from, to, rate) {
  const times = [];
  let t = from;
  while (t < to) {
    times.push(t);
    t += -Math.log(1 - rng()) / Math.max(rate(t), 1e-3);
  }
  return times;
}

function allpass(len, g) {
  const buf = new Float32Array(len);
  let pos = 0;
  return (x) => {
    const d = buf[pos];
    const v = x + g * d;
    buf[pos] = v;
    pos = pos + 1 === len ? 0 : pos + 1;
    return d - g * v;
  };
}

const FDN_MS = [29.7, 37.1, 41.1, 43.7, 53.3, 59.9, 67.1, 73.9];
const OUT_L = [1, 1, -1, -1, 1, 1, -1, -1];
const OUT_R = [1, -1, 1, -1, 1, -1, 1, -1];

// Eight-line feedback delay network with a Householder matrix: dense, colourless tails without the flutter
// of a Schroeder comb bank. Damping sits inside the loop so highs die faster than lows, as in a real room.
export function reverb(input, { rt60, predelay = 0.02, damping = 6000, size = 1 }) {
  const n = input.l.length;
  const out = stereo(n);
  const lines = FDN_MS.map((ms) => {
    const len = Math.round((ms * size * SR) / 1000);
    return { buf: new Float32Array(len), pos: 0, len, g: 10 ** ((-3 * len) / (SR * rt60)), lp: 0 };
  });
  const damp = Math.exp((-TAU * damping) / SR);
  const pre = secs(predelay);
  const diffL = [allpass(229, 0.7), allpass(173, 0.7), allpass(611, 0.6), allpass(447, 0.6)];
  const diffR = [allpass(241, 0.7), allpass(163, 0.7), allpass(593, 0.6), allpass(461, 0.6)];
  const y = new Float64Array(8);
  for (let i = 0; i < n; i++) {
    let xl = i >= pre ? input.l[i - pre] : 0;
    let xr = i >= pre ? input.r[i - pre] : 0;
    for (const ap of diffL) xl = ap(xl);
    for (const ap of diffR) xr = ap(xr);
    let sum = 0;
    for (let k = 0; k < 8; k++) {
      const line = lines[k];
      line.lp = line.buf[line.pos] * (1 - damp) + line.lp * damp;
      y[k] = line.lp * line.g;
      sum += y[k];
    }
    const h = sum / 4;
    let l = 0;
    let r = 0;
    for (let k = 0; k < 8; k++) {
      const line = lines[k];
      line.buf[line.pos] = y[k] - h + (k % 2 ? xr : xl) * 0.5;
      line.pos = line.pos + 1 === line.len ? 0 : line.pos + 1;
      l += OUT_L[k] * y[k];
      r += OUT_R[k] * y[k];
    }
    out.l[i] = l * 0.35;
    out.r[i] = r * 0.35;
  }
  return out;
}

// Echoes alternate sides and darken as they repeat, so they read as space rather than a copy of the note.
export function pingPong(input, { time, feedback, tone = 3500 }) {
  const n = input.length;
  const out = stereo(n);
  const len = secs(time);
  const bl = new Float32Array(len);
  const br = new Float32Array(len);
  const damp = Math.exp((-TAU * tone) / SR);
  let lpL = 0;
  let lpR = 0;
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const yl = bl[pos];
    const yr = br[pos];
    lpL = yl * (1 - damp) + lpL * damp;
    lpR = yr * (1 - damp) + lpR * damp;
    bl[pos] = input[i] + lpR * feedback;
    br[pos] = lpL * feedback;
    out.l[i] = yl;
    out.r[i] = yr;
    pos = pos + 1 === len ? 0 : pos + 1;
  }
  return out;
}
