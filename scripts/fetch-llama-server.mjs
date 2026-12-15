// Places one pinned llama.cpp release's server and the dylibs it links into resources/bin/llama-server/.
// Build tooling only: the app itself never contacts GitHub.
//
// When the app needs a change no release carries yet, a build from a llama.cpp checkout can stand in
// during development:
//
//   node scripts/fetch-llama-server.mjs --local-build <checkout>   its build/bin, stamped with its commit
//   node scripts/fetch-llama-server.mjs --restore-pinned           back to the pinned release
//
// Later runs leave a local build alone and say so each time. `--pinned-only` refuses one, and
// `bun run package` passes it, so nothing packaged ever carries a build that is not the pinned release.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const TAG = 'b13335';
const SHA256 = 'b2b4a5f84587254a49bdfe3a42ccd4678a15c87484d864e44a6f43f44defe2e6';
const ARCHIVE = `llama-${TAG}-bin-macos-arm64.tar.gz`;
const URL_ = `https://github.com/ggml-org/llama.cpp/releases/download/${TAG}/${ARCHIVE}`;

// What `otool -L llama-server` links, under the install names it asks for. Copied as real files, not the
// archive's symlinks, so code signing and extraResources see plain Mach-O files.
const FILES = [
  'llama-server',
  'libllama-server-impl.dylib',
  'libllama-common.1.dylib',
  'libmtmd.1.dylib',
  'libllama.1.dylib',
  'libggml.1.dylib',
  'libggml-base.1.dylib',
  'libggml-cpu.1.dylib',
  'libggml-blas.1.dylib',
  'libggml-metal.1.dylib',
  'libggml-rpc.1.dylib',
  'LICENSE',
];

const outDir = new URL('../resources/bin/llama-server/', import.meta.url).pathname;
const stamp = join(outDir, 'VERSION');
const wanted = `${TAG} ${SHA256}\n`;
// Where the pinned release waits while a local build stands in, so going back needs no download.
// Outside resources/bin, which is packaged whole.
const aside = new URL('../node_modules/.cache/locret-llama-server/', import.meta.url).pathname;
const LOCAL = 'local-build ';
const stampOf = (dir) => (existsSync(join(dir, 'VERSION')) ? readFileSync(join(dir, 'VERSION'), 'utf8') : '');
const isPinned = (dir) => stampOf(dir) === wanted && FILES.every((f) => existsSync(join(dir, f)));

const [mode, checkout] = process.argv.slice(2);
if (mode === '--local-build') {
  installLocalBuild(checkout);
  process.exit(0);
}
if (stampOf(outDir).startsWith(LOCAL)) {
  const which = stampOf(outDir).slice(LOCAL.length).trim();
  if (mode === '--pinned-only') {
    console.error(
      `fetch-llama-server: ${outDir} holds a local build (${which}), not the pinned release ${TAG}.\n` +
        '  Run `node scripts/fetch-llama-server.mjs --restore-pinned` first.',
    );
    process.exit(1);
  }
  if (mode !== '--restore-pinned') {
    console.warn(`fetch-llama-server: using a LOCAL BUILD of llama.cpp (${which}), not the pinned release ${TAG}`);
    process.exit(0);
  }
}
if (isPinned(outDir)) process.exit(0);
if (isPinned(aside)) {
  rmSync(outDir, { recursive: true, force: true });
  renameSync(aside, outDir);
  console.log(`fetch-llama-server: llama.cpp ${TAG} back in ${outDir}`);
  process.exit(0);
}

/** The server a checkout built, and every dylib it loads from beside itself, as plain files. */
function installLocalBuild(dir) {
  const root = resolve(dir ?? '');
  const bin = join(root, 'build/bin');
  if (!dir || !existsSync(join(bin, 'llama-server'))) {
    console.error('fetch-llama-server: --local-build takes a llama.cpp checkout with build/bin/llama-server in it');
    process.exit(1);
  }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const commit = git('rev-parse', 'HEAD') + (git('status', '--porcelain', '--untracked-files=no') ? ' +changes' : '');
  const files = ['llama-server'];
  for (const file of files) {
    const linked = execFileSync('otool', ['-L', join(bin, file)], { encoding: 'utf8' });
    for (const [, name] of linked.matchAll(/^\s+@rpath\/(\S+)/gm)) if (!files.includes(name)) files.push(name);
  }
  if (isPinned(outDir)) {
    rmSync(aside, { recursive: true, force: true });
    mkdirSync(dirname(aside), { recursive: true });
    renameSync(outDir, aside);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  // copyFileSync follows the build's version symlinks, so each lands under the name it is asked for by.
  for (const file of files) copyFileSync(join(bin, file), join(outDir, file));
  copyFileSync(join(root, 'LICENSE'), join(outDir, 'LICENSE'));
  execFileSync('chmod', ['0755', ...files.map((f) => join(outDir, f))]);
  execFileSync(join(outDir, 'llama-server'), ['--version'], { stdio: 'ignore' });
  writeFileSync(stamp, `${LOCAL}${commit}\n`);
  console.log(`fetch-llama-server: local build of llama.cpp ${commit} in ${outDir} (${files.length} files)`);
}

const response = await fetch(URL_);
if (!response.ok) {
  console.error(`fetch-llama-server: ${URL_} answered ${response.status}`);
  process.exit(1);
}
const archive = Buffer.from(await response.arrayBuffer());
const actual = createHash('sha256').update(archive).digest('hex');
if (actual !== SHA256) {
  console.error(`fetch-llama-server: ${ARCHIVE} has SHA-256 ${actual}, expected ${SHA256}`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'locret-llama-'));
try {
  const tarball = join(work, ARCHIVE);
  writeFileSync(tarball, archive);
  execFileSync('tar', ['-xzf', tarball, '-C', work]);
  const src = join(work, `llama-${TAG}`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const file of FILES) copyFileSync(join(src, file), join(outDir, file));
  execFileSync('chmod', ['0755', ...FILES.filter((f) => f !== 'LICENSE').map((f) => join(outDir, f))]);
  execFileSync(join(outDir, 'llama-server'), ['--version'], { stdio: 'ignore' });
  writeFileSync(stamp, wanted);
  console.log(`fetch-llama-server: llama.cpp ${TAG} in ${outDir}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
