// Everything that depends on the frame's shape. Another aspect ratio is another entry here: new numbers
// for the same shots, not new code. Positions are world px (origin at the frame's centre, y down) unless
// they say otherwise; framings are in the app's own CSS px.

const full = { center: [640, 360], zoom: 1 };
const float = { center: [640, 360], zoom: 0.54, at: [0.715, 0.5], tilt: [-0.2, 0.05, 0] };
const composer = { center: [768, 360], zoom: 1.6, at: [0.5, 0.45] };

export const FORMATS = {
  landscape: {
    width: 1920,
    height: 1080,
    focal: 1200,
    window: { width: 1280, height: 720 },
    grain: 4,
    print: { center: [0, -36], height: 820 },
    key: { center: [0, -24], unit: 228, aim: [0, 0] },
    lattice: { cell: 18, depth: -90, radius: 820 },
    caption: { size: 68, baseline: 0.9, x: 0.5, align: 'center', maxWidth: 1500 },
    title: { x: 0.06, y: 0.46, size: 132, tagline: 38, width: 640 },
    end: { key: [0, -150], keyUnit: 150, title: 0.66, size: 104, tagline: 36 },
    wifi: { size: 84 },
    shots: {
      recruiter: [
        [10, full],
        [10.75, float],
        [11.9, { ...float, zoom: 0.57, tilt: [-0.15, 0.04, 0] }],
        [12.7, composer],
        [14.9, { ...composer, zoom: 1.66 }],
        // The reply's last line stays above the caption while it streams.
        [15, { center: [768, 150], zoom: 1.75, at: [0.5, 0.42] }],
        [15.9, { center: [768, 170], zoom: 1.74, at: [0.5, 0.42] }],
        [16.4, { center: [768, 268], zoom: 1.72, at: [0.5, 0.42] }],
        [17.5, { center: [768, 372], zoom: 1.68, at: [0.5, 0.42] }],
        [20, { center: [768, 386], zoom: 1.66, at: [0.5, 0.42] }],
      ],
      dinner: [
        [20, { center: [768, 190], zoom: 1.74, at: [0.5, 0.42] }],
        [22, { center: [768, 235], zoom: 1.7, at: [0.5, 0.42] }],
      ],
      search: [
        [22, { center: [640, 170], zoom: 1.85, at: [0.5, 0.4] }],
        [24, { center: [640, 185], zoom: 1.92, at: [0.5, 0.4] }],
      ],
      voice: [
        [24, { center: [740, 455], zoom: 1.8, at: [0.5, 0.45] }],
        [26, { center: [640, 520], zoom: 2.4, at: [0.5, 0.45] }],
      ],
      sealed: [
        [26, { center: [768, 320], zoom: 2.0, at: [0.5, 0.4] }],
        [26.8, { center: [768, 330], zoom: 2.08, at: [0.5, 0.4] }],
        [27.25, { center: [740, 236], zoom: 1.36, at: [0.5, 0.42] }],
        [28, { center: [740, 246], zoom: 1.4, at: [0.5, 0.42] }],
      ],
      security: [
        [28, { center: [790, 190], zoom: 2.25, at: [0.5, 0.42] }],
        [30.2, { center: [790, 430], zoom: 2.25, at: [0.5, 0.42] }],
        [30.85, { center: [560, 420], zoom: 1.25 }],
        [31.2, full],
      ],
    },
  },
};
