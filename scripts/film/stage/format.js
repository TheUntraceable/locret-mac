// Everything that depends on the frame's shape. Another aspect ratio is another entry here: new numbers
// for the same shots, not new code. Positions are world px (origin at the frame's centre, y down) unless
// they say otherwise; framings are in the app's own CSS px.

import { punch } from './camera.js';

const full = { center: [480, 300], zoom: 1 };
// The whole window, as large as the picture area holds it.
const whole = { rect: [0, 0, 960, 600] };
// Blocks of the window, each shown alone, its edges in the gaps round it (app CSS px, as laid out at the
// shot's time).
const block = (rect) => ({ rect, clip: [rect] });
const composer = block([100, 207, 860, 376]);
const letter = block([104, 98, 856, 462]);
const recalled = block([104, 141, 856, 343]);
const ending = { ...block([104, 212, 856, 462]), below: 140 };
// The sealed header over a block below it, leaving out what lies between, half under the header.
const underHeader = (rect) => ({
  rect: [80, 0, 878, rect[3]],
  clip: [[80, 0, 878, 52], rect],
});
const sealedClosed = underHeader([270, 150, 690, 435]);
const sealedLetter = underHeader([104, 128, 856, 462]);
const chainTop = block([515, 159, 925, 431]);
const chainEnd = block([515, 347, 925, 590]);
export const FORMATS = {
  landscape: {
    width: 1920,
    height: 1080,
    focal: 1200,
    window: { width: 960, height: 600 },
    grain: 4,
    print: { center: [0, -36], height: 820 },
    key: { center: [0, -24], unit: 228, aim: [0, 0] },
    lattice: { cell: 18, depth: -90, radius: 820 },
    // baseline: where the line ends when no app shot places it; band: the frame rows over which the dive's
    // grain dims above it; gap: between an app shot's block and it.
    caption: { size: 76, line: 1.1, baseline: 0.9, x: 0.5, maxWidth: 1600, band: [760, 840], gap: 40 },
    // clear: the frame columns over which the window's left edge comes back in behind the name.
    title: { x: 0.045, y: 0.47, size: 260, tagline: 44, width: 900, clear: [800, 880] },
    // speed: CSS px a second the sound travels out from the middle.
    voice: { gap: 8, width: 1240, height: 132, cell: 6, speed: 1500 },
    end: { key: [0, -150], keyUnit: 150, title: 0.64, size: 150, tagline: 40 },
    wifi: { size: 76, gap: 22 },
    // Where app shots and their captions are composed, with a margin all round.
    area: [64, 28, 1856, 1052],
    shots: {
      recruiter: [
        [10, full],
        // The drop: thrown back on the beat to the right of the frame, leaving the left to the name.
        [11.9, { center: [480, 300], zoom: 0.74, at: [0.845, 0.5], tilt: [-0.12, 0.03, 0] }, punch],
        // Cut on the beat to the composer, with the line above it, as the prompt is typed.
        [12, { ...composer, drift: 0.96 }],
        [15, composer],
        [15, { ...whole, drift: 0.97 }],
        [18, whole],
        // In on the reply as a whole letter, from its greeting to its buttons.
        [18, { ...letter, drift: 0.92 }],
        [20, letter],
      ],
      dinner: [
        // What it recalled, and the reply starting from it.
        [20, { ...recalled, drift: 0.96 }],
        [22, recalled],
      ],
      search: [
        [22, { rect: [150, 62, 810, 354], clip: [[160, 72, 800, 344]], drift: 0.97 }],
        [24, { rect: [150, 62, 810, 354], clip: [[160, 72, 800, 344]] }],
      ],
      voice: [
        // The end of the reply and the button reading it, which becomes Stop, above the voice.
        [24, { ...ending, drift: 0.97 }],
        [26, ending],
      ],
      sealed: [
        // Closed, waiting for Touch ID; then cut, as it opens, to the letter in it.
        [26, { ...sealedClosed, drift: 0.97 }],
        [27, sealedClosed],
        [27, { ...sealedLetter, drift: 0.97 }],
        [28, sealedLetter],
      ],
      security: [
        // The key chain in two parts, cut on the beat, whole steps inside the card, then the whole window
        // for the lock.
        [28, { ...chainTop, drift: 0.96 }],
        [29.3, chainTop],
        [29.3, { ...chainEnd, drift: 0.97 }],
        [30.1, chainEnd],
        [30.1, whole],
        [30.85, whole],
        [31.2, full],
      ],
    },
  },
};
