import { syllables } from '../stage/syllables.js';
import { between, biquad, fade, filter, noise, secs, seeded, stereo, svf } from './dsp.mjs';
import { click, grainNoise, grainWash, kick } from './voices.mjs';

// What is done on screen between the drop and the lock, heard only when there is no music over it. Offsets are
// from the scene's cue and follow the steps in stage/scenes.js and the captions in stage/overlay.js.
export function addFoley(sheet, add) {
  const cue = (id) => sheet.cues.find((c) => c.id === id);
  const at = (id) => cue(id).at;
  const rng = seeded('foley');

  const key = (t, vel = 1) => {
    const hz = between(rng, 1700, 3000);
    add('sfx', click(rng, { hz, body: 0.4, vel, decay: 0.0009 }), t, {
      gain: -10,
      pan: between(rng, -0.12, 0.12),
      send: 0.2,
    });
    add('sfx', grainNoise(rng, between(rng, 220, 340), 0.03), t, { gain: -13 });
  };
  // Down, then up a moment later and lighter.
  const mouse = (t) => {
    add('sfx', click(rng, { hz: 2400, body: 0.6, vel: 0.9, decay: 0.0012 }), t, { gain: -10, send: 0.15 });
    add('sfx', click(rng, { hz: 3300, body: 0.4, vel: 0.5, decay: 0.0009 }), t + 0.07, { gain: -13, send: 0.15 });
  };
  const thump = (t, gain, decay = 0.12) => add('sfx', kick(rng, { hz: 48, vel: 0.8, decay, punch: 0.25 }), t, { gain });
  // Air moving past with the picture, loudest at `t`.
  const whoosh = (t, { gain, before = 0.16, after = 0.3, lo = 350, hi = 2200, side = 1 }) => {
    const n = secs(before + after);
    const out = stereo(n);
    const src = noise(rng, n);
    const peak = before / (before + after);
    const shape = (u) => (u < peak ? (u / peak) ** 2.5 : (1 - (u - peak) / (1 - peak)) ** 2);
    svf(src, (i) => lo + (hi - lo) * shape(i / n), 1.1, 'band');
    for (let i = 0; i < n; i++) {
      const u = i / n;
      const angle = (Math.PI / 4) * (1 + side * (u - 0.5));
      out.l[i] = src[i] * shape(u) * Math.cos(angle) * Math.SQRT2;
      out.r[i] = src[i] * shape(u) * Math.sin(angle) * Math.SQRT2;
    }
    add('sfx', out, t - before, { gain, send: 0.3 });
  };

  // A still room under the app, so the space between two clicks is quiet rather than dead.
  const drop = at('drop');
  const room = stereo(secs(at('lock') + 0.2 - drop));
  for (const ch of [room.l, room.r]) {
    ch.set(filter(filter(noise(rng, ch.length), biquad('lowpass', 420, 0.7)), biquad('highpass', 50, 0.7)));
    fade(ch, 0.6, 0.2);
  }
  add('sfx', room, drop, { gain: -23 });

  // The name lands, then the camera goes past it to the composer.
  add('sfx', kick(rng, { hz: 40, vel: 1.1, decay: 0.5, punch: 0.9 }), drop, { gain: -4, send: 0.2 });
  add('sfx', grainWash(rng, { decay: 0.5, lo: 250, hi: 6500, len: 2 }), drop, { gain: -17, send: 0.5 });
  whoosh(drop + 1.6, { gain: -9, before: 0.35, after: 0.45, hi: 1500 });

  thump(at('still-works'), -9);
  // Fine ticks while a reply is being written.
  const writing = (from, to) => {
    for (let t = from; t < to; t += between(rng, 0.035, 0.1)) {
      add('sfx', grainNoise(rng, between(rng, 2200, 5200), between(rng, 0.004, 0.009), 1.4), t, {
        gain: between(rng, -15, -9),
        pan: between(rng, -0.3, 0.3),
        send: 0.2,
      });
    }
  };
  writing(at('send') + 0.3, at('cut-recall') - 0.15);

  const recall = at('cut-recall');
  whoosh(recall, { gain: -7 });
  writing(recall + 0.05, recall + 0.62);
  mouse(recall + 1.2);
  whoosh(recall + 1.24, { gain: -14, before: 0.03, after: 0.14, lo: 600, hi: 2600 });

  const search = at('cut-search');
  whoosh(search, { gain: -7, side: -1 });
  for (let k = 0; k < 5; k++) key(search - 0.02 + 0.084 * k + between(rng, -0.012, 0.012), between(rng, 0.7, 1));

  // The results open under the search.
  whoosh(search + 0.75, { gain: -10, before: 0.03, after: 0.2, lo: 500, hi: 2400 });
  thump(search + 0.75, -14, 0.05);

  const voice = at('cut-voice');
  key(voice - 0.01, 1);
  whoosh(voice, { gain: -9 });
  mouse(voice + 0.06);
  // Breath in the shape the meter draws: a reading heard through a wall, with no words and no pitch.
  for (const { at: from, length, peak } of syllables()) {
    const t = voice + 0.08 + from;
    if (t + length > at('cut-sealed') - 0.05) break;
    add('sfx', grainNoise(rng, between(rng, 380, 620), length, 1.6), t, {
      gain: -9 + 20 * Math.log10(peak),
      send: 0.35,
    });
  }

  const sealed = at('cut-sealed');
  whoosh(sealed, { gain: -6, before: 0.2, after: 0.5, lo: 200, hi: 1200, side: -1 });
  thump(sealed, -8, 0.25);
  mouse(at('seal') - 0.3);
}
