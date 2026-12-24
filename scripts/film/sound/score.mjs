import {
  between,
  biquad,
  db,
  fade,
  filter,
  midiHz,
  noise,
  pick,
  pingPong,
  place,
  ramp,
  reverb,
  SR,
  saturate,
  saw,
  scatter,
  secs,
  seeded,
  smooth,
  stereo,
  svf,
} from './dsp.mjs';
import { addFoley } from './foley.mjs';
import { master } from './master.mjs';
import {
  bassNote,
  bell,
  block,
  clap,
  click,
  clunk,
  grainNoise,
  grainTone,
  grainWash,
  hat,
  kick,
  padChord,
  pluck,
  vowel,
} from './voices.mjs';

const TAU = 2 * Math.PI;

// F minor. The loop is i–VI–III–VII (Fm9, Dbmaj9, Abmaj7, Eb6/9): every chord shares Ab, C or Eb with the
// next, so the pad moves by step and the motif's notes sit in all four.
export const CHORDS = {
  Dbmaj7: { bass: 37, notes: [49, 53, 56, 60] },
  Ebadd9: { bass: 39, notes: [51, 55, 58, 65] },
  Fm9: { bass: 29, notes: [53, 56, 60, 63, 67] },
  Dbmaj9: { bass: 37, notes: [49, 56, 60, 63, 65] },
  Abmaj7: { bass: 32, notes: [51, 56, 60, 63, 67] },
  Eb69: { bass: 39, notes: [51, 55, 58, 60, 65] },
  Bbm9: { bass: 34, notes: [49, 53, 56, 58, 60] },
  C7sus: { bass: 36, notes: [48, 53, 55, 58, 65] },
  Fmadd9: { bass: 29, notes: [48, 53, 56, 60, 67, 72] },
};

// C rising to F is the confirm at the fingerprint; the motif grows out of it and the end card closes on it.
export const MOTIF = [
  [0, 72, 0.5, 0.92],
  [0.5, 77, 1, 1],
  [1.5, 75, 0.5, 0.8],
  [2.5, 72, 0.5, 0.86],
  [3, 68, 1, 0.9],
];

// The particles are cut dead this long before each clunk, so the hit lands on silence.
const SLAM_GAP = 0.025;

const PENTATONIC = [65, 68, 70, 72, 75];
const BASS_GROOVE = [
  [0, 1.5, 0, 1],
  [1.75, 0.25, 0, 0.55],
  [2, 0.75, 0, 0.85],
  [3, 0.45, 12, 0.72],
  [3.5, 0.45, 0, 0.78],
];

function cueLookup(sheet) {
  const byId = new Map(sheet.cues.map((c) => [c.id, c]));
  const get = (id) => {
    const c = byId.get(id);
    if (!c) throw new Error(`cues.json has no cue "${id}"`);
    return c;
  };
  return { at: (id) => get(id).at, until: (id) => get(id).until };
}

// The build starts on the first beat of the push into the key.
function buildStart(sheet) {
  const { at } = cueLookup(sheet);
  const beat = 60 / sheet.bpm;
  return at('drop') - Math.floor((at('drop') - at('dive')) / beat) * beat;
}

function bars(from, to, bar) {
  const out = [];
  for (let t = from, k = 0; t < to - 1e-6; t += bar, k++) out.push({ t, k, end: Math.min(t + bar, to) });
  return out;
}

export function harmony(sheet) {
  const { at } = cueLookup(sheet);
  const bar = (4 * 60) / sheet.bpm;
  const drop = at('drop');
  const segs = [
    { from: buildStart(sheet), to: drop - bar, chord: 'Dbmaj7' },
    { from: drop - bar, to: at('hush'), chord: 'Ebadd9' },
  ];
  for (const b of bars(drop, at('wifi-off'), bar))
    segs.push({ from: b.t, to: b.end, chord: ['Fm9', 'Dbmaj9'][b.k % 2] });
  segs.push({ from: at('wifi-off'), to: at('still-works'), chord: 'Eb69' });
  // Down by step from Ab to Db, so the last bar before the half-time is Dbmaj9, which leads into Bbm9.
  for (const b of bars(at('still-works'), at('cut-sealed'), bar)) {
    segs.push({ from: b.t, to: b.end, chord: ['Fm9', 'Abmaj7', 'Eb69', 'Dbmaj9'][b.k % 4] });
  }
  for (const b of bars(at('cut-sealed'), at('lock'), bar))
    segs.push({ from: b.t, to: b.end, chord: ['Bbm9', 'C7sus'][b.k % 2] });
  segs.push({ from: at('end-card'), to: sheet.duration, chord: 'Fmadd9' });
  return segs;
}

const BUSES = {
  print: { rt60: 2.2, predelay: 0.02, damping: 5000, size: 1.1 },
  intro: { rt60: 3.2, predelay: 0.03, damping: 5500, size: 1.25 },
  music: { rt60: 1.9, predelay: 0.022, damping: 9000, size: 1 },
  sfx: { rt60: 0.8, predelay: 0.008, damping: 6000, size: 0.6 },
  outro: { rt60: 1.8, predelay: 0.03, damping: 5000, size: 1.2 },
};

const TRACKS = {
  print: 'print',
  intro: 'intro',
  build: 'intro',
  drums: 'music',
  sub: 'music',
  bass: 'music',
  pad: 'music',
  lead: 'music',
  texture: 'music',
  accents: 'music',
  sfx: 'sfx',
  outro: 'outro',
};

// Nothing but beat, bass, chords and melody: these are left out whole when the film goes without music.
const MUSIC_TRACKS = new Set(['drums', 'sub', 'bass', 'pad', 'lead', 'texture']);

const DUCK = { build: 0.35, sub: 0.8, bass: 0.5, pad: 0.45, texture: 0.35, lead: 0.12 };

/**
 * The film's sound. Without `music` only its effects are left, none of them on notes or on the beat, and the
 * scenes the music carried get the sounds of what is done in them.
 */
