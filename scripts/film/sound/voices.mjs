import {
  between,
  biquad,
  fade,
  filter,
  hann,
  midiHz,
  noise,
  reverb,
  SR,
  saturate,
  saw,
  scale,
  secs,
  stereo,
  svf,
} from './dsp.mjs';

const TAU = 2 * Math.PI;

// Tuned to F1, the key's root, so its tail never beats against the bass.
export function kick(rng, { hz = midiHz(29), vel = 1, decay = 0.28, punch = 1 } = {}) {
  const n = secs(decay * 7 + 0.03);
  const out = new Float32Array(n);
  const tick = filter(noise(rng, secs(0.012)), biquad('bandpass', 3000, 0.7));
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = hz * (1 + 2.4 * Math.exp(-t / 0.032) + 5 * punch * Math.exp(-t / 0.005));
    ph += (TAU * f) / SR;
    const amp = Math.min(1, t / 0.0005) * (t < 0.022 ? 1 : Math.exp(-(t - 0.022) / decay));
    out[i] = Math.sin(ph) * amp + (i < tick.length ? tick[i] * Math.exp(-t / 0.0016) * 0.9 * punch : 0);
  }
  saturate(out, 1.9);
  // The beater, added after the drive so it is not squashed: on a phone, which plays none of the body, this
  // knock is the kick.
  const beater = filter(noise(rng, secs(0.03)), biquad('highpass', 1400, 0.7));
  for (let i = 0; i < beater.length; i++) {
    const t = i / SR;
    out[i] += (beater[i] * 2.2 * Math.exp(-t / 0.0035) + Math.sin(TAU * 1100 * t) * 1.2 * Math.exp(-t / 0.007)) * punch;
  }
  return scale(fade(out, 0, 0.01), vel);
}

export function clap(rng, { vel = 1, decay = 0.12 } = {}) {
  const n = secs(0.5);
  const out = stereo(n);
  const offsets = [0, between(rng, 0.007, 0.01), between(rng, 0.016, 0.02), between(rng, 0.025, 0.03)];
  const last = offsets[3];
  // Mostly one noise in both channels, so the clap keeps its level when a phone folds it to mono.
  const common = noise(rng, n);
  for (const ch of [out.l, out.r]) {
    const own = noise(rng, n);
    const src = common.map((c, i) => c * 0.85 + own[i] * 0.5);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      let env = 0;
      for (let b = 0; b < 3; b++) if (t >= offsets[b]) env += Math.exp(-(t - offsets[b]) / 0.003) * 0.85;
      if (t >= last) env += Math.exp(-(t - last) / decay) * 0.7;
      ch[i] = src[i] * env;
    }
    filter(ch, biquad('bandpass', between(rng, 1250, 1450), 0.75));
    filter(ch, biquad('peak', 3800, 1.2, 5));
    filter(ch, biquad('lowpass', 11000, 0.7));
  }
  const f = midiHz(53);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const s = Math.sin(TAU * f * t * (1 + 0.4 * Math.exp(-t / 0.01))) * Math.exp(-t / 0.04) * 0.3;
    out.l[i] = (out.l[i] * 2.2 + s) * vel;
    out.r[i] = (out.r[i] * 2.2 + s) * vel;
  }
  fade(out.l, 0, 0.02);
  fade(out.r, 0, 0.02);
  return out;
}

// The 808's six detuned squares give metal; the noise and the shelving keep it from going glassy.
const HAT_PARTIALS = [205.3, 304.4, 369.6, 522.7, 540, 800];

export function hat(rng, { vel = 1, decay = 0.04, tone = 1 } = {}) {
  const n = secs(decay * 6 + 0.01);
  const out = new Float32Array(n);
  const phases = HAT_PARTIALS.map(() => rng());
  const mix = between(rng, 0.35, 0.55);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let s = 0;
    for (let k = 0; k < 6; k++) s += Math.sin(TAU * (HAT_PARTIALS[k] * 1.9 * tone * t + phases[k])) > 0 ? 1 : -1;
    const env = Math.min(1, t / 0.0004) * Math.exp(-t / decay);
    out[i] = ((s / 6) * (1 - mix) + (rng() * 2 - 1) * mix) * env;
  }
  filter(out, biquad('highpass', 6800, 0.7));
  filter(out, biquad('highpass', 6800, 0.7));
  filter(out, biquad('peak', 9500 * tone, 1.5, 4));
  filter(out, biquad('lowpass', 13500, 0.7));
  return scale(fade(out, 0, 0.004), vel * 1.6);
}

