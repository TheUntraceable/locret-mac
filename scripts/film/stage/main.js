import '@fontsource-variable/inter';
import { cssTransform, project } from './camera.js';
import { BURST, Flight } from './flight.js';
import { FORMATS } from './format.js';
import { Key } from './key.js';
import { FRAME, Mark } from './mark.js';
import { Overlay } from './overlay.js';
import { Raster } from './raster.js';
import { SCENES, Scene } from './scenes.js';
import { Seal } from './seal.js';
import { fillCamera, framingOf, phaseAt, T } from './shots.js';

const realFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

let format;
let scale;
let scenes;
// Rows below the picture that render.mjs reads to know a paint is current, and cuts off.
const STAMP = 8;
let stamp;
let raster;
let mark;
// The key and the flight from it at the start; the key and the flight back to it at the end.
let key;
let flight;
let endKey;
let endFlight;
// Captures of the app, by name: its pixels with and without text, and its lines of text.
const captures = new Map();
// The chat as it was just before it was sealed, with where its pane was; then the sealing itself.
let unsealed = null;
let seal = null;
let overlay;
let view;
let job = null;
let jobTime = null;

/** The app's plane in the world: its window scaled to fill the frame, centred on the origin. */
function planeOf() {
  const { width, height, window: size } = format;
  const fill = Math.min(width / size.width, height / size.height);
  return { scale: fill, offset: [(-size.width * fill) / 2, (-size.height * fill) / 2, 0] };
}

function createView(host) {
  // The frame holds still while the shift and depth move, so the caption's strip stays where captions are.
  const frame = document.createElement('div');
  frame.className = 'frame';
  const shift = document.createElement('div');
  shift.className = 'shift';
  frame.append(shift);
  const depth = document.createElement('div');
  depth.className = 'depth';
  shift.append(depth);
  // Black over the app rather than a mask on it: a mask puts the app in a surface of its own, drawn at
  // whatever fraction of a pixel the camera leaves it on, which softens its text on some frames and not others.
  const fade = document.createElement('div');
  fade.className = 'fade';
  frame.append(fade);
  host.append(frame);
  const cameras = new Map();
  return {
    host: depth,
    /** Fades the top and bottom of `rect` (app CSS px) into the black over `top` and `bottom` px of it. */
    fade(scene, rect, edges) {
      fade.style.display = edges ? '' : 'none';
      if (!edges) return;
      const [x0, y0, x1, y1] = rect;
      const [left, upper] = this.toScreen(scene, x0, y0);
      const [right, lower] = this.toScreen(scene, x1, y1);
      const k = (lower - upper) / (y1 - y0);
      const [top, bottom] = edges;
      Object.assign(fade.style, {
        left: `${left}px`,
        top: `${upper}px`,
        width: `${right - left}px`,
        height: `${lower - upper}px`,
        background: `linear-gradient(#000, transparent ${top * k}px, transparent calc(100% - ${bottom * k}px), #000)`,
      });
    },
    place(scene, camera) {
      const used = camera ?? fillCamera(format);
      cameras.set(scene, used);
      const { transform, perspective, shift: offset } = cssTransform(used, planeOf(), format.width, format.height);
      scene.iframe.style.transform = transform;
      depth.style.perspective = perspective ? `${used.focal}px` : 'none';
      shift.style.transform = `translate(${offset[0]}px, ${offset[1]}px)`;
    },
    toScreen(scene, u, v) {
      const camera = cameras.get(scene) ?? fillCamera(format);
      const plane = planeOf();
      const world = [plane.offset[0] + u * plane.scale, plane.offset[1] + v * plane.scale, plane.offset[2]];
      return project(camera, world, format.width, format.height);
    },
  };
}

function roundedRect([x0, y0, x1, y1]) {
  const r = Math.min(12, (x1 - x0) / 2, (y1 - y0) / 2);
  return `M${x0 + r} ${y0}H${x1 - r}A${r} ${r} 0 0 1 ${x1} ${y0 + r}V${y1 - r}A${r} ${r} 0 0 1 ${x1 - r} ${y1}H${x0 + r}A${r} ${r} 0 0 1 ${x0} ${y1 - r}V${y0 + r}A${r} ${r} 0 0 1 ${x0 + r} ${y0}Z`;
}

function sceneAt(t) {
  return scenes.find((scene) => t >= scene.from && t < scene.to) ?? null;
}

