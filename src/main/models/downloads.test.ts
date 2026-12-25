import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Download, VOICE_MODEL } from '../../shared/types';
import { AppError } from '../errors';
import { type FakeHf, type FakeRepo, ggufBytes, LOCAL_ONLY, startFakeHf } from '../test/fake-hf';
import { tempDirs } from '../test/helpers';
import { DownloadManager, displayNameFor, VOICE_MODEL_FILES } from './downloads';
import type { HfCredentials } from './hf';
import { ModelRegistry } from './registry';

const tempDir = tempDirs();
const MODEL = ggufBytes(
  { 'general.architecture': 'qwen35', 'general.name': 'Tiny', 'qwen35.context_length': 4096 },
  1024 * 1024,
);
const PROJECTOR = ggufBytes({ 'general.architecture': 'clip' }, 200 * 1024);
const SHARD_1 = ggufBytes({ 'general.architecture': 'llama', 'general.name': 'Split' }, 300 * 1024);
const SHARD_2 = Buffer.alloc(300 * 1024, 3);
const EMBEDDER = ggufBytes({ 'general.architecture': 'bert', 'bert.pooling_type': { u32: 1 } }, 64 * 1024);
const OTHER_MODEL = ggufBytes({ 'general.architecture': 'llama', 'general.name': 'Other' }, 512 * 1024);
const ADAPTER = ggufBytes({ 'general.architecture': 'qwen35', 'general.type': 'adapter' }, 64 * 1024);

const VOICE_CONFIG = Buffer.from('{}');
const VOICE_FILES = [
  { path: 'model.safetensors', bytes: SHARD_2 },
  { path: 'config.json', bytes: VOICE_CONFIG },
].map(({ path, bytes }) => ({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }));

const REPOS: FakeRepo[] = [
  {
    repoId: 'u/r',
    files: [
      { path: 'Tiny-Q4_0.gguf', bytes: MODEL },
      { path: 'mmproj-Tiny-Q8_0.gguf', bytes: PROJECTOR },
      { path: 'split/S-Q8_0-00001-of-00002.gguf', bytes: SHARD_1 },
      { path: 'split/S-Q8_0-00002-of-00002.gguf', bytes: SHARD_2 },
      { path: 'Bad-Q4_0.gguf', bytes: MODEL, sha256: 'f'.repeat(64) },
      { path: 'Embed-Q8_0.gguf', bytes: EMBEDDER },
      { path: 'Tiny-LoRA-F16.gguf', bytes: ADAPTER },
      // Named like a model; only its header says it is an adapter.
      { path: 'Tiny-P3-F16.gguf', bytes: ADAPTER },
    ],
  },
  {
    repoId: 'u/folders',
    files: [
      { path: 'x/model.gguf', bytes: MODEL },
      { path: 'y/model.gguf', bytes: OTHER_MODEL },
      { path: 'z/model.gguf', bytes: ADAPTER },
    ],
  },
  { repoId: 'a__b/c', files: [{ path: 'model.gguf', bytes: MODEL }] },
  { repoId: 'a/b__c', files: [{ path: 'model.gguf', bytes: OTHER_MODEL }] },
  {
    repoId: VOICE_MODEL.repoId,
    files: [
      { path: 'model.safetensors', bytes: SHARD_2 },
      { path: 'config.json', bytes: VOICE_CONFIG },
    ],
  },
  { repoId: 'u/gated', gated: 'manual', granted: true, files: [{ path: 'Tiny-Q4_0.gguf', bytes: MODEL }] },
];

let hf: FakeHf | null = null;
const managers: DownloadManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
  await hf?.close();
  hf = null;
});

