// Everything that depends on the frame's shape. Another aspect ratio is another entry here: new numbers
// for the same shots, not new code. Positions are world px (origin at the frame's centre, y down) unless
// they say otherwise; framings are in the app's own CSS px.

import { T } from './shots.js';

const full = { center: [480, 300], zoom: 1 };
// The whole window, as large as the picture area holds it.
const whole = { rect: [0, 0, 960, 600] };
// Blocks of the window, each shown alone, its edges in the gaps round it (app CSS px, as laid out at the
// shot's time).
const block = (rect) => ({ rect, clip: [rect] });
const composer = block([100, 207, 860, 376]);
// The message column alone, question and reply, as large as the frame holds its width; set lower down it
// as the reply grows. Its edges fade, so a line passing under one is never seen cut.
const column = (top) => ({ ...block([104, top, 856, top + 380]), fade: [36, 36] });
const letter = block([104, 98, 856, 462]);
const recalled = { ...block([104, 141, 856, 343]), fade: [0, 60] };
const ending = { ...block([104, 212, 856, 462]), below: 140 };
// The sealed header over a block below it, leaving out what lies between, half under the header.
const underHeader = (rect) => ({
  rect: [80, 0, 878, rect[3]],
  clip: [[80, 0, 878, 52], rect],
});
const sealedClosed = underHeader([270, 150, 690, 435]);
const sealedLetter = underHeader([104, 128, 856, 462]);
// The card whole round its edge where it has one; cut between two steps where it does not.
const chainTop = { ...block([496, 140, 944, 431]), fade: [0, 70] };
const chainEnd = block([496, 347, 944, 596]);
export const FORMATS = {
  landscape: {
    width: 1920,
    height: 1080,
    focal: 1200,
    window: { width: 960, height: 600 },
    grain: 4,
    print: {
      // height: the fingertip the ridges are laid out for; extent: the square grown, wider than any view of it.
      height: 820,
      extent: 1066,
      pattern: {
        seed: 47,
        cores: [
          [-0.14, -0.2],
          [0.12, 0.04],
        ],
        deltas: [
          [-0.62, 0.36],
          [0.56, 0.48],
        ],
        arch: [-0.02, 0],
        lean: -0.22,
        period: 18,
        passes: 14,
      },
      // The core, in print units: the key lies round it.
      core: [-8, -27],
      // The ridges' height.
      relief: 6,
      // Out to whorl[0] from the core every ridge is a ring round the key, giving way to the print's own by
      // whorl[1].
      whorl: [80, 150],
      // The lanes under the camera's way in (see lanes in fingerprint.js), in print units.
      lanes: { sweep: [900, 120], fan: 1.7, wedge: [150, 0.95] },
      // The core's shadow, which the scan's light lifts as it comes.
      shadow: { radius: 175, wander: 220, edge: 190 },
      // Where the scan's light sets off, in print units.
      scan: { from: [-8, 190] },
      // The ground kept dark behind the first caption: its middle and half sizes in frame px.
      quiet: [960, 940, 780, 175],
      // How fast, world px a second, the dark spreads out from the key once the light has reached it.
      dark: 2000,
      // Grains are drawn this many CSS px across wherever they are.
      grain: 2,
    },
    // The one line the camera travels, from the print to the window and back. tilt: how far it dips below
    // the print's level; speed: world px a second over the print; stand: how far above the print the key
    // stands, and landing: how far from the camera, both in key units.
    line: { tilt: 0.16, speed: 190, stand: 0.5, landing: 4.6 },
    // unit: the key's size in world px (print units); lockScreen: its size in CSS px on the lock screen,
    // which its grain is cut to. The lattice behind it at the end, in key units.
    key: { unit: 43, lockScreen: 228 },
    lattice: { cell: 0.079, depth: -0.39, radius: 3.6 },
    // The window at the end of the line, this scale to the frame, and the field of ciphertext before it:
    // a layer of up to `lines` lines (out of `tries`) every `layer` world px, each `height` tall, from `hole`
    // to `reach` off the line, kept from crossing while nearer than `bright`, faded to black by `far`.
    dive: {
      window: 0.15,
      field: { layer: 50, lines: 50, tries: 2000, height: [8, 13], hole: 10, reach: 380, far: 420, bright: 240 },
    },
    // baseline: where the line ends when no app shot places it; band: the frame rows over which the dive's
    // grain dims above it; gap: between an app shot's block and it.
    // How much every app shot grows over its length, as the camera pushes in.
    push: 0.02,
    caption: { size: 76, line: 1.1, baseline: 0.9, x: 0.5, maxWidth: 1600, band: [760, 840], gap: 40 },
    // dim: how much of the window still shows under the name; hide: the frame px (at the drop) of the
    // window's heading and composer, kept dark behind the name so nothing shows through its letters.
    title: { y: 0.5, size: 280, tagline: 52, dim: 0.16, hide: [560, 360, 1820, 700] },
    // speed: CSS px a second the sound travels out from the middle.
    voice: { gap: 8, width: 1240, height: 132, cell: 6, speed: 1500 },
    end: { key: [0, -150], keyUnit: 136, title: 0.64, size: 150, tagline: 40 },
    wifi: { size: 76, gap: 22 },
    // Where app shots and their captions are composed, with a margin all round.
    area: [64, 28, 1856, 1052],
    shots: {
      recruiter: [
        // The drop: the window whole and still under the name; cut on the beat to the composer, with the
        // line above it, as the prompt is typed.
        [T.drop, full],
        [T.type[0], full],
        [T.type[0], { ...composer, drift: 0.96 }],
        [T.send, composer],
        // The reply being written, read at its own size, the camera going down the column with it.
        [T.send, column(56)],
        [T.works + 1.4, column(106)],
        [T.works + 2, column(106)],
        // In on the reply as a whole letter, from its greeting to its buttons.
        [T.works + 2, { ...letter, drift: 0.92 }],
        [T.recall, letter],
      ],
      dinner: [
        // What it recalled, and the reply starting from it.
        [T.recall, { ...recalled, drift: 0.96 }],
        [T.search, recalled],
      ],
      search: [
        [T.search, { rect: [150, 62, 810, 354], clip: [[160, 72, 800, 344]], drift: 0.97 }],
        [T.voice, { rect: [150, 62, 810, 354], clip: [[160, 72, 800, 344]] }],
      ],
      voice: [
        // The end of the reply and the button reading it, which becomes Stop, above the voice.
        [T.voice, { ...ending, drift: 0.97 }],
        [T.sealed, ending],
      ],
      sealed: [
        // Closed, waiting for Touch ID; then cut, as it opens, to the letter in it.
        [T.sealed, { ...sealedClosed, drift: 0.97 }],
        [T.sealed + 1, sealedClosed],
        [T.sealed + 1, { ...sealedLetter, drift: 0.97 }],
        [T.security, sealedLetter],
      ],
      security: [
        // The key chain in two parts, cut on the beat, whole steps inside the card, then the whole window
        // for the lock.
        [T.security, { ...chainTop, drift: 0.96 }],
        [T.security + 1.3, chainTop],
        [T.security + 1.3, { ...chainEnd, drift: 0.97 }],
        [T.security + 2.1, chainEnd],
        [T.security + 2.1, whole],
        [T.lock - 0.15, whole],
        [T.implode[0], full],
      ],
    },
  },
};
