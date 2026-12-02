// Renders the renderer with the dev mock in offscreen Electron windows and writes PNGs, so the UI can
// be looked at without a visible window (or with the display locked). Never starts the real app.
//
//   node scripts/screenshots/run.mjs [--out DIR] [--only name,name] [--sizes default,min,wide] [--scale 2]
//
// Dev only: it serves src/renderer through Vite with the project's renderer config.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import electron from 'electron';
import { loadConfigFromFile } from 'electron-vite';
import { createServer } from 'vite';

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    out: { type: 'string', default: join(tmpdir(), 'locret-shots') },
    only: { type: 'string' },
    sizes: { type: 'string', default: 'default,min' },
    scale: { type: 'string', default: '2' },
  },
});
const out = resolve(values.out);
mkdirSync(out, { recursive: true });

const { config } = await loadConfigFromFile(
  { command: 'serve', mode: 'development' },
  join(root, 'electron.vite.config.mts'),
);
const server = await createServer({
  ...config.renderer,
  configFile: false,
  root: join(root, 'src/renderer'),
  mode: 'development',
  logLevel: 'warn',
  server: { port: 0, strictPort: false, host: '127.0.0.1' },
  // Crawl every module up front: a dependency found later makes Vite reload pages mid-capture.
  optimizeDeps: { ...config.renderer?.optimizeDeps, entries: ['index.html', 'src/**/*.tsx'] },
});
await server.listen();
const url = server.resolvedUrls?.local[0];
if (!url) throw new Error('The Vite server did not report a URL');

const child = spawn(electron, [join(import.meta.dirname, 'capture.mjs')], {
  stdio: ['ignore', 'inherit', 'inherit'],
  env: {
    ...process.env,
    LOCRET_SHOTS: JSON.stringify({
      url,
      out,
      only: values.only?.split(','),
      sizes: values.sizes.split(','),
      scale: Number(values.scale),
    }),
  },
});
const code = await new Promise((done) => child.on('exit', (status) => done(status ?? 1)));
await server.close();
console.log(`screenshots: ${out}`);
process.exit(code ?? 1);
