import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { AppError } from '../errors';

// Read-only data shipped with pdf.js (CJK character maps, standard font metrics), read from disk by path;
// nothing is fetched.
const PDFJS_ROOT = dirname(createRequire(__filename).resolve('pdfjs-dist/package.json'));

export const PDF_TIMEOUT_MS = 20_000;
/** Resident memory. The largest PDFs Locret takes stay well under it. */
export const PDF_MEMORY_BYTES = 1024 ** 3;
const WATCH_INTERVAL_MS = 200;

export interface PdfLimits {
  pages: number;
  chars: number;
}

export interface PdfRequest {
  bytes: Uint8Array;
  pdfjsRoot: string;
  limits: PdfLimits;
}

export type PdfReply =
  | { ok: true; text: string; pageCount: number }
  | { ok: false; reason: 'password' | 'damaged' | 'chars' }
  | { ok: false; reason: 'pages'; pageCount: number };

/** The process running pdf-worker.ts: Electron's in the app (`pdf-process.ts`), Node's in tests. */
export interface PdfProcess {
  send(request: PdfRequest): void;
  onReply(listener: (reply: PdfReply) => void): void;
  /** However it ended, including before it began. */
  onExit(listener: () => void): void;
  /** Resident memory, or 0 while it is not known. */
  memoryBytes(): number;
  /** Ends it at once, whatever it is doing. */
  kill(): void;
}

/**
 * A PDF is decoded in a process of its own because its size says nothing about the work in it: 2 KB of
 * nested forms can ask for a billion glyphs. A worker thread would not do. Its resource limits cover only
 * V8's heap, not the buffers streams are inflated into, and running out can take the whole app with it.
 */
export class PdfReader {
  #queue: Promise<unknown> = Promise.resolve();
  #generation = 0;
  #stop: (() => void) | null = null;

  constructor(
    private readonly launch: () => PdfProcess,
    private readonly caps = { timeoutMs: PDF_TIMEOUT_MS, memoryBytes: PDF_MEMORY_BYTES },
  ) {}

  /** One at a time, so several hostile files cannot add up. `quoted` names the file in errors. */
  read(bytes: Uint8Array, quoted: string, limits: PdfLimits): Promise<{ text: string; pageCount: number }> {
    const generation = this.#generation;
    const result = this.#queue.then(() => {
      if (generation !== this.#generation) throw stopped();
      return this.#run(bytes, quoted, limits);
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  /** Kills the process, which holds decrypted text. A read in progress, and any waiting, reject. */
  reset(): void {
    this.#generation++;
    this.#stop?.();
  }

  async #run(bytes: Uint8Array, quoted: string, limits: PdfLimits): Promise<{ text: string; pageCount: number }> {
    const reply = await new Promise<PdfReply>((resolve, reject) => {
      const process = this.launch();
      let finished = false;
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(watch);
        this.#stop = null;
        process.kill();
        settle();
      };
      const fail = (error: AppError) => finish(() => reject(error));
      const timer = setTimeout(
        () => fail(new AppError('invalid-request', `${quoted} took too long to read; it may be damaged`)),
        this.caps.timeoutMs,
      );
      const watch = setInterval(() => {
        if (process.memoryBytes() > this.caps.memoryBytes) {
          fail(new AppError('invalid-request', `${quoted} needs too much memory to read; it may be damaged`));
        }
      }, WATCH_INTERVAL_MS);
      this.#stop = () => fail(stopped());
      process.onReply((answer) => finish(() => resolve(answer)));
      // It never ends by itself, but V8 can end it over its heap limit before the watch sees it grow.
      process.onExit(() =>
        fail(new AppError('invalid-request', `${quoted} could not be read; it may be damaged or need too much memory`)),
      );
      process.send({ bytes, pdfjsRoot: PDFJS_ROOT, limits });
    });
    if (!reply.ok) throw refusal(reply, quoted, limits);
    if (!reply.text.trim()) {
      throw new AppError(
        'invalid-request',
        `${quoted} has no readable text. It may be a scan; Locret reads the text in a PDF, not pictures of pages.`,
      );
    }
    return { text: reply.text, pageCount: reply.pageCount };
  }
}

const stopped = () => new AppError('locked', 'The vault was locked before the PDF was read');

function refusal(reply: Extract<PdfReply, { ok: false }>, quoted: string, limits: PdfLimits): AppError {
  switch (reply.reason) {
    case 'password':
      return new AppError(
        'invalid-request',
        `${quoted} is password-protected; remove the password and attach it again`,
      );
    case 'damaged':
      return new AppError('invalid-request', `${quoted} could not be read as a PDF; it may be damaged`);
    case 'pages':
      return new AppError(
        'invalid-request',
        `${quoted} has ${reply.pageCount} pages; PDFs can have at most ${limits.pages}`,
      );
    case 'chars':
      return new AppError(
        'invalid-request',
        `${quoted} has more text than Locret can attach (over ${limits.chars.toLocaleString('en-US')} characters)`,
      );
  }
}
