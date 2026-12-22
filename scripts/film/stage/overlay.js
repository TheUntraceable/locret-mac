import { clamp01, easeInOut, easeOut, mix, smooth, span } from './camera.js';
import { hash2, seeded } from './random.js';
import { T } from './shots.js';

// [from, to, text, extra]: the wording is fixed; each is up for at least two seconds, except the model's,
// which has only the gap between the name leaving and the Wi-Fi glyph arriving on its line.
const CAPTIONS = [
  [0, T.obliterate[0], 'Scan your fingerprint.'],
  [T.face + 0.25, T.hush[0] - 0.3, 'Every chat, encrypted.'],
  [T.drop + 1.75, T.wifi - 0.55, 'You pick the model.'],
  [T.wifi, T.works - 0.03, 'Turn off the Wi-Fi.'],
  [T.works, T.recall - 0.03, 'It still works.'],
  [T.recall, T.search - 0.02, 'It remembers.'],
  [T.search, T.voice - 0.02, 'Finds it by meaning.'],
  [T.voice, T.sealed - 0.02, 'Talks back. In your voice.'],
  [T.sealed, T.seal[1] + 0.4, 'Seal a chat with its own key.'],
];
// The name and its line land whole with the drop, over the window dimmed; as the camera starts in on the
// composer they go while the window comes up, the two crossing, the dark behind the letters gone first so
// the window comes up evenly.
const TITLE = {
  at: T.drop,
  leaves: [T.drop + 1.45, T.drop + 1.8],
  bright: [T.drop + 1.4, T.drop + 1.75],
  hidden: [T.drop + 1.4, T.drop + 1.6],
};
// Read aloud is clicked just before its start; the voice runs until the caption goes.
const VOICE = [T.voice + 0.08, T.sealed - 0.02];
// On a beat before its caption, so it is seen working before it goes off on the caption's beat.
const WIFI = { on: T.wifi - 0.5, off: T.wifi, gone: T.recall - 0.03 };

// macOS's arrow, drawn at the size it has in a window, in app CSS px.
const ARROW =
  '<svg viewBox="0 0 17 25" width="17" height="25"><path d="M1.5 1.5v19.2l4.6-4.4 3 7 3-1.3-3-6.9h6.4z" fill="#000" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const captionFrom = (at) => CAPTIONS.find(([from]) => from === at);
const WIFI_ARCS = ['M3 9.2a13 13 0 0 1 18 0', 'M6.2 12.6a8.4 8.4 0 0 1 11.6 0', 'M9.4 16a3.8 3.8 0 0 1 5.2 0'];

/** The words of `text` in `node`, one inline block each, so each can move on its own; set once per text. */
function wordsOf(node, text) {
  if (node.dataset.text !== text) {
    node.dataset.text = text;
    node.replaceChildren(
      ...text.split(' ').flatMap((word, index) => {
        const span = document.createElement('span');
        span.className = 'word';
        span.textContent = word;
        return index === 0 ? [span] : [' ', span];
      }),
    );
  }
  return node.querySelectorAll('.word');
}

/** Word by word from `from`: each rises in over 120 ms, the next 35 ms behind it. */
function riseWords(words, t, from) {
  for (const [index, word] of words.entries()) {
    const start = from + index * 0.035;
    const u = from === 0 ? 1 : span(t, start, start + 0.12);
    const e = easeOut(u);
    word.style.opacity = String(u);
    word.style.transform = `translateY(${(1 - e) * 0.28}em)`;
  }
}

const element = (parent, className, html = '') => {
  const node = document.createElement('div');
  node.className = className;
  node.innerHTML = html;
  parent.append(node);
  return node;
};

