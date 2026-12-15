// Electron main for run.mjs: one offscreen window per scenario and size, driven with real input
// events, captured with capturePage(). app.whenReady() is awaited inside a callback: awaiting it at
// the top level of an ES module main deadlocks Electron.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, nativeImage } from 'electron';
import { scenarios } from './scenarios.mjs';

const options = JSON.parse(process.env.LOCRET_SHOTS ?? '{}');
const SIZES = { default: [1120, 760], min: [720, 520], wide: [1600, 1000] };

app.dock?.hide();
// Scenarios that record get Chromium's stand-in microphone (a beep every second) and no permission
// sheet: the Mac's own microphone is never opened, here or anywhere in these captures.
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
// Each window is closed before the next opens; that must not quit the app.
app.on('window-all-closed', () => {});
app.whenReady().then(run, (error) => {
  console.error(error);
  app.exit(1);
});

async function run() {
  const chosen = scenarios.filter((scenario) => !options.only || options.only.includes(scenario.name));
  let failures = 0;
  for (const scenario of chosen) {
    for (const sizeName of scenario.sizes ?? options.sizes) {
      const [width, height] = SIZES[sizeName];
      const window = new BrowserWindow({
        width,
        height,
        useContentSize: true,
        show: false,
        // A window the page can be seen through, as the macOS appearance's is (see png below).
        backgroundColor: scenario.windowBackground ? '#00000000' : '#000000',
        webPreferences: {
          offscreen: { deviceScaleFactor: options.scale },
          backgroundThrottling: false,
          // A fresh in-memory session each time, so one scenario's preferences (sidebar hidden) never leak.
          partition: `shot-${scenario.name}-${sizeName}`,
          webgl: scenario.webgl ?? true,
        },
      });
      window.webContents.setFrameRate(60);
      const consoleErrors = [];
      window.webContents.on('console-message', (event) => {
        if (event.level === 'error') consoleErrors.push(event.message);
      });
      try {
        const png = async () => behind(await window.webContents.capturePage(), scenario.windowBackground);
        const page = makePage(window, png, (suffix) =>
          join(options.out, `${scenario.name}--${sizeName}--${suffix}.png`),
        );
        // An offscreen window is never the key window, so focus rings would never paint and the page
        // would think it is in the background; Chromium can be told to behave as if the page had focus.
        // Set before loading, as a real window is focused when the page starts; the debugger answers
        // only once something has loaded.
        await window.loadURL('about:blank');
        window.webContents.debugger.attach();
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        if (scenario.reducedMotion) {
          await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
          });
        }
        await load(window, `${options.url}?mock&${scenario.query ?? ''}`);
        window.webContents.focus();
        await page.waitFor('document.getElementById("root")?.childElementCount > 0');
        await page.wait(scenario.settle ?? 700);
        await scenario.steps?.(page);
        await page.wait(400);
        writeFileSync(join(options.out, `${scenario.name}--${sizeName}.png`), await png());
        console.log(
          `  ${scenario.name} @ ${sizeName}${consoleErrors.length ? `  (console errors: ${consoleErrors.join(' | ')})` : ''}`,
        );
      } catch (error) {
        failures++;
        console.error(`  FAILED ${scenario.name} @ ${sizeName}: ${error.message}`);
      } finally {
        window.destroy();
      }
    }
  }
  app.exit(failures > 0 ? 1 : 0);
}

