import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { AppError } from '../errors';
import { ensurePrivateDir } from '../private-files';

export interface ServerOptions {
  /** native/locret-server, which runs llama-server inside itself, sandboxed, and ends when this process does. */
  binary: string;
  /** Private (0700) directory for the socket and pid file. */
  runDir: string;
  name: 'chat' | 'embedding';
  /** The one folder of the user's the server may read, with every symlink resolved. */
  modelDir: string;
  /** Model and tuning flags; transport, key and privacy flags are added here. */
  args: string[];
  readyTimeoutMs?: number;
}

// macOS limits sun_path to 104 bytes including the terminator.
const MAX_SOCKET_PATH = 103;
const LOAD_LOG_LIMIT = 64 * 1024;

/**
 * Flags that keep conversation text off disk and the server's surface minimal. The child also gets a
 * scrubbed environment: llama-server reads LLAMA_ARG_* (log file, slot save path, ...) and
 * LLAMA_SERVER_SLOTS_DEBUG from it, any of which would undo these.
 */
const PRIVACY_FLAGS = [
  '--no-webui',
  '--offline',
  '--no-slots',
  '--log-colors',
  'off',
  // The RAM prompt cache would keep earlier conversations' state around; one slot's own cache is enough.
  '--cache-ram',
  '0',
];

export class ServerExitedError extends AppError {
  constructor(message: string) {
    super('unavailable', message);
  }
}

/** One llama-server process reachable over a private UNIX socket, authenticated with a per-process key. */
export class LlamaServer {
  readonly #listeners = new Set<(reason: string) => void>();
  #exited: string | null = null;

  private constructor(
    private readonly child: ChildProcess,
    private readonly socketPath: string,
    private readonly key: string,
    private readonly files: string[],
  ) {
    child.once('exit', (code, signal) => this.#exit(describeExit(code, signal)));
    child.once('error', (error: NodeJS.ErrnoException) =>
      this.#exit(`could not start: ${error.code ?? error.message}`),
    );
  }

  static async start(options: ServerOptions): Promise<LlamaServer> {
    if (!existsSync(options.binary)) {
      throw new AppError('unavailable', 'The bundled llama-server is missing. Reinstall Locret.');
    }
    ensurePrivateDir(options.runDir);
    const socket = `${options.name}.sock`;
    const socketDir = socketDirectory(options.runDir, socket);
    const socketPath = join(socketDir, socket);
    const pidFile = join(options.runDir, `${options.name}.pid`);
    rmSync(socketPath, { force: true });
    const key = randomBytes(32).toString('base64url');

    // The key reaches the server through an inherited pipe read as /dev/fd/3: never in argv (any user can
    // read argv with ps), never in a file.
    const child = spawn(
      options.binary,
      [options.modelDir, socket, ...options.args, ...PRIVACY_FLAGS, '--api-key-file', '/dev/fd/3'],
      {
        cwd: socketDir,
        env: {},
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      },
    );
    const keyPipe = child.stdio[3] as Writable | null;
    // A server that dies before reading the key makes this write fail with EPIPE; the exit is reported instead.
    keyPipe?.on('error', () => {});
    keyPipe?.end(`${key}\n`);
    if (child.pid) writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });

    // Output is kept only until the model is ready, and only to explain a failed load. No request has
    // been sent by then, so it cannot contain conversation text; afterwards it is drained and dropped.
    let loadLog = '';
    let ready = false;
    const collect = (chunk: Buffer) => {
      if (!ready && loadLog.length < LOAD_LOG_LIMIT) loadLog += chunk.toString('utf8');
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    const server = new LlamaServer(child, socketPath, key, [
      pidFile,
      socketDir === options.runDir ? socketPath : socketDir,
    ]);
    try {
      await server.#waitReady(options.readyTimeoutMs ?? 5 * 60_000);
    } catch (error) {
      server.kill();
      const log = loadLog;
      loadLog = '';
      if (error instanceof ServerExitedError) throw new ServerExitedError(explainLoadFailure(log, error.message));
      throw error;
    } finally {
      ready = true;
      loadLog = '';
    }
    return server;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return this.#exited === null;
  }

