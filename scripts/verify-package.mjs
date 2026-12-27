// Fails the packaging if the app is not signed as entitlements.mjs says: every executable known and holding
// exactly its own entitlements, everything hardened, nothing unused in Info.plist, no path from this Mac in a
// binary, llama.cpp's web page gone, the third-party notices and the models a call listens with in place.
//
//   node scripts/verify-package.mjs [<Locret.app>]
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { EXECUTABLES, UNUSED_INFO } from './entitlements.mjs';
import { WEB_PAGE_LIBRARY, webPageLeft } from './web-page.mjs';

const root = resolve(import.meta.dirname, '..');
const app = resolve(process.argv[2] ?? join(root, 'dist/mac-arm64/Locret.app'));
const problems = [];

const plist = (input) =>
  input.length === 0
    ? {}
    : JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input, encoding: 'utf8' }));
const canonical = (object) => JSON.stringify(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));

/** The Mach-O file type (2 is an executable), or null for any other file. */
function machOType(file) {
  const fd = openSync(file, 'r');
  try {
    const word = (at, read) => {
      const bytes = Buffer.alloc(4);
      return readSync(fd, bytes, 0, 4, at) === 4 ? bytes[read](0) : 0;
    };
    // A universal binary's slices are all of one type; the first one's offset is the fifth word.
    const slice = word(0, 'readUInt32BE') === 0xcafebabe ? word(16, 'readUInt32BE') : 0;
    return word(slice, 'readUInt32LE') === 0xfeedfacf ? word(slice + 12, 'readUInt32LE') : null;
  } finally {
    closeSync(fd);
  }
}

/** Every file, reached by its real path only: frameworks link to their own insides. */
function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

const seen = new Set();
let checked = 0;
for (const file of files(app)) {
  const type = machOType(file);
  if (type === null) continue;
  checked++;
  const name = relative(app, file);
  const details = spawnSync('codesign', ['-dv', file], { encoding: 'utf8' }).stderr;
  if (!/flags=0x[0-9a-f]+\([^)]*\bruntime\b/.test(details))
    problems.push(`${name}: not signed with the hardened runtime`);
  const held = plist(
    execFileSync('codesign', ['-d', '--entitlements', '-', '--xml', file], { stdio: ['ignore', 'pipe', 'ignore'] }),
  );
  if (type === 2 && !(name in EXECUTABLES)) {
    problems.push(`${name}: an executable scripts/entitlements.mjs does not list`);
    continue;
  }
  if (type === 2) seen.add(name);
  const source = type === 2 ? EXECUTABLES[name] : null;
  const wanted = source ? plist(readFileSync(join(root, source))) : {};
  if (canonical(held) !== canonical(wanted)) {
    problems.push(
      `${name}: holds ${Object.keys(held).join(', ') || 'nothing'}; should hold ${Object.keys(wanted).join(', ') || 'nothing'}`,
    );
  }
  if (readFileSync(file).includes(`${homedir()}/`)) problems.push(`${name}: has a path under ${homedir()} in it`);
}
for (const name of Object.keys(EXECUTABLES)) if (!seen.has(name)) problems.push(`${name}: missing`);

const info = plist(readFileSync(join(app, 'Contents/Info.plist')));
for (const key of UNUSED_INFO) if (key in info) problems.push(`Info.plist: ${key}`);
if (!info.NSMicrophoneUsageDescription?.startsWith('Locret records')) problems.push('Info.plist: the microphone text');
for (const name of ['THIRD_PARTY_NOTICES.txt', 'LICENSES.chromium.html'])
  if (!existsSync(join(app, 'Contents/Resources', name))) problems.push(`no ${name}`);
for (const model of ['silero-vad', 'smart-turn'])
  for (const file of ['config.json', 'model.safetensors']) {
    const name = `Contents/Resources/bin/locret-voice/listen/${model}/${file}`;
    if (!existsSync(join(app, name))) problems.push(`${name}: missing`);
  }

const left = webPageLeft(join(app, WEB_PAGE_LIBRARY));
if (left > 0) problems.push(`${WEB_PAGE_LIBRARY}: still has ${left} files of llama.cpp's web page`);

const seal = spawnSync('codesign', ['--verify', '--deep', '--strict', app], { encoding: 'utf8' });
if (seal.status !== 0) problems.push(seal.stderr.trim());

if (problems.length > 0) {
  console.error(`verify-package: ${app} is not as it should be:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`verify-package: ${checked} binaries in ${app} hold only the entitlements they need`);