async function* prepare(t) {
  const phase = phaseAt(t);
  if (phase.capture) {
    const scene = scenes.find((candidate) => candidate.id === phase.capture.scene);
    if (!captures.has(phase.capture.name)) {
      yield* scene.advanceTo(phase.capture.at);
      yield* captureApp(scene, phase.capture);
    }
  }
  const scene = phase.app ? sceneAt(t) : null;
  if (!scene) return;
  if (scene.id === 'sealed' && t >= Seal.BEFORE && !unsealed) {
    yield* scene.advanceTo(Seal.BEFORE);
    unsealed = { image: yield* snapshot(scene, 'unsealed'), area: rectOf(scene.doc.querySelector('main')) };
  }
  yield* scene.advanceTo(t);
  if (scene.id === 'sealed' && Seal.active(t) && !seal) {
    const after = yield* snapshot(scene, 'sealed');
    const lock = rectOf([...scene.doc.querySelectorAll('main svg.lucide-lock')].at(-1).parentElement);
    seal = new Seal(format, unsealed.image, after, unsealed.area, lock, toFill);
  }
  const cursor = overlay.cursorAt(scene, t);
  if (cursor) {
    scene.iframe.style.pointerEvents = 'auto';
    view.place(scene, framingOf(format, scene, t).camera);
    const [x, y] = scene.toWindow(cursor.point);
    yield { type: 'mouse', event: { type: 'mouseMove', x, y } };
  }
}

/** The window alone, filling the frame as it does when captured, as pixels. */
async function* snapshot(scene, name) {
  for (const other of scenes) if (other.iframe) other.iframe.style.visibility = other === scene ? 'visible' : 'hidden';
  view.place(scene, fillCamera(format));
  view.fade();
  scene.iframe.style.clipPath = '';
  scene.iframe.style.opacity = '1';
  overlay.hide();
  raster.hide();
  await settleFrames();
  yield { type: 'capture', name };
  return pixelsOf(name);
}

/** Where app CSS px are in a snapshot, in frame px. */
function toFill(u, v) {
  const fill = Math.min(format.width / format.window.width, format.height / format.window.height);
  return [
    (format.width - fill * format.window.width) / 2 + fill * u,
    (format.height - fill * format.window.height) / 2 + fill * v,
  ];
}

function rectOf(element) {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return [left, top, right, bottom];
}

/** The app exactly as it will be on screen when the particles hand over to it (or take it back). */
async function* captureApp(scene, { name }) {
  const full = yield* snapshot(scene, `${name}-full`);
  const hide = scene.doc.createElement('style');
  hide.textContent =
    '*, *::before, *::after, ::placeholder { -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }';
  scene.doc.head.append(hide);
  const bare = yield* snapshot(scene, `${name}-bare`);
  const words = wordsOf(scene);
  hide.remove();
  await settleFrames();
  const lines = linesOf(words, full, bare);
  const parts = partsOf(scene, bare);
  captures.set(name, { full, bare, lines });
  flight.prepareWindow(name, { ...parts, lines });
  endFlight.prepareWindow(name, { ...parts, lines });
}

async function pixelsOf(name) {
  const image = new Image();
  image.src = `/__film/work/${name}.png?${Date.now()}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height, { colorSpace: 'srgb' });
}

/**
 * The app's lines of text (frame px at the fill camera): the words of one element on one row, with the
 * pixels their text lights, every frame px, and the colour there.
 */
function linesOf(words, full, bare) {
  const groups = new Map();
  for (const word of words) {
    const id = `${word.group}:${Math.round(word.y + word.height / 2)}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(word);
  }
  const capture = full.width / format.width;
  const lines = [];
  for (const group of groups.values()) {
    const x = Math.min(...group.map((word) => word.x)) - 1;
    const y = Math.min(...group.map((word) => word.y)) - 1;
    const right = Math.max(...group.map((word) => word.x + word.width)) + 1;
    const bottom = Math.max(...group.map((word) => word.y + word.height)) + 1;
    const pixels = [];
    for (let fy = y; fy < bottom; fy++) {
      for (let fx = x; fx < right; fx++) {
        const at = (Math.round(fy * capture) * full.width + Math.round(fx * capture)) * 4;
        const lift =
          full.data[at] + full.data[at + 1] + full.data[at + 2] - bare.data[at] - bare.data[at + 1] - bare.data[at + 2];
        if (lift > 60) pixels.push({ x: fx, y: fy, rgb: [full.data[at], full.data[at + 1], full.data[at + 2]] });
      }
    }
    if (pixels.length) lines.push({ rect: { x, y, width: right - x, height: bottom - y }, y, step: 1, pixels });
  }
  return lines;
}

/**
 * The window and its composer (frame px at the fill camera), each with the pixels the app lights there
 * apart from its text, every other frame px, and the colour there. No composer where the app shows none.
 */
