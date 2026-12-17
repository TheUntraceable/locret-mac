import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4/opsz.css';
import { cssTransform, project } from './camera.js';
import { FORMATS } from './format.js';
import { Grain } from './grain.js';
import { Overlay } from './overlay.js';
import { SCENES, Scene } from './scenes.js';
import { appCamera, fillCamera, phaseAt } from './shots.js';

const realFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

let format;
let scale;
let scenes;
// Rows below the picture that render.mjs reads to know a paint is current, and cuts off.
const STAMP = 8;
let stamp;
let grain;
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
  const shift = document.createElement('div');
  shift.className = 'shift';
  const depth = document.createElement('div');
  depth.className = 'depth';
  shift.append(depth);
  host.append(shift);
  const cameras = new Map();
  return {
    host: depth,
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

function sceneAt(t) {
  return scenes.find((scene) => t >= scene.from && t < scene.to) ?? null;
}

async function* prepare(t) {
  const phase = phaseAt(t);
  if (phase.capture) {
    const scene = scenes.find((candidate) => candidate.id === phase.capture.scene);
    if (!grain.hasApp(phase.capture.name)) {
      yield* scene.advanceTo(phase.capture.at);
      yield* captureApp(scene, phase.capture);
    }
  }
  const scene = phase.app ? sceneAt(t) : null;
  if (!scene) return;
  yield* scene.advanceTo(t);
  const cursor = overlay.cursorAt(scene, t);
  if (cursor) {
    scene.iframe.style.pointerEvents = 'auto';
    view.place(scene, appCamera(format, scene, t));
    const [x, y] = scene.toWindow(cursor.point);
    yield { type: 'mouse', event: { type: 'mouseMove', x, y } };
  }
}

/** The app exactly as it will be on screen when the grain hands over to it (or takes it back). */
async function* captureApp(scene, { name, at }) {
  for (const other of scenes) if (other.iframe) other.iframe.style.visibility = other === scene ? 'visible' : 'hidden';
  view.place(scene, fillCamera(format));
  scene.iframe.style.opacity = '1';
  overlay.hide();
  grain.hide();
  await settleFrames();
  yield { type: 'capture', name: `${name}-full` };
  const hide = scene.doc.createElement('style');
  hide.textContent =
    '*, *::before, *::after, ::placeholder { -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }';
  scene.doc.head.append(hide);
  await settleFrames();
  yield { type: 'capture', name: `${name}-bare` };
  const words = wordsOf(scene);
  hide.remove();
  await settleFrames();
  await grain.loadApp(name, words, at);
}

/** Every visible word of the app, as a rectangle in frame CSS px at the fill camera. */
function wordsOf(scene) {
  const doc = scene.doc;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const plane = planeOf();
  const words = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const style = node.parentElement && scene.win.getComputedStyle(node.parentElement);
    if (style?.visibility !== 'visible') continue;
    for (const match of node.textContent.matchAll(/\S+/g)) {
      const range = doc.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      for (const rect of range.getClientRects()) {
        if (rect.width < 1 || rect.height < 1) continue;
        words.push({
          text: match[0],
          x: plane.offset[0] + rect.left * plane.scale + format.width / 2,
          y: plane.offset[1] + rect.top * plane.scale + format.height / 2,
          width: rect.width * plane.scale,
          height: rect.height * plane.scale,
        });
      }
    }
  }
  return words;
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
    grain = new Grain(document.body, format, scale);
    await grain.ready;
    view = createView(document.body);
    overlay = new Overlay(document.body, format);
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
    for (const scene of scenes) {
      if (!scene.iframe) continue;
      const visible = scene === shown;
      scene.iframe.style.visibility = visible ? 'visible' : 'hidden';
      scene.iframe.style.opacity = visible ? '1' : '0';
      if (visible) view.place(scene, appCamera(format, scene, t));
      else scene.iframe.style.pointerEvents = 'none';
    }
    grain.draw(t, phase);
    overlay.draw(t, shown, view);
    await settleFrames();
  },
};

const STYLE = `
/* clip, not hidden: the app scrolling its focused field into view would otherwise scroll the stage. */
html, body { margin: 0; width: var(--width); height: calc(var(--height) + ${STAMP}px); overflow: clip; background: #000; }
.stamp { position: absolute; left: 0; top: var(--height); width: ${STAMP}px; height: ${STAMP}px; z-index: 10; }
body { position: relative; -webkit-font-smoothing: antialiased; }
canvas.grain { position: absolute; inset: 0; width: var(--width); height: var(--height); }
.shift, .depth { position: absolute; left: 0; top: 0; width: var(--width); height: var(--height); transform-style: flat; }
.depth { perspective-origin: 50% 50%; }
iframe.app { position: absolute; left: 0; top: 0; border: 0; width: var(--window-width); height: var(--window-height); transform-origin: 0 0; background: #000;
  border-radius: 10px; pointer-events: none; visibility: hidden; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.13); }
`;
