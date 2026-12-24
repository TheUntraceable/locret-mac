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
  readdirSync,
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

// What `otool -L llama-server` links, under the install names it asks for, and the SHA-256 of each as the
// archive has it: a stamp beside the files says what they were meant to be, not what they are. Copied as real
// files, not the archive's symlinks, so code signing and extraResources see plain Mach-O files. After a new TAG
// the first run lists the hashes to put here.
const HASHES = {
  'llama-server': '4f93ed7028b726f0df2db407d81621d939c7afff92625abd48ae1bba8f74bed6',
  'libllama-server-impl.dylib': '1268ee39e9dbf379f4622d74a58de27bb3c93b9fefd7f9f0be563e5597957ab6',
  'libllama-common.1.dylib': '3292233407b71d96a0f4bd98636d0a19b2caf06934e1214b943f39aea6109233',
  'libmtmd.1.dylib': '7f2658db340a2ceea2cad9b4c2467c6cb57181438d88ac2ceb91df6bf92141f8',
  'libllama.1.dylib': '00cf1dde9bae1838960b1c7c2d7f24183a539ca6332bdb899b38e978e1f9faf3',
  'libggml.1.dylib': '584c41dd68ce78b360f4e979217b1510b4b95624de2374fbec8e8db97d46980d',
  'libggml-base.1.dylib': 'f467158f3d10450803a7a72ad36a398713794e3b14035ec50aff1bab312d567d',
  'libggml-cpu.1.dylib': '64181e2ead32c772a0731b3c71052e5d0e4fffa1b2dc8853c7ad414db3b44bbf',
  'libggml-blas.1.dylib': 'fdb82f877644c95b3b71cb86d8b8e84be3a069e048b173a243d8305e8f7050c3',
  'libggml-metal.1.dylib': '51d8951b70ad3373983a650e7cb7a0b1231898375f96bb003588ecce40287757',
  'libggml-rpc.1.dylib': '433c6f98e36f2a5b18ba18f9d055d6eca2937ecc273560b6bc9356f8d38b9aa0',
  LICENSE: '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d',
};
const FILES = Object.keys(HASHES);

const outDir = new URL('../resources/bin/llama-server/', import.meta.url).pathname;
const stamp = join(outDir, 'VERSION');
const wanted = `${TAG} ${SHA256}\n`;
// Where the pinned release waits while a local build stands in, so going back needs no download.
// Outside resources/bin, which is packaged whole.
const aside = new URL('../node_modules/.cache/locret-llama-server/', import.meta.url).pathname;
const LOCAL = 'local-build ';
const stampOf = (dir) => (existsSync(join(dir, 'VERSION')) ? readFileSync(join(dir, 'VERSION'), 'utf8') : '');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** The files in `dir` that are not the pinned release's, missing ones included, and any others in it. */
const strays = (dir) => [
  ...FILES.filter((f) => !existsSync(join(dir, f)) || sha256(readFileSync(join(dir, f))) !== HASHES[f]),
  ...(existsSync(dir) ? readdirSync(dir) : []).filter((f) => f !== 'VERSION' && !(f in HASHES)),
];
const isPinned = (dir) => stampOf(dir) === wanted && strays(dir).length === 0;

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
if (mode === '--pinned-only') {
  console.error(
    `fetch-llama-server: ${outDir} is not the pinned release ${TAG}: ${strays(outDir).join(', ') || 'its VERSION'}.\n` +
      '  Run `node scripts/fetch-llama-server.mjs` to put the release back.',
  );
  process.exit(1);
}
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
const actual = sha256(archive);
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
  const wrong = strays(src).filter((file) => file in HASHES);
  if (wrong.length > 0) {
    const lines = wrong.map((file) => `  '${file}': '${sha256(readFileSync(join(src, file)))}',`);
    console.error(`fetch-llama-server: HASHES does not match ${ARCHIVE}, which has\n${lines.join('\n')}`);
    process.exit(1);
  }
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