export function render(sheet, { music = true } = {}) {
  const { at, until } = cueLookup(sheet);
  const beat = 60 / sheet.bpm;
  const bar = 4 * beat;
  const n = secs(sheet.duration);
  const tracks = Object.fromEntries(Object.keys(TRACKS).map((name) => [name, stereo(n)]));
  const sends = Object.fromEntries(Object.keys(BUSES).map((name) => [name, stereo(n)]));
  const kicks = [];
  const add = (name, sig, t, { gain = 0, pan = 0, send = 0 } = {}) => {
    if (!music && MUSIC_TRACKS.has(name)) return;
    place(tracks[name], sig, t, db(gain), pan);
    if (send) place(sends[TRACKS[name]], sig, t, db(gain) * send, pan);
  };
  // A note, chord or beat on a track that also carries effects.
  const addNote = (...args) => {
    if (music) add(...args);
  };
  // Blocks and grains are tuned to the music; without it they are knocks and ticks of no particular pitch.
  const loose = seeded('loose');
  const blockHz = (midi) => (music ? midiHz(midi) : between(loose, 150, 230));
  const tickOf = (rng, hz, dur) =>
    music ? grainTone(rng, hz, dur) : grainNoise(loose, between(loose, 1800, 5200), dur);
  const monoBus = () => new Float32Array(n);
  const addMono = (buf, sig, t, gain = 0) => {
    const s = secs(t);
    const g = db(gain);
    for (let i = 0; i < sig.length && s + i < n; i++) buf[s + i] += sig[i] * g;
  };

  const drop = at('drop');
  const silenceFrom = at('hush');
  const wifiOff = at('wifi-off');
  const back = at('still-works');
  const security = at('cut-sealed');
  const lock = at('lock');
  const chords = harmony(sheet);
  const chordAt = (t) => CHORDS[chords.find((c) => t >= c.from - 1e-6 && t < c.to - 1e-6)?.chord ?? 'Fm9'];
  const theClunk = clunk(seeded('clunk'));
  const crack = shatter(seeded('crack'));
  const obliterate = at('obliterate');

  {
    const rng = seeded('drone');
    const thin = until('touch');
    const len = secs(obliterate + 0.01);
    const out = stereo(len);
    const rumble = filter(filter(noise(rng, len), biquad('lowpass', 140, 0.7)), biquad('lowpass', 140, 0.7));
    // From the moment the print has turned red, the drone loses its floor and holds: nothing moves.
    const held = (t) => smooth(ramp(t, thin, thin + 0.08));
    // Held, it is not left empty: through the wait it leans in, about 5 dB louder and a little brighter by the recoil.
    const lean = (t) => ramp(t, thin, at('recoil')) ** 2;
    for (const [ch, d] of [
      [out.l, 1],
      [out.r, -1],
    ]) {
      const a = new Float32Array(len);
      const voices = [
        [41, 0.0025 * d, 1],
        [48, -0.002 * d, 0.6],
        [53, 0.0015 * d, 0.35],
      ];
      for (const [m, det, g] of voices) {
        const v = saw(len, midiHz(m) * (1 + det), rng());
        if (music) for (let i = 0; i < len; i++) a[i] += v[i] * g;
      }
      svf(a, (i) => 170 + 60 * Math.sin(0.7 * (i / SR) + d) + 110 * lean(i / SR));
      for (let i = 0; i < len; i++)
        ch[i] = (a[i] * 0.5 * (1 - 0.5 * held(i / SR)) + rumble[i] * 1.5) * (1 + 0.78 * lean(i / SR));
    }
    for (let i = 0; i < len; i++) {
      const t = i / SR;
      const floor = 1 - held(t);
      const sub = music ? Math.sin(TAU * midiHz(29) * t) * 0.6 * floor : 0;
      const env = Math.sin((Math.PI / 2) * ramp(t, 0, 0.7)) ** 2;
      out.l[i] = (out.l[i] * (0.3 + 0.7 * floor) + sub) * env;
      out.r[i] = (out.r[i] * (0.3 + 0.7 * floor) + sub) * env;
    }
    fade(out.l, 0.3, 0);
    fade(out.r, 0.3, 0);
    add('print', out, 0, { gain: -15, send: 0.25 });

    // Skin: a dense, faint rustle of soft grains, too close and too small to read as anything but texture.
    const skin = seeded('skin');
    for (const t of scatter(skin, 0.05, thin, () => 70)) {
      add('print', grainNoise(skin, between(skin, 900, 3200), between(skin, 0.008, 0.025), 0.9), t, {
        gain: between(skin, -44, -36),
        pan: between(skin, -0.7, 0.7),
        send: 0.15,
      });
    }
  }

  {
    const rng = seeded('touch');
    const t = at('touch');
    const thud = filter(kick(rng, { vel: 0.6, decay: 0.09, punch: 0.2 }), biquad('lowpass', 260, 0.7));
    add('print', thud, t, { gain: -9 });
    addNote('print', bell(rng, 72, { vel: 0.8, decay: 1, bright: 0.8 }), t, { gain: -15, pan: -0.12, send: 0.5 });
    addNote('print', bell(rng, 77, { vel: 0.9, decay: 1.4, bright: 0.8 }), t + beat / 2, {
      gain: -15,
      pan: 0.12,
      send: 0.5,
    });

    const from = at('recoil');
    const len = secs(until('recoil') - from);
    const intake = stereo(len);
    for (const ch of [intake.l, intake.r]) {
      ch.set(noise(rng, len));
      svf(ch, (i) => 700 * 8 ** (i / len), 0.9);
      for (let i = 0; i < len; i++) ch[i] *= (i / len) ** 3;
    }
    add('print', intake, from, { gain: -13 });
  }

  {
    const rng = seeded('storm');
    add('sfx', crack, obliterate, { gain: 0 });
    const into = at('gather');
    const built = until('build');
    const slam = at('key-turn') - SLAM_GAP;
    // How much storm there is: it rushes in as the crack dies, grows through the gather, then is used up by the
    // key, narrowing as it goes.
    const amount = (t) =>
      smooth(ramp(t, obliterate + 0.03, obliterate + 0.2)) *
      (0.45 + 0.55 * ramp(t, into, until('gather'))) *
      (1 - smooth(ramp(t, until('gather'), built)));
    const width = (t) => 1 - 0.85 * ramp(t, until('gather'), built);
    // The last of it is sucked into the key, faster and faster, and stops dead with the blocks.
    const pullFrom = slam - 0.575;
    const pull = (t) =>
      t < pullFrom || t >= slam ? 0 : (Math.exp((t - pullFrom) / 0.12) - 1) / (Math.exp((slam - pullFrom) / 0.12) - 1);
    // Gusts: slow, uneven swells from a few random targets, never quite still.
    const gustAt = [];
    for (let t = obliterate; t < built + 0.5; t += between(rng, 0.18, 0.45)) gustAt.push([t, between(rng, 0.35, 1)]);
    const gust = (t) => {
      const k = gustAt.findIndex(([at]) => at > t);
      if (k < 1) return 0.6;
      const [a, ga] = gustAt[k - 1];
      const [b, gb] = gustAt[k];
      return ga + (gb - ga) * smooth((t - a) / (b - a));
    };
    // The wind goes round us about once every three seconds; panned by level only, so it folds to mono intact.
    const around = (t) => Math.sin(TAU * 0.32 * (t - obliterate));

    const from = obliterate;
    const len = secs(built - from + 0.1);
    const wind = stereo(len);
    const air = noise(rng, len);
    svf(air, (i) => 450 + 500 * gust(from + i / SR) + 2500 * pull(from + i / SR), 1.6, 'band');
    const body = filter(filter(noise(rng, len), biquad('lowpass', 130, 0.7)), biquad('lowpass', 130, 0.7));
    for (let i = 0; i < len; i++) {
      const t = from + i / SR;
      const a = amount(t) + 1.1 * pull(t);
      const g = gust(t);
      const angle = (Math.PI / 4) * (1 + 0.8 * width(t) * (1 - pull(t)) * around(t));
      const sand = air[i] * a * g * 4;
      wind.l[i] = sand * Math.cos(angle) * Math.SQRT2 + body[i] * a * (0.5 + 0.5 * g) * 6;
      wind.r[i] = sand * Math.sin(angle) * Math.SQRT2 + body[i] * a * (0.5 + 0.5 * g) * 6;
    }
    add('intro', wind, from, { gain: -13 });
    const drawn = seeded('pull');
    for (const t of scatter(drawn, pullFrom, slam - 0.004, (t) => 150 + 1500 * pull(t))) {
      const p = pull(t);
      add(
        'intro',
        grainNoise(drawn, between(drawn, 2500, 7000) * (1 + 0.5 * p), between(drawn, 0.001, 0.003), 1.4),
        t,
        {
          gain: -26 + 10 * p + between(drawn, -6, 0),
          pan: between(drawn, -0.6, 0.6) * (1 - p),
        },
      );
    }

    // The sand itself: thousands of grains of a few milliseconds, densest where the wind is, scattered round it.
    for (const t of scatter(rng, from, built, (t) => 1400 * amount(t) * gust(t) + 1)) {
      const a = amount(t);
      const pan = Math.max(-1, Math.min(1, 0.8 * width(t) * around(t) + between(rng, -0.5, 0.5) * width(t)));
      add('intro', grainNoise(rng, between(rng, 2500, 8000), between(rng, 0.001, 0.004), 1.4), t, {
        gain: -26 + 10 * a + between(rng, -6, 0),
        pan,
      });
    }

    // Close passes: a gust of sand that whips past from one side to the other, falling in pitch as it goes.
    for (const t of [into + 0.28, into + 0.72, until('gather') + 0.4]) {
      const dur = 0.32;
      const n = secs(dur);
      const pass = stereo(n);
      const src = noise(rng, n);
      svf(src, (i) => 3500 * 0.35 ** (i / n), 2.2, 'band');
      const side = rng() < 0.5 ? -1 : 1;
      for (let i = 0; i < n; i++) {
        const u = i / n;
        const env = Math.sin(Math.PI * u) ** 3;
        const angle = (Math.PI / 4) * (1 + side * (1.6 * u - 0.8));
        pass.l[i] = src[i] * env * Math.cos(angle) * Math.SQRT2;
        pass.r[i] = src[i] * env * Math.sin(angle) * Math.SQRT2;
      }
      add('intro', pass, t, { gain: -15 * (t > until('gather') ? 1.2 : 1) });
    }

    // The key built from the bottom up out of the storm: single blocks, then a run, climbing to C6.
    for (const [t, midi, vel] of blockRun(rng, at('build'), slam - 0.012, 6)) {
      add('intro', block(rng, blockHz(midi), { vel }), t, { gain: -13, pan: between(rng, -0.2, 0.2), send: 0.12 });
    }

    // From the middle of the build, a low swell leaning into the clunk, pressing on each beat.
    const leanFrom = at('build') + 0.75;
    const lean = new Float32Array(secs(slam - leanFrom));
    const rumble = filter(filter(noise(rng, lean.length), biquad('lowpass', 90, 0.7)), biquad('lowpass', 90, 0.7));
    let ph = 0;
    for (let i = 0; i < lean.length; i++) {
      const t = leanFrom + i / SR;
      const u = i / lean.length;
      const sinceBeat = (t - drop + 100 * beat) % beat;
      ph += (TAU * midiHz(29) * (1 + 0.5 * u * u)) / SR;
      lean[i] = (Math.sin(ph) + rumble[i] * 4) * u ** 2 * (0.7 + (music ? 0.3 * Math.exp(-sinceBeat / 0.1) : 0));
    }
    add('intro', fade(saturate(lean, 1.8), 0.2, 0.001), leanFrom, { gain: -9 });
    add('intro', theClunk, at('key-turn'), { gain: 0 });
    add('intro', whiteSweep(seeded('white')), at('key-turn'), { gain: -12, send: 0.05 });
  }

  // The finished key turning in the light: the clunk's ring gives way to a low F minor pad, open enough above
  // 300 Hz that a phone still carries its warmth, and the drop's motif begins at half speed, an octave up: the
  // second note hangs over the start of the push and the third falls inside it, never resolved.
  {
    const rng = seeded('admire');
    const from = at('key-turn') + 0.1;
    const handover = buildStart(sheet);
    const first = drop - Math.floor((drop - at('admire')) / beat) * beat;
    const pad = padChord(rng, [41, 48, 53, 56, 60, 65], handover - from, {
      start: from,
      cutoff: (t) => 650 + 450 * smooth(ramp(t, at('admire'), handover)),
      attack: 1.2,
      release: 0.35,
    });
    addNote('intro', pad, from, { gain: -17.5, send: 0.7 });
    MOTIF.slice(0, 3).forEach(([beats, midi], k) => {
      addNote(
        'intro',
        bell(rng, midi + 12, { vel: 0.8, decay: k ? 1.6 : 0.9, bright: 0.45 }),
        first + beats * 2 * beat,
        {
          gain: -20,
          pan: [-0.6, 0.6, -0.35][k],
          send: 0.95,
        },
      );
    });

    // The key snapping round to face us: a light swish that stops on a soft, firm tick.
    const snap = seeded('snap');
    const turnFrom = at('admire');
    const turnTo = until('admire');
    const n = secs(turnTo - turnFrom);
    const swish = stereo(n);
    for (const [ch, side] of [
      [swish.l, -1],
      [swish.r, 1],
    ]) {
      ch.set(noise(snap, n));
      svf(ch, (i) => 1500 * 3 ** (i / n), 1.6, 'band');
      for (let i = 0; i < n; i++) {
        const u = i / n;
        ch[i] *= Math.sin(Math.PI * u ** 1.6) ** 2 * (1 - 0.4 * side * (u - 0.5));
      }
    }
    add('intro', swish, turnFrom, { gain: -9, send: 0.25 });
    add('intro', click(snap, { hz: 1900, body: 0.7, vel: 0.8, decay: 0.0015 }), turnTo, { gain: -14, send: 0.2 });
  }

  {
    // One push, straight ahead: everything in it only rises, with no sweep from side to side and nothing that
    // wavers, so nothing suggests a turn.
    const rng = seeded('dive');
    const from = at('dive');
    const face = at('face');
    const len = secs(silenceFrom - from + 0.01);
    // The long push to the key grows steadily out of almost nothing, 30 dB over its last 1.75 s, and in those
    // seconds covers the first quarter of the rise, slowly and then faster; from the burst the rest of it climbs
    // evenly to the hush.
    const approach = (t) => Math.max(0, 1 - (face - t) / 1.75) ** 1.5;
    const progress = (t) => (t < face ? 0.25 * approach(t) : 0.25 + 0.75 * ramp(t, face, silenceFrom));
    const rise = (t) => (t < face ? 10 ** ((-1.5 * (face - t)) / 1.75) : 1);
    const riser = stereo(len);
    for (const ch of [riser.l, riser.r]) {
      const src = noise(rng, len);
      svf(src, (i) => 250 * 28 ** (progress(from + i / SR) ** 1.3), 1.4, 'band');
      ch.set(src);
    }
    const shepard = new Float32Array(len);
    const wind = filter(noise(rng, len), biquad('lowpass', 900, 0.6));
    svf(wind, (i) => 350 + 1400 * progress(from + i / SR) ** 1.5, 0.9, 'low');
    const ph = Float64Array.from({ length: 5 }, () => rng());
    for (let i = 0; i < len; i++) {
      const u = progress(from + i / SR);
      const r = rise(from + i / SR);
      const base = midiHz(41) * 2 ** u;
      let s = 0;
      for (let k = 0; k < 5; k++) {
        const f = base * 2 ** k;
        ph[k] += f / SR;
        const w = Math.exp(-(Math.log2(f / 650) ** 2) / (2 * 1.1 ** 2));
        s += Math.sin(TAU * ph[k]) * w;
      }
      shepard[i] = s * (0.25 + 0.75 * u) * r;
      const swell = (0.04 + 0.96 * u ** 2.2) * r;
      riser.l[i] *= swell;
      riser.r[i] *= swell;
      wind[i] *= (0.3 + 0.7 * u) * r;
    }
    add('build', riser, from, { gain: -9, send: 0.3 });
    addNote('build', saturate(shepard, 1.3), from, { gain: -23, send: 0.5 });
    add('build', wind, from, { gain: -22, send: 0.2 });

    // The push itself: air rushing at the key, climbing faster and faster, which steps back for the turn's clicks
    // and is cut by the burst.
    {
      const air = seeded('approach');
      const n = secs(face - from);
      const rush = stereo(n);
      for (const ch of [rush.l, rush.r]) {
        ch.set(noise(air, n));
        svf(ch, (i) => 300 * 10 ** approach(from + i / SR), 1.2, 'band');
        svf(ch, 5000, 0.7);
        for (let i = 0; i < n; i++) {
          const t = from + i / SR;
          ch[i] *= rise(t) * (1 - 0.85 * smooth(ramp(t, face - 0.3, face - 0.25)));
        }
        fade(ch, 0.3, 0.03);
      }
      add('build', rush, from, { gain: 3, send: 0.1 });
    }

    const buildFrom = buildStart(sheet);
    for (const seg of chords.filter((c) => c.to <= silenceFrom + 1e-6)) {
      const pad = padChord(rng, CHORDS[seg.chord].notes, seg.to - seg.from, {
        start: seg.from,
        cutoff: (t) => 350 * 10 ** ramp(t, buildFrom, silenceFrom),
        attack: seg.from === buildFrom ? 0.8 : 0.08,
        release: 0.3,
      });
      addNote('build', pad, seg.from, { gain: -18, send: 0.45 });
    }
    // The pulse joins a beat before the burst, so the push itself has no beat; the first kick follows the burst.
    const pulseFrom = buildFrom + Math.max(0, Math.floor((face - buildFrom) / beat) - 1) * beat;
    for (let t = pulseFrom; t < silenceFrom - beat / 2; t += beat / 2) {
      const u = ramp(t, pulseFrom, silenceFrom);
      const { sub, mid } = bassNote(rng, chordAt(t).bass, beat / 2 - 0.05, {
        vel: (0.3 + 0.7 * u) * (Math.round((t - pulseFrom) / (beat / 2)) % 2 ? 0.75 : 1),
        bright: 0.2 + 0.8 * u,
      });
      addNote('build', sub, t, { gain: -18 });
      addNote('build', mid, t, { gain: -15 });
    }
    for (let t = pulseFrom + 2 * beat; t < silenceFrom - beat / 2 + 1e-6; t += t < drop - beat * 2 ? beat : beat / 2) {
      const u = ramp(t, pulseFrom, silenceFrom);
      const k = filter(kick(rng, { vel: 0.35 + 0.65 * u, decay: 0.18 }), biquad('lowpass', 250 * 7 ** u, 0.7));
      addNote('build', k, t, { gain: -8 });
      kicks.push(t);
    }
  }

  // The push reaches the key, which cracks across and bursts into its own grains past us on both sides.
  {
    const rng = seeded('burst');
    const face = at('face');
    [0.24, 0.17, 0.11].forEach((before, k) => {
      add('intro', click(rng, { hz: 2400 + 350 * k, body: 0.6, vel: 0.7 + 0.1 * k, decay: 0.0012 }), face - before, {
        gain: -16 + k,
        pan: 0.15 * (k - 1),
        send: 0.1,
      });
    });
    add('intro', kick(rng, { hz: midiHz(41), decay: 0.05, punch: 0.3, vel: 0.6 }), face - 0.06, { gain: -14 });
    add('sfx', keyBurst(rng), face, { gain: -3 });
    // Pieces of the key flying past, alternately left and right, each falling in pitch as it goes by.
    [0.03, 0.1, 0.18, 0.29, 0.43].forEach((delay, k) => {
      const n = secs(between(rng, 0.18, 0.3));
      const piece = stereo(n);
      const src = noise(rng, n);
      svf(src, (i) => 7000 * 0.3 ** (i / n), 2.5, 'band');
      const side = k % 2 ? 1 : -1;
      for (let i = 0; i < n; i++) {
        const u = i / n;
        const angle = (Math.PI / 4) * (1 + side * u);
        const env = Math.sin(Math.PI * u) ** 3;
        piece.l[i] = src[i] * env * Math.cos(angle) * Math.SQRT2;
        piece.r[i] = src[i] * env * Math.sin(angle) * Math.SQRT2;
      }
      add('intro', piece, face + delay, { gain: -14 - 2 * k, send: 0.15 });
    });
  }

  // The key's grains hang all round us: soft, wide static, which then settles into the Eb chord as the same noise
  // is handed over to resonators on its notes.
  {
    const rng = seeded('static');
    const from = at('face');
    const settle = at('resolve');
    const settled = until('resolve');
    const len = secs(silenceFrom - from + 0.01);
    const out = stereo(len);
    const notes = CHORDS.Ebadd9.notes.flatMap((m) => [m + 12, m + 24]);
    for (const ch of [out.l, out.r]) {
      const src = noise(rng, len);
      const soft = filter(filter(Float32Array.from(src), biquad('highpass', 400, 0.7)), biquad('lowpass', 5000, 0.7));
      const tones = new Float32Array(len);
      for (const m of notes) {
        const r = svf(Float32Array.from(src), midiHz(m), 60, 'band');
        for (let i = 0; i < len; i++) tones[i] += r[i];
      }
      const level = (x) => Math.sqrt(x.reduce((e, v) => e + v * v, 0) / x.length);
      const match = level(soft) / level(tones);
      for (let i = 0; i < len; i++) {
        const t = from + i / SR;
        const x = music ? smooth(ramp(t, settle, settled)) : 0;
        const env = Math.sin((Math.PI / 2) * ramp(t, from + 0.15, from + 0.6)) ** 2;
        ch[i] = (soft[i] * (1 - x) + tones[i] * match * x * 1.4) * env;
      }
    }
    add('intro', out, from, { gain: music ? -27 : -22, send: 0.6 });

    // The grains flying into place as the app is painted from its centre outwards: fine ticks on the chord's notes,
    // starting in the middle and spreading to the sides as they thicken, done by its end.
    const fine = seeded('settle');
    for (const t of scatter(fine, settle, settled - 0.02, (t) => 8 + 60 * ramp(t, settle, settled) ** 2)) {
      const u = ramp(t, settle, settled);
      add(
        'intro',
        block(fine, music ? midiHz(pick(fine, CHORDS.Ebadd9.notes) + 24) : between(fine, 700, 1500), {
          vel: 0.6 + 0.4 * u,
        }),
        t,
        {
          gain: -18.5,
          pan: (fine() < 0.5 ? -1 : 1) * (0.05 + 0.75 * u) * between(fine, 0.7, 1),
          send: 0.2,
        },
      );
    }
  }

  const lead = monoBus();
  const arp = monoBus();
  {
    const rng = seeded('groove');
    for (const b of bars(drop, lock, bar)) {
      const section = b.t < wifiOff ? 'A' : b.t < back ? 'gap' : b.t < security ? 'B' : 'half';
      const opens = [drop, back, security].some((x) => Math.abs(b.t - x) < 1e-6);
      const hits = [];
      if (section === 'half') {
        hits.push(['kick', 0, 1.05], ['kick', 2.75, 0.5], ['clap', 2, 0.8]);
        for (let e = 0; e < 8; e++) hits.push(['hat', e / 2, e % 2 ? 0.5 : 0.32]);
      } else if (section !== 'gap') {
        hits.push(['kick', 0, opens ? 1.1 : 1], ['kick', 2, 0.9], ['clap', 1, 0.92], ['clap', 3, 1]);
        if (b.k % 2) hits.push(['kick', 3.5, 0.6]);
        const openHat = section === 'B' && b.t >= at('cut-recall');
        for (let s = 0; s < 16; s++) {
          if (openHat && s === 14) {
            hits.push(['open', 3.5, 0.6]);
            continue;
          }
          if (s % 2 && rng() < 0.12) continue;
          hits.push(['hat', s / 4, [0.9, 0.35, 0.62, 0.42][s % 4]]);
        }
      }
      for (const [kind, beats, vel] of hits) {
        const exact = b.t + beats * beat;
        if (exact >= lock - 1e-6) continue;
        const v = vel * between(rng, 0.88, 1.04);
        if (kind === 'kick') {
          const impact = beats === 0 && opens;
          add('drums', kick(rng, { vel: v, decay: impact ? 0.55 : 0.26, punch: impact ? 1.2 : 1 }), exact, {
            gain: -8,
          });
          kicks.push(exact);
        } else if (kind === 'clap') {
          add('drums', clap(rng, { vel: v, decay: section === 'half' ? 0.2 : 0.12 }), exact, {
            gain: 6,
            send: section === 'half' ? 0.7 : 0.3,
          });
        } else {
          const swing = (beats * 4) % 2 === 1 ? 0.011 : 0;
          const t = exact + swing + between(rng, -0.002, 0.002);
          const h = hat(rng, {
            vel: v,
            decay: kind === 'open' ? 0.2 : between(rng, 0.028, 0.05),
            tone: between(rng, 0.97, 1.03),
          });
          add('drums', h, t, { gain: -6, pan: kind === 'open' ? 0.25 : between(rng, -0.25, 0.05), send: 0.15 });
        }
      }

      const chord = chordAt(b.t);
      const groove = section === 'A' || section === 'B' ? BASS_GROOVE : [[0, 4, 0, 1]];
      for (const [beats, len, interval, vel] of groove) {
        const t = b.t + beats * beat;
        if (t >= b.end - 1e-6) continue;
        const dur = Math.min(len * beat, b.end - t) - 0.02;
        const { sub, mid } = bassNote(rng, chord.bass + interval, dur, {
          vel: vel * between(rng, 0.92, 1),
          bright: section === 'half' ? 0.7 : section === 'B' ? 1 : 0.8,
        });
        if (section === 'gap') {
          add('sub', sub, t, { gain: -14 });
          add('bass', mid, t, { gain: -16 });
          continue;
        }
        add('sub', sub, t, { gain: interval ? -20 : -15 });
        add('bass', mid, t, { gain: section === 'half' ? -9 : -4 });
      }
    }

    const cutoff = (t) => {
      const lfo = 1 + 0.22 * Math.sin(TAU * 0.11 * (t - drop));
      if (t >= security) return lfo * 3600 * 1.4 ** ramp(t, security, lock);
      // Each entrance opens the filter wide and lets it settle over a bar, so the drop arrives bright.
      const open = 1 + Math.exp(-(t - (t >= back ? back : drop)) / 0.9);
      if (t >= back) return lfo * open * 5000 * 1.3 ** ramp(t, back, security);
      return lfo * open * 5000;
    };
    // No pad in the Wi-Fi bar: behind the wall there is only the bass's Eb, so the cut reads as a cut.
    const padded = chords.filter(
      (c) => c.from >= drop - 1e-6 && c.to <= lock + 1e-6 && Math.abs(c.from - wifiOff) > 1e-6,
    );
    for (const seg of padded) {
      const stab = [drop, back, security].some((x) => Math.abs(seg.from - x) < 1e-6);
      const pad = padChord(rng, CHORDS[seg.chord].notes, seg.to - seg.from, {
        start: seg.from,
        cutoff,
        attack: stab ? 0.006 : 0.09,
        release: seg.to >= lock - 1e-6 ? 0.08 : 0.22,
      });
      add('pad', pad, seg.from, { gain: seg.from >= security ? -10 : -11, send: seg.from >= security ? 0.7 : 0.35 });
    }

    for (const start of [drop, back, at('cut-voice')]) {
      for (const [beats, midi, len, vel] of MOTIF) {
        const t = start + beats * beat + (beats ? between(rng, 0, 0.006) : 0);
        addMono(
          lead,
          bell(rng, midi, { vel: vel * between(rng, 0.92, 1.05), decay: 0.35 + len * 0.45, bright: 1.3 }),
          t,
          -10,
        );
      }
    }

    const arpFrom = at('cut-recall');
    const gatePattern = [1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 1, 0];
    for (let s = 0, t = arpFrom; t < security - 1e-6; s++, t = arpFrom + (s * beat) / 4) {
      if (!gatePattern[s % 16] || s === 0) continue;
      const tones = chordAt(t)
        .notes.slice(-3)
        .map((m) => m + 12);
      const midi = tones[[0, 1, 2, 1][s % 4]];
      const u = ramp(t, arpFrom, security);
      addMono(
        arp,
        pluck(rng, midi, {
          vel: [1, 0.6, 0.8, 0.55][s % 4] * between(rng, 0.85, 1),
          bright: 0.5 + 0.6 * u,
          decay: 0.14,
        }),
        t + between(rng, 0, 0.004),
        -26 + 4 * u,
      );
    }

    const tx = seeded('texture');
    const pulse = (t) => Math.exp(-(((t - drop) % (beat / 2)) / 0.06));
    for (const t of scatter(tx, drop, lock, (t) => (t >= security ? 18 : 25 + 70 * pulse(t)))) {
      add('texture', grainNoise(tx, between(tx, 2500, 9000), between(tx, 0.003, 0.008), 1.5), t, {
        gain: between(tx, -22, -14),
        pan: between(tx, -0.75, 0.75),
        send: 0.2,
      });
    }

    for (const [t, sound] of [
      [drop, { lo: 400, hi: 9000, decay: 0.8, gain: -17 }],
      [back, { lo: 400, hi: 9000, decay: 0.6, gain: -19 }],
      [security, { lo: 150, hi: 4500, decay: 1.3, gain: -16 }],
    ]) {
      addNote('accents', grainWash(rng, { lo: sound.lo, hi: sound.hi, decay: sound.decay }), t, {
        gain: sound.gain,
        send: 0.5,
      });
    }
    addNote('accents', kick(rng, { hz: midiHz(34), decay: 0.9, punch: 0.5, vel: 0.8 }), security, { gain: -9 });
    // The motif an octave down and slower to fade: the same idea, now serious.
    for (const [beats, midi, len, vel] of MOTIF) {
      const t = security + beats * beat;
      if (t >= lock) continue;
      addNote('accents', bell(rng, midi - 12, { vel, decay: 0.6 + len * 0.6, bright: 2 }), t, {
        gain: -13,
        pan: 0.3 * Math.sin(beats * 2),
        send: 0.6,
      });
    }

    const recall = new Float32Array(secs(3));
    recall.set(bell(rng, 84, { vel: 0.9, decay: 0.5, bright: 1.3 }).subarray(0, recall.length));
    const echoes = pingPong(recall, { time: (3 * beat) / 4, feedback: 0.55, tone: 2400 });
    addNote('accents', recall, at('cut-recall'), { gain: -12, send: 0.35 });
    addNote('accents', echoes, at('cut-recall'), { gain: -12, send: 0.3 });

    [82, 84, 87, 89].forEach((m, k) => {
      addNote(
        'accents',
        pluck(rng, m, { vel: 0.75 + 0.1 * k, decay: 0.12, bright: 1.5 }),
        at('cut-search') + (k * beat) / 8,
        {
          gain: -11,
          pan: -0.6 + 0.4 * k,
          send: 0.35,
        },
      );
    });

    addNote('accents', vowel(rng, 72, 0.42, { vel: 0.9 }), at('cut-voice'), { gain: -10, send: 0.45 });

    // The chat sealed: the print's crack again, small and soft, its particles closing on one pitch, then a latch.
    const seal = at('seal');
    const latch = until('seal');
    const softCrack = stereo(crack.l.length);
    softCrack.l.set(filter(Float32Array.from(crack.l), biquad('lowpass', 2500, 0.7)));
    softCrack.r.set(filter(Float32Array.from(crack.r), biquad('lowpass', 2500, 0.7)));
    add('accents', softCrack, seal, { gain: music ? -20 : -11, send: 0.2 });
    for (const t of scatter(rng, seal + 0.08, latch - 0.06, (t) => 8 * 6 ** ramp(t, seal, latch))) {
      const u = ramp(t, seal, latch);
      add('accents', tickOf(rng, midiHz(84 + (2 * rng() - 1) * 10 * (1 - u) ** 1.5), between(rng, 0.005, 0.01)), t, {
        gain: (music ? -32 : -20) + 6 * u + between(rng, -3, 0),
        pan: between(rng, -0.6, 0.6) * (1 - u),
        send: 0.3,
      });
    }
    add('accents', click(rng, { hz: 2200, body: 0.8, vel: 1, decay: 0.0015 }), latch, { gain: -10, send: 0.3 });
    add('accents', kick(rng, { hz: midiHz(37), decay: 0.07, punch: 0.4, vel: 0.7 }), latch, { gain: -9 });
    add('accents', click(rng, { hz: 3400, body: 0.3, vel: 0.6, decay: 0.002 }), latch + 0.035, {
      gain: -18,
      pan: 0.2,
      send: 0.3,
    });
  }

  {
    // The bells' fifth harmonics (2.1-3.5 kHz) ring on through every echo, where a phone speaker is already at
    // its loudest; they are taken down rather than left to harden the motif.
    filter(lead, biquad('peak', 3000, 0.7, -3));
    const echoes = pingPong(lead, { time: (3 * beat) / 4, feedback: 0.38, tone: 2800 });
    add('lead', lead, 0, { pan: -0.05, send: 0.4 });
    add('lead', echoes, 0, { gain: -8, send: 0.3 });
    const arpEchoes = pingPong(arp, { time: (3 * beat) / 4, feedback: 0.3, tone: 3000 });
    add('lead', arp, 0, { pan: 0.15, send: 0.3 });
    add('lead', arpEchoes, 0, { gain: -6, send: 0.2 });
  }

  {
    const rng = seeded('typing');
    const end = until('type-start');
    for (let t = at('type-start'); t < end; ) {
      const vel = between(rng, 0.5, 1);
      const tap = click(rng, {
        hz: between(rng, 1700, 3300),
        body: between(rng, 0.25, 0.5),
        vel,
        decay: between(rng, 0.0005, 0.001),
      });
      const thock = grainTone(rng, between(rng, 220, 360), 0.025);
      add('sfx', tap, t, { gain: music ? -21 : -13, pan: between(rng, -0.15, 0.15), send: 0.25 });
      add('sfx', thock, t, { gain: (music ? -30 : -22) + 6 * vel });
      if (rng() < 0.35)
        add('sfx', click(rng, { hz: 2600, body: 0.2, vel: vel * 0.3 }), t + between(rng, 0.06, 0.1), { gain: -24 });
      t += between(rng, 0.075, 0.2) * (rng() < 0.12 ? 2.2 : 1);
    }

    const blip = (from, to, dur) => {
      const out = new Float32Array(secs(dur * 4));
      let ph = 0;
      for (let i = 0; i < out.length; i++) {
        const t = i / SR;
        ph += (TAU * (to + (from - to) * Math.exp(-t / (dur / 3)))) / SR;
        out[i] = Math.sin(ph) * Math.min(1, t / 0.001) * Math.exp(-t / dur);
      }
      return fade(out, 0, 0.005);
    };
    add('sfx', click(rng, { hz: 3400, body: 0.5, vel: 1 }), wifiOff, { gain: -8, send: 0.2 });
    add('sfx', blip(1400, 350, 0.05), wifiOff, { gain: -24, send: 0.3 });
    const send = at('send');
    add('sfx', click(rng, { hz: 2600, body: 0.6, vel: 0.9 }), send, { gain: -17, send: 0.2 });
    add('sfx', blip(700, 1100, 0.03), send, { gain: -26, send: 0.3 });
    for (const t of scatter(rng, send + 0.3, send + 2.8, () => 16)) {
      addNote('sfx', grainTone(rng, midiHz(pick(rng, [84, 87, 89, 91, 96])), between(rng, 0.008, 0.016)), t, {
        gain: between(rng, -38, -32),
        pan: between(rng, -0.3, 0.3),
        send: 0.5,
      });
    }

    const lift = noise(rng, secs(back - send - 0.5));
    svf(lift, (i) => 800 * 6 ** (i / lift.length), 1.5, 'band');
    for (let i = 0; i < lift.length; i++) lift[i] *= (i / lift.length) ** 3;
    add('sfx', fade(lift, 0, 0.003), back - lift.length / SR, { gain: -22, send: 0.3 });

    add('sfx', click(rng, { hz: 4200, body: 0.5, vel: 1, decay: 0.0009 }), lock, { gain: -6, send: 0.3 });
    add('sfx', click(rng, { hz: 2600, body: 0.6, vel: 0.7, decay: 0.0012 }), lock + 0.018, { gain: -15, send: 0.3 });
  }

  {
    const rng = seeded('implode');
    const from = at('implode');
    const to = until('implode');
    const span = to - from;
    const grainsTo = to - 0.3 * span;

    const backwards = stereo(crack.l.length);
    backwards.l.set(Float32Array.from(crack.l).reverse());
    backwards.r.set(Float32Array.from(crack.r).reverse());
    add('outro', backwards, from - crack.l.length / SR, { gain: -12 });

    const len = secs(span);
    const fwd = stereo(len + secs(0.4));
    const swell = padChord(rng, CHORDS.C7sus.notes, 0.12, {
      start: 0,
      cutoff: () => 3200,
      attack: 0.004,
      release: 0.35,
    });
    if (music) place(fwd, swell, 0);
    place(fwd, grainWash(rng, { decay: 1, lo: 300, hi: 9000, len: span }), 0, 0.8);
    place(fwd, clap(rng, { vel: 1, decay: 0.2 }), 0, 0.6);
    // A long tail and a slow wash, so that played backwards the swell is already there under the first particles.
    const tail = reverb(fwd, { rt60: 5, predelay: 0.01, damping: 6500, size: 1.3 });
    const reversed = stereo(len);
    for (let i = 0; i < len; i++) {
      const j = len - 1 - i;
      const u = i / len;
      const mid = (tail.l[j] + tail.r[j] + 0.3 * (fwd.l[j] + fwd.r[j])) / 2;
      const side = ((tail.l[j] - tail.r[j]) / 2) * (1 - u);
      const g = 0.3 + 0.7 * u;
      reversed.l[i] = (mid + side) * g;
      reversed.r[i] = (mid - side) * g;
    }
    fade(reversed.l, 0.05, 0.006);
    fade(reversed.r, 0.05, 0.006);
    // Once the grains start building the key, the swell steps back so the blocks are heard over it.
    const yieldTo = (sig) => {
      for (const ch of sig.l ? [sig.l, sig.r] : [sig]) {
        for (let i = 0; i < ch.length; i++) ch[i] *= 1 - 0.65 * smooth(ramp(from + i / SR, grainsTo, grainsTo + 0.15));
      }
      return sig;
    };
    add('outro', yieldTo(reversed), from, { gain: -1 });

    for (const t of scatter(rng, from, grainsTo, (t) => 30 * 12 ** ramp(t, from, grainsTo))) {
      const u = (t - from) / (grainsTo - from);
      const m = rng() < u ? pick(rng, [65, 72, 77]) : pick(rng, PENTATONIC) + 12 * Math.floor(rng() * 3);
      const g = tickOf(rng, midiHz(m), between(rng, 0.01, 0.03));
      add('outro', g, t, { gain: -28 + 6 * u + between(rng, -4, 0), pan: between(rng, -1, 1) * (1 - u) });
    }
    // The push run backwards: where the dive's tones climbed an octave, these fall one, and the sub under them
    // falls from F2 to F1, growing as it goes, so the pull ends on the key.
    const shepard = new Float32Array(len);
    const suck = new Float32Array(len);
    const ph = Float64Array.from({ length: 5 }, () => rng());
    let sph = 0;
    for (let i = 0; i < len; i++) {
      const u = i / len;
      const base = midiHz(41) * 2 ** (1 - u);
      let s = 0;
      for (let k = 0; k < 5; k++) {
        const f = base * 2 ** k;
        ph[k] += f / SR;
        s += Math.sin(TAU * ph[k]) * Math.exp(-(Math.log2(f / 650) ** 2) / (2 * 1.1 ** 2));
      }
      shepard[i] = s * (0.3 + 0.7 * u ** 1.5);
      sph += (TAU * base) / 2 / SR;
      suck[i] = Math.sin(sph) * u ** 2.5;
    }
    addNote('outro', yieldTo(fade(saturate(shepard, 1.3), 0.05, 0.006)), from, { gain: -21 });
    add('outro', yieldTo(fade(saturate(suck, 2.2), 0.05, 0.006)), from, { gain: -14 });

    // Back out of the key it is built again, quickly and more softly, and pulled in onto the clunk.
    const slam = at('locked') - SLAM_GAP;
    for (const [t, midi, vel] of blockRun(rng, slam - 0.7, slam - 0.012, 10)) {
      // Rounded off, so that against the swell they read as blocks rather than clicks.
      const soft = filter(
        filter(block(rng, blockHz(midi), { vel }), biquad('lowpass', 3200, 0.7)),
        biquad('lowpass', 3200, 0.7),
      );
      add('sfx', soft, t, { gain: -18, pan: between(rng, -0.15, 0.15), send: 0.1 });
    }
    add('outro', suction(rng, slam - to), to, { gain: -8 });
    add('outro', theClunk, at('locked'), { gain: -4 });

    const end = at('end-card');
    add('outro', kick(rng, { vel: 1.1, decay: 0.6, punch: 1.1 }), end, { gain: -3 });
    add('outro', grainWash(rng, { decay: 0.9, lo: 300, hi: 7500, len: 3 }), end, { gain: -19, send: 0.5 });
    const final = CHORDS.Fmadd9.notes;
    addNote(
      'outro',
      padChord(rng, final, 0.25, {
        start: end,
        cutoff: (t) => 600 + 2400 * Math.exp(-(t - end) / 0.6),
        attack: 0.004,
        release: 0.6,
      }),
      end,
      { gain: -14, send: 0.6 },
    );
    addNote('outro', bell(rng, 72, { vel: 0.9, decay: 0.7 }), end, { gain: -12, pan: -0.1, send: 0.6 });
    addNote('outro', bell(rng, 77, { vel: 1, decay: 0.8 }), end + beat / 2, { gain: -12, pan: 0.1, send: 0.6 });
    addNote('outro', bell(rng, 53, { vel: 0.7, decay: 0.8, bright: 0.5 }), end, { gain: -16, send: 0.4 });
  }

  if (!music) addFoley(sheet, add);

  const duck = new Float32Array(n);
  for (const k of music ? kicks : []) {
    const s = secs(k);
    for (let i = 0; i < secs(1) && s + i < n; i++) {
      const t = i / SR;
      duck[s + i] = Math.max(duck[s + i], t < 0.004 ? t / 0.004 : Math.exp(-(t - 0.004) / 0.11));
    }
  }
  for (const [name, depth] of Object.entries(DUCK)) {
    const tr = tracks[name];
    for (let i = 0; i < n; i++) {
      const g = 1 - depth * duck[i];
      tr.l[i] *= g;
      tr.r[i] *= g;
    }
  }

  const buses = {};
  for (const [bus, space] of Object.entries(BUSES)) {
    const sum = reverb(sends[bus], space);
    for (const [name, b] of Object.entries(TRACKS)) {
      if (b !== bus) continue;
      for (let i = 0; i < n; i++) {
        sum.l[i] += tracks[name].l[i];
        sum.r[i] += tracks[name].r[i];
      }
    }
    buses[bus] = sum;
  }

  // Everything of the print stops dead under the crack.
  for (const ch of [buses.print.l, buses.print.r]) {
    for (let i = secs(obliterate); i < n; i++)
      ch[i] *= i < secs(obliterate + 0.004) ? 1 - (i - secs(obliterate)) / secs(0.004) : 0;
  }

  // The intro and outro are band-limited at 18 kHz, which takes the glassy top off the blocks' edges.
  for (const bus of [buses.intro, buses.outro]) {
    for (const ch of [bus.l, bus.r]) svf(svf(ch, 18000, 0.54), 18000, 1.31);
  }

  // The quarter second before the drop is held truly silent, tails included, so the drop lands on nothing.
  {
    const { l, r } = buses.intro;
    const a = secs(silenceFrom - 0.012);
    const b = secs(silenceFrom);
    for (let i = a; i < n; i++) {
      const g = i < b ? Math.cos(((i - a) / (b - a)) * (Math.PI / 2)) ** 2 : 0;
      l[i] *= g;
      r[i] *= g;
    }
  }

  // Wi-Fi off: the music goes behind a wall until the reply proves it still works; at the lock it is swallowed.
  {
    const lockEnd = lock + 0.2;
    const cutoff = (i) => {
      const t = i / SR;
      if (t >= lock) return 18000 * (80 / 18000) ** ramp(t, lock, lockEnd);
      if (t >= back && t < back + 0.003) return 380 * (18000 / 380) ** ((t - back) / 0.003);
      if (t >= wifiOff && t < back) return 18000 * (380 / 18000) ** ramp(t, wifiOff, wifiOff + 0.07);
      return 18000;
    };
    // The music draws back just before the lock so its click lands in space, then is swallowed after it.
    const inhale = lock - 0.12;
    const gain = (t) => {
      if (t < inhale) return 1;
      if (t < lock) return 1 - 0.7 * smooth(ramp(t, inhale, lock));
      return t < lockEnd ? 0.3 * Math.cos(ramp(t, lock, lockEnd) * (Math.PI / 2)) ** 2 : 0;
    };
    for (const ch of [buses.music.l, buses.music.r]) {
      svf(svf(ch, cutoff, 0.54), cutoff, 1.31);
      for (let i = secs(inhale); i < n; i++) ch[i] *= gain(i / SR);
    }
  }

  const mix = stereo(n);
  for (const bus of Object.values(buses)) {
    for (let i = 0; i < n; i++) {
      mix.l[i] += bus.l[i];
      mix.r[i] += bus.r[i];
    }
  }
  const out = master(mix, { targetLufs: music ? -14 : -18, ceilingDb: -1.7 });
  // The master's filters ring for a few milliseconds after the gate; the hushes are made exact after them.
  for (const [from, to] of [
    [silenceFrom, drop],
    [at('key-turn') - SLAM_GAP, at('key-turn')],
    [at('locked') - SLAM_GAP, at('locked')],
  ]) {
    for (let i = secs(from); i < secs(to); i++) {
      const g = i < secs(from) + secs(0.004) ? Math.cos(((i - secs(from)) / secs(0.004)) * (Math.PI / 2)) ** 2 : 0;
      out.l[i] *= g;
      out.r[i] *= g;
    }
  }
  // The tail is designed to have died away by now; this only guarantees digital silence at the last sample.
  const fadeFrom = secs(sheet.duration - 0.6);
  const fadeTo = secs(sheet.duration - 0.05);
  for (let i = fadeFrom; i < n; i++) {
    const g = i < fadeTo ? Math.cos(((i - fadeFrom) / (fadeTo - fadeFrom)) * (Math.PI / 2)) ** 2 : 0;
    out.l[i] *= g;
    out.r[i] *= g;
  }
  return { mix: out, tracks, buses };
}