  onExit(listener: (reason: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** SIGKILL: immediate, and the kernel reclaims every page the server held. */
  kill(): void {
    if (this.#exited === null) this.child.kill('SIGKILL');
    this.#cleanup();
  }

  async json(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.request(method, path, body, signal);
    const text = await readText(response);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AppError('unavailable', `The model server sent an unreadable reply (${response.statusCode})`);
    }
    if ((response.statusCode ?? 500) >= 400) throw serverError(parsed, response.statusCode ?? 500);
    return parsed;
  }

  request(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<IncomingMessage> {
    if (this.#exited !== null)
      return Promise.reject(new ServerExitedError(`The model server stopped (${this.#exited})`));
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        socketPath: this.socketPath,
        method,
        path,
        signal,
        headers: {
          authorization: `Bearer ${this.key}`,
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        },
      });
      req.on('response', resolve);
      req.on('error', (error) => {
        if (signal?.aborted) reject(new AppError('cancelled', 'Cancelled'));
        else if (this.#exited !== null) reject(new ServerExitedError(`The model server stopped (${this.#exited})`));
        else reject(error);
      });
      req.end(payload);
    });
  }

  async #waitReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.#exited !== null) throw new ServerExitedError(this.#exited);
      try {
        const response = await this.request('GET', '/health');
        response.resume();
        if (response.statusCode === 200) return;
      } catch (error) {
        if (error instanceof ServerExitedError) throw new ServerExitedError(this.#exited ?? 'exited');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new AppError('unavailable', 'The model took too long to load');
  }

  #exit(reason: string): void {
    if (this.#exited !== null) return;
    this.#exited = reason;
    this.#cleanup();
    for (const listener of this.#listeners) listener(reason);
  }

  #cleanup(): void {
    for (const file of this.files) rmSync(file, { force: true, recursive: true });
  }
}

/**
 * Where the socket goes: `runDir`, or when that path is too long for one, a new folder in the user's temp
 * directory. Its random name and 0700 mode come with its creation, so no other user can have made it first.
 */
export function socketDirectory(runDir: string, socket: string): string {
  const fits = (dir: string) => Buffer.byteLength(join(dir, socket)) <= MAX_SOCKET_PATH;
  if (fits(runDir)) return runDir;
  for (const parent of shortParents()) {
    const template = join(parent, shortPrefix(runDir));
    if (fits(`${template}XXXXXX`)) return mkdtempSync(template);
  }
  throw new AppError('unavailable', 'Locret found no private folder for the model server’s socket.');
}

/** Folders in which no other user can rename or replace what this one makes. */
function shortParents(): string[] {
  return [tmpdir(), '/private/tmp'].flatMap((path) => {
    try {
      const { mode, uid } = statSync(path);
      const ours = uid === 0 || uid === process.getuid?.();
      return ours && ((mode & 0o022) === 0 || (mode & 0o1000) !== 0) ? [realpathSync(path)] : [];
    } catch {
      return [];
    }
  });
}

/** Names the data directory it stands in for, so what a crash left behind is found again. */
function shortPrefix(runDir: string): string {
  return `locret-${createHash('sha256').update(runDir).digest('hex').slice(0, 8)}-`;
}

/**
 * The servers end with the app however it ends; this is for one that somehow did not, or that an older version
 * left, and for the sockets of a crash. Pid files are checked against the process name so a reused pid is never
 * killed.
 */
export function cleanupStaleServers(runDir: string): void {
  ensurePrivateDir(runDir);
  for (const entry of readdirSync(runDir)) {
    const path = join(runDir, entry);
    if (entry.endsWith('.pid')) {
      const pid = Number.parseInt(readFileSync(path, 'utf8'), 10);
      if (Number.isInteger(pid) && pid > 1 && isModelServer(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone between the check and the kill.
        }
      }
      rmSync(path, { force: true });
    } else if (entry.endsWith('.sock')) {
      rmSync(path, { force: true });
    }
  }
  for (const parent of shortParents()) {
    for (const entry of readdirSync(parent)) {
      if (!entry.startsWith(shortPrefix(runDir))) continue;
      const path = join(parent, entry);
      try {
        if (lstatSync(path).uid === process.getuid?.()) rmSync(path, { recursive: true, force: true });
      } catch {
        // Gone since it was listed.
      }
    }
  }
}

function isModelServer(pid: number): boolean {
  try {
    const name = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).trim();
    return name.endsWith('locret-server') || name.endsWith('llama-server');
  } catch {
    return false;
  }
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ? `signal ${signal}` : `exit code ${code}`;
}

/** Turns llama-server's load output into something a person can act on. */
export function explainLoadFailure(log: string, exit: string): string {
  const arch = log.match(/unknown model architecture: '([^']+)'/);
  if (arch) return `This model's architecture (${arch[1]}) is not supported by the bundled llama.cpp.`;
  if (
    /out of memory|failed to allocate|insufficient memory|kIOGPUCommandBufferCallbackErrorOutOfMemory|unable to allocate/i.test(
      log,
    )
  ) {
    return 'Not enough memory to load this model with this context length. Try a shorter context or a smaller download of the model.';
  }
  if (/mmproj|clip_model_load|failed to load multimodal/i.test(log) && /fail|error/i.test(log)) {
    return 'The vision projector could not be loaded with this model. Try removing and reinstalling the model.';
  }
  if (
    /invalid magic|not a gguf|failed to read|gguf_init|error loading model|failed to load model|tensor .* data is not within/i.test(
      log,
    )
  ) {
    return 'This file could not be loaded as a GGUF model. It may be damaged; delete it and download it again.';
  }
  return `The model server stopped while loading (${exit}).`;
}

export function serverError(body: unknown, status: number): AppError {
  const message = (body as { error?: { message?: unknown } })?.error?.message;
  const text = typeof message === 'string' ? message : `error ${status}`;
  if (/exceed|context|too large|too long/i.test(text)) {
    return new AppError('invalid-request', `The conversation is longer than the model's context: ${text}`);
  }
  if (status === 400) return new AppError('invalid-request', `The model server rejected the request: ${text}`);
  return new AppError('unavailable', `The model server failed: ${text}`);
}

export async function readText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
