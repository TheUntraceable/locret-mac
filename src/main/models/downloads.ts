import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  type Download,
  type DownloadProgress,
  type DownloadStatus,
  type Id,
  type ModelKind,
  VOICE_MODEL,
} from '../../shared/types';
import { AppError } from '../errors';
import { ensurePrivateDir, writePrivateFile } from '../private-files';
import { readGgufSummary, templateSupportsReasoning } from './gguf';
import {
  fetchRepoTree,
  HF_ORIGIN,
  type HfCredentials,
  isAdapter,
  isDraftHead,
  isProjector,
  isRepoId,
  isRepoPath,
  openGated,
  parseQuantization,
  resolveUrl,
  shardPaths,
} from './hf';
import { type NetworkPolicy, networkError, openUrl } from './net';
import { type ModelRecord, type ModelRegistry, readProjectorInputs } from './registry';

export interface DownloadRequest {
  kind: ModelKind;
  repoId: string;
  revision: string;
  filePath: string;
  projectorPath: string | null;
}

interface DownloadFile {
  /** Path inside the repo. */
  path: string;
  size: number;
  sha256: string;
  projector: boolean;
}

interface DownloadRecord {
  id: Id;
  kind: ModelKind;
  repoId: string;
  /** The commit hash, so a resumed download cannot mix bytes from two pushes. */
  revision: string;
  filePath: string;
  projectorPath: string | null;
  /** Kept so a resume, even after a restart, sends the account's token; absent in records from before. */
  gated?: boolean;
  files: DownloadFile[];
  status: DownloadStatus;
  error: string | null;
  startedAt: number;
}

export interface DownloadManagerOptions {
  /** downloads.json */
  stateFile: string;
  /** Partial files live here, one directory per download, on the same volume as the models for a cheap rename. */
  partialRoot: string;
  registry: ModelRegistry;
  policy: NetworkPolicy;
  origin?: string;
  credentials?: HfCredentials;
  freeDiskBytes: () => number;
  /** Stands in for `VOICE_MODEL_FILES` in tests. */
  voiceFiles?: readonly { path: string; size: number; sha256: string }[];
  onChanged: (download: Download) => void;
  onProgress: (progress: DownloadProgress) => void;
  progressIntervalMs?: number;
}

// Left free after the download so the Mac does not run out of room for swap and the vault.
const DISK_MARGIN = 2 * 1024 ** 3;
const HASH_MISMATCH =
  'The downloaded file did not match the checksum Hugging Face publishes, so it was deleted. Try downloading it again.';

const UNEXPECTED_SIZE = 'Hugging Face sent a file of an unexpected size';

/** What native/locret-voice reads of `VOICE_MODEL`, at its pinned commit; the weights are first, as in any install. */
export const VOICE_MODEL_FILES = [
  {
    path: 'model.safetensors',
    size: 2_959_055_287,
    sha256: '16a7086c992a6eab7d855df90c9c2edbb0f4f3a702b3cd697f6011e198d0c8b4',
  },
  {
    path: 'campplus.safetensors',
    size: 27_699_096,
    sha256: 'a479586bd8f8f96cdb414eaa2fa07c6cd54d6d1636562e2d75a0211cb3b0a6fd',
  },
  {
    path: 'tokenizer.json',
    size: 11_431_389,
    sha256: '87d54ca3b44ea2f822ba39a0a45cb1b61644bd6606d9d3536dea75367bffb06d',
  },
  {
    path: 'tokenizer_config.json',
    size: 16_260,
    sha256: '12d6162c815edef24f8606e65b60d43fe0d92b0a4e150a0db8fa01c523aaf36a',
  },
  { path: 'config.json', size: 5882, sha256: '6205fe41f5f7591e2f0d666b20464a79a983097f67e91341bfad159edca1d33e' },
] as const;

/** The part of an entry that depends on what is in the files. */
type ModelFacts = Omit<
  ModelRecord,
  'id' | 'repoId' | 'revision' | 'filePath' | 'dir' | 'files' | 'sizeBytes' | 'installedAt'
