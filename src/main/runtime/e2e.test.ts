// Opt-in, real network and real model: LOCRET_E2E=1 bun run test src/main/runtime/e2e.test.ts
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_EMBEDDING_MODEL, type Download } from '../../shared/types';
import { storedAudioSeconds } from '../chat/attachments';
import { convertAudio } from '../chat/audio-helper';
import { freeDiskBytes } from '../model-handlers';
import { DownloadManager } from '../models/downloads';
import { resolveListing } from '../models/hf';
import { HUGGING_FACE_ONLY } from '../models/net';
import { hearsAudio, ModelRegistry } from '../models/registry';
import { ensurePrivateDir } from '../private-files';
import { LlamaRuntime } from './llama-runtime';
import { cleanupStaleServers } from './server-process';
import type { ChatEvent, ChatMessage } from './types';

const DATA_DIR = process.env.LOCRET_E2E_DIR ?? join(homedir(), 'Library', 'Application Support', 'Locret-dev-insecure');
// LOCRET_E2E_BINARY can point at the copy inside a packaged Locret.app to test it with the app's signature.
const BINARY =
  process.env.LOCRET_E2E_BINARY ??
  join(__dirname, '..', '..', '..', 'resources', 'bin', 'llama-server', 'llama-server');
const AUDIO_HELPER = join(__dirname, '..', '..', '..', 'resources', 'bin', 'locret-audio', 'locret-audio');
const CHAT_REPO = 'https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF';
const CHAT_FILE = 'Qwen3.5-0.8B-Q4_0.gguf';
const PROJECTOR = 'mmproj-Qwen3.5-0.8B-Q8_0.gguf';

const log = (...parts: unknown[]) => console.log('[e2e]', ...parts);

// A failed assertion must not leave a server running for the next test to mistake for its own.
const runtimes: LlamaRuntime[] = [];
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.shutdown();
});

