// Renders the launch film's picture, frame by frame, from the real renderer (dev mock, offscreen Electron)
// and a stage page that holds it, draws the grain and sets the camera. Never starts the real app.
//
//   node scripts/film/run.mjs                          the 4K master and the 1080p cut, in chunks, resumable
//   node scripts/film/run.mjs --preview --from 5 --to 10 [--fps 30] [--scale 0.5]
//   node scripts/film/run.mjs --stills 0,2.5,7.25 [--scale 1]
//   [--key gather|survive]                            how the print's particles become the key
//
// Dev only: it serves src/renderer through Vite with the project's renderer config, as the screenshots do.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import electron from 'electron';
import { loadConfigFromFile } from 'electron-vite';
import { createServer } from 'vite';

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    out: { type: 'string', default: '/private/tmp/claude-501/s/514716135255/scratchpad/film/picture' },
    from: { type: 'string', default: '0' },
    to: { type: 'string' },
    fps: { type: 'string' },
    scale: { type: 'string' },
    stills: { type: 'string' },
    preview: { type: 'boolean', default: false },
    name: { type: 'string', default: 'preview' },
    format: { type: 'string', default: 'landscape' },
    key: { type: 'string', default: 'gather' },
  },
});
const out = resolve(values.out);
mkdirSync(join(out, 'work'), { recursive: true });

const mode = values.stills ? 'stills' : values.preview ? 'preview' : 'master';
const options = {
  mode,
  out,
  format: values.format,
  from: Number(values.from),
  to: values.to === undefined ? null : Number(values.to),
  fps: Number(values.fps ?? (mode === 'preview' ? 30 : 60)),
  scale: Number(values.scale ?? (mode === 'master' ? 2 : mode === 'stills' ? 1 : 0.5)),
  stills: values.stills?.split(',').map(Number) ?? [],
  name: values.name,
  key: values.key,
};

const TYPES = { '.png': 'image/png', '.json': 'application/json' };
function filmFiles() {
  return {
    name: 'locret-film',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url ?? '/', 'http://film');
        if (url.pathname === '/__film/') {
          const html = await server.transformIndexHtml(
            url.pathname,
            `<!doctype html><html><head><meta charset="UTF-8"><title>film</title></head><body>
<script type="module" src="/@fs${join(import.meta.dirname, 'stage/main.js')}"></script></body></html>`,
          );
          response.setHeader('Content-Type', 'text/html');
          response.end(html);
          return;
        }
        // Captures of the app the grain is built from, written by render.mjs while it runs.
        const work = url.pathname.match(/^\/__film\/work\/([\w.-]+)$/);
        const file = work && join(out, 'work', work[1]);
        if (!file || !existsSync(file)) return next();
        response.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
        response.setHeader('Cache-Control', 'no-store');
        createReadStream(file).pipe(response);
      });
    },
  };
}

const { config } = await loadConfigFromFile(
  { command: 'serve', mode: 'development' },
  join(root, 'electron.vite.config.mts'),
);
const server = await createServer({
  ...config.renderer,
  plugins: [...(config.renderer?.plugins ?? []), filmFiles()],
  configFile: false,
  root: join(root, 'src/renderer'),
  mode: 'development',
  logLevel: 'warn',
  // No hot reload: a reload in the middle of a render would break the frame sequence.
  server: { port: 0, strictPort: false, host: '127.0.0.1', hmr: false, ws: false },
  optimizeDeps: { ...config.renderer?.optimizeDeps, entries: ['index.html', 'src/**/*.tsx'] },
});
await server.listen();
const url = server.resolvedUrls?.local[0];
if (!url) throw new Error('The Vite server did not report a URL');

const child = spawn(electron, [join(import.meta.dirname, 'render.mjs')], {
  stdio: ['pipe', 'inherit', 'inherit'],
  env: { ...process.env, LOCRET_FILM: JSON.stringify({ ...options, url }) },
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    child.kill('SIGKILL');
    process.exit(1);
  });
}
const code = await new Promise((done) => child.on('exit', (status) => done(status ?? 1)));
await server.close();
process.exit(code);