// The print breaking: a dry crack in a few fractures over a sub hit, all gone within 150 ms and given no room,
// so it stays a break and never turns into dust.
function shatter(rng) {
  const n = secs(0.16);
  const out = stereo(n);
  const sub = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    ph += (TAU * midiHz(29) * (1 + 3 * Math.exp(-t / 0.012))) / SR;
    sub[i] = Math.sin(ph) * Math.min(1, t / 0.0004) * Math.exp(-t / 0.05);
  }
  saturate(sub, 2.5);
  // Fractures running on from the first break, each a little smaller, then nothing.
  const shards = Array.from({ length: 9 }, (_, k) => [k ? k * 0.011 + between(rng, -0.002, 0.002) : 0, 0.9 ** k]);
  for (const ch of [out.l, out.r]) {
    // Kept below 12 kHz and given a 0.3 ms edge: anything sharper overshoots between samples once limited.
    const src = filter(filter(noise(rng, n), biquad('highpass', 500, 0.7)), biquad('lowpass', 12000, 0.7));
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      let env = 0;
      for (const [at, g] of shards) if (t >= at) env += g * Math.exp(-(t - at) / 0.009) * Math.min(1, t / 0.0003);
      ch[i] = Math.tanh(src[i] * env * 3) * 0.8 * Math.min(1, Math.exp(-(t - 0.1) / 0.02)) + sub[i] * 0.7;
    }
    fade(ch, 0, 0.03);
  }
  return out;
}

