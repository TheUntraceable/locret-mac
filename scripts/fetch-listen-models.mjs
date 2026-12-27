// Places the two small models of a call beside resources/bin/locret-voice/locret-listen, which loads them from there:
// Silero VAD (is this speech?) and Smart Turn (has the speaker finished?). Both come with the app, pinned to a commit
// and to the SHA-256 of each file; the app itself never fetches them. Their licences are in licenses/.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODELS = {
  // Not mlx-community/silero-vad, the older version: its page gives no licence.
  'silero-vad': {
    repo: 'mlx-community/silero-vad-v6',
    commit: '2ebf4a5e10726a2e78ddd4d70eedfb6f1c33eb06',
    files: {
      'config.json': '9fe1befb9692a0d4135adadc33f8075ef6d350bd2391b88d750f2c233f97fa0b',
      'model.safetensors': '65b6c5f0293cbc44d109e58bef78b474d9c65dedbee814cf0b90ef5f0d9150ff',
    },
  },
  'smart-turn': {
    repo: 'mlx-community/smart-turn-v3',
    commit: '74af1538ebace37b0fcc667a6a8a3d902d73eee0',
    files: {
      'config.json': '44492cae08ddac368d225a153db31e570af46e0d62b7aff459ae2b19b01caed7',
      'model.safetensors': '12d072e170f17145340ffcc4318530249faca9704748d16130a325ddb7ac2cd6',
    },
  },
};

const outDir = new URL('../resources/bin/locret-voice/listen/', import.meta.url).pathname;
const stamp = join(outDir, 'VERSION');
const wanted = Object.values(MODELS)
  .map(({ repo, commit, files }) => `${repo} ${commit} ${Object.values(files).join(' ')}\n`)
  .join('');
const placed = Object.entries(MODELS).flatMap(([name, { files }]) =>
  Object.keys(files).map((file) => join(outDir, name, file)),
);
if (placed.every((file) => existsSync(file)) && existsSync(stamp) && readFileSync(stamp, 'utf8') === wanted) {
  process.exit(0);
}

rmSync(outDir, { recursive: true, force: true });
for (const [name, { repo, commit, files }] of Object.entries(MODELS)) {
  mkdirSync(join(outDir, name), { recursive: true });
  for (const [file, sha256] of Object.entries(files)) {
    const url = `https://huggingface.co/${repo}/resolve/${commit}/${file}`;
    const response = await fetch(url);
    if (!response.ok) {
      console.error(`fetch-listen-models: ${url} answered ${response.status}`);
      process.exit(1);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== sha256) {
      console.error(`fetch-listen-models: ${url} has SHA-256 ${actual}, expected ${sha256}`);
      process.exit(1);
    }
    writeFileSync(join(outDir, name, file), bytes);
  }
}
writeFileSync(stamp, wanted);
console.log(`fetch-listen-models: Silero VAD and Smart Turn in ${outDir}`);
