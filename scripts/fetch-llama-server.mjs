// Places one pinned llama.cpp release's server and the dylibs it links into resources/bin/llama-server/.
// Build tooling only: the app itself never contacts GitHub.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TAG = 'b12909';
const SHA256 = '13b33f7ce475c97b9030c3873a8d1d0bbbfee70544ea2d177395fb962edddd73';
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

if (existsSync(stamp) && readFileSync(stamp, 'utf8') === wanted && FILES.every((f) => existsSync(join(outDir, f)))) {
  process.exit(0);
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
