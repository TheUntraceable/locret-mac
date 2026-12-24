// Loads the production renderer (out/renderer, built first) from app://locret with its strict CSP
// untouched, renders a chat with KaTeX, a table, lowlight code and Base UI popups, and fails if the
// policy refused anything, KaTeX's inline styles did not apply or the highlighting worker did not
// run. Writes a PNG of what it saw.
//
//   bun run build && node_modules/.bin/electron scripts/csp-check/main.mjs [out.png]
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, net, protocol, session } from 'electron';

const root = resolve(import.meta.dirname, '../../out/renderer');
const out = process.argv.at(-1)?.endsWith('.png') ? process.argv.at(-1) : join(tmpdir(), 'locret-csp-check.png');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);
app.dock?.hide();
app.on('window-all-closed', () => {});
app.whenReady().then(run, fail);

function fail(error) {
  console.error(`csp-check: ${error.message ?? error}`);
  app.exit(1);
}

async function run() {
  const ses = session.fromPartition('csp-check');
  ses.protocol.handle('app', (request) => {
    const path = join(root, new URL(request.url).pathname);
    if (relative(root, path).startsWith('..')) return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(path).toString());
  });
  const window = new BrowserWindow({
    width: 1120,
    height: 760,
    show: false,
    webPreferences: {
      session: ses,
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      offscreen: { deviceScaleFactor: 2 },
    },
  });
  const violations = [];
  window.webContents.on('console-message', (event) => {
    if (/Content Security Policy|Refused to/i.test(event.message)) violations.push(event.message);
  });
  await window.loadURL('app://locret/index.html');
  const js = (code) => window.webContents.executeJavaScript(code, true);
  const deadline = Date.now() + 10_000;
  while (!(await js(`Boolean(document.querySelector('.katex-display'))`))) {
    if (Date.now() > deadline) throw new Error('the chat with maths never rendered');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  while (!(await js(`document.querySelectorAll('.typeset-code').length === 2`))) {
    if (Date.now() > deadline) throw new Error('the code never rendered');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Base UI positions popups with inline styles: open a menu and a tooltip to exercise them.
  await js(`document.querySelector('[aria-label^="Model:"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 600));

  const report = await js(`(() => {
    const strut = document.querySelector('.katex .strut');
    const positioner = document.querySelector('[role=menu]')?.parentElement;
    const [keyword, inLongCode] = [...document.querySelectorAll('.typeset-code')].map((code) =>
      code.querySelector('.hljs-keyword'),
    );
    return {
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,
      katexInlineStyle: strut?.getAttribute('style') ?? null,
      // A strut is empty: it only has height when its inline style was applied.
      katexStyleApplied: strut ? Number.parseFloat(getComputedStyle(strut).height) > 0 : false,
      katexFont: getComputedStyle(document.querySelector('.katex')).fontFamily,
      katexFontLoaded: [...document.fonts].some((f) => f.family.includes('KaTeX') && f.status === 'loaded'),
      highlighted: keyword ? getComputedStyle(keyword).fontWeight : null,
      longCodeHighlighted: Boolean(inLongCode),
      menuPositioned: positioner ? getComputedStyle(positioner).position + ' ' + positioner.style.transform + positioner.style.left : null,
      styleElements: document.querySelectorAll('style').length,
    };
  })()`);
  writeFileSync(out, (await window.webContents.capturePage()).toPNG());
  console.log(JSON.stringify(report, null, 2));
  const problems = [...violations];
  if (!report.katexStyleApplied) problems.push('KaTeX inline styles did not apply');
  if (!report.katexFontLoaded) problems.push('no KaTeX font loaded');
  if (report.highlighted !== '600') problems.push('code was not highlighted');
  if (!report.longCodeHighlighted) problems.push('long code was not highlighted: the worker did not run');
  if (!report.menuPositioned) problems.push('the Base UI menu did not open');
  if (problems.length > 0) {
    fail(new Error(`\n  ${problems.join('\n  ')}`));
    return;
  }
  console.log(`csp-check: no CSP violations; screenshot at ${out}`);
  app.exit(0);
}
