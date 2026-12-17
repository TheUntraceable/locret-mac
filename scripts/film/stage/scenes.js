import dinner from '../replies/dinner.json';
import recruiter from '../replies/recruiter.json';
import { T } from './shots.js';

const QUESTION = recruiter.prompt;
// The recording's prompt carries the recalled context the model was given; the person typed only the end.
const DINNER_QUESTION = dinner.prompt.split('</recalled_context>').at(-1).trim();
const DINNER_RECALL = Array.from(dinner.prompt.matchAll(/From an earlier chat: (.+)/g), ([, snippet], index) => ({
  chatId: index === 0 ? 'chat-coriander' : 'chat-reasoning',
  chatTitle: index === 0 ? 'Herbs instead of coriander' : 'Weeknight pasta for two',
  messageId: index === 0 ? 'chat-coriander-u0' : 'chat-reasoning-u0',
  snippet,
  score: 0.78 - index * 0.06,
}));
const BASE = 'models=audio&downloads=none';

const sidebarRow = (text) => ({ text, selector: 'aside button', prefix: true });
const composer = 'textarea[aria-label="Message"]';
const play = (reply) => ({ js: (win) => win.__locretMock.playReply(reply) });
const newChat = { key: 'n', modifiers: ['meta'] };
const hideSidebar = { click: '[aria-label="Hide sidebar"]' };
// The film's own scroll to the end of the chat, as the owner would scroll it, so the reply's last lines
// and its buttons are above the composer.
const toLatest = {
  js: (win) => {
    const list = win.document.querySelector('main .overflow-y-auto');
    list.scrollTop = list.scrollHeight;
  },
};
const sealButton = { text: 'Seal chat', selector: 'button' };
const recalled = { text: 'Recalled from 2 chats', selector: 'button' };
// The answer's first sentence is in by then and has been read.
export const RECALL_CLICK = T.recall + 1.2;
const sendRecruiter = [
  newChat,
  { click: composer },
  play({ events: recruiter.events, timings: recruiter.timings, recall: [] }),
  { insert: QUESTION },
  { key: 'Enter' },
  { wait: 4000 },
];

/** Characters of `text` typed evenly between `from` and `to`, film seconds. */
function typing(text, from, to) {
  const chars = [...text];
  return chars.map((char, index) => ({ at: from + ((to - from) * index) / chars.length, insert: char }));
}