function partsOf(scene, bare) {
  const rectIn = ([left, top], [right, bottom]) => ({ x: left, y: top, width: right - left, height: bottom - top });
  const window = rectIn(toFill(0, 0), toFill(format.window.width, format.window.height));
  const box = scene.doc.querySelector('textarea')?.closest('.rounded-card');
  const [left, top, right, bottom] = box ? rectOf(box) : [];
  const composer = box && rectIn(toFill(left, top), toFill(right, bottom));
  const capture = bare.width / format.width;
  const parts = {
    frame: { rect: window, step: 2, pixels: [] },
    composer: composer && { rect: composer, step: 2, pixels: [] },
  };
  for (let fy = Math.ceil(window.y); fy < window.y + window.height; fy += 2) {
    for (let fx = Math.ceil(window.x); fx < window.x + window.width; fx += 2) {
      const at = (Math.round(fy * capture) * bare.width + Math.round(fx * capture)) * 4;
      if (bare.data[at] + bare.data[at + 1] + bare.data[at + 2] < 36) continue;
      const inside =
        composer &&
        fx > composer.x &&
        fx < composer.x + composer.width &&
        fy > composer.y &&
        fy < composer.y + composer.height;
      (inside ? parts.composer : parts.frame).pixels.push({
        x: fx,
        y: fy,
        rgb: [bare.data[at], bare.data[at + 1], bare.data[at + 2]],
      });
    }
  }
  return parts;
}

/** Every visible word of the app, as a rectangle in frame CSS px at the fill camera. */
function wordsOf(scene) {
  const doc = scene.doc;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const plane = planeOf();
  const words = [];
  const seen = new Set();
  const groups = new Map();
  const toFrame = (rect) => ({
    x: plane.offset[0] + rect.left * plane.scale + format.width / 2,
    y: plane.offset[1] + rect.top * plane.scale + format.height / 2,
    width: rect.width * plane.scale,
    height: rect.height * plane.scale,
  });
  // A field's placeholder is text too, though not in the document's.
  for (const field of doc.querySelectorAll('textarea[placeholder], input[placeholder]')) {
    if (field.value || !field.getClientRects().length) continue;
    const style = scene.win.getComputedStyle(field);
    const rect = field.getBoundingClientRect();
    const left = rect.left + Number.parseFloat(style.paddingLeft);
    const top = rect.top + Number.parseFloat(style.paddingTop);
    const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.4;
    const box = { left, top, width: rect.right - Number.parseFloat(style.paddingRight) - left, height: lineHeight };
    words.push({ text: field.placeholder, group: `field${words.length}`, ...toFrame(box) });
  }
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const style = node.parentElement && scene.win.getComputedStyle(node.parentElement);
    if (style?.visibility !== 'visible') continue;
    if (!groups.has(node.parentElement)) groups.set(node.parentElement, groups.size);
    for (const match of node.textContent.matchAll(/\S+/g)) {
      const range = doc.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      for (const rect of range.getClientRects()) {
        if (rect.width < 1 || rect.height < 1) continue;
        // A truncated label reports each of its words twice; once is what is on screen.
        const key = `${rect.left},${rect.top},${rect.width},${rect.height}`;
        if (seen.has(key)) continue;
        seen.add(key);
        words.push({ text: match[0], group: groups.get(node.parentElement), ...toFrame(rect) });
      }
    }
  }
  return words;
}

/** Everything that is not the app: the print, the key, its grains, and the dark round the window as it forms. */
function drawParticles(t, phase) {
  if (phase.app) {
    const scene = sceneAt(t);
    if (seal && scene.id === 'sealed' && Seal.active(t)) seal.draw(raster, t, (u, v) => view.toScreen(scene, u, v));
    else raster.hide();
    return;
  }
  if (phase.name === 'mark') {
    raster.clear();
    if (t < T.obliterate[0]) mark.draw(raster, t);
    else if (t < T.obliterate[0] + FRAME) mark.draw(raster, T.obliterate[0], true);
    else mark.drawBreakUp(raster, t);
  } else if (phase.name === 'key') {
    raster.clear();
    key.drawForming(raster, mark, t, flight.at(t));
  } else if (phase.name === 'dive' || phase.name === 'implode') {
    const ending = phase.name === 'implode';
    const line = ending ? endFlight : flight;
    const tau = ending ? Flight.mirror(t) : t;
    const camera = line.at(tau);
    const scene = scenes.find((candidate) => candidate.id === phase.capture.scene);
    const cover = Flight.cover(tau);
    if (scene.iframe) {
      scene.iframe.style.visibility = cover < 1 ? 'visible' : 'hidden';
      scene.iframe.style.opacity = '1';
      scene.iframe.style.clipPath = '';
      view.place(scene, line.windowCamera(camera));
    }
    raster.clear();
    if (cover < 1) line.drawWindow(raster, tau, camera, phase.capture.name);
    if (ending) endKey.drawReturn(raster, camera, t);
    else if (t < BURST) key.drawInFlight(raster, camera, t, (i) => flight.cracked(i, t));
    line.draw(raster, t, tau, camera, phase.capture.name, overlay.band(t));
  } else {
    raster.clear();
    endKey.drawInFlight(raster, endFlight.at(0), t);
  }
  raster.show();
}