>;

const VOICE: ModelFacts = {
  kind: 'voice',
  projector: null,
  quantization: null,
  displayName: VOICE_MODEL.displayName,
  architecture: null,
  maxContextLength: null,
  reasoning: false,
};

/**
 * One download runs at a time; others wait as queued. A download is the model (all shards) plus its
 * projector, fetched in order. Downloads are not secret and carry on while the vault is locked;
 * the renderer resyncs from list() after unlock because events are dropped while locked.
 */
export class DownloadManager {
  #records: DownloadRecord[];
  #active: { id: Id; abort: AbortController; done: Promise<void> } | null = null;
  readonly #received = new Map<Id, number>();
  readonly #speed = new Map<Id, number | null>();

  constructor(private readonly options: DownloadManagerOptions) {
    ensurePrivateDir(options.partialRoot);
    // After a restart nothing is running: interrupted downloads wait for the user to resume them,
    // so launching the app never starts network traffic on its own.
    this.#records = load(options.stateFile).map((record) =>
      ['downloading', 'queued', 'verifying'].includes(record.status) ? { ...record, status: 'paused' } : record,
    );
    for (const record of this.#records) this.#received.set(record.id, this.#partialBytes(record));
    this.#save();
  }

  list(): Download[] {
    return this.#records.map((record) => this.#view(record));
  }

