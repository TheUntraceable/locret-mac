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
      { at: T.type[0] - 0.02, ...hideSidebar },
      { at: T.type[0] - 0.01, click: composer },
      ...typing(QUESTION, ...T.type),
      { at: T.send, key: 'Enter' },
      // Following the reply from before it reaches the composer, as the app does once scrolled to the end.
      { at: T.works + 0.8, ...toLatest },
      { at: T.works + 1.95, ...toLatest },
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
    ],
    steps: [{ at: T.recall - 0.7, key: 'Enter' }],
  },
  {
    id: 'search',
    query: BASE,
    from: T.search,
    to: T.voice,
    prep: [hideSidebar, ...sendRecruiter, newChat, { wait: 600 }],
    // Typed while the dinner shot still holds, so the results are in as the cut lands.
    steps: [{ at: T.search - 1, key: 'k', modifiers: ['meta'] }, ...typing('pay rise', T.search - 0.9, T.search - 0.6)],
  },
  {
    id: 'voice',
    query: `${BASE}&voice=ready`,
    from: T.voice,
    to: T.sealed,
    prep: [hideSidebar, ...sendRecruiter, toLatest],
    cursor: [
      { at: T.voice - 0.2, to: { selector: '[aria-label="Read aloud"]', offset: [120, 24] } },
      { at: T.voice + 0.1, to: '[aria-label="Read aloud"]' },
    ],
    cursorGone: T.voice + 0.4,
    steps: [{ at: T.voice + 0.12, click: '[aria-label="Read aloud"]' }],
  },
  {
    id: 'sealed',
    query: `${BASE}&sealed=some&touch=900`,
    from: T.sealed,
    to: T.security,
    // The app shows the chat open a frame before its messages come; it is not seen doing so: the closed
    // chat stays on screen, its clock stopped, until the cut to the letter.
    hold: [T.sealed + 0.7, T.sealed + 1],
    prep: [],
    steps: [
      { at: T.sealed - 0.15, click: sidebarRow('Sealed chat') },
      { at: T.sealed - 0.1, ...hideSidebar },
      { at: T.sealed + 1, ...toLatest },
    ],
  },
  {
    id: 'security',
    query: BASE,
    from: T.security,
    to: T.implode[0],
    prep: [{ key: ',', modifiers: ['meta'] }, { wait: 300 }, { click: { text: 'Security', selector: '[role=tab]' } }],
    cursor: [
      { at: T.lock - 0.75, to: { text: 'Lock', prefix: true, selector: 'aside button', offset: [220, -90] } },
      { at: T.lock - 0.05, to: { text: 'Lock', prefix: true, selector: 'aside button' } },
    ],
    steps: [{ at: T.lock, press: { text: 'Lock', prefix: true, selector: 'aside button' } }],
  },
];

const FRAME = 1000 / 60;

/** An app instance in an iframe, with a clock that moves only when it is told to. */
export class Scene {
  constructor(definition, host, view) {
    Object.assign(this, definition);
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
    // Where the pointer goes, fixed now: what it points at may change once it is clicked.
    this.cursorPoints = (this.cursor ?? []).map((key) => this.locate(key.to));
    this.clockBase = Math.ceil(this.win.__film.now() / FRAME) * FRAME;
    for (const step of this.steps) step.done = false;
    this.position = this.anchor;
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
    // Let the app take in what just happened, on its own clock, before the next step.
    await this.idle(step.insert ? 0 : 120);
  }

  *parkMouse() {
    // Somewhere on the stage with nothing under it, so no hover is left behind in the app.
    this.iframe.style.pointerEvents = 'none';
    yield { type: 'mouse', event: { type: 'mouseMove', x: 1, y: 1 } };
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