async function setup(
  options: {
    dir?: string;
    freeDisk?: number | (() => number);
    credentials?: HfCredentials;
    voiceFiles?: typeof VOICE_FILES;
  } = {},
) {
  hf ??= await startFakeHf(REPOS);
  const dir = options.dir ?? tempDir();
  const events: Download[] = [];
  const registry = new ModelRegistry(join(dir, 'models.json'), join(dir, 'models'));
  const manager = new DownloadManager({
    stateFile: join(dir, 'downloads.json'),
    partialRoot: join(dir, 'downloads'),
    registry,
    policy: LOCAL_ONLY,
    origin: hf.origin,
    credentials: options.credentials,
    voiceFiles: options.voiceFiles ?? VOICE_FILES,
    freeDiskBytes: () => (typeof options.freeDisk === 'function' ? options.freeDisk() : (options.freeDisk ?? 1e12)),
    onChanged: (download) => events.push(download),
    onProgress: () => {},
    progressIntervalMs: 20,
  });
  managers.push(manager);
  const settled = (id: string) =>
    new Promise<Download>((resolve) => {
      const check = setInterval(() => {
        const last = [...events].reverse().find((event) => event.id === id);
        if (last && ['completed', 'failed', 'cancelled', 'paused'].includes(last.status)) {
          clearInterval(check);
          resolve(last);
        }
      }, 5);
    });
  return { dir, hf, registry, manager, events, settled };
}

function partials(dir: string): string[] {
  const root = join(dir, 'downloads');
  return existsSync(root) ? readdirSync(root, { recursive: true, encoding: 'utf8' }) : [];
}

describe('display names', () => {
  it('come from the repository name, not the GGUF metadata', () => {
    expect(displayNameFor('bartowski/SmolLM2-135M-Instruct-GGUF')).toBe('SmolLM2 135M Instruct');
    expect(displayNameFor('ggml-org/Qwen3.5-0.8B-GGUF')).toBe('Qwen3.5 0.8B');
    expect(displayNameFor('someone/my_model_gguf')).toBe('my model');
    expect(displayNameFor('someone/GGUF')).toBe('GGUF');
  });
});

