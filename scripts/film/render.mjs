// Electron main for run.mjs: one offscreen window holding the stage page. Each frame the stage is moved
// to its time (the app's clocks included), drawn, and the painted frame is piped to ffmpeg as raw BGRA
// or written as a PNG. app.whenReady() is awaited inside a callback: awaiting it at the top level of an
// ES module main deadlocks Electron.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, nativeImage } from 'electron';

const options = JSON.parse(process.env.LOCRET_FILM ?? '{}');
const CHUNK_SECONDS = 4;
const { duration } = JSON.parse(readFileSync(join(import.meta.dirname, 'cues.json'), 'utf8'));

app.dock?.hide();
app.on('window-all-closed', () => {});
// Unhandled, Electron opens a dialog on the owner's screen and waits behind it with nobody to close it.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (error) => {
    console.error(error);
    app.exit(1);
  });
}
// run.mjs holds stdin open for as long as it lives; however it ends, this ends with it.
process.stdin.on('end', () => app.exit(1));
process.stdin.resume();
app.whenReady().then(run, (error) => {
  console.error(error);
  app.exit(1);
});

async function run() {
  try {
    const film = await openStage();
    if (options.mode === 'stills') await stills(film);
    else if (options.mode === 'preview') await preview(film);
    else await master(film);
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}

async function openStage() {
  const probe = { width: 1920, height: 1080 };
  const window = new BrowserWindow({
    ...probe,
    useContentSize: true,
    show: false,
    backgroundColor: '#000000',
    webPreferences: {
      offscreen: { deviceScaleFactor: options.scale },
      backgroundThrottling: false,
      partition: 'film',
    },
  });
  const contents = window.webContents;
  contents.setAudioMuted(true);
  contents.setFrameRate(60);
  contents.on('console-message', (event) => {
    if (event.level === 'error' || event.message.startsWith('film:')) console.log(`  [page] ${event.message}`);
  });
  await window.loadURL('about:blank');
  contents.debugger.attach();
  const cdp = (method, params) => contents.debugger.sendCommand(method, params);
  // The app is shown as if its window were focused, so focus rings and the caret paint.
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Page.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: readFileSync(join(import.meta.dirname, 'clock.js'), 'utf8'),
  });
  await contents.loadURL(`${options.url}__film/`);
  const js = (code) => contents.executeJavaScript(code, true);
  const size = await js(`window.stage.init(${JSON.stringify({ format: options.format, scale: options.scale })})`);
  window.setContentSize(size.width, size.height + size.stamp);
  await js('window.stage.layout()');

  // A paint can still be the compositor's previous frame, for longer after heavy GPU work. Each frame sets a
  // patch below the picture to a new shade, and only a paint showing that shade is taken; the patch is cut off.
  const pixels = { width: Math.round(size.width * options.scale), height: Math.round(size.height * options.scale) };
  const stampAt = (Math.round((size.height + size.stamp / 2) * options.scale) * pixels.width + 2) * 4;
  let painted = 0;
  let pending = null;
  contents.on('paint', (_event, _dirty, image) => {
    if (!pending) return;
    const resolve = pending;
    pending = null;
    resolve(image.toBitmap());
  });
  const nextPaint = () =>
    new Promise((resolve) => {
      pending = resolve;
      contents.invalidate();
    });
  // Invalidating again from the paint handler starves the page of the main-thread frame that would carry the
  // change, so every retry first waits for one of the page's own frames.
  const paint = async () => {
    const shade = 40 + 24 * (painted++ % 8);
    await js(`window.stage.stamp(${shade})`);
    for (let tries = 0; tries < 60; tries++) {
      await js('window.stage.frames(1)');
      const bitmap = await nextPaint();
      if (Math.abs(bitmap[stampAt + 2] - shade) <= 12) return bitmap.subarray(0, pixels.width * pixels.height * 4);
    }
    throw new Error('film: the frame never painted');
  };
  const png = (bitmap) => nativeImage.createFromBitmap(Buffer.from(bitmap), pixels).toPNG();

  async function perform(action) {
    if (action.type === 'capture') {
      writeFileSync(join(options.out, 'work', `${action.name}.png`), png(await paint()));
    } else if (action.type === 'mouse') {
      contents.sendInputEvent(action.event);
    } else if (action.type === 'key') {
      const { keyCode, modifiers = [] } = action;
      contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      if (keyCode.length === 1 && modifiers.length === 0) contents.sendInputEvent({ type: 'char', keyCode, modifiers });
      if (keyCode === 'Enter' && modifiers.length === 0) contents.sendInputEvent({ type: 'char', keyCode: '\r' });
      contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    } else if (action.type === 'insert') {
      await contents.insertText(action.text);
    }
    // Input reaches the page on its next frame; two of them and it has been handled.
    await js('window.stage.frames(2)');
  }

  async function frame(t) {
    for (;;) {
      const action = await js(`window.stage.step(${t})`);
      if (!action) break;
      await perform(action);
    }
    await js(`window.stage.draw(${t})`);
    return paint();
  }

  return { ...size, frame, png };
}