async function settleFrames() {
  for (let i = 0; i < 3; i++) await realFrame();
}

window.stage = {
  init(options) {
    format = FORMATS[options.format];
    scale = options.scale;
    document.documentElement.style.setProperty('--width', `${format.width}px`);
    document.documentElement.style.setProperty('--height', `${format.height}px`);
    document.documentElement.style.setProperty('--window-width', `${format.window.width}px`);
    document.documentElement.style.setProperty('--window-height', `${format.window.height}px`);
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.append(style);
    stamp = document.createElement('div');
    stamp.className = 'stamp';
    document.body.append(stamp);
    return { width: format.width, height: format.height, stamp: STAMP };
  },

  stamp(shade) {
    stamp.style.background = `rgb(${shade} ${shade} ${shade})`;
  },

  async layout() {
    view = createView(document.body);
    // Over the app: while the window forms, its dark and its unlanded lines are drawn here.
    raster = new Raster(document.body, format, scale);
    mark = new Mark(format);
    key = new Key(format, format.key.open, {
      // Whole, and all red, for a moment before the clunk.
      build: [T.build[0] + 0.2, T.turn - 0.04],
      light: [T.turn - FRAME, T.turn + 0.35],
      admire: T.admire,
      hot: true,
    }).withStorm(mark);
    flight = new Flight(format, key);
    endKey = new Key(format, format.key.end, {
      build: [T.locked - 0.8, T.locked],
      light: [T.locked, T.locked + 5],
      hot: false,
    });
    endFlight = new Flight(format, endKey, { bursts: false });
    endKey.withField(endFlight);
    overlay = new Overlay(document.body, format);
    overlay.layout(scale);
    // Scenes mark their steps done, so each gets its own copies.
    scenes = SCENES.map(
      (definition) =>
        new Scene({ ...definition, steps: definition.steps.map((step) => ({ ...step })) }, view.host, view),
    );
  },

  async frames(count) {
    for (let i = 0; i < count; i++) await realFrame();
  },

  async step(t) {
    if (jobTime !== t) {
      job = prepare(t);
      jobTime = t;
    }
    const { value, done } = await job.next();
    return done ? null : value;
  },

  async draw(t) {
    const phase = phaseAt(t);
    const shown = phase.app ? sceneAt(t) : null;
    let caption = format.caption.baseline * format.height;
    view.fade();
    for (const scene of scenes) {
      if (!scene.iframe) continue;
      const visible = scene === shown;
      scene.iframe.style.visibility = visible ? 'visible' : 'hidden';
      scene.iframe.style.opacity = visible ? '1' : '0';
      if (visible) {
        const framing = framingOf(format, scene, t);
        view.place(scene, framing.camera);
        caption = framing.caption;
        const { width, height } = format.window;
        const [[x0, y0, x1, y1], ...more] = framing.clip;
        const whole = more.length === 0 && x0 <= 0 && y0 <= 0 && x1 >= width && y1 >= height;
        // Unclipped when whole, which keeps the window's hairline edge.
        scene.iframe.style.clipPath = whole ? '' : `path('${framing.clip.map(roundedRect).join(' ')}')`;
        view.fade(scene, framing.clip[0], framing.fade);
      } else scene.iframe.style.pointerEvents = 'none';
    }
    drawParticles(t, phase);
    overlay.draw(t, shown, view, caption);
    await settleFrames();
  },
};

const STYLE = `
/* clip, not hidden: the app scrolling its focused field into view would otherwise scroll the stage. */
html, body { margin: 0; width: var(--width); height: calc(var(--height) + ${STAMP}px); overflow: clip; background: #000; }
.stamp { position: absolute; left: 0; top: var(--height); width: ${STAMP}px; height: ${STAMP}px; z-index: 10; }
body { position: relative; -webkit-font-smoothing: antialiased; }
canvas.raster { position: absolute; inset: 0; width: var(--width); height: var(--height); pointer-events: none; }
.frame, .shift, .depth { position: absolute; left: 0; top: 0; width: var(--width); height: var(--height); transform-style: flat; }
.depth { perspective-origin: 50% 50%; }
.fade { position: absolute; pointer-events: none; }
iframe.app { position: absolute; left: 0; top: 0; border: 0; width: var(--window-width); height: var(--window-height); transform-origin: 0 0; background: #000;
  border-radius: 10px; pointer-events: none; visibility: hidden; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.13); }
`;
