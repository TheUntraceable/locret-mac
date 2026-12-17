import { biquad, db, filter, SR, secs } from './dsp.mjs';

// ITU-R BS.1770 K-weighting at 48 kHz, the coefficients the standard tabulates.
const K_SHELF = {
  b0: 1.53512485958697,
  b1: -2.69169618940638,
  b2: 1.19839281085285,
  a1: -1.69065929318241,
  a2: 0.73248077421585,
};
const K_HIGHPASS = { b0: 1, b1: -2, b2: 1, a1: -1.99004745483398, a2: 0.99007225036621 };

function kWeighted(ch) {
  return filter(filter(Float32Array.from(ch), K_SHELF), K_HIGHPASS);
}

function blockPowers(l, r) {
  const kl = kWeighted(l);
  const kr = kWeighted(r);
  const size = secs(0.4);
  const hop = secs(0.1);
  const powers = [];
  for (let s = 0; s + size <= kl.length; s += hop) {
    let sum = 0;
    for (let i = s; i < s + size; i++) sum += kl[i] * kl[i] + kr[i] * kr[i];
    powers.push(sum / size);
  }
  return powers;
}

const lufs = (power) => -0.691 + 10 * Math.log10(power);

export function integratedLoudness(l, r) {
  const powers = blockPowers(l, r).filter((p) => lufs(p) > -70);
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  const gate = lufs(mean(powers)) - 10;
  return lufs(mean(powers.filter((p) => lufs(p) > gate)));
}

const OVERSAMPLE = 4;
const TAPS = 12;

// Windowed-sinc interpolation at four times the rate, enough to see the inter-sample peaks a DAC or an
// encoder will reconstruct.
const POLYPHASE = (() => {
  const total = OVERSAMPLE * TAPS;
  const centre = (total - 1) / 2;
  const h = [];
  for (let k = 0; k < total; k++) {
    const x = (k - centre) / OVERSAMPLE;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (total - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (total - 1));
    h.push(sinc * w);
  }
  return Array.from({ length: OVERSAMPLE }, (_, p) => Array.from({ length: TAPS }, (_, j) => h[p + OVERSAMPLE * j]));
})();

function samplePeaks(l, r) {
  const n = l.length;
  const peaks = new Float32Array(n);
  for (const ch of [l, r]) {
    for (let i = 0; i < n; i++) {
      let m = Math.abs(ch[i]);
      for (const phase of POLYPHASE) {
        let y = 0;
        for (let j = 0; j < TAPS; j++) {
          const idx = i + TAPS / 2 - j;
          if (idx >= 0 && idx < n) y += ch[idx] * phase[j];
        }
        m = Math.max(m, Math.abs(y));
      }
      if (m > peaks[i]) peaks[i] = m;
    }
  }
  return peaks;
}

function movingMin(src, half) {
  const n = src.length;
  const out = new Float32Array(n);
  const deque = new Int32Array(n);
  let head = 0;
  let tail = 0;
  let next = 0;
  for (let i = 0; i < n; i++) {
    const hi = Math.min(n - 1, i + half);
    for (; next <= hi; next++) {
      while (tail > head && src[deque[tail - 1]] >= src[next]) tail--;
      deque[tail++] = next;
    }
    while (deque[head] < i - half) head++;
    out[i] = src[deque[head]];
  }
  return out;
}

// Look-ahead true-peak limiter. A centred moving minimum, released smoothly and then averaged over half its width,
// never lets the applied gain exceed what any sample in reach needs.
function limit(l, r, ceilingDb) {
  const ceiling = db(ceilingDb);
  const peaks = samplePeaks(l, r);
  const need = new Float32Array(l.length);
  for (let i = 0; i < need.length; i++) need[i] = Math.min(1, ceiling / Math.max(peaks[i], 1e-9));
  const half = secs(0.0015);
  const held = movingMin(need, half);
  const release = 1 - Math.exp(-1 / (SR * 0.08));
  let g = 1;
  for (let i = 0; i < held.length; i++) {
    g = Math.min(held[i], g + (1 - g) * release);
    held[i] = g;
  }
  const w = Math.floor(half / 2);
  let acc = 0;
  for (let i = -w; i <= w; i++) acc += held[Math.min(Math.max(i, 0), held.length - 1)];
  for (let i = 0; i < l.length; i++) {
    const gain = acc / (2 * w + 1);
    l[i] *= gain;
    r[i] *= gain;
    acc += held[Math.min(i + w + 1, held.length - 1)] - held[Math.max(i - w, 0)];
  }
}

// Slow, gentle bus compression that holds the sections together before the limiter only has to catch peaks.
function glue(l, r, { thresholdDb, ratio, attack, release }) {
  const a = Math.exp(-1 / (SR * attack));
  const rel = Math.exp(-1 / (SR * release));
  const det = Math.exp(-1 / (SR * 0.01));
  let power = 0;
  let gr = 0;
  for (let i = 0; i < l.length; i++) {
    power = det * power + (1 - det) * Math.max(l[i] * l[i], r[i] * r[i]);
    const level = 10 * Math.log10(power + 1e-12);
    const over = level - thresholdDb;
    const knee = 6;
    let want = 0;
    if (over > knee / 2) want = over * (1 - 1 / ratio);
    else if (over > -knee / 2) want = ((over + knee / 2) ** 2 / (2 * knee)) * (1 - 1 / ratio);
    gr = want > gr ? a * gr + (1 - a) * want : rel * gr + (1 - rel) * want;
    const g = db(-gr);
    l[i] *= g;
    r[i] *= g;
  }
}

export function master(mix, { targetLufs, ceilingDb }) {
  const { l, r } = mix;
  // Phones sum to mono and big speakers smear stereo bass; below 120 Hz everything is made mono.
  const side = new Float32Array(l.length);
  for (let i = 0; i < l.length; i++) side[i] = (l[i] - r[i]) / 2;
  filter(filter(side, biquad('highpass', 120, Math.SQRT1_2)), biquad('highpass', 120, Math.SQRT1_2));
  for (let i = 0; i < l.length; i++) {
    const m = (l[i] + r[i]) / 2;
    l[i] = m + side[i];
    r[i] = m - side[i];
  }
  for (const ch of [l, r]) filter(ch, biquad('highpass', 24, 0.7));
  const pre = db(-20 - integratedLoudness(l, r));
  for (let i = 0; i < l.length; i++) {
    l[i] *= pre;
    r[i] *= pre;
  }
  glue(l, r, { thresholdDb: -20, ratio: 2, attack: 0.02, release: 0.25 });
  let gain = db(targetLufs - integratedLoudness(l, r));
  let out;
  for (let pass = 0; pass < 4; pass++) {
    out = { l: Float32Array.from(l, (x) => x * gain), r: Float32Array.from(r, (x) => x * gain) };
    limit(out.l, out.r, ceilingDb);
    const measured = integratedLoudness(out.l, out.r);
    if (Math.abs(measured - targetLufs) < 0.05) break;
    gain *= db(targetLufs - measured);
  }
  return out;
}

export function encodeWav({ l, r }) {
  const n = l.length;
  const data = n * 2 * 3;
  const buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + data, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 6, 28);
  buf.writeUInt16LE(6, 32);
  buf.writeUInt16LE(24, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(data, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (const x of [l[i], r[i]]) {
      buf.writeIntLE(Math.round(Math.max(-1, Math.min(1, x)) * 8388607), o, 3);
      o += 3;
    }
  }
  return buf;
}