async function stills(film) {
  for (const t of options.stills) {
    const file = join(options.out, `still-${t.toFixed(2).padStart(5, '0')}.png`);
    writeFileSync(file, film.png(await film.frame(t)));
    console.log(`  ${file}`);
  }
}

function encoder(file, { width, height, fps, scaleTo, crf, preset, cap }) {
  const filter = [
    scaleTo ? `scale=${scaleTo}:flags=lanczos` : null,
    'scale=out_color_matrix=bt709:out_range=tv',
    'format=yuv420p',
    // The encoder's colour options alone leave primaries and transfer unset; frames tagged here keep them.
    'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
  ]
    .filter(Boolean)
    .join(',');
  const ffmpeg = spawn(
    'ffmpeg',
    [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${width}x${height}`, '-r', String(fps), '-i', '-'],
      ...['-vf', filter, '-c:v', 'libx264', '-preset', preset, '-profile:v', 'high', '-crf', String(crf)],
      ...['-tune', 'grain', '-g', String(fps * 2), '-pix_fmt', 'yuv420p'],
      // Half a second of buffer, so no second of it runs much past the cap.
      ...(cap ? ['-maxrate', `${cap}M`, '-bufsize', `${cap / 2}M`] : []),
      ...['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'],
      ...['-movflags', '+faststart', file],
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  );
  const closed = new Promise((resolve, reject) =>
    ffmpeg.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code} for ${file}`)))),
  );
  return {
    write: (buffer) =>
      new Promise((resolve) => {
        if (ffmpeg.stdin.write(buffer)) resolve();
        else ffmpeg.stdin.once('drain', resolve);
      }),
    end: () => {
      ffmpeg.stdin.end();
      return closed;
    },
  };
}

async function renderRange(film, first, last, outputs) {
  const started = Date.now();
  for (let index = first; index < last; index++) {
    const bitmap = await film.frame(index / options.fps);
    for (const output of outputs) await output.write(bitmap);
    if ((index - first) % 30 === 29) {
      const rate = (index - first + 1) / ((Date.now() - started) / 1000);
      console.log(`  frame ${index + 1}/${last}  ${rate.toFixed(2)} fps`);
    }
  }
  await Promise.all(outputs.map((output) => output.end()));
}

async function preview(film) {
  const last = Math.round((options.to ?? duration) * options.fps);
  const first = Math.round(options.from * options.fps);
  const file = join(options.out, `${options.name}.mp4`);
  const { width, height } = film;
  const size = { width: Math.round(width * options.scale), height: Math.round(height * options.scale) };
  await renderRange(film, first, last, [encoder(file, { ...size, fps: options.fps, crf: 18, preset: 'veryfast' })]);
  console.log(`  ${file}`);
}

async function master(film) {
  const total = Math.round((options.to ?? duration) * options.fps);
  const chunks = join(options.out, 'chunks');
  mkdirSync(chunks, { recursive: true });
  const width = Math.round(film.width * options.scale);
  const height = Math.round(film.height * options.scale);
  const perChunk = CHUNK_SECONDS * options.fps;
  const names = [];
  for (let first = Math.round(options.from * options.fps); first < total; first += perChunk) {
    const name = String(first / perChunk).padStart(3, '0');
    names.push(name);
    const big = join(chunks, `4k-${name}.mp4`);
    const small = join(chunks, `1080-${name}.mp4`);
    if (existsSync(big) && existsSync(small)) continue;
    console.log(`chunk ${name}`);
    const settings = { width, height, fps: options.fps, preset: 'slow' };
    await renderRange(film, first, Math.min(first + perChunk, total), [
      encoder(`${big}.part.mp4`, { ...settings, crf: 14 }),
      // Capped, so the moving grain cannot take the bit rate past what players and uploads expect.
      encoder(`${small}.part.mp4`, { ...settings, crf: 16, cap: 100, scaleTo: `${width / 2}:${height / 2}` }),
    ]);
    renameSync(`${big}.part.mp4`, big);
    renameSync(`${small}.part.mp4`, small);
  }
  for (const [prefix, file] of [
    ['4k', 'picture-4k.mp4'],
    ['1080', 'picture-1080.mp4'],
  ]) {
    const list = join(chunks, `${prefix}.txt`);
    writeFileSync(list, names.map((name) => `file '${join(chunks, `${prefix}-${name}.mp4`)}'\n`).join(''));
    const target = join(options.out, file);
    rmSync(target, { force: true });
    await new Promise((resolve, reject) =>
      spawn(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy'].concat([
          '-movflags',
          '+faststart',
          target,
        ]),
        { stdio: 'inherit' },
      ).on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`concat exited ${code}`)))),
    );
    console.log(`  ${target}`);
  }
}