// Two-operator FM at an octave ratio keeps every partial harmonic, so the bell stays in tune with the chords;
// the index falls fast, so the attack glints and the tail is nearly a sine.
export function bell(rng, midi, { vel = 1, decay = 1.1, bright = 1 } = {}) {
  const f = midiHz(midi);
  const n = secs(decay * 6);
  const out = new Float32Array(n);
  const p = rng() * TAU;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const index = bright * 2 * Math.exp(-t / 0.15) + 0.15;
    const mod = Math.sin(TAU * 2 * f * t) * index;
    const a = Math.sin(TAU * f * t + mod);
    const b = Math.sin(TAU * f * 1.0023 * t + mod * 0.7 + p);
    const tine = Math.sin(TAU * 4 * f * t) * 0.12 * bright * Math.exp(-t / 0.05);
    const env = Math.min(1, t / 0.0015) * Math.exp(-t / decay);
    out[i] = ((a * 0.72 + b * 0.28) * env + tine * env) * vel;
  }
  return fade(saturate(out, 1.3), 0, 0.02);
}

export function pluck(rng, midi, { vel = 1, decay = 0.2, bright = 1 } = {}) {
  const f = midiHz(midi);
  const n = secs(decay * 6 + 0.02);
  const a = saw(n, f * 1.003, rng());
  const b = saw(n, f * 0.997, rng());
  for (let i = 0; i < n; i++) a[i] = (a[i] + b[i]) * 0.5;
  svf(a, (i) => 250 + 5200 * bright * Math.exp(-i / SR / 0.05), 0.9);
  for (let i = 0; i < n; i++) a[i] *= Math.min(1, i / SR / 0.0012) * Math.exp(-i / SR / decay) * vel;
  return fade(a, 0, 0.01);
}

// Two layers: a sine that carries the weight on big speakers, and a driven, filtered saw whose harmonics carry
// the bass line on a phone, which plays nothing below about 200 Hz.
export function bassNote(rng, midi, dur, { vel = 1, bright = 1 } = {}) {
  const f = midiHz(midi);
  const rel = 0.05;
  const n = secs(dur + rel);
  const env = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    env[i] =
      Math.min(1, t / 0.004) * (t < dur ? 1 : Math.exp(-(t - dur) / (rel / 4))) * (1 - 0.15 * Math.min(1, t / 0.6));
  }
  const sub = new Float32Array(n);
  for (let i = 0; i < n; i++) sub[i] = Math.sin(TAU * f * (i / SR)) * env[i];
  saturate(sub, 1.4);
  // Below about 60 Hz even the harmonics a phone can play are too high and too weak, so that layer goes up an octave.
  const fm = f < 60 ? 2 * f : f;
  const mid = saw(n, fm * 1.0035, rng());
  const mid2 = saw(n, fm * 0.9965, rng());
  for (let i = 0; i < n; i++) mid[i] = (mid[i] + mid2[i]) * 0.5;
  svf(mid, (i) => fm * 6 + 2500 * bright * Math.exp(-i / SR / 0.1), 1.1);
  saturate(mid, 2.2);
  filter(mid, biquad('highpass', 200, 0.7));
  for (let i = 0; i < n; i++) mid[i] *= env[i] * vel;
  scale(sub, vel);
  return { sub: fade(sub, 0, 0.005), mid: fade(mid, 0, 0.005) };
}

// A chord of detuned saw pairs per side, so the width comes from the voices themselves and folds to mono
// without cancelling. `cutoff` takes the time since the film's start so the filter's motion carries across chords.
export function padChord(rng, notes, dur, { start, cutoff, attack = 0.15, release = 0.5 } = {}) {
  const n = secs(dur + release * 6);
  const out = stereo(n);
  for (const [side, cents] of [
    [out.l, [-7, 4]],
    [out.r, [6, -5]],
  ]) {
    for (const m of notes) {
      const f = midiHz(m);
      for (const c of cents) {
        const drift = rng() * TAU;
        const rate = between(rng, 0.13, 0.31);
        const v = saw(n, (i) => f * 2 ** ((c + 2 * Math.sin(drift + (TAU * rate * i) / SR)) / 1200), rng());
        for (let i = 0; i < n; i++) side[i] += v[i];
      }
    }
    const t0 = secs(start);
    svf(side, (i) => cutoff((t0 + i) / SR), 0.8);
  }
  const norm = 1 / Math.sqrt(notes.length * 2);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const a = t < attack ? Math.sin(((t / attack) * Math.PI) / 2) ** 2 : 1;
    const e = a * (t < dur ? 1 : Math.exp(-(t - dur) / release)) * norm;
    out.l[i] *= e;
    out.r[i] *= e;
  }
  fade(out.l, 0, 0.02);
  fade(out.r, 0, 0.02);
  return out;
}