export class Overlay {
  constructor(host, format) {
    this.format = format;
    const root = element(host, 'overlay');
    root.style.cssText = 'position:absolute;left:0;top:0;width:var(--width);height:var(--height);pointer-events:none;';
    const style = document.createElement('style');
    style.textContent = css(format);
    document.head.append(style);
    this.root = root;
    this.caption = element(root, 'caption');
    this.wifi = element(
      root,
      'wifi',
      `<svg viewBox="0 0 24 24">${WIFI_ARCS.map((d) => `<path d="${d}"/>`).join('')}<circle cx="12" cy="19.4" r="1.5"/><path class="slash" d="M4 3.5 20.5 20"/></svg>`,
    );
    this.dim = element(root, 'dim');
    this.hidden = element(root, 'hidden');
    this.title = element(
      root,
      'title',
      '<div class="name">Locret</div><div class="tagline">Private chat for AI models on your Mac.</div>',
    );
    this.end = element(root, 'end', '<div class="name"></div><div class="tagline"></div>');
    this.voice = document.createElement('canvas');
    this.voice.className = 'voice';
    root.append(this.voice);
    this.syllables = syllables();
    this.cursor = element(root, 'cursor', ARROW);
    this.black = element(root, 'black');
  }

  hide() {
    this.root.style.visibility = 'hidden';
  }

  /** Where the pointer is in a scene at t, in app CSS px, or null when it is not on screen. */
  cursorAt(scene, t) {
    const keys = scene.cursor;
    if (!keys || t < keys[0].at || t >= scene.to) return null;
    let index = keys.findIndex((key) => key.at > t);
    if (index === -1) index = keys.length;
    const a = keys[Math.max(index - 1, 0)];
    const b = keys[Math.min(index, keys.length - 1)];
    const from = scene.cursorPoint(keys.indexOf(a));
    const to = scene.cursorPoint(keys.indexOf(b));
    const u = a === b ? 1 : easeOut(span(t, a.at, b.at));
    const pressed = (scene.steps ?? []).some(
      (step) => (step.click || step.press) && t >= step.at && t < step.at + (step.press ? 9 : 0.12),
    );
    const gone = scene.cursorGone ?? Number.POSITIVE_INFINITY;
    if (t >= gone) return null;
    return {
      point: [mix(from[0], to[0], u), mix(from[1], to[1], u)],
      pressed,
      shown: Math.min(span(t, keys[0].at, keys[0].at + 0.15), 1 - span(t, gone - 0.12, gone)),
    };
  }

  /** `caption`: where the caption's line ends, in frame px; the Wi-Fi glyph and the voice go by it. */
  draw(t, scene, view, caption) {
    this.root.style.visibility = 'visible';
    this.place(caption);
    this.drawCaption(t);
    this.drawTitle(t);
    this.drawEnd(t);
    this.drawVoice(t);
    this.drawCursor(t, scene, view);
    this.black.style.opacity = String(smooth(span(t, T.fade[0], T.fade[1])));
  }

  /**
   * The patch of the flight's field kept dim behind the caption: how strongly, 0 to 1, the frame rows
   * (CSS px) of the words, and the frame columns they span, measured from the text in the caption's font.
   */
  band(t) {
    const [from, to, text] = captionFrom(T.face + 0.25);
    const { caption, width } = this.format;
    const middle = caption.x * width;
    const half = this.captionWidth(text) / 2;
    return {
      strength: span(t, from - 0.2, from) * (1 - span(t, to, to + 0.25)),
      range: caption.band,
      across: [middle - half, middle + half],
    };
  }

  place(bottom) {
    const { caption, wifi, voice } = this.format;
    const size = caption.size;
    this.caption.style.top = `${bottom}px`;
    // On the x-height: Inter's baseline sits 0.19em above the line's foot and its x-height is 0.55em; the
    // glyph's own middle is half way down its box.
    this.wifi.style.top = `${bottom - 0.19 * size - 0.273 * size - 0.508 * wifi.size}px`;
    this.voice.style.top = `${bottom - size * caption.line - voice.gap - voice.height}px`;
  }

  drawCaption(t) {
    const shown = CAPTIONS.find(([from, to]) => t >= from && t < to);
    this.caption.style.opacity = shown ? '1' : '0';
    this.drawWifi(t);
    if (!shown) return;
    const [from, to, text] = shown;
    // On screen from the first frame of the film; every other one comes in word by word on its beat.
    riseWords(wordsOf(this.caption, text), t, from);
    // The first goes on the frame the print breaks, cut with it.
    this.caption.style.opacity = String(from === 0 ? 1 : clamp01((to - t) / 0.1));
  }

