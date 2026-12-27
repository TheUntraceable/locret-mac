import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { AppError } from './errors';

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

export interface HelperReply {
  header: Record<string, unknown>;
  body: Uint8Array;
}

interface Waiting {
  resolve: (reply: HelperReply) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A native helper kept running between requests (locret-voice, locret-listen). As with the converters, all of it goes
 * through stdin and stdout, with no arguments, an empty environment and no files. A request or reply is one JSON
 * line, then any bytes it speaks of, and replies come in the order they were asked for. A helper that is late or
 * says anything else is killed, and whatever was asked of it rejects with `failure`.
 */
export class HelperChannel {
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  readonly #failure: string;
  readonly #waiting: Waiting[] = [];
  #chunks: Buffer[] = [];
  #buffered = 0;
  #header: Record<string, unknown> | null = null;
  #dead = false;

  constructor(binary: string, failure: string) {
    this.#failure = failure;
    this.#child = spawn(binary, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#child.stdout.on('data', (chunk: Buffer) => this.#receive(chunk));
    this.#child.stdin.on('error', () => {});
    this.#child.on('error', () => this.kill());
    this.#child.on('close', () => this.kill());
  }

  get dead(): boolean {
    return this.#dead;
  }

  ask(request: Record<string, unknown>, timeoutMs: number, bodies: Uint8Array[] = []): Promise<HelperReply> {
    if (this.#dead) return Promise.reject(new AppError('unavailable', this.#failure));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.kill(), timeoutMs);
      this.#waiting.push({ resolve, reject, timer });
      this.tell(request);
      for (const body of bodies) this.#child.stdin.write(body);
    });
  }

  /** Sends a request that has no reply of its own. */
  tell(request: Record<string, unknown>): void {
    if (!this.#dead) this.#child.stdin.write(`${JSON.stringify(request)}\n`);
  }

  kill(): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#child.kill('SIGKILL');
    this.#chunks = [];
    this.#buffered = 0;
    for (const { reject, timer } of this.#waiting.splice(0)) {
      clearTimeout(timer);
      reject(new AppError('unavailable', this.#failure));
    }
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
