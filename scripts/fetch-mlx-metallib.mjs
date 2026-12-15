// Places MLX's compiled GPU shaders beside resources/bin/locret-voice/locret-voice, where MLX looks for them.
// Compiling them needs Xcode's Metal compiler; MLX publishes the same file in its Python package, so that is
// used, pinned. Build tooling only: the app itself never contacts PyPI.
//
// The version must be the MLX that native/locret-voice/Package.resolved builds in (mlx-swift 0.33.1 carries
// MLX 0.32.5): bump them together. The macOS 14 build serves every later macOS.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const VERSION = '0.32.5';
const SHA256 = 'c662c3543b9c5da2cbe121269cdf099d14447a48dac2d4d3e96965df3629c787';
const WHEEL = `mlx_metal-${VERSION}-py3-none-macosx_14_0_arm64.whl`;
const URL_ = `https://files.pythonhosted.org/packages/82/9f/de0f97f5f59cef6335c5a22ce9f262da0f1743f70e7ab080286f5fb3bdee/${WHEEL}`;

const outDir = new URL('../resources/bin/locret-voice/', import.meta.url).pathname;
const stamp = join(outDir, 'MLX-VERSION');
const wanted = `${VERSION} ${SHA256}\n`;

const header = new URL(
  '../native/locret-voice/.build/checkouts/mlx-swift/Source/Cmlx/mlx/mlx/version.h',
  import.meta.url,
).pathname;
if (existsSync(header)) {
  const part = (name) => readFileSync(header, 'utf8').match(new RegExp(`MLX_VERSION_${name} (\\d+)`))?.[1];
  const built = [part('MAJOR'), part('MINOR'), part('PATCH')].join('.');
  if (built !== VERSION) {
    console.error(`fetch-mlx-metallib: locret-voice builds MLX ${built}, but the shaders pinned here are ${VERSION}`);
    process.exit(1);
  }
}
if (existsSync(join(outDir, 'mlx.metallib')) && existsSync(stamp) && readFileSync(stamp, 'utf8') === wanted) {
  process.exit(0);
}

const response = await fetch(URL_);
if (!response.ok) {
  console.error(`fetch-mlx-metallib: ${URL_} answered ${response.status}`);
  process.exit(1);
}
const wheel = Buffer.from(await response.arrayBuffer());
const actual = createHash('sha256').update(wheel).digest('hex');
if (actual !== SHA256) {
  console.error(`fetch-mlx-metallib: ${WHEEL} has SHA-256 ${actual}, expected ${SHA256}`);
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), 'locret-mlx-'));
try {
  writeFileSync(join(work, WHEEL), wheel);
  execFileSync('unzip', ['-q', join(work, WHEEL), 'mlx/lib/mlx.metallib', '*/licenses/LICENSE', '-d', work]);
  mkdirSync(outDir, { recursive: true });
  copyFileSync(join(work, 'mlx/lib/mlx.metallib'), join(outDir, 'mlx.metallib'));
  copyFileSync(join(work, `mlx_metal-${VERSION}.dist-info/licenses/LICENSE`), join(outDir, 'LICENSE-MLX'));
  writeFileSync(stamp, wanted);
  console.log(`fetch-mlx-metallib: MLX ${VERSION} shaders in ${outDir}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