  /** How wide a caption's text is set, in frame px. */
  captionWidth(text) {
    this.widths ??= new Map();
    if (!this.widths.has(text)) {
      const probe = element(this.root, 'caption');
      probe.textContent = text;
      this.widths.set(text, probe.offsetWidth);
      probe.remove();
    }
    return this.widths.get(text);
  }

  drawWifi(t) {
    const rise = easeOut(span(t, WIFI.on, WIFI.on + 0.12));
    const fall = clamp01((WIFI.gone - t) / 0.1);
    this.wifi.style.opacity = String(t < WIFI.on ? 0 : Math.min(rise, fall));
    // On the caption's line, just before its first word, so it never stands over the window above;
    // it slides on the beat the caption's width changes.
    const width = mix(
      this.captionWidth(captionFrom(T.wifi)[2]),
      this.captionWidth(captionFrom(T.works)[2]),
      easeInOut(span(t, T.works, T.works + 0.2)),
    );
    const { gap, size } = this.format.wifi;
    this.wifi.style.transform = `translate(${-width / 2 - gap - size}px, ${(1 - rise) * 0.28 * size}px)`;
    // Switched off on the beat: the arcs empty from the outside in and a stroke crosses them.
    const off = span(t, WIFI.off, WIFI.off + 0.45);
    for (const [index, arc] of [...this.wifi.querySelectorAll('svg > path:not(.slash)')].entries()) {
      arc.style.opacity = String(mix(1, 0.28, easeOut(span(off, index * 0.18, index * 0.18 + 0.45))));
    }
    this.wifi.querySelector('circle').style.opacity = String(mix(1, 0.28, easeOut(span(off, 0.5, 0.9))));
    this.wifi.querySelector('.slash').style.strokeDashoffset = String(24 * (1 - easeOut(span(off, 0.35, 1))));
  }

  drawTitle(t) {
    const on = t >= TITLE.at;
    this.title.style.opacity = String(on ? 1 - smooth(span(t, ...TITLE.leaves)) : 0);
    this.dim.style.opacity = String(on ? 1 - smooth(span(t, ...TITLE.bright)) : 0);
    this.hidden.style.opacity = String(on ? 1 - smooth(span(t, ...TITLE.hidden)) : 0);
  }

  /** The reply read aloud: a short row of solid bars that stays in the middle, tallest there, dots at its ends. */
  drawVoice(t) {
    const shown = Math.min(easeOut(span(t, VOICE[0], VOICE[0] + 0.2)), 1 - span(t, VOICE[1] - 0.13, VOICE[1]));
    this.voice.style.opacity = String(t < VOICE[0] ? 0 : shown);
    if (t < VOICE[0] || t >= VOICE[1]) return;
    const { voice: layout } = this.format;
    const scale = this.scale;
    const context = this.voice.getContext('2d');
    context.clearRect(0, 0, this.voice.width, this.voice.height);
    context.fillStyle = '#fcfcfc';
    const { bar, step } = layout;
    const columns = Math.floor((layout.width - bar) / step) + 1;
    const middle = (columns - 1) / 2;
    const left = (layout.width - (columns - 1) * step - bar) / 2;
    for (let column = 0; column < columns; column++) {
      // Each bar drifts between levels drawn ten times a second, so it moves without flickering.
      const slot = Math.floor(t * 10);
      const wander = mix(hash2(column, slot), hash2(column, slot + 1), smooth(t * 10 - slot));
      const level = held(this.syllables, t - VOICE[0]) * (0.45 + 0.55 * wander);
      const taper = 1 - (Math.abs(column - middle) / (middle + 1)) ** 2;
      // Whole px each way from the middle line, so every edge is sharp; never shorter than it is wide.
      const half = Math.max(bar / 2, Math.round((level * taper * layout.reach) / 2)) * scale;
      context.beginPath();
      context.roundRect(
        (left + column * step) * scale,
        (layout.height / 2) * scale - half,
        bar * scale,
        half * 2,
        (bar / 2) * scale,
      );
      context.fill();
    }
  }

  layout(scale) {
    this.scale = scale;
    const { voice } = this.format;
    this.voice.width = Math.round(voice.width * scale);
    this.voice.height = Math.round(voice.height * scale);
  }

