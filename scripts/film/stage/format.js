// Everything that depends on the frame's shape. Another aspect ratio is another entry here: new numbers
// for the same shots, not new code. Positions are world px (origin at the frame's centre, y down) unless
// they say otherwise; framings are in the app's own CSS px.

import { RECALL_CLICK } from './scenes.js';
import { T } from './shots.js';

export const FORMATS = {
  landscape: {
    width: 1920,
    height: 1080,
    focal: 1200,
    window: { width: 960, height: 600 },
    // baseline: where the line ends when no app shot places it; band: the frame rows its words take in the
    // dive, where the grain dims round them; gap: between an app shot's block and it.
    // How much every app shot grows over its length, as the camera pushes in.
    push: 0.02,
    caption: { size: 76, line: 1.1, baseline: 0.9, x: 0.5, maxWidth: 1600, band: [905, 965], gap: 40 },
    // dim: how much of the window still shows under the name; hide: the frame px (at the drop) of the
    // window's heading and composer, kept dark behind the name so nothing shows through its letters.
    title: { y: 0.5, size: 280, tagline: 52, dim: 0.16, hide: [560, 360, 1820, 700] },
    // A box `height` tall above the caption with the bars in its middle: `bar` wide, one every `step`,
    // `reach` tall at the loudest.
    voice: { gap: 24, width: 476, height: 300, bar: 8, step: 18, reach: 170 },
    end: { title: 0.64, size: 150, tagline: 40 },
    // The key: its grain (frame px) and blocks (key units), how far its light is pushed towards white, and
    // its final pose with the turn it makes to get there. At the start it fills `height` of the frame,
    // centred on the line; at the end it stands above the name, smaller, so it has more grains to the px
    // and more light to hold its own beside the name.
    key: {
      grain: 1.6,
      block: 0.022,
      exposure: 1.45,
      yaw: 0.3,
      pitch: -0.12,
      turn: 0.45,
      open: { height: 0.58, at: [0, 0] },
      end: { height: 0.3, at: [0, -150], density: 1.4, exposure: 1.75 },
    },
    wifi: { size: 76, gap: 22 },
    // The window as the flight leaves it at the drop, against filling the frame, and the creep it carries
    // on with: the share of its size it grows by a second.
    drop: { size: 0.96, creep: 0.014 },
    // Scenes filmed in one take (see takeFraming in shots.js): each move lands `point` (app CSS px) at `at`
    // (frame px) at `scale` times the fill.
    takes: {
      recruiter: {
        from: T.drop,
        to: T.recall,
        moves: [
          // In on the composer and level, never rising: wide enough that once sent the question lands whole
          // below the top edge, with the thinking under it.
          { from: T.drop + 1.4, to: T.drop + 2.6, scale: 1.161, point: [608, 300], at: [960, 540] },
        ],
        still: [T.drop + 2.6, T.works - 0.4],
        // Down with the reply as it is written, at rest once its last lines are in; what it leaves goes
        // out through a fade at the top of the frame, `top` app CSS px deep.
        pans: [{ from: T.works + 0.1, to: T.works + 1.5, by: 200 }],
        fade: { from: T.works + 0.1, top: 22 },
        // The sidebar goes as the name lands, under it and the dim, since the push leaves part of it in
        // frame; once sent, only the chat above the composer.
        clips: [
          [T.drop, [256, 0, 960, 600]],
          [T.send, [256, 0, 960, 787]],
        ],
      },
    },
    // Where app shots and their captions are composed, with a margin all round.
    area: [64, 28, 1856, 1052],
    // One framing a scene, pushed in. Each clip edge lies in a gap between lines. The dinner shot shows
    // the question, what was recalled and the first of the answer, then the popover over the answer; the
    // answer's second paragraph stays below the edge, and the mark that shows it is still being written
    // above it. The search shot is the palette, most of the frame wide.
    shots: {
      dinner: {
        framing: { rect: [104, 52, 856, 350] },
        clips: [
          [T.recall, [[96, 52, 864, 298]]],
          [
            RECALL_CLICK,
            [
              [96, 52, 864, 298],
              [116, 179, 500, 341],
            ],
          ],
        ],
      },
      // The palette alone: at this size the window's header would sit cut at the frame's edge above it.
      // It opens to its full height on the frame its results come in (measured); held, not pushed, so its
      // top edge stays still as it grows.
      search: {
        framing: { rect: [160, 72, 800, 350], scale: 2.25 },
        push: 0,
        clips: [
          [T.search, [[160, 72, 800, 180]]],
          [T.search + 0.75, [[160, 72, 800, 350]]],
        ],
      },
      // The reply's last lines and its buttons, large, centred over the voice.
      voice: { framing: { rect: [114, 330, 529, 456], clip: [[100, 323, 545, 462]], scale: 2.5, below: 330 } },
      sealed: {
        // The whole window, as large as it can be and stay clear above the caption while that is up;
        // pushed in to the window as the flight left it once the caption has gone, at rest by the time
        // the pull back starts.
        framing: { center: [480, 300], zoom: 0.79, at: [0.5, 0.41] },
        to: { center: [480, 300], zoom: 0.96, at: [0.5, 0.5] },
        settles: true,
        until: T.seal[1] + 0.4,
      },
    },
  },
};
