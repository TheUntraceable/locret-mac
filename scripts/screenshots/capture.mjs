// Electron main for run.mjs: one offscreen window per scenario and size, driven with real input
// events, captured with capturePage(). app.whenReady() is awaited inside a callback: awaiting it at
// the top level of an ES module main deadlocks Electron.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { scenarios } from './scenarios.mjs';

const options = JSON.parse(process.env.LOCRET_SHOTS ?? '{}');
const SIZES = { default: [1120, 760], min: [720, 520], wide: [1600, 1000] };

app.dock?.hide();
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
        backgroundColor: '#000000',
        webPreferences: {
          offscreen: { deviceScaleFactor: options.scale },
          backgroundThrottling: false,
          // A fresh in-memory session each time, so one scenario's preferences (sidebar hidden) never leak.
          partition: `shot-${scenario.name}-${sizeName}`,
        },
      });
      const consoleErrors = [];
      window.webContents.on('console-message', (event) => {
        if (event.level === 'error') consoleErrors.push(event.message);
      });
      try {
        const page = makePage(window);
        await load(window, `${options.url}?mock&${scenario.query ?? ''}`);
        // An offscreen window is never the key window, so focus rings would never paint; Chromium can
        // be told to behave as if the page had focus.
        window.webContents.debugger.attach();
        await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        window.webContents.focus();
        await page.waitFor('document.getElementById("root")?.childElementCount > 0');
        await page.wait(scenario.settle ?? 700);
        await scenario.steps?.(page);
        await page.wait(400);
        const image = await window.webContents.capturePage();
        writeFileSync(join(options.out, `${scenario.name}--${sizeName}.png`), image.toPNG());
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

function makePage(window) {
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

  return {
    js,
    wait,
    waitFor,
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
