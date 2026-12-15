import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { AppError } from '../errors';

export interface VoiceClip {
  samples: Uint8Array;
  transcript: string;
}

export interface VoiceSetup {
  /** The voice model's directory. */
  model: string;
  clips: VoiceClip[];
  /** Index of the clip whose manner is imitated. */
  chosen: number;
}

/** What `Speaker` needs of the helper; tests give it one that makes no sound. */
export interface VoiceProcess {
  /** Samples for one length of text. Rejects if it is stopped or the helper is killed. */
  speak(text: string): Promise<Uint8Array>;
  /** Gives up on what is being said; its `speak` rejects. */
  stop(): void;
  kill(): void;
  readonly dead: boolean;
}

/** Reading the weights takes a second or two; the first ever start also compiles the GPU shaders. */
const OPEN_TIMEOUT_MS = 120_000;
const SPEAK_TIMEOUT_MS = 90_000;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const FAILED = 'The voice stopped unexpectedly. Try again.';

interface Reply {
  header: Record<string, unknown>;
  body: Uint8Array;
}

interface Waiting {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * native/locret-voice, kept running between lines because its model is slow to load and holds 3 GB. As with
 * the converters, everything goes through stdin and stdout, with no arguments, an empty environment and no
 * files. Its replies come in the order they were asked for. Killing it is what wipes it.
 */
export class VoiceHelper implements VoiceProcess {
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  readonly #waiting: Waiting[] = [];
  readonly #opened: Promise<Reply>;
  #chunks: Buffer[] = [];
  #buffered = 0;
  #header: Record<string, unknown> | null = null;
  #lines = 0;
  #stops = 0;
  #dead = false;

  constructor(binary: string, setup: VoiceSetup) {
    this.#child = spawn(binary, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#child.stdout.on('data', (chunk: Buffer) => this.#receive(chunk));
    this.#child.stdin.on('error', () => {});
    this.#child.on('error', () => this.kill());
    this.#child.on('close', () => this.kill());
    const clips = setup.clips.map(({ samples, transcript }) => ({ bytes: samples.byteLength, text: transcript }));
    this.#opened = this.#ask({ op: 'open', model: setup.model, chosen: setup.chosen, clips }, OPEN_TIMEOUT_MS);
    this.#opened.catch(() => {});
    for (const { samples } of setup.clips) this.#child.stdin.write(samples);
  }

  get dead(): boolean {
    return this.#dead;
  }

  async speak(text: string): Promise<Uint8Array> {
    const stops = this.#stops;
    const opened = await this.#opened;
    if (stops !== this.#stops) throw new AppError('cancelled', 'Stopped');
    if (opened.header.ok !== true) {
      this.kill();
      throw new AppError(
        'unavailable',
        'The voice model could not be loaded. Delete it in Settings and download it again.',
      );
    }
    const { header, body } = await this.#ask({ op: 'speak', id: ++this.#lines, text }, SPEAK_TIMEOUT_MS);
    if (typeof header.error === 'string') throw new AppError('unavailable', 'Part of this couldn’t be read aloud.');
    return body;
  }

  stop(): void {
    this.#stops++;
    if (!this.#dead) this.#child.stdin.write(`${JSON.stringify({ op: 'stop' })}\n`);
  }

  kill(): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#child.kill('SIGKILL');
    this.#chunks = [];
    this.#buffered = 0;
    for (const { reject, timer } of this.#waiting.splice(0)) {
      clearTimeout(timer);
      reject(new AppError('unavailable', FAILED));
    }
  }

  #ask(request: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
    if (this.#dead) return Promise.reject(new AppError('unavailable', FAILED));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.kill(), timeoutMs);
      this.#waiting.push({ resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  }

  #receive(chunk: Buffer): void {
    if (this.#dead) return;
    this.#chunks.push(chunk);
    this.#buffered += chunk.length;
    for (;;) {
      if (!this.#header) {
        if (!chunk.includes(0x0a) && this.#buffered <= MAX_HEADER_BYTES) return;
        const buffer = this.#gather();
        const newline = buffer.indexOf(0x0a);
        if (newline === -1) {
          if (buffer.length > MAX_HEADER_BYTES) this.kill();
          return;
        }
        try {
          this.#header = JSON.parse(buffer.toString('utf8', 0, newline)) as Record<string, unknown>;
        } catch {
          this.kill();
          return;
        }
        this.#keep(buffer.subarray(newline + 1));
      }
      const size = this.#header.bytes ?? 0;
      if (typeof size !== 'number' || !Number.isInteger(size) || size < 0 || size > MAX_BODY_BYTES) {
        this.kill();
        return;
      }
      if (this.#buffered < size) return;
      const buffer = this.#gather();
      const reply = { header: this.#header, body: new Uint8Array(buffer.subarray(0, size)) };
      this.#header = null;
      this.#keep(buffer.subarray(size));
      const waiting = this.#waiting.shift();
      if (!waiting) {
        this.kill();
        return;
      }
      clearTimeout(waiting.timer);
      waiting.resolve(reply);
      if (this.#buffered === 0) return;
      chunk = this.#gather();
    }
  }

  #gather(): Buffer {
    const buffer = this.#chunks.length === 1 && this.#chunks[0] ? this.#chunks[0] : Buffer.concat(this.#chunks);
    this.#chunks = [buffer];
    return buffer;
  }

  #keep(rest: Buffer): void {
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#buffered = rest.length;
  }
}