const MODES = [
  [612, 0.18, 0.25],
  [1187, 0.12, 0.17],
  [1730, 0.09, 0.12],
  [2481, 0.06, 0.08],
  [3622, 0.04, 0.05],
];

// The same metal ringing on after the hit, more slowly, so the key is still sounding as the push begins.
const RING = [
  [1187, 0.6, 0.05],
  [1730, 0.45, 0.035],
  [3622, 0.35, 0.02],
];

// The key reaching the end of the lock: a sub thud that drops an octave onto F1, the strike, a dense body of
// metal modes, a hard knock on top, then the latch catching 42 ms later and a short ring, all in a small room of
// its own so the same clunk can land twice unchanged.
export function clunk(rng) {
  const n = secs(1.8);
  const dry = stereo(n);
  const root = midiHz(29);
  const body = midiHz(41);
  const strike = filter(noise(rng, n), biquad('lowpass', 1800, 0.7));
  const latchAt = 0.042;
  const mass = Array.from({ length: 14 }, (_, k) => [
    380 * (k + 1) ** 0.83 * between(rng, 0.97, 1.03),
    between(rng, 0.08, 0.18),
  ]);
  for (const [ch, side] of [
    [dry.l, 0],
    [dry.r, 1],
  ]) {
    const phases = MODES.map(() => rng() * TAU);
    const massPhases = mass.map(() => rng() * TAU);
    const latchNoise = filter(noise(rng, n), biquad('highpass', 2500, 0.7));
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      ph += (TAU * root * (1 + Math.exp(-t / 0.045) + 1.8 * Math.exp(-t / 0.012))) / SR;
      let s = Math.sin(ph) * (Math.exp(-t / 0.16) + 0.32 * Math.exp(-t / 0.6)) * Math.min(1, t / 0.0006);
      mass.forEach(([f, tau], k) => {
        s += 0.11 * Math.sin(TAU * f * (1 + side * 0.004) * t + massPhases[k]) * Math.exp(-t / tau);
      });
      s += Math.sin(TAU * body * t) * 0.28 * Math.exp(-t / 0.16);
      s += strike[i] * 0.9 * Math.exp(-t / 0.011);
      MODES.forEach(([f, tau, a], k) => {
        s += a * Math.sin(TAU * f * (1 + side * 0.003) * t + phases[k]) * Math.exp(-t / tau) * Math.min(1, t / 0.0004);
      });
      if (t >= latchAt) {
        const u = t - latchAt;
        s += 0.4 * latchNoise[i] * Math.exp(-u / 0.003);
        s +=
          0.12 * Math.sin(TAU * 2930 * u) * Math.exp(-u / 0.03) + 0.1 * Math.sin(TAU * 4410 * u) * Math.exp(-u / 0.02);
        s += 0.25 * Math.sin(TAU * root * 2 * u) * Math.exp(-u / 0.06);
      }
      ch[i] = s;
    }
    saturate(ch, 1.6);
    // The knock goes on after the drive so it stays sharp: on a phone, which plays none of the sub, this is the hit.
    const knock = filter(noise(rng, secs(0.03)), biquad('highpass', 1500, 0.7));
    for (let i = 0; i < knock.length; i++) {
      const t = i / SR;
      ch[i] += knock[i] * 1.4 * Math.exp(-t / 0.0022) + Math.sin(TAU * 1350 * t) * 0.5 * Math.exp(-t / 0.006);
    }
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      for (const [f, tau, a] of RING) ch[i] += a * Math.sin(TAU * f * (1 + side * 0.003) * t) * Math.exp(-t / tau);
    }
  }
  const room = reverb(dry, { rt60: 0.5, predelay: 0.004, damping: 4500, size: 0.45 });
  for (let i = 0; i < n; i++) {
    dry.l[i] += room.l[i] * 0.5;
    dry.r[i] += room.r[i] * 0.5;
  }
  fade(dry.l, 0, 0.3);
  fade(dry.r, 0, 0.3);
  return dry;
}