  /** For search: is a download of this repo/file in progress (anything not failed counts). */
  isDownloading(repoId: string, filePath: string): boolean {
    return this.#records.some(
      (record) => record.repoId === repoId && record.filePath === filePath && record.status !== 'failed',
    );
  }

  async start(request: DownloadRequest): Promise<Download> {
    // The repo id becomes a directory name under the models root, so it must be exactly owner/name.
    if (!isRepoId(request.repoId)) throw new AppError('invalid-request', 'That is not a Hugging Face repository');
    if (![request.filePath, request.projectorPath ?? 'none'].every(isRepoPath)) {
      throw new AppError('invalid-request', 'That is not a file in a Hugging Face repository');
    }
    const existing = this.#records.find(
      (record) => record.repoId === request.repoId && record.filePath === request.filePath,
    );
    if (existing) {
      if (existing.status === 'paused' || existing.status === 'failed') return this.resume(existing.id);
      return this.#view(existing);
    }
    const installed = this.options.registry.find(request.repoId, request.filePath);
    if (installed?.filePath) throw new AppError('invalid-request', 'This model is already installed');

    const tree = await fetchRepoTree(
      request.repoId,
      request.revision,
      this.options.policy,
      this.options.origin,
      this.options.credentials,
    );
    const byPath = new Map(tree.files.map((file) => [file.path, file]));
    const describe = (path: string, projector: boolean): DownloadFile => {
      const file = byPath.get(path);
      if (!file) throw new AppError('not-found', `${path} is not in ${request.repoId}`);
      if (!file.sha256) throw new AppError('unavailable', `Hugging Face publishes no checksum for ${path}`);
      return { path, size: file.size, sha256: file.sha256, projector };
    };
    const first = byPath.get(request.filePath);
    if (
      !first ||
      !/\.gguf$/i.test(request.filePath) ||
      isProjector(request.filePath) ||
      isAdapter(request.filePath) ||
      isDraftHead(request.filePath)
    ) {
      throw new AppError('not-found', `${request.filePath} is not a GGUF model in ${request.repoId}`);
    }
    if (installed) {
      // An old entry knows only the file's name, which a repo can have in two folders; the size then tells.
      const name = installed.files[0] ?? '';
      const namesakes = tree.files.filter((file) => basename(file.path) === name);
      const { size } = statSync(this.options.registry.pathOf(installed, name));
      if (namesakes.length < 2 || size === first.size) {
        throw new AppError('invalid-request', 'This model is already installed');
      }
    }
    const shardCount = Number(request.filePath.match(/-\d{5}-of-(\d{5})\.gguf$/i)?.[1] ?? 1);
    const files = shardPaths(request.filePath, shardCount).map((path) => describe(path, false));
    if (request.projectorPath) {
      if (request.kind !== 'chat' || !isProjector(request.projectorPath)) {
        throw new AppError('invalid-request', 'A projector can only be added to a chat model');
      }
      files.push(describe(request.projectorPath, true));
    }

    return this.#enqueue(request, tree.commit, tree.gated, files);
  }

  /** The voice model, whose files and hashes are pinned here, so Hugging Face is not asked what is in the repo. */
  async startVoice(): Promise<Download> {
    const { repoId, revision, filePath } = VOICE_MODEL;
    const existing = this.#records.find((record) => record.kind === 'voice');
    if (existing) {
      if (existing.status === 'paused' || existing.status === 'failed') return this.resume(existing.id);
      return this.#view(existing);
    }
    if (this.options.registry.find(repoId, filePath)) {
      throw new AppError('invalid-request', 'This model is already installed');
    }
    const files = (this.options.voiceFiles ?? VOICE_MODEL_FILES).map((file) => ({ ...file, projector: false }));
    return this.#enqueue({ kind: 'voice', repoId, filePath, projectorPath: null }, revision, false, files);
  }

  #enqueue(
    request: Omit<DownloadRequest, 'revision'>,
    commit: string,
    gated: boolean,
    files: DownloadFile[],
  ): Download {
    this.#checkDiskSpace(files.reduce((sum, file) => sum + file.size, 0));

    const record: DownloadRecord = {
      id: randomUUID(),
      kind: request.kind,
      repoId: request.repoId,
      revision: commit,
      filePath: request.filePath,
      projectorPath: request.projectorPath,
      gated,
      files,
      status: 'queued',
      error: null,
      startedAt: Date.now(),
    };
    this.#records.push(record);
    this.#received.set(record.id, 0);
    this.#changed(record);
    this.#pump();
    return this.#view(record);
  }

  /** Counts what the downloads already running or waiting have yet to write: none of it shows in the free space. */
  #checkDiskSpace(needed: number): void {
    const others = this.#records
      .filter((record) => ['queued', 'downloading'].includes(record.status))
      .reduce((sum, record) => sum + this.#total(record) - this.#partialBytes(record), 0);
    const free = this.options.freeDiskBytes();
    if (needed + others + DISK_MARGIN <= free) return;
    const waiting = others > 0 ? `, the downloads before it another ${formatGB(others)},` : '';
    throw new AppError(
      'unavailable',
      `Not enough free disk space: this download needs ${formatGB(needed)}${waiting} plus ${formatGB(DISK_MARGIN)} to spare, and ${formatGB(free)} is free.`,
    );
  }

  async pause(id: Id): Promise<Download> {
    const record = this.#get(id);
    if (record.status === 'queued' || record.status === 'downloading') {
      this.#set(record, 'paused');
      if (this.#active?.id === id) await this.#stopActive();
    }
    return this.#view(record);
  }

  resume(id: Id): Download {
    const record = this.#get(id);
    if (record.status === 'paused' || record.status === 'failed') {
      this.#checkDiskSpace(this.#total(record) - this.#partialBytes(record));
      record.error = null;
      this.#set(record, 'queued');
      this.#pump();
    }
    return this.#view(record);
  }

  async cancel(id: Id): Promise<void> {
    const record = this.#get(id);
    this.#records = this.#records.filter((other) => other.id !== id);
    if (this.#active?.id === id) await this.#stopActive();
    rmSync(this.#partialDir(id), { recursive: true, force: true });
    record.status = 'cancelled';
    this.#save();
    this.options.onChanged(this.#view(record));
    this.#received.delete(id);
    this.#pump();
  }

  /** Stops the running transfer without changing its saved status, so it shows as paused next launch. */
  async shutdown(): Promise<void> {
    await this.#stopActive();
  }

  #get(id: Id): DownloadRecord {
    const record = this.#records.find((candidate) => candidate.id === id);
    if (!record) throw new AppError('not-found', 'That download no longer exists');
    return record;
  }

  async #stopActive(): Promise<void> {
    const active = this.#active;
    if (!active) return;
    active.abort.abort();
    await active.done;
  }

  #pump(): void {
    if (this.#active) return;
    const next = this.#records.find((record) => record.status === 'queued');
    if (!next) return;
    const abort = new AbortController();
    const done = this.#run(next, abort.signal).finally(() => {
      if (this.#active?.id === next.id) this.#active = null;
      this.#pump();
    });
    this.#active = { id: next.id, abort, done };
  }

  async #run(record: DownloadRecord, signal: AbortSignal): Promise<void> {
    this.#set(record, 'downloading');
    const dir = this.#partialDir(record.id);
    ensurePrivateDir(dir);
    const meter = new Meter();
    const progress = setInterval(() => {
      this.#speed.set(record.id, meter.rate());
      this.options.onProgress(this.#progress(record));
    }, this.options.progressIntervalMs ?? 500);
    try {
      for (const [index, file] of record.files.entries()) {
        await this.#fetchFile(record, file, join(dir, `${index}.part`), meter, signal);
      }
      clearInterval(progress);
      this.#speed.set(record.id, null);
      this.#set(record, 'verifying');
      for (const [index, file] of record.files.entries()) {
        const part = join(dir, `${index}.part`);
        if ((await sha256File(part, signal)) !== file.sha256) {
          rmSync(part, { force: true });
          this.#received.set(record.id, this.#partialBytes(record));
          throw new AppError('corrupt', HASH_MISMATCH);
        }
      }
      this.#install(record, dir);
    } catch (error) {
      if (signal.aborted) return;
      record.error =
        error instanceof AppError
          ? error.message
          : `The download stopped: ${(error as Error).message ?? 'unknown error'}`;
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') record.error = 'The disk is full; the download stopped.';
      this.#set(record, 'failed');
    } finally {
      clearInterval(progress);
      this.#speed.set(record.id, null);
    }
  }

  async #fetchFile(record: DownloadRecord, file: DownloadFile, part: string, meter: Meter, signal: AbortSignal) {
    let have = existsSync(part) ? statSync(part).size : 0;
    if (have > file.size) {
      rmSync(part);
      have = 0;
    }
    if (have === file.size) return;

    const origin = this.options.origin ?? HF_ORIGIN;
    const url = resolveUrl(origin, record.repoId, record.revision, file.path);
    const headers: Record<string, string> = have > 0 ? { range: `bytes=${have}-` } : {};
    const options = { policy: this.options.policy, signal, headers };
    let response: Awaited<ReturnType<typeof openUrl>>;
    try {
      // A transfer already streaming when the vault locks carries on (the storage host needs no token);
      // a gated file that starts afterwards fails until unlock, its partial file kept for the retry.
      response = record.gated
        ? await openGated(url, record.repoId, this.options.credentials, origin, options)
        : await openUrl(url, options);
    } catch (error) {
      throw networkError(error as NodeJS.ErrnoException, signal);
    }
    const status = response.statusCode ?? 0;
    if (status === 401 || status === 403) {
      response.resume();
      throw new AppError(
        'unavailable',
        'Hugging Face refused the download; the model may have become gated or private.',
      );
    }
    if (status === 206) {
      const start = Number(response.headers['content-range']?.match(/^bytes (\d+)-/)?.[1] ?? Number.NaN);
      if (start !== have) {
        response.resume();
        throw new AppError('unavailable', 'Hugging Face resumed the download at the wrong place. Try again.');
      }
    } else if (status === 200) {
      // The server ignored the range: start this file over rather than append a second copy.
      have = 0;
    } else if (status === 416 && have > 0) {
      response.resume();
      rmSync(part, { force: true });
      throw new AppError('unavailable', 'The partial download could not be resumed and was discarded. Try again.');
    } else {
      response.resume();
      throw new AppError('unavailable', `Hugging Face answered with an error (${status}). Try again later.`);
    }
    const expected = file.size - have;
    const length = Number(response.headers['content-length'] ?? expected);
    if (length !== expected) {
      response.destroy();
      throw new AppError('unavailable', UNEXPECTED_SIZE);
    }

    const before = this.#partialBytes(record) - (existsSync(part) ? statSync(part).size : 0);
    let written = have;
    const received = this.#received;
    // Without a Content-Length only counting shows a server that sends more than the file, or never stops.
    const counted = async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        written += chunk.length;
        if (written > file.size) throw new AppError('unavailable', UNEXPECTED_SIZE);
        meter.add(chunk.length);
        received.set(record.id, before + written);
        yield chunk;
      }
    };
    const output = createWriteStream(part, { flags: have > 0 ? 'a' : 'w', mode: 0o600 });
    try {
      await pipeline(response, counted, output, { signal });
    } catch (error) {
      if (written > file.size) {
        // Whatever it was sending, it was not this file.
        rmSync(part, { force: true });
        received.set(record.id, before);
      }
      throw networkError(error as NodeJS.ErrnoException, signal);
    }
    if (statSync(part).size !== file.size) {
      throw new AppError(
        'unavailable',
        'The connection closed before the file finished downloading. Resume to continue.',
      );
    }
  }

  /**
   * Every install gets a folder of its own, named after the repo for whoever looks in Finder and after the download
   * so that nothing else can be there. Nothing is moved before the files are known to be a model.
   */
  #install(record: DownloadRecord, dir: string): void {
    const registry = this.options.registry;
    const names = record.files.map((file) => basename(file.path));
    // Every voice file matched a hash pinned in this build, so there is nothing to find out about them.
    const found = record.kind === 'voice' ? VOICE : this.#inspect(record, dir);

    const modelDir = `${record.repoId.replace('/', '__')}-${record.id}`;
    const target = join(registry.modelsRoot, modelDir);
    ensurePrivateDir(registry.modelsRoot);
    // Only a crash between the move and the entry below can have left one.
    rmSync(target, { recursive: true, force: true });
    for (const [index, name] of names.entries()) renameSync(join(dir, `${index}.part`), join(dir, name));
    renameSync(dir, target);

    registry.add({
      id: randomUUID(),
      repoId: record.repoId,
      revision: record.revision,
      filePath: record.filePath,
      dir: modelDir,
      files: names.filter((_, index) => !record.files[index]?.projector),
      sizeBytes: this.#total(record),
      installedAt: Date.now(),
      ...found,
    });
    this.#completed(record);
  }

  /** What the headers say of a downloaded model; throws, with the files deleted, when it is not one that can run. */
  #inspect(record: DownloadRecord, dir: string): ModelFacts {
    let summary: ReturnType<typeof readGgufSummary>;
    try {
      summary = readGgufSummary(join(dir, '0.part'));
    } catch {
      this.#discard(record, dir);
      throw new AppError('corrupt', 'The downloaded file is not a readable GGUF model');
    }
    if (summary.isAdapter) {
      this.#discard(record, dir);
      throw new AppError(
        'invalid-request',
        'The downloaded file is a LoRA adapter, not a model, so it can’t run on its own. It was deleted.',
      );
    }
    const kind: ModelKind = summary.isEmbedding ? 'embedding' : record.kind;
    const projector = kind === 'chat' ? record.files.findIndex((file) => file.projector) : -1;
    return {
      kind,
      projector: projector < 0 ? null : basename(record.files[projector]?.path ?? ''),
      ...(projector < 0 ? {} : { projectorInputs: readProjectorInputs(join(dir, `${projector}.part`)) }),
      quantization: parseQuantization(record.filePath),
      displayName: displayNameFor(record.repoId),
      architecture: summary.architecture,
      maxContextLength: summary.contextLength,
      reasoning: templateSupportsReasoning(summary.chatTemplate),
    };
  }

  #discard(record: DownloadRecord, dir: string): void {
    rmSync(dir, { recursive: true, force: true });
    this.#received.set(record.id, 0);
  }

  #completed(record: DownloadRecord): void {
    this.#records = this.#records.filter((other) => other.id !== record.id);
    record.status = 'completed';
    this.#save();
    this.options.onChanged(this.#view(record));
    this.#received.delete(record.id);
  }

  #partialDir(id: Id): string {
    return join(this.options.partialRoot, id);
  }

  #partialBytes(record: DownloadRecord): number {
    return record.files.reduce((sum, _file, index) => {
      const part = join(this.#partialDir(record.id), `${index}.part`);
      return sum + (existsSync(part) ? statSync(part).size : 0);
    }, 0);
  }

  #set(record: DownloadRecord, status: DownloadStatus): void {
    record.status = status;
    this.#changed(record);
  }

  #changed(record: DownloadRecord): void {
    this.#save();
    this.options.onChanged(this.#view(record));
  }

  #progress(record: DownloadRecord): DownloadProgress {
    const view = this.#view(record);
    return {
      id: view.id,
      status: view.status,
      receivedBytes: view.receivedBytes,
      totalBytes: view.totalBytes,
      bytesPerSecond: view.bytesPerSecond,
    };
  }

  #view(record: DownloadRecord): Download {
    return {
      id: record.id,
      kind: record.kind,
      repoId: record.repoId,
      filePath: record.filePath,
      projectorPath: record.projectorPath,
      status: record.status,
      receivedBytes: record.status === 'completed' ? this.#total(record) : (this.#received.get(record.id) ?? 0),
      totalBytes: this.#total(record),
      bytesPerSecond: record.status === 'downloading' ? (this.#speed.get(record.id) ?? null) : null,
      error: record.error,
      startedAt: record.startedAt,
    };
  }

  #total(record: DownloadRecord): number {
    return record.files.reduce((sum, file) => sum + file.size, 0);
  }

  #save(): void {
    writePrivateFile(this.options.stateFile, `${JSON.stringify(this.#records, null, 2)}\n`);
  }
}