  drawEnd(t) {
    riseWords(wordsOf(this.end.querySelector('.name'), 'Locret'), t, T.end);
    riseWords(wordsOf(this.end.querySelector('.tagline'), 'Your models. Your Mac. Your key.'), t, T.end + 0.25);
  }

  drawCursor(t, scene, view) {
    const cursor = scene && this.cursorAt(scene, t);
    this.cursor.style.opacity = cursor ? String(cursor.shown) : '0';
    if (!cursor) return;
    const [x, y, depth] = view.toScreen(scene, cursor.point[0], cursor.point[1]);
    const k =
      (this.format.focal / depth) *
      Math.min(this.format.width / this.format.window.width, this.format.height / this.format.window.height);
    this.cursor.style.transform = `translate(${x - 2 * k}px, ${y - 2 * k}px) scale(${k * (cursor.pressed ? 0.9 : 1)})`;
  }
}

function css(format) {
  const { caption, title, end, wifi, voice } = format;
  return `
.overlay > * { position: absolute; }
.caption { left: ${caption.x * format.width}px; translate: -50% -100%;
  max-width: ${caption.maxWidth}px; white-space: nowrap; font: 600 ${caption.size}px/${caption.line} "Inter Variable", sans-serif;
  color: #fcfcfc; letter-spacing: -0.035em;
}
.word { display: inline-block; }
.wifi { left: ${caption.x * format.width}px; width: ${wifi.size}px; height: ${wifi.size}px; }
.voice { left: ${(format.width - voice.width) / 2}px; width: ${voice.width}px; height: ${voice.height}px; }
.wifi svg { width: 100%; height: 100%; fill: none; stroke: #fcfcfc; stroke-width: 1.7; stroke-linecap: round; }
.wifi circle { fill: #fcfcfc; stroke: none; }
.wifi .slash { stroke-dasharray: 24; }
.dim { inset: 0; background: rgb(0 0 0 / ${1 - title.dim}); }
.hidden { left: ${title.hide[0]}px; top: ${title.hide[1]}px; width: ${title.hide[2] - title.hide[0]}px;
  height: ${title.hide[3] - title.hide[1]}px; background: #000; box-shadow: 0 0 60px 50px #000; }
.title { left: 0; width: ${format.width}px; top: ${title.y * format.height}px; translate: 0 -50%; text-align: center; }
.title, .end { white-space: nowrap; color: #fcfcfc; }
.title .name, .end .name { font: 650 ${title.size}px/1 "Inter Variable", sans-serif; letter-spacing: -0.05em; }
.end .name { font-size: ${end.size}px; }
.title .tagline, .end .tagline { font: 500 ${title.tagline}px/1.25 "Inter Variable", sans-serif; letter-spacing: -0.025em; }
.title .tagline { margin-top: 24px; }
.end { left: 0; width: ${format.width}px; top: ${end.title * format.height}px; text-align: center; }
.end .tagline { margin-top: 20px; font-size: ${end.tagline}px; }
.cursor { left: 0; top: 0; width: 17px; height: 25px; transform-origin: 0 0; }
.black { inset: 0; background: #000; }
`;
}

/** Speech's shape: syllables of uneven length and loudness, gathered into words, with breaths between. */
function syllables() {
  const random = seeded(2405);
  const list = [];
  let at = 0.08;
  while (at < 2.2) {
    const count = 1 + Math.floor(random() * 3);
    for (let i = 0; i < count; i++) {
      const length = 0.09 + random() * 0.14;
      list.push({ at, length, peak: 0.55 + 0.45 * random() });
      at += length + 0.015;
    }
    at += random() < 0.2 ? 0.22 + random() * 0.15 : 0.04 + random() * 0.06;
  }
  return list;
}

function loudness(list, at) {
  let level = 0.04;
  for (const syllable of list) {
    const u = (at - syllable.at) / syllable.length;
    if (u > 0 && u < 1) level = Math.max(level, syllable.peak * Math.sin(Math.PI * u) ** 0.6);
  }
  return level;
}

/** Loudness as a meter holds it: up at once, down slowly, so the bars do not drop between syllables. */
function held(list, at) {
  let level = 0;
  for (let back = 0; back < 0.3; back += 0.02) {
    level = Math.max(level, loudness(list, at - back) * Math.exp(-back / 0.12));
  }
  return level;
}