describe('DownloadManager', () => {
  it('downloads a model with its projector, verifies both and installs them', async () => {
    const { dir, registry, manager, settled, events } = await setup();
    const started = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-Q4_0.gguf',
      projectorPath: 'mmproj-Tiny-Q8_0.gguf',
    });
    expect(started).toMatchObject({ status: 'downloading', totalBytes: MODEL.length + PROJECTOR.length });
    expect(await settled(started.id)).toMatchObject({ status: 'completed', receivedBytes: started.totalBytes });
    expect(events.map((event) => event.status)).toEqual(['queued', 'downloading', 'verifying', 'completed']);

    const [installed] = registry.list();
    expect(installed).toMatchObject({ kind: 'chat', displayName: 'r', vision: true, maxContextLength: 4096 });
    const [record] = registry.records();
    if (!record) throw new Error('not installed');
    expect(record).toMatchObject({ filePath: 'Tiny-Q4_0.gguf', projector: 'mmproj-Tiny-Q8_0.gguf' });
    expect(record.dir).toMatch(/^u__r-/);
    expect(readFileSync(registry.pathOf(record, 'Tiny-Q4_0.gguf')).equals(MODEL)).toBe(true);
    expect(readFileSync(registry.pathOf(record, 'mmproj-Tiny-Q8_0.gguf')).equals(PROJECTOR)).toBe(true);
    expect(manager.list()).toEqual([]);
    expect(partials(dir)).toEqual([]);
  });

  it('downloads every shard of a split model and records an embedding model by its metadata', async () => {
    const { registry, manager, settled } = await setup();
    const split = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'split/S-Q8_0-00001-of-00002.gguf',
      projectorPath: null,
    });
    expect(split.totalBytes).toBe(SHARD_1.length + SHARD_2.length);
    expect(await settled(split.id)).toMatchObject({ status: 'completed' });
    const embed = await manager.start({
      kind: 'embedding',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Embed-Q8_0.gguf',
      projectorPath: null,
    });
    expect(await settled(embed.id)).toMatchObject({ status: 'completed' });
    expect(registry.records().map((record) => [record.files, record.kind])).toEqual([
      [['S-Q8_0-00001-of-00002.gguf', 'S-Q8_0-00002-of-00002.gguf'], 'chat'],
      [['Embed-Q8_0.gguf'], 'embedding'],
    ]);
  });

  it('pauses mid-file and resumes with a Range request from where it stopped', async () => {
    const { hf, manager, settled } = await setup();
    hf.chunkDelayMs = 5;
    const started = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-Q4_0.gguf',
      projectorPath: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const paused = await manager.pause(started.id);
    expect(paused.status).toBe('paused');
    expect(paused.receivedBytes).toBeGreaterThan(0);
    expect(paused.receivedBytes).toBeLessThan(MODEL.length);

    hf.chunkDelayMs = 0;
    manager.resume(started.id);
    expect(await settled(started.id)).toMatchObject({ status: 'completed' });
    const ranges = hf.requests.filter((request) => request.path.startsWith('/cdn/')).map((request) => request.range);
    expect(ranges[0]).toBeUndefined();
    expect(ranges.at(-1)).toMatch(/^bytes=\d+-$/);
    // Bytes are counted before they reach the disk, so a resume may fetch the unwritten tail again. It must never skip ahead.
    const resumedFrom = Number(ranges.at(-1)?.slice(6, -1));
    expect(resumedFrom).toBeGreaterThan(0);
    expect(resumedFrom).toBeLessThanOrEqual(paused.receivedBytes);
  });

  it('resumes after an app restart from the partial file left on disk', async () => {
    const first = await setup();
    first.hf.cutAfter = 256 * 1024;
    const started = await first.manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-Q4_0.gguf',
      projectorPath: null,
    });
    const failed = await first.settled(started.id);
    expect(failed.status).toBe('failed');
    expect(failed.receivedBytes).toBeGreaterThan(200 * 1024);
    expect(failed.receivedBytes).toBeLessThan(MODEL.length);
    expect(failed.error).toMatch(/Resume|stopped|reach/);

    const second = await setup({ dir: first.dir });
    const [restored] = second.manager.list();
    expect(restored).toMatchObject({ id: started.id, status: 'failed', receivedBytes: failed.receivedBytes });
    second.manager.resume(started.id);
    expect(await second.settled(started.id)).toMatchObject({ status: 'completed' });
    expect(second.hf.requests.filter((r) => r.path.startsWith('/cdn/')).at(-1)?.range).toBe(
      `bytes=${failed.receivedBytes}-`,
    );
    expect(second.registry.list()).toHaveLength(1);
  });

  it('shows a download interrupted by quitting as paused on the next launch', async () => {
    const first = await setup();
    first.hf.chunkDelayMs = 5;
    const started = await first.manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-Q4_0.gguf',
      projectorPath: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await first.manager.shutdown();
    const second = await setup({ dir: first.dir });
    expect(second.manager.list()).toEqual([expect.objectContaining({ id: started.id, status: 'paused' })]);
  });

  it('cancel stops the transfer and removes the partial files', async () => {
    const { dir, hf, manager, events } = await setup();
    hf.chunkDelayMs = 5;
    const started = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-Q4_0.gguf',
      projectorPath: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(partials(dir).length).toBeGreaterThan(0);
    await manager.cancel(started.id);
    expect(events.at(-1)).toMatchObject({ id: started.id, status: 'cancelled' });
    expect(manager.list()).toEqual([]);
    expect(partials(dir)).toEqual([]);
  });

  it('fails and deletes the file when its hash does not match the published one', async () => {
    const { dir, registry, manager, settled } = await setup();
    const started = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Bad-Q4_0.gguf',
      projectorPath: null,
    });
    expect(await settled(started.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('checksum') });
    expect(registry.list()).toEqual([]);
    expect(existsSync(join(dir, 'models'))).toBe(false);
    expect(partials(dir).filter((file) => file.endsWith('.part'))).toEqual([]);
  });

  it('refuses a download redirected to a host outside the allowlist', async () => {
    const { hf, manager, settled } = await setup();
    hf.cdnOrigin = hf.origin.replace('127.0.0.1', 'localhost');
    const started = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-Q4_0.gguf',
      projectorPath: null,
    });
    expect(await settled(started.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('refused') });
    expect(hf.requests.some((request) => request.path.startsWith('/cdn/'))).toBe(false);
  });

  it('checks free disk space before starting', async () => {
    const { manager, dir } = await setup({ freeDisk: MODEL.length });
    await expect(
      manager.start({ kind: 'chat', repoId: 'u/r', revision: 'main', filePath: 'Tiny-Q4_0.gguf', projectorPath: null }),
    ).rejects.toMatchObject({ message: expect.stringContaining('Not enough free disk space') });
    expect(manager.list()).toEqual([]);
    expect(existsSync(join(dir, 'downloads.json')) && statSync(join(dir, 'downloads.json')).size).toBeLessThan(10);
  });

  it('counts what other downloads have yet to write, and checks again on resume', async () => {
    const margin = 2 * 1024 ** 3;
    let free = margin + MODEL.length + PROJECTOR.length;
    const { dir, hf, manager } = await setup({ freeDisk: () => free });
    hf.chunkDelayMs = 5;
    const start = (filePath: string) =>
      manager.start({ kind: 'chat', repoId: 'u/r', revision: 'main', filePath, projectorPath: null });
    const first = await start('Tiny-Q4_0.gguf');
    await expect(start('split/S-Q8_0-00001-of-00002.gguf')).rejects.toThrow(/before it another .* free/);
    const small = await start('Embed-Q8_0.gguf');
    expect(small.status).toBe('queued');

    // A paused download takes nothing until it is resumed, and is then held to the room there is.
    await manager.pause(small.id);
    const { receivedBytes } = await manager.pause(first.id);
    expect(receivedBytes).toBeGreaterThan(0);
    // What counts is on disk, which a pause can leave a chunk behind what was received.
    const onDisk = statSync(join(dir, 'downloads', first.id, '0.part')).size;
    free = margin + MODEL.length - onDisk - 1;
    expect(() => manager.resume(first.id)).toThrow(/Not enough free disk space/);
    expect(manager.list().map((download) => download.status)).toEqual(['paused', 'paused']);
    free += 1;
    expect(manager.resume(first.id).status).toBe('downloading');
    expect(() => manager.resume(small.id)).toThrow(/before it another/);
  });

  it('stops a server that sends more than the file, which a missing Content-Length would hide', async () => {
    const { dir, hf, registry, manager, settled } = await setup();
    hf.endless = true;
    const request = { kind: 'chat', repoId: 'u/r', revision: 'main', projectorPath: null } as const;
    const started = await manager.start({ ...request, filePath: 'Tiny-Q4_0.gguf' });
    expect(await settled(started.id)).toMatchObject({
      status: 'failed',
      receivedBytes: 0,
      error: expect.stringContaining('unexpected size'),
    });
    expect(partials(dir).filter((file) => file.endsWith('.part'))).toEqual([]);
    expect(registry.list()).toEqual([]);

    hf.endless = false;
    manager.resume(started.id);
    expect(await settled(started.id)).toMatchObject({ status: 'completed' });
  });

  it('drops saved downloads that a request could not have made', async () => {
    const saved = {
      id: '0'.repeat(36),
      kind: 'chat',
      repoId: 'u/r',
      revision: 'a'.repeat(40),
      filePath: 'x/Tiny-Q4_0.gguf',
      projectorPath: null,
      files: [{ path: 'x/Tiny-Q4_0.gguf', size: 1, sha256: 'f'.repeat(64), projector: false }],
      status: 'paused',
      error: null,
      startedAt: 1,
    };
    const at = (path: string) => ({ filePath: path, files: [{ ...saved.files[0], path }] });
    const hostile = [
      { repoId: '../..' },
      { repoId: 'u/r/../../x' },
      { revision: '../../../other/repo/resolve/main' },
      { files: [] },
      { files: [{ ...saved.files[0], size: -1 }] },
      { files: [...saved.files, { ...saved.files[0], path: 'mmproj/..' }] },
      { projectorPath: '../mmproj.gguf' },
      at('../Tiny-Q4_0.gguf'),
      at('/etc/x.gguf'),
      at('x/..'),
    ];
    const dir = tempDir();
    writeFileSync(
      join(dir, 'downloads.json'),
      JSON.stringify([...hostile.map((bad) => ({ ...saved, ...bad })), saved]),
    );
    const { manager } = await setup({ dir });
    expect(manager.list()).toEqual([expect.objectContaining({ filePath: saved.filePath })]);
  });

  it('rejects files that are not in the repo and projectors given as models', async () => {
    const { manager } = await setup();
    const start = (filePath: string, projectorPath: string | null = null) =>
      manager.start({ kind: 'chat', repoId: 'u/r', revision: 'main', filePath, projectorPath });
    await expect(start('missing.gguf')).rejects.toMatchObject({ code: 'not-found' });
    await expect(start('../r/Tiny-Q4_0.gguf')).rejects.toMatchObject({ code: 'invalid-request' });
    await expect(start('mmproj-Tiny-Q8_0.gguf')).rejects.toMatchObject({ code: 'not-found' });
    await expect(start('Tiny-Q4_0.gguf', 'Embed-Q8_0.gguf')).rejects.toMatchObject({ code: 'invalid-request' });
    await expect(start('Tiny-LoRA-F16.gguf')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('refuses to install a file whose header says it is an adapter, and deletes it', async () => {
    const { dir, registry, manager, settled } = await setup();
    const started = await manager.start({
      kind: 'chat',
      repoId: 'u/r',
      revision: 'main',
      filePath: 'Tiny-P3-F16.gguf',
      projectorPath: null,
    });
    expect(await settled(started.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('LoRA adapter'),
    });
    expect(registry.list()).toEqual([]);
    expect(existsSync(join(dir, 'models'))).toBe(false);
    expect(partials(dir)).toEqual([]);
  });

  describe('installing files that share a name', () => {
    type Context = Awaited<ReturnType<typeof setup>>;
    async function install({ manager, settled }: Context, repoId: string, filePath: string) {
      const request = { kind: 'chat', repoId, revision: 'main', filePath, projectorPath: null } as const;
      return settled((await manager.start(request)).id);
    }
    const bytesOf = ({ registry }: Context, repoId: string, filePath: string) => {
      const record = registry.find(repoId, filePath);
      return record && readFileSync(registry.pathOf(record, record.files[0] ?? ''));
    };

    it('keeps two files of one repo apart, whatever becomes of a third', async () => {
      const context = await setup();
      const { registry } = context;
      expect(await install(context, 'u/folders', 'x/model.gguf')).toMatchObject({ status: 'completed' });
      expect(await install(context, 'u/folders', 'y/model.gguf')).toMatchObject({ status: 'completed' });
      expect(await install(context, 'u/folders', 'z/model.gguf')).toMatchObject({ status: 'failed' });
      expect(bytesOf(context, 'u/folders', 'x/model.gguf')?.equals(MODEL)).toBe(true);
      expect(bytesOf(context, 'u/folders', 'y/model.gguf')?.equals(OTHER_MODEL)).toBe(true);
      await expect(install(context, 'u/folders', 'x/model.gguf')).rejects.toThrow(/already installed/);

      registry.remove(registry.find('u/folders', 'x/model.gguf')?.id ?? '');
      expect(registry.find('u/folders', 'x/model.gguf')).toBeNull();
      expect(bytesOf(context, 'u/folders', 'y/model.gguf')?.equals(OTHER_MODEL)).toBe(true);
    });

    it('keeps repos apart whose names run together', async () => {
      const context = await setup();
      await install(context, 'a__b/c', 'model.gguf');
      await install(context, 'a/b__c', 'model.gguf');
      expect(bytesOf(context, 'a__b/c', 'model.gguf')?.equals(MODEL)).toBe(true);
      expect(bytesOf(context, 'a/b__c', 'model.gguf')?.equals(OTHER_MODEL)).toBe(true);
    });

    it('finds what was installed before folders were its own, and leaves it where it is', async () => {
      const dir = tempDir();
      const folder = join(dir, 'models', 'u__folders');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'model.gguf'), MODEL);
      const old = {
        id: 'old',
        kind: 'chat',
        repoId: 'u/folders',
        revision: 'b'.repeat(40),
        dir: 'u__folders',
        files: ['model.gguf'],
        projector: null,
        sizeBytes: MODEL.length,
        quantization: null,
        displayName: 'folders',
        architecture: 'qwen35',
        maxContextLength: 4096,
        reasoning: false,
        installedAt: 1,
      };
      writeFileSync(join(dir, 'models.json'), JSON.stringify([old]));
      const context = await setup({ dir });
      expect(context.registry.records()).toEqual([old]);
      await expect(install(context, 'u/folders', 'x/model.gguf')).rejects.toThrow(/already installed/);
      // The entry says only "model.gguf", but it is not this one.
      expect(await install(context, 'u/folders', 'y/model.gguf')).toMatchObject({ status: 'completed' });
      expect(readFileSync(join(folder, 'model.gguf')).equals(MODEL)).toBe(true);

      context.registry.remove('old');
      expect(existsSync(folder)).toBe(false);
      expect(bytesOf(context, 'u/folders', 'y/model.gguf')?.equals(OTHER_MODEL)).toBe(true);
    });
  });

  it('installs the voice model from its pinned files, without asking what is in the repo', async () => {
    const { dir, hf, registry, manager, settled } = await setup();
    const before = hf.requests.length;
    const download = await manager.startVoice();
    expect(await settled(download.id)).toMatchObject({ kind: 'voice', status: 'completed' });
    const asked = hf.requests.slice(before).map((request) => request.path);
    expect(asked.some((path) => path.startsWith('/api/'))).toBe(false);
    expect(
      asked.filter((path) => path.includes('/resolve/')).every((path) => path.includes(VOICE_MODEL.revision)),
    ).toBe(true);
    const [record] = registry.records();
    expect(record).toMatchObject({
      kind: 'voice',
      files: ['model.safetensors', 'config.json'],
      displayName: VOICE_MODEL.displayName,
      sizeBytes: SHARD_2.length + VOICE_CONFIG.length,
    });
    await expect(manager.startVoice()).rejects.toThrow(/already installed/);
    // Still there when the app starts again.
    expect(new ModelRegistry(join(dir, 'models.json'), join(dir, 'models')).list()).toHaveLength(1);
  });

  it('refuses a voice model file that is not the pinned one', async () => {
    const [weights, config] = VOICE_FILES;
    const { registry, manager, settled } = await setup({
      voiceFiles: [weights, { ...config, sha256: 'f'.repeat(64) }] as typeof VOICE_FILES,
    });
    const download = await manager.startVoice();
    expect(await settled(download.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('checksum') });
    expect(registry.list()).toEqual([]);
  });

  it('pins files that add up to the size people are told', () => {
    expect(VOICE_MODEL_FILES.reduce((sum, file) => sum + file.size, 0)).toBe(VOICE_MODEL.sizeBytes);
    expect(VOICE_MODEL_FILES[0].path).toBe(VOICE_MODEL.filePath);
  });

  it('rejects a repo id that is not exactly owner/name before any request is made', async () => {
    const { manager, hf } = await setup();
    const before = hf.requests.length;
    for (const repoId of ['u/r/../../x', '../r', 'u', 'u/r/extra', 'u/..']) {
      await expect(
        manager.start({ kind: 'chat', repoId, revision: 'main', filePath: 'Tiny-Q4_0.gguf', projectorPath: null }),
      ).rejects.toMatchObject({ code: 'invalid-request' });
    }
    expect(hf.requests.length).toBe(before);
  });
});