export const SCENES = [
  {
    id: 'recruiter',
    query: BASE,
    from: T.drop,
    to: T.recall,
    prep: [newChat, { click: composer }, play({ events: recruiter.events, timings: recruiter.timings, recall: [] })],
    // The sidebar is there for the drop, when the whole window is seen, and goes on the cut to the composer.
    steps: [
      { at: T.type[0] - 0.01, click: composer },
      ...typing(QUESTION, ...T.type),
      // Taller as it is sent, when the composer goes below the clip anyway, so the reply never scrolls:
      // the camera alone follows it down.
      { at: T.send, js: (win) => Object.assign(win.frameElement.style, { height: '900px' }) },
      { at: T.send, key: 'Enter' },
    ],
  },
  {
    id: 'dinner',
    query: BASE,
    from: T.recall,
    to: T.search,
    prep: [
      hideSidebar,
      newChat,
      { click: composer },
      play({ events: dinner.events, timings: dinner.timings, recall: DINNER_RECALL }),
      { insert: DINNER_QUESTION },
      // The app's own reduced-motion timing: the popover is whole on the frame it opens, never seen over the
      // answer half faded in.
      { js: (win) => win.document.documentElement.style.setProperty('--duration-fast', '0ms') },
    ],
    // Taller than the other windows, so the answer never fills the chat and the app never scrolls it: its
    // second paragraph stays out of the shot below.
    height: 720,
    cursor: [
      { at: RECALL_CLICK - 0.45, to: { ...recalled, offset: [90, 50] } },
      { at: RECALL_CLICK - 0.05, to: recalled },
    ],
    steps: [
      { at: T.recall - 0.7, key: 'Enter' },
      { at: RECALL_CLICK, click: recalled },
    ],
  },
  {
    id: 'search',
    query: BASE,
    from: T.search,
    to: T.voice,
    prep: [
      hideSidebar,
      // Archived, as the owner might have: its title and messages say "pay", and the first list would be
      // too tall to show whole at this size.
      { js: (win) => win.locret.invoke('chats:update', { chatId: 'chat-mortgage', patch: { archived: true } }) },
      ...sendRecruiter,
      newChat,
      { wait: 600 },
      { key: 'k', modifiers: ['meta'] },
    ],
    // The first word just before the cut, inside the app's search delay, so the shot opens on it still
    // searching; each letter after comes within that delay too, so the results arrive once, for the whole
    // query.
    steps: [
      { at: T.search - 0.03, insert: 'pay' },
      ...typing(' rise', T.search - 0.02, T.search + 0.4),
      // Opened between the last frame of this shot and the first of the next, which is that chat.
      { at: T.voice - 0.01, key: 'Enter' },
    ],
  },
  {
    id: 'voice',
    query: `${BASE}&voice=ready`,
    from: T.voice,
    to: T.sealed,
    prep: [hideSidebar, ...sendRecruiter, toLatest],
    // On its way in as the cut lands, at the button and pressing it a moment later.
    cursor: [
      { at: T.voice - 0.25, to: { selector: '[aria-label="Read aloud"]', offset: [90, 30] } },
      { at: T.voice + 0.05, to: '[aria-label="Read aloud"]' },
    ],
    cursorGone: T.voice + 0.6,
    steps: [{ at: T.voice + 0.06, click: '[aria-label="Read aloud"]' }],
  },
  {
    id: 'sealed',
    query: `${BASE}&touch=240`,
    from: T.sealed,
    to: T.implode[0],
    // The chat open, its Seal dialog already up when the scene starts. Touch ID takes as long as puts the
    // sealed view on screen between the last frame before the seal cue and its first.
    prep: [
      { click: sidebarRow('Cover letter for the library job') },
      { click: '[aria-label="More"]' },
      { click: { text: 'Seal chat…', selector: '[role="menuitem"]' } },
    ],
    // Off the dialog as soon as it has pressed Seal, so it is never over the sealed view, and waiting on
    // Lock.
    cursor: [
      { at: T.sealed + 0.1, to: { ...sealButton, offset: [150, 70] } },
      { at: T.seal[0] - 0.32, to: sealButton },
      { at: T.seal[0] - 0.18, to: sealButton },
      { at: T.seal[0] + 0.35, to: sidebarRow('Lock') },
      { at: T.lock, to: sidebarRow('Lock') },
    ],
    cursorGone: T.implode[0],
    steps: [
      { at: T.seal[0] - 0.3, click: sealButton },
      { at: T.lock, press: sidebarRow('Lock') },
    ],
  },
];

const FRAME = 1000 / 60;

/** An app instance in an iframe, with a clock that moves only when it is told to. */
export class Scene {
  constructor(definition, host, view) {
    Object.assign(this, definition);
    // The clock only goes forward, so steps run in time order however they are listed.
    this.steps = [...definition.steps].sort((a, b) => a.at - b.at);
    this.host = host;
    this.view = view;
    this.iframe = null;
    this.clockBase = 0;
    this.anchor = Math.min(this.from, ...this.steps.map((step) => step.at));
    this.position = Number.NEGATIVE_INFINITY;
  }

  get win() {
    return this.iframe.contentWindow;
  }

  get doc() {
    return this.iframe.contentDocument;
  }

  /** The scene's clock, in ms, at film time t: stopped through `hold`, then caught up at once. */
  clockAt(t) {
    const at = this.hold && t >= this.hold[0] && t < this.hold[1] ? this.hold[0] : t;
    return this.clockBase + (at - this.anchor) * 1000;
  }

  async *load() {
    this.iframe?.remove();
    this.iframe = document.createElement('iframe');
    this.iframe.className = 'app';
    this.iframe.style.opacity = '0';
    this.focused = null;
    this.iframe.src = `/?mock&${this.query}`;
    if (this.height) this.iframe.style.height = `${this.height}px`;
    this.host.append(this.iframe);
    this.view.place(this, null);
    await new Promise((resolve) => this.iframe.addEventListener('load', resolve, { once: true }));
    await this.until(() => this.doc?.querySelector('main'));
    // The caret blinks on Chromium's own timer, which the virtual clock cannot reach.
    const steady = this.doc.createElement('style');
    steady.textContent = '* { caret-color: transparent !important; }';
    this.doc.head.append(steady);
    for (const step of this.prep) yield* this.run(step);
    yield* this.parkMouse();
    await this.idle(400);
    // Where the pointer goes, fixed now: what it points at may change once it is clicked. What is not
    // there yet is found when the pointer first needs it.
    this.cursorPoints = (this.cursor ?? []).map((key) => (this.exists(key.to) ? this.locate(key.to) : undefined));
    this.clockBase = Math.ceil(this.win.__film.now() / FRAME) * FRAME;
    for (const step of this.steps) step.done = false;
    this.position = this.anchor;
  }

