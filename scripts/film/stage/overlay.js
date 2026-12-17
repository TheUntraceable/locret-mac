import { clamp01, easeOut, mix, span } from './camera.js';
import { T } from './shots.js';

// [from, to, text, extra]: the wording is fixed; each is up for at least two seconds.
const CAPTIONS = [
  [0, 2.92, 'Scan your fingerprint.'],
  [7, 9.45, 'Every chat, encrypted.'],
  [14, 15.97, 'Turn off the Wi-Fi.'],
  [16, 19.97, 'It still works.'],
  [20, 21.98, 'It remembers.'],
  [22, 23.98, 'Finds it by meaning.'],
  [24, 25.98, 'Talks back. In your voice.'],
  [26, 27.98, 'Seal a chat with its own key.'],
  [28, 30.92, 'Post-quantum keys. In the Secure Enclave.'],
];
const TITLE = [10.5, 11.9];
// On a beat before its caption, so it is seen working before it goes off on the caption's beat.
const WIFI = { on: 13.5, off: 14, gone: 19.97 };

// macOS's arrow, drawn at the size it has in a window, in app CSS px.
const ARROW =
  '<svg viewBox="0 0 17 25" width="17" height="25"><path d="M1.5 1.5v19.2l4.6-4.4 3 7 3-1.3-3-6.9h6.4z" fill="#000" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const WIFI_ARCS = ['M3 9.2a13 13 0 0 1 18 0', 'M6.2 12.6a8.4 8.4 0 0 1 11.6 0', 'M9.4 16a3.8 3.8 0 0 1 5.2 0'];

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
    this.title = element(
      root,
      'title',
      '<div class="name">Locret</div><div class="tagline">Private AI that lives on your Mac.</div>',
    );
    this.end = element(
      root,
      'end',
      '<div class="name">Locret</div><div class="tagline">Your AI. Your Mac. Your key.</div>',
    );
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
    const from = scene.cursorPoints[keys.indexOf(a)];
    const to = scene.cursorPoints[keys.indexOf(b)];
    const u = a === b ? 1 : easeOut(span(t, a.at, b.at));
    const pressed = (scene.steps ?? []).some(
      (step) => (step.click || step.press) && t >= step.at && t < step.at + (step.press ? 9 : 0.12),
    );
    return {
      point: [mix(from[0], to[0], u), mix(from[1], to[1], u)],
      pressed,
      shown: span(t, keys[0].at, keys[0].at + 0.15),
    };
  }

  draw(t, scene, view) {
    this.root.style.visibility = 'visible';
    this.drawCaption(t);
    this.drawTitle(t);
    this.drawEnd(t);
    this.drawCursor(t, scene, view);
    this.black.style.opacity = String(easeOut(span(t, 35.9, 36.9)));
  }

  drawCaption(t) {
    const shown = CAPTIONS.find(([from, to]) => t >= from && t < to);
    this.caption.style.opacity = shown ? '1' : '0';
    this.drawWifi(t);
    if (!shown) return;
    const [from, to, text] = shown;
    if (this.caption.textContent !== text) this.caption.textContent = text;
    // On screen from the first frame of the film; every other one rises in on its beat.
    const rise = from === 0 ? 1 : easeOut(span(t, from, from + 0.28));
    const fall = clamp01((to - t) / 0.12);
    this.caption.style.opacity = String(Math.min(rise, fall));
    this.caption.style.transform = `translate(-50%, ${(1 - rise) * 14}px)`;
  }

  drawWifi(t) {
    const rise = easeOut(span(t, WIFI.on, WIFI.on + 0.28));
    const fall = clamp01((WIFI.gone - t) / 0.12);
    this.wifi.style.opacity = String(t < WIFI.on ? 0 : Math.min(rise, fall));
    this.wifi.style.transform = `translate(-50%, ${(1 - rise) * 14}px)`;
    // Switched off on the beat: the arcs empty from the outside in and a stroke crosses them.
    const off = span(t, WIFI.off, WIFI.off + 0.45);
    for (const [index, arc] of [...this.wifi.querySelectorAll('svg > path:not(.slash)')].entries()) {
      arc.style.opacity = String(mix(1, 0.28, easeOut(span(off, index * 0.18, index * 0.18 + 0.45))));
    }
    this.wifi.querySelector('circle').style.opacity = String(mix(1, 0.28, easeOut(span(off, 0.5, 0.9))));
    this.wifi.querySelector('.slash').style.strokeDashoffset = String(24 * (1 - easeOut(span(off, 0.35, 1))));
  }

  drawTitle(t) {
    const [from, to] = TITLE;
    const name = this.title.querySelector('.name');
    const tagline = this.title.querySelector('.tagline');
    const fall = clamp01((to - t) / 0.15);
    const a = easeOut(span(t, from, from + 0.4));
    const b = easeOut(span(t, from + 0.18, from + 0.6));
    name.style.opacity = String(t < from ? 0 : Math.min(a, fall));
    name.style.transform = `translateY(${(1 - a) * 18}px)`;
    tagline.style.opacity = String(t < from ? 0 : Math.min(b, fall));
    tagline.style.transform = `translateY(${(1 - b) * 18}px)`;
  }

  drawEnd(t) {
    const name = this.end.querySelector('.name');
    const tagline = this.end.querySelector('.tagline');
    const a = easeOut(span(t, T.end, T.end + 0.5));
    const b = easeOut(span(t, T.end + 0.25, T.end + 0.8));
    name.style.opacity = String(a);
    name.style.transform = `translateY(${(1 - a) * 16}px)`;
    tagline.style.opacity = String(b);
    tagline.style.transform = `translateY(${(1 - b) * 16}px)`;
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
  const { caption, title, end, wifi } = format;
  return `
.overlay > div { position: absolute; }
.caption { left: ${caption.x * format.width}px; top: ${caption.baseline * format.height}px; translate: 0 -100%;
  max-width: ${caption.maxWidth}px; white-space: nowrap; font: 500 ${caption.size}px/1.1 "Source Serif 4 Variable", serif;
  color: #fcfcfc; letter-spacing: -0.01em;
  -webkit-text-stroke: 14px #000; paint-order: stroke fill; text-shadow: 0 0 28px #000, 0 0 12px #000; }
.wifi { left: ${caption.x * format.width}px; top: ${caption.baseline * format.height - caption.size * 1.3 - wifi.size}px;
  width: ${wifi.size}px; height: ${wifi.size}px; filter: drop-shadow(0 0 6px #000) drop-shadow(0 0 14px #000); }
.wifi svg { width: 100%; height: 100%; fill: none; stroke: #fcfcfc; stroke-width: 1.7; stroke-linecap: round; }
.wifi circle { fill: #fcfcfc; stroke: none; }
.wifi .slash { stroke-dasharray: 24; }
.title { left: ${title.x * format.width}px; top: ${title.y * format.height}px; width: ${title.width}px; translate: 0 -50%; }
.title .name, .end .name { font: 500 ${title.size}px/1 "Source Serif 4 Variable", serif; color: #fcfcfc; letter-spacing: -0.02em; }
.title .tagline { margin-top: 26px; font: 400 ${title.tagline}px/1.25 "Inter Variable", sans-serif; color: #a1a1a1; }
.end { left: 0; width: ${format.width}px; top: ${end.title * format.height}px; text-align: center; }
.end .name { font-size: ${end.size}px; }
.end .tagline { margin-top: 22px; font: 400 ${end.tagline}px/1.25 "Inter Variable", sans-serif; color: #a1a1a1; }
.cursor { left: 0; top: 0; width: 17px; height: 25px; transform-origin: 0 0; }
.black { inset: 0; background: #000; }
`;
}