function llamaServerPids(): number[] {
  const out = execFileSync('/bin/ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter((line) => line.trim().endsWith('/llama-server') || line.trim().endsWith(' llama-server'))
    .map((line) => Number.parseInt(line.trim(), 10));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function collect(stream: AsyncGenerator<ChatEvent>, onDelta?: (count: number) => void) {
  let content = '';
  let reasoning = '';
  let deltas = 0;
  for await (const event of stream) {
    if (event.type === 'done') return { content, reasoning, deltas, stats: event.stats };
    deltas++;
    if (event.type === 'content') content += event.text;
    else reasoning += event.text;
    onDelta?.(deltas);
  }
  throw new Error('stream ended without done');
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    na += (a[i] ?? 0) ** 2;
    nb += (b[i] ?? 0) ** 2;
  }
  return dot / Math.sqrt(na * nb);
}

/** A solid-colour PNG, built by hand so the test needs no image library. */
function solidPng(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe.skipIf(process.env.LOCRET_E2E !== '1')('end to end with Hugging Face and llama-server', () => {
  it('resolves, downloads, loads, streams, aborts, embeds, wipes on lock and unloads', {
    timeout: 30 * 60_000,
  }, async () => {
    ensurePrivateDir(DATA_DIR);
    const runDir = join(DATA_DIR, 'run');
    cleanupStaleServers(runDir);
    log('data dir', DATA_DIR, 'binary', BINARY);
    log('llama-server processes before', llamaServerPids());

    const resolved = await resolveListing(CHAT_REPO, HUGGING_FACE_ONLY, totalmem());
    if (resolved.status !== 'found') throw new Error(`${CHAT_REPO} is gated`);
    const { listing } = resolved;
    log('resolved', listing.repoId, '@', listing.revision, 'recommended', listing.recommendedPath);
    for (const file of [...listing.files, ...listing.projectors]) {
      log('  ', file.path, `${(file.sizeBytes / 1e6).toFixed(0)} MB`, file.quantization, file.fit);
    }

    const registry = new ModelRegistry(join(DATA_DIR, 'models.json'), join(DATA_DIR, 'models'));
    const finished = new Map<string, (download: Download) => void>();
    let lastProgress = 0;
    const downloads = new DownloadManager({
      stateFile: join(DATA_DIR, 'downloads.json'),
      partialRoot: join(DATA_DIR, 'downloads'),
      registry,
      policy: HUGGING_FACE_ONLY,
      freeDiskBytes: () => freeDiskBytes(DATA_DIR),
      onChanged: (download) => {
        log('download', download.filePath, download.status, download.error ?? '');
        if (['completed', 'failed', 'cancelled'].includes(download.status)) finished.get(download.id)?.(download);
      },
      onProgress: (progress) => {
        if (Date.now() - lastProgress < 2000) return;
        lastProgress = Date.now();
        const speed = progress.bytesPerSecond ? `${(progress.bytesPerSecond / 1e6).toFixed(1)} MB/s` : '-';
        log(`  ${((progress.receivedBytes / progress.totalBytes) * 100).toFixed(1)}%`, speed);
      },
    });
    const install = async (request: Parameters<DownloadManager['start']>[0]) => {
      const existing = registry.find(request.repoId, request.filePath);
      if (existing) {
        log('already installed', request.filePath);
        return existing;
      }
      const started = await downloads.start(request);
      const done = await new Promise<Download>((resolve) => finished.set(started.id, resolve));
      expect(done.status).toBe('completed');
      const record = registry.find(request.repoId, request.filePath);
      if (!record) throw new Error('not installed');
      return record;
    };

    const chatModel = await install({
      kind: 'chat',
      repoId: listing.repoId,
      revision: listing.revision,
      filePath: CHAT_FILE,
      projectorPath: PROJECTOR,
    });
    const embedModel = await install({ kind: 'embedding', ...DEFAULT_EMBEDDING_MODEL, projectorPath: null });
    log('installed', registry.list());
    expect(embedModel.kind).toBe('embedding');

    const runtime = new LlamaRuntime({ binary: BINARY, runDir, registry });
    runtimes.push(runtime);
    const states: string[] = [];
    runtime.onState((state) => states.push(state.status));
    let t = performance.now();
    const loaded = await runtime.load(chatModel.id);
    log('load', loaded, `${Math.round(performance.now() - t)} ms`, 'states', states);
    expect(loaded.status).toBe('loaded');
    log('capabilities', runtime.capabilities());
    const firstPid = llamaServerPids()[0];
    log('chat server pid', firstPid, 'socket', join(runDir, 'chat.sock'));

    const question: ChatMessage[] = [
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Name three primary colours, comma separated.' },
    ];
    log('countTokens', await runtime.countTokens(question));
    // A 0.8B model sometimes thinks in circles, so reasoning is checked on its own with a cap, and the
    // answer is checked with thinking off.
    const thinking = await collect(runtime.chat({ messages: question, temperature: 0.6, maxTokens: 300 }));
    log('reasoning on: reasoning chars', thinking.reasoning.length, 'content chars', thinking.content.length);
    log('reasoning on: stats', thinking.stats);
    expect(thinking.reasoning.length).toBeGreaterThan(0);
    const reply = await collect(runtime.chat({ messages: question, reasoning: false, maxTokens: 300 }));
    log('reply content', JSON.stringify(reply.content), 'deltas', reply.deltas);
    log('reply stats', reply.stats);
    expect(reply.stats.stopReason).toBe('end');
    expect(reply.content.length).toBeGreaterThan(0);
    expect(reply.reasoning).toBe('');

    const abort = new AbortController();
    const aborted = await collect(
      runtime.chat({
        messages: [{ role: 'user', content: 'Write a long story about a lighthouse keeper.' }],
        maxTokens: 2000,
        reasoning: false,
        signal: abort.signal,
      }),
      (count) => {
        if (count === 20) abort.abort();
      },
    );
    log('aborted after deltas', aborted.deltas, 'stats', aborted.stats);
    expect(aborted.stats.stopReason).toBe('stopped');
    expect(aborted.deltas).toBeLessThan(40);

    const red = solidPng(64, 64, [220, 20, 20]);
    const seen = await collect(
      runtime.chat({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', bytes: red, mimeType: 'image/png' },
              { type: 'text', text: 'What colour fills this image? One word.' },
            ],
          },
        ],
        reasoning: false,
        maxTokens: 20,
      }),
    );
    log('vision answer', JSON.stringify(seen.content), 'prompt tokens', seen.stats.promptTokens);

    const weather: ChatMessage[] = [{ role: 'user', content: 'What is the weather in Paris right now? Use the tool.' }];
    const offered = [
      {
        name: 'get_weather',
        description: 'Current weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ];
    const tools = await collect(runtime.chat({ messages: weather, tools: offered, reasoning: false, maxTokens: 200 }));
    log('tool call result', tools.stats.stopReason, tools.stats.toolCalls, JSON.stringify(tools.content));
    // The reply loop sets room aside by this count; it must be the size of the request the server then gets.
    // The few tokens between them are the closed think block a request with thinking off ends on.
    const counted = (await runtime.countTokens(weather, offered)).tokens;
    log('counted with tools', counted, 'without', (await runtime.countTokens(weather)).tokens);
    expect(Math.abs(counted - tools.stats.promptTokens)).toBeLessThanOrEqual(4);

    t = performance.now();
    const [paraphrase, unrelated] = await runtime.embed(
      [
        'A simple recipe for making a loaf of bread in your own kitchen.',
        'The stock market fell sharply on Tuesday after interest rate news.',
      ],
      'document',
    );
    const [query] = await runtime.embed(['How do I bake bread at home?'], 'query');
    if (!query || !paraphrase || !unrelated) throw new Error('missing vectors');
    log(
      'embeddings dims',
      query.length,
      'cos(query, paraphrase)',
      cosine(query, paraphrase).toFixed(4),
      'cos(query, unrelated)',
      cosine(query, unrelated).toFixed(4),
      `${Math.round(performance.now() - t)} ms incl. start`,
    );
    expect(query.length).toBe(768);
    expect(cosine(query, paraphrase)).toBeGreaterThan(cosine(query, unrelated));
    expect(runtime.embeddingStatus()).toBe('ready');

    // The lock hook: show the slot reuses the cached prompt before, and has nothing cached after.
    const secret: ChatMessage[] = [{ role: 'user', content: 'My locker code is 4471. Reply with just OK.' }];
    await collect(runtime.chat({ messages: secret, reasoning: false, maxTokens: 5 }));
    const warm = await collect(runtime.chat({ messages: secret, reasoning: false, maxTokens: 5 }));
    log('before lock: repeat prompt cached tokens', warm.stats.cachedPromptTokens, 'of', warm.stats.promptTokens);
    expect(warm.stats.cachedPromptTokens).toBeGreaterThan(0);

    const pidsBefore = llamaServerPids();
    t = performance.now();
    runtime.wipeConversationState();
    const killedAt = performance.now() - t;
    await new Promise((resolve) => setTimeout(resolve, 50));
    log(
      'lock hook returned in',
      `${killedAt.toFixed(1)} ms`,
      'old pids',
      pidsBefore,
      'alive after',
      pidsBefore.filter(alive),
    );
    expect(pidsBefore.filter(alive)).toEqual([]);
    expect(runtime.embeddingStatus()).toBe('stopped');
    while (runtime.state().status === 'loading') await new Promise((resolve) => setTimeout(resolve, 50));
    log(
      'reloaded after lock',
      runtime.state(),
      `${Math.round(performance.now() - t)} ms`,
      'new pids',
      llamaServerPids(),
    );
    expect(runtime.state().status).toBe('loaded');
    const cold = await collect(runtime.chat({ messages: secret, reasoning: false, maxTokens: 5 }));
    log('after lock: same prompt cached tokens', cold.stats.cachedPromptTokens, 'of', cold.stats.promptTokens);
    expect(cold.stats.cachedPromptTokens).toBe(0);

    const unloaded = await runtime.unload();
    await new Promise((resolve) => setTimeout(resolve, 200));
    log('unload', unloaded, 'llama-server processes left', llamaServerPids());
    expect(unloaded.status).toBe('unloaded');
    expect(llamaServerPids()).toEqual([]);
    expect(firstPid === undefined || !alive(firstPid)).toBe(true);
  });

  it('reports a damaged file plainly, and recovers after the server crashes', { timeout: 5 * 60_000 }, async () => {
    const installed = new ModelRegistry(join(DATA_DIR, 'models.json'), join(DATA_DIR, 'models'));
    const good = installed.records().find((record) => record.kind === 'chat');
    if (!good) throw new Error('run the first test first');

    const scratch = mkdtempSync(join(tmpdir(), 'locret-e2e-'));
    try {
      const root = join(scratch, 'models');
      mkdirSync(join(root, 'bad'), { recursive: true });
      const header = Buffer.alloc(24);
      header.write('GGUF', 0, 'ascii');
      header.writeUInt32LE(3, 4);
      writeFileSync(join(root, 'bad', 'broken.gguf'), Buffer.concat([header, Buffer.alloc(4096, 0xab)]));
      const registry = new ModelRegistry(join(scratch, 'models.json'), root);
      registry.add({ ...good, id: 'broken', dir: 'bad', files: ['broken.gguf'], projector: null });
      mkdirSync(join(root, good.dir));
      for (const file of [...good.files, good.projector ?? []].flat()) {
        linkSync(installed.pathOf(good, file), join(root, good.dir, file));
      }
      registry.add(good);
      const runtime = new LlamaRuntime({ binary: BINARY, runDir: join(scratch, 'run'), registry });
      runtimes.push(runtime);

      const broken = await runtime.load('broken');
      log('damaged file', broken);
      expect(broken.status).toBe('error');
      expect(broken.error).toMatch(/GGUF|stopped while loading/);

      const others = llamaServerPids();
      expect((await runtime.load(good.id)).status).toBe('loaded');
      const pid = llamaServerPids().find((candidate) => !others.includes(candidate));
      if (!pid) throw new Error('no server started');
      process.kill(pid, 'SIGSEGV');
      while (runtime.state().status === 'loaded') await new Promise((resolve) => setTimeout(resolve, 20));
      log('after the server crashed', runtime.state());
      expect(runtime.state()).toMatchObject({
        status: 'error',
        error: expect.stringContaining('stopped unexpectedly'),
      });
      await expect(collect(runtime.chat({ messages: [{ role: 'user', content: 'hi' }] }))).rejects.toMatchObject({
        message: 'No model is loaded',
      });

      const again = await runtime.load(good.id);
      log('next load', again);
      expect(again.status).toBe('loaded');
      runtime.shutdown();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(llamaServerPids()).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  // Nothing is downloaded for this one: it runs once a model that takes audio has been installed through
  // the app (ggml-org/Realtime1-Mini-Thinker-GGUF with its projector, say), and passes vacuously until then.
  it('answers a spoken question with a model that hears audio', { timeout: 15 * 60_000 }, async () => {
    const registry = new ModelRegistry(join(DATA_DIR, 'models.json'), join(DATA_DIR, 'models'));
    const listener = registry.records().find((record) => record.kind === 'chat' && hearsAudio(record));
    if (!listener) {
      log('no installed model takes audio; nothing checked');
      return;
    }
    const scratch = mkdtempSync(join(tmpdir(), 'locret-e2e-'));
    try {
      // macOS speaks the question into a file, in a format the app has to convert as it would a voice memo.
      const spoken = join(scratch, 'question.aiff');
      execFileSync('/usr/bin/say', ['-o', spoken, 'What is the capital of France? Answer in one word.']);
      const converted = await convertAudio(AUDIO_HELPER, readFileSync(spoken));
      if (!converted.ok) throw new Error(`the recording was not converted: ${converted.error}`);
      const seconds = storedAudioSeconds(converted.bytes);
      log('question', `${seconds?.toFixed(1)} s`, `${converted.bytes.length} bytes`);
      expect(seconds).toBeGreaterThan(1);

      const runtime = new LlamaRuntime({ binary: BINARY, runDir: join(scratch, 'run'), registry });
      runtimes.push(runtime);
      let t = performance.now();
      const loaded = await runtime.load(listener.id);
      log('load', listener.displayName, loaded, `${Math.round(performance.now() - t)} ms`);
      expect(loaded.status).toBe('loaded');
      expect(runtime.capabilities()).toMatchObject({ audio: true });

      const question: ChatMessage[] = [{ role: 'user', content: [{ type: 'audio', bytes: converted.bytes }] }];
      const counted = await runtime.countTokens(question);
      log('countTokens', counted, `(${(counted.tokens / (seconds ?? 1)).toFixed(1)} per second of audio)`);
      expect(counted.exact).toBe(true);
      t = performance.now();
      const reply = await collect(runtime.chat({ messages: question, maxTokens: 600 }));
      log('reply', JSON.stringify(reply.content), `${Math.round(performance.now() - t)} ms`, reply.stats);
      expect(reply.content).toMatch(/paris/i);
      // What the model was given is at most what was counted for it beforehand.
      expect(reply.stats.promptTokens).toBeLessThanOrEqual(counted.tokens);
      runtime.shutdown();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
