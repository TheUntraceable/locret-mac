// Injected by render.mjs into every frame before its own scripts run; only the app's frames inside the
// stage take it. Their clock, timers, animation frames, randomness and audio then move only when the
// stage calls __film.advance(), so the frame at a given time is the same on every render.
(() => {
  if (window === window.top || !new URLSearchParams(location.search).has('mock')) return;

  const RealDate = Date;
  const channel = new MessageChannel();
  const pending = [];
  channel.port1.onmessage = () => pending.shift()?.();
  // A real task, not a timer: the app's own work queued through MessageChannel (React's scheduler)
  // runs before it, and it never waits on the clock it replaces.
  const yieldTask = () =>
    new Promise((resolve) => {
      pending.push(resolve);
      channel.port2.postMessage(0);
    });

  // A Tuesday evening, so the seeded dates and "It's Tuesday" agree.
  const EPOCH = new RealDate(2026, 11, 15, 18, 42, 0).getTime();
  const FRAME = 1000 / 60;
  let now = 0;
  let lastFrame = 0;
  let sequence = 0;
  const timers = new Map();
  let frameCallbacks = new Map();

  function fakeDate(...args) {
    if (!new.target) return new RealDate(EPOCH + now).toString();
    return args.length === 0 ? new RealDate(EPOCH + now) : new RealDate(...args);
  }
  fakeDate.prototype = RealDate.prototype;
  fakeDate.now = () => EPOCH + now;
  fakeDate.UTC = RealDate.UTC;
  fakeDate.parse = RealDate.parse;
  window.Date = fakeDate;
  Object.defineProperty(performance, 'now', { value: () => now });

  let seed = 0x5eed1e55;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const addTimer = (fn, ms, args, every) => {
    const id = ++sequence;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { at: now + delay, fn, args, every: every ? Math.max(delay, 1) : 0, order: id });
    return id;
  };
  window.setTimeout = (fn, ms, ...args) => addTimer(fn, ms, args, false);
  window.setInterval = (fn, ms, ...args) => addTimer(fn, ms, args, true);
  window.clearTimeout = (id) => timers.delete(id);
  window.clearInterval = (id) => timers.delete(id);
  window.requestAnimationFrame = (fn) => {
    const id = ++sequence;
    frameCallbacks.set(id, fn);
    return id;
  };
  window.cancelAnimationFrame = (id) => frameCallbacks.delete(id);
  window.requestIdleCallback = (fn) => addTimer(() => fn({ didTimeout: false, timeRemaining: () => 50 }), 1, [], false);
  window.cancelIdleCallback = (id) => timers.delete(id);

  // The app reads the audio clock to know when a passage has been heard; this one keeps the stage's time
  // and plays nothing.
  class SilentContext {
    constructor({ sampleRate = 44100 } = {}) {
      this.sampleRate = sampleRate;
      this.destination = {};
      this.state = 'running';
    }
    get currentTime() {
      return now / 1000;
    }
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { duration: length / sampleRate, getChannelData: (index) => data[index] };
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {}, stop() {} };
    }
    close() {
      this.state = 'closed';
      return Promise.resolve();
    }
  }
  window.AudioContext = SilentContext;

  const begun = new WeakMap();
  function seekAnimations() {
    for (const animation of document.getAnimations()) {
      if (!begun.has(animation)) {
        begun.set(animation, now);
        animation.pause();
      }
      animation.currentTime = now - begun.get(animation);
    }
  }

  async function settle() {
    for (let i = 0; i < 4; i++) await yieldTask();
    seekAnimations();
  }

  function nextTimer() {
    let best = null;
    for (const [id, timer] of timers) {
      if (!best || timer.at < best.timer.at || (timer.at === best.timer.at && timer.order < best.timer.order)) {
        best = { id, timer };
      }
    }
    return best;
  }

  async function advance(target) {
    for (let guard = 0; guard < 200_000; guard++) {
      const due = nextTimer();
      const frameAt = lastFrame + FRAME;
      const at = Math.min(due ? due.timer.at : Number.POSITIVE_INFINITY, frameAt);
      if (at > target) break;
      now = Math.max(now, at);
      if (due && due.timer.at <= frameAt) {
        const { id, timer } = due;
        if (timer.every) timer.at += timer.every;
        else timers.delete(id);
        try {
          if (typeof timer.fn === 'function') timer.fn(...timer.args);
        } catch (error) {
          console.error(error);
        }
      } else {
        lastFrame = frameAt;
        const callbacks = frameCallbacks;
        frameCallbacks = new Map();
        for (const fn of callbacks.values()) {
          try {
            fn(now);
          } catch (error) {
            console.error(error);
          }
        }
      }
      await settle();
    }
    now = Math.max(now, target);
    await settle();
  }

  window.__film = { advance, now: () => now };
})();