export function click(rng, { hz = 3500, vel = 1, body = 0.4, decay = 0.0008 } = {}) {
  const n = secs(0.06);
  const out = filter(noise(rng, n), biquad('bandpass', hz, 1.4));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    out[i] = (out[i] * 3 * Math.exp(-t / decay) + Math.sin(TAU * hz * 0.5 * t) * body * Math.exp(-t / 0.005)) * vel;
  }
  return fade(out, 0, 0.01);
}

const FORMANTS = [
  [730, 6, 1],
  [1090, 8, 0.5],
  [2440, 10, 0.28],
];

// A sung "ah": a buzzing source through three formant filters, with vibrato only after the note has settled.
export function vowel(rng, midi, dur, { vel = 1 } = {}) {
  const f = midiHz(midi);
  const n = secs(dur + 0.4);
  const src = saw(n, (i) => {
    const t = i / SR;
    return f * 2 ** ((Math.min(1, t / 0.25) * 14 * Math.sin(TAU * 5.4 * t)) / 1200);
  });
  const breath = noise(rng, n);
  for (let i = 0; i < n; i++) src[i] += breath[i] * 0.08;
  const out = new Float32Array(n);
  for (const [hz, q, g] of FORMANTS) {
    const band = filter(Float32Array.from(src), biquad('bandpass', hz, q));
    for (let i = 0; i < n; i++) out[i] += band[i] * g;
  }
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    out[i] *= Math.min(1, t / 0.008) * (t < dur ? 1 - 0.3 * (t / dur) : 0.7 * Math.exp(-(t - dur) / 0.08)) * vel * 3;
  }
  return fade(saturate(out, 1.2), 0, 0.02);
}

export function grainTone(rng, hz, dur) {
  const n = Math.max(8, secs(dur));
  const out = new Float32Array(n);
  const p = rng() * TAU;
  for (let i = 0; i < n; i++) out[i] = Math.sin(p + (TAU * hz * i) / SR) * hann(i, n);
  return out;
}

export function grainNoise(rng, hz, dur, q = 1.2) {
  const n = Math.max(8, secs(dur));
  const out = filter(noise(rng, n), biquad('bandpass', hz, q));
  for (let i = 0; i < n; i++) out[i] *= hann(i, n) * 2;
  return out;
}

// An impact made of grains rather than a cymbal: decorrelated noise, chopped by random grains, fading slowly.
export function grainWash(rng, { decay = 0.7, lo = 500, hi = 9000, len = 3 } = {}) {
  const n = secs(len);
  const out = stereo(n);
  for (const ch of [out.l, out.r]) {
    const src = noise(rng, n);
    let gate = 0;
    let target = 1;
    for (let i = 0; i < n; i++) {
      if (rng() < 0.004) target = rng() ** 2;
      gate += (target - gate) * 0.02;
      ch[i] = src[i] * (0.35 + gate) * Math.exp(-i / SR / decay) * Math.min(1, i / SR / 0.002);
    }
    filter(ch, biquad('highpass', lo, 0.7));
    filter(ch, biquad('lowpass', hi, 0.7));
    fade(ch, 0, 0.05);
  }
  return out;
}

// A small stone or metal block seating against the one below: a pitched, quickly damped knock with two
// inharmonic overtones, a hard edge, and a short thump of weight under it.
export function block(rng, hz, { vel = 1 } = {}) {
  const n = secs(0.09);
  const out = new Float32Array(n);
  const edge = filter(noise(rng, secs(0.004)), biquad('highpass', 2000, 0.7));
  const weight = Math.max(hz / 4, 90);
  const p = rng() * TAU;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    out[i] =
      Math.sin(p + TAU * hz * t) * Math.exp(-t / 0.028) +
      0.4 * Math.sin(TAU * hz * 2.76 * t) * Math.exp(-t / 0.011) +
      0.2 * Math.sin(TAU * hz * 5.4 * t) * Math.exp(-t / 0.005) +
      0.6 * Math.sin(TAU * weight * t) * Math.exp(-t / 0.02) +
      (i < edge.length ? edge[i] * 1.2 * Math.exp(-t / 0.0007) : 0);
    out[i] *= Math.min(1, t / 0.0003) * vel;
  }
  return fade(out, 0, 0.01);
}