// The order a key is built in: single blocks at `rate` a second at first, then faster and faster into a run,
// climbing through the notes of F minor 9 from F3 and settling on C6 for the last of them.
function blockRun(rng, from, to, rate) {
  const notes = [53, 55, 56, 60, 63, 65, 67, 68, 72, 75, 77, 79, 80, 84];
  const run = [];
  for (let t = from; t < to; t += 1 / (rate * (45 / rate) ** (ramp(t, from, to) ** 2.2))) {
    const u = ramp(t, from, to);
    run.push([
      t + between(rng, -0.002, 0.002),
      notes[Math.min(notes.length - 1, Math.round(u ** 0.75 * notes.length))],
      0.85 + 0.15 * u,
    ]);
  }
  return run;
}

// White running through the key from the teeth to the bow: the clunk's ring an octave up, brightening as it
// travels across the stereo field, with paired partials a few hertz apart so it shimmers, gone in 0.4 s.
function whiteSweep(rng) {
  const n = secs(0.4);
  const out = stereo(n);
  const partials = [2374, 3460, 4748, 7244].flatMap((f) => [f - 2.5, f + 2.5]);
  const phases = partials.map(() => rng() * TAU);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const u = i / n;
    const centre = Math.log2(2374) + u * Math.log2(7244 / 2374);
    let s = 0;
    partials.forEach((f, k) => {
      s += Math.sin(phases[k] + TAU * f * t) * Math.exp(-((Math.log2(f) - centre) ** 2) / (2 * 0.45 ** 2));
    });
    s *= Math.min(1, t / 0.015) * Math.sin(Math.PI * Math.min(1, u * 1.1)) ** 2 * 0.25;
    const angle = (Math.PI / 4) * (1 + 0.5 * (2 * u - 1));
    out.l[i] = s * Math.cos(angle) * Math.SQRT2;
    out.r[i] = s * Math.sin(angle) * Math.SQRT2;
  }
  return out;
}