/** Bytes per second over roughly the last five seconds, so the figure is steady but still responsive. */
class Meter {
  readonly #samples: [number, number][] = [];

  add(bytes: number): void {
    const now = Date.now();
    this.#samples.push([now, bytes]);
    while (this.#samples.length > 0 && now - (this.#samples[0]?.[0] ?? now) > 5000) this.#samples.shift();
  }

  rate(): number | null {
    const first = this.#samples[0];
    if (!first) return null;
    const span = Math.max(Date.now() - first[0], 1000) / 1000;
    return Math.round(this.#samples.reduce((sum, [, bytes]) => sum + bytes, 0) / span);
  }
}

async function sha256File(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024, signal })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function formatGB(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

function load(file: string): DownloadRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  // Checked as strictly as a new request is: these become URLs, and folders under the models root.
  const isPath = (path: unknown): path is string => typeof path === 'string' && isRepoPath(path);
  return parsed.filter(
    (entry): entry is DownloadRecord =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.id === 'string' &&
      /^[0-9a-f-]{36}$/.test(entry.id) &&
      (entry.kind === 'chat' || entry.kind === 'embedding' || entry.kind === 'voice') &&
      typeof entry.repoId === 'string' &&
      isRepoId(entry.repoId) &&
      typeof entry.revision === 'string' &&
      /^[0-9a-f]{40}$/.test(entry.revision) &&
      isPath(entry.filePath) &&
      (entry.projectorPath === null || isPath(entry.projectorPath)) &&
      Array.isArray(entry.files) &&
      entry.files[0]?.path === entry.filePath &&
      entry.files.every(
        (file: DownloadFile) =>
          isPath(file?.path) &&
          Number.isSafeInteger(file.size) &&
          file.size >= 0 &&
          typeof file.sha256 === 'string' &&
          /^[0-9a-f]{64}$/.test(file.sha256),
      ),
  );
}

/**
 * The repository's own name, which is what the person pasted and recognises: a GGUF's name field is often a
 * training tag ("Smollm2 135M 8k Lc100K Mix1 Ep2" for SmolLM2-135M-Instruct).
 */
export function displayNameFor(repoId: string): string {
  const name = (repoId.split('/').at(-1) ?? repoId)
    .replace(/[-_]GGUF$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return name || repoId;
}