  /** Where the pointer's `index`th key points, found when first needed and fixed from then on. */
  cursorPoint(index) {
    this.cursorPoints[index] ??= this.locate(this.cursor[index].to);
    return this.cursorPoints[index];
  }

  /** Real time passes while virtual time is nudged, until the app reports what we wait for. */
  async until(condition, limit = 20_000) {
    const end = performance.now() + limit;
    while (!condition()) {
      if (performance.now() > end) throw new Error(`film: ${this.id} never got ready`);
      if (this.win.__film) await this.win.__film.advance(this.win.__film.now() + 100);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }

  async idle(ms) {
    await this.win.__film.advance(this.win.__film.now() + ms);
  }

  async *advanceTo(t) {
    if (!this.iframe || t < this.position) yield* this.load();
    for (const step of this.steps) {
      if (step.done || step.at > t) continue;
      await this.win.__film.advance(this.clockAt(step.at));
      step.done = true;
      yield* this.run(step);
    }
    await this.win.__film.advance(this.clockAt(t));
    this.position = t;
  }

  async *run(step) {
    if (step.wait) await this.idle(step.wait);
    if (step.js) step.js(this.win);
    // Input only reaches a frame that can be seen (opacity 0 still counts) and, for keys, has focus.
    this.iframe.style.visibility = 'visible';
    if (step.insert || step.key) {
      this.win.focus();
      if (this.focused && this.doc.activeElement === this.doc.body) this.focused.focus();
    }
    if (step.insert) yield { type: 'insert', text: step.insert };
    if (step.key) yield { type: 'key', keyCode: step.key, modifiers: step.modifiers ?? [] };
    if (step.click || step.press) {
      const [x, y] = this.toWindow(this.locate(step.click ?? step.press));
      this.iframe.style.pointerEvents = 'auto';
      this.focused = this.found;
      yield { type: 'mouse', event: { type: 'mouseMove', x, y } };
      yield { type: 'mouse', event: { type: 'mouseDown', x, y, button: 'left', clickCount: 1 } };
      if (step.click) yield { type: 'mouse', event: { type: 'mouseUp', x, y, button: 'left', clickCount: 1 } };
    }
    // Let the app take in what just happened, on its own clock, before the next step; the film's own
    // scripts act on the page directly and take no time.
    await this.idle(step.insert || step.js ? 0 : 120);
  }

  *parkMouse() {
    // Somewhere on the stage with nothing under it, so no hover is left behind in the app.
    this.iframe.style.pointerEvents = 'none';
    yield { type: 'mouse', event: { type: 'mouseMove', x: 1, y: 1 } };
  }

  exists(target) {
    try {
      this.locate(target);
      return true;
    } catch {
      return false;
    }
  }

  /** The point to aim at, in the app's CSS px: a selector or { text, selector, prefix, last, offset }. */
  locate(target) {
    const doc = this.doc;
    let element;
    if (typeof target === 'string') element = doc.querySelector(target);
    else if (target.text === undefined) element = doc.querySelector(target.selector);
    else {
      const found = [...doc.querySelectorAll(target.selector ?? '*')].filter((candidate) => {
        const text = candidate.textContent.trim();
        const match = target.prefix ? text.startsWith(target.text) : text === target.text;
        return match && candidate.getClientRects().length > 0;
      });
      element = target.last ? found.at(-1) : found[0];
    }
    if (!element) throw new Error(`film: ${this.id}: nothing matches ${JSON.stringify(target)}`);
    this.found = element;
    const rect = element.getBoundingClientRect();
    const [dx, dy] = typeof target === 'object' && target.offset ? target.offset : [0, 0];
    return [rect.left + rect.width / 2 + dx, rect.top + rect.height / 2 + dy];
  }

  toWindow([u, v]) {
    return this.view.toScreen(this, u, v).map(Math.round);
  }
}