// The pull that brings the particles in: noise drawn up through a rising band, and a sub rising from F1 to F2,
// both growing exponentially so that most of the rise comes in the last quarter second, then stopping dead.
function suction(rng, dur) {
  const n = secs(dur);
  const out = stereo(n);
  const tau = 0.09;
  const grow = (t) => (Math.exp(t / tau) - 1) / (Math.exp(dur / tau) - 1);
  const sub = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const w = grow(i / SR);
    ph += (TAU * midiHz(29) * 2 ** w) / SR;
    sub[i] = Math.sin(ph) * w;
  }
  saturate(sub, 2);
  const shared = noise(rng, n);
  for (const ch of [out.l, out.r]) {
    const own = noise(rng, n);
    for (let i = 0; i < n; i++) ch[i] = shared[i] + own[i] * (1 - grow(i / SR));
    svf(ch, (i) => 300 * 20 ** grow(i / SR), 1.3, 'band');
    for (let i = 0; i < n; i++) ch[i] = ch[i] * grow(i / SR) * 1.5 + sub[i] * 0.6;
    fade(ch, 0, 0.001);
  }
  return out;
}

// The white key breaking: the print's crack again, but lighter underneath and ringing like metal.
function keyBurst(rng) {
  const out = shatter(rng);
  const modes = [1187, 1730, 2481, 3622, 5190, 7040];
  for (const [ch, side] of [
    [out.l, -1],
    [out.r, 1],
  ]) {
    filter(ch, biquad('highpass', 300, 0.7));
    const phases = modes.map(() => rng() * TAU);
    for (let i = 0; i < ch.length; i++) {
      const t = i / SR;
      let s = 0;
      modes.forEach((f, k) => {
        s += Math.sin(phases[k] + TAU * f * (1 + side * 0.004) * t) * Math.exp(-t / (0.06 - 0.006 * k));
      });
      ch[i] += s * 0.18 * Math.min(1, t / 0.0005);
    }
    fade(ch, 0, 0.03);
  }
  return out;
}