// Vite may still be optimising dependencies on the first loads and abort them; try again.
async function load(window, url) {
  for (let attempt = 1; ; attempt++) {
    try {
      await window.loadURL(url);
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

/** The capture laid over `color`, which stands for whatever is behind a transparent window. */
function behind(image, color) {
  if (!color) return image.toPNG();
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
  const bitmap = image.toBitmap({ scaleFactor: options.scale });
  // BGRA with premultiplied alpha.
  for (let i = 0; i < bitmap.length; i += 4) {
    const rest = 255 - bitmap[i + 3];
    bitmap[i] += Math.round((b * rest) / 255);
    bitmap[i + 1] += Math.round((g * rest) / 255);
    bitmap[i + 2] += Math.round((r * rest) / 255);
    bitmap[i + 3] = 255;
  }
  const { width, height } = image.getSize(options.scale);
  return nativeImage.createFromBitmap(bitmap, { width, height, scaleFactor: options.scale }).toPNG();
}

function makePage(window, png, shotPath) {
  const contents = window.webContents;
  const js = (code) => contents.executeJavaScript(code, true);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(expression, timeout = 6000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await js(`Boolean(${expression})`)) return;
      await wait(50);
    }
    throw new Error(`timed out waiting for ${expression}`);
  }

  // A target is a CSS selector, or { text } for the innermost visible element with exactly that text
  // (or starting with it, with { prefix: true }).
  async function locate(target) {
    const find =
      typeof target === 'string'
        ? `document.querySelector(${JSON.stringify(target)})`
        : `[...document.querySelectorAll(${JSON.stringify(target.selector ?? '*')})].filter((e) => {
            const t = e.textContent.trim();
            return (${Boolean(target.prefix)} ? t.startsWith(${JSON.stringify(target.text)}) : t === ${JSON.stringify(target.text)}) && e.getClientRects().length > 0;
          }).at(-1)`;
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      const rect = await js(`(() => {
        const element = ${find};
        if (!element) return null;
        element.scrollIntoView({ block: 'nearest' });
        const r = element.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      if (rect) return rect;
      await wait(50);
    }
    throw new Error(`could not find ${JSON.stringify(target)}`);
  }

  async function mouse(target, button = 'left') {
    const { x, y } = await locate(target);
    contents.sendInputEvent({ type: 'mouseMove', x, y });
    await wait(30);
    contents.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 });
    await wait(250);
  }

  /**
   * Records the frames the window paints after `when` (a page expression) first becomes true, and
   * writes the one on screen at each of `times` ms (the first frame after it, for 0). `trigger`
   * starts it; with `reload`, `when` is watched from the next page's first load.
   */
  async function filmstrip(name, { when, times, trigger, reload = false }) {
    const marker = `film:${name}:${Date.now()}`;
    const watch = `(() => {
      const check = () => { if (!(${when})) return false; console.log(${JSON.stringify(marker)}); return true; };
      if (check()) return;
      const observer = new MutationObserver(() => { if (check()) observer.disconnect(); });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
    })()`;
    let start = null;
    const picks = new Map();
    const onConsole = (event) => {
      if (event.message === marker && start === null) start = performance.now();
    };
    const onPaint = (_event, _dirty, image) => {
      if (start === null) return;
      const elapsed = performance.now() - start;
      for (const time of times) {
        if (!picks.has(time) || elapsed <= time) picks.set(time, { image, elapsed });
      }
    };
    contents.on('console-message', onConsole);
    contents.on('paint', onPaint);
    let script = null;
    try {
      if (reload) {
        await contents.debugger.sendCommand('Page.enable');
        script = await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
          source: `document.addEventListener('DOMContentLoaded', () => ${watch})`,
        });
      } else {
        await js(watch);
      }
      await trigger();
      const last = Math.max(...times);
      const end = Date.now() + 10_000;
      while (start === null || performance.now() - start < last + 100) {
        if (Date.now() > end)
          throw new Error(`filmstrip ${name}: ${start === null ? 'never started' : 'ran out of time'}`);
        await wait(20);
      }
    } finally {
      contents.off('console-message', onConsole);
      contents.off('paint', onPaint);
      if (script) await contents.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', script);
    }
    for (const time of times) {
      const pick = picks.get(time);
      if (!pick) throw new Error(`filmstrip ${name}: no frame for ${time} ms`);
      const suffix = `${name}-${String(time).padStart(4, '0')}ms`;
      writeFileSync(shotPath(suffix), pick.image.toPNG());
      console.log(`    ${suffix}: frame painted at ${Math.round(pick.elapsed)} ms`);
    }
  }

  return {
    js,
    wait,
    waitFor,
    filmstrip,
    async shot(suffix) {
      writeFileSync(shotPath(suffix), await png());
    },
    click: (target) => mouse(target),
    rightClick: (target) => mouse(target, 'right'),
    async hover(target) {
      const { x, y } = await locate(target);
      contents.sendInputEvent({ type: 'mouseMove', x: x - 1, y });
      contents.sendInputEvent({ type: 'mouseMove', x, y });
      await wait(250);
    },
    async key(keyCode, modifiers = []) {
      contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      if (keyCode.length === 1 && modifiers.length === 0) contents.sendInputEvent({ type: 'char', keyCode, modifiers });
      // Return also types a carriage return, which is what presses a focused button.
      if (keyCode === 'Enter' && modifiers.length === 0) contents.sendInputEvent({ type: 'char', keyCode: '\r' });
      contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await wait(200);
    },
    async type(text) {
      await contents.insertText(text);
      await wait(150);
    },
    scrollTo: (selector, where) =>
      js(
        `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollTop = ${where === 'bottom' ? 'e.scrollHeight' : where}; })()`,
      ),
  };
}