describe('gated downloads', () => {
  let cdn: FakeHf | null = null;
  afterEach(async () => {
    await cdn?.close();
    cdn = null;
  });

  function account() {
    const state = { locked: false };
    const credentials: HfCredentials = {
      bearer: async () => {
        if (state.locked) throw new AppError('locked', 'Locret is locked. Unlock it, then try again.');
        return 'hf_oauth_secret';
      },
      rejected: async () => 'valid',
    };
    return { state, credentials };
  }

  async function gatedSetup(dir?: string) {
    const { state, credentials } = account();
    const context = await setup({ dir, credentials });
    context.hf.oauth.tokens.set('hf_oauth_secret', 'owner');
    cdn ??= await startFakeHf(REPOS);
    context.hf.cdnOrigin = cdn.origin;
    return { ...context, state, cdn };
  }

  const request = {
    kind: 'chat',
    repoId: 'u/gated',
    revision: 'main',
    filePath: 'Tiny-Q4_0.gguf',
    projectorPath: null,
  } as const;

  it('need a signed-in account', async () => {
    const { manager } = await setup();
    await expect(manager.start(request)).rejects.toMatchObject({ message: expect.stringContaining('Sign in') });
  });

  it('send the token to huggingface.co only, and again on a resume after a restart', async () => {
    const first = await gatedSetup();
    first.cdn.cutAfter = 256 * 1024;
    const started = await first.manager.start(request);
    expect(await first.settled(started.id)).toMatchObject({ status: 'failed' });
    const saved = readFileSync(join(first.dir, 'downloads.json'), 'utf8');
    expect(JSON.parse(saved)[0]).toMatchObject({ repoId: 'u/gated', gated: true });
    expect(saved).not.toContain('hf_oauth_secret');
    await first.manager.shutdown();

    const second = await gatedSetup(first.dir);
    second.manager.resume(started.id);
    expect(await second.settled(started.id)).toMatchObject({ status: 'completed' });
    const resolves = second.hf.requests.filter((r) => r.path.includes('/resolve/'));
    expect(resolves.map((r) => r.authorization)).toEqual(['Bearer hf_oauth_secret', 'Bearer hf_oauth_secret']);
    expect(second.cdn.requests.map((r) => [r.range, r.authorization])).toEqual([
      [undefined, undefined],
      [expect.stringMatching(/^bytes=\d+-$/), undefined],
    ]);
  });

  it('wait for unlock to go on, keeping what was downloaded', async () => {
    const { manager, settled, state, cdn, registry } = await gatedSetup();
    cdn.chunkDelayMs = 5;
    const started = await manager.start(request);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const paused = await manager.pause(started.id);
    expect(paused.receivedBytes).toBeGreaterThan(0);

    state.locked = true;
    manager.resume(started.id);
    const failed = await settled(started.id);
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('Unlock') });
    expect(failed.receivedBytes).toBe(paused.receivedBytes);

    state.locked = false;
    cdn.chunkDelayMs = 0;
    manager.resume(started.id);
    expect(await settled(started.id)).toMatchObject({ status: 'completed' });
    expect(cdn.requests.at(-1)?.range).toBe(`bytes=${paused.receivedBytes}-`);
    expect(registry.list()).toHaveLength(1);
  });
});
