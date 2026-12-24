import type { HighlightNode } from './highlight';

export interface HighlightRequest {
  code: string;
  language: string;
}

type Done = (tree: HighlightNode | null) => void;
type Job = HighlightRequest & { owner: object; done: Done };
type HighlightWorker = Pick<Worker, 'postMessage' | 'terminate' | 'onmessage' | 'onerror'>;

/** Ordinary code of any length takes a small part of this. */
const TIMEOUT_MS = 1_000;

/**
 * Highlights code in a worker, one piece at a time. The grammars are regular expressions, and there is code (80,000
 * characters of nearly nothing, in some) that they take many seconds over with no way to stop them but to
 * end the thread they run on.
 */
export class Highlighter {
  readonly #waiting = new Map<object, Job>();
  #running: Job | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #worker: HighlightWorker | null = null;

  constructor(private readonly start: () => HighlightWorker) {}

  /**
   * Replaces what `owner` was waiting for, but not what is being done for it now: while code is being written
   * each answer comes for a little less of it than there is, and is still worth showing.
   */
  want(owner: object, request: HighlightRequest, done: Done): void {
    this.#waiting.delete(owner);
    this.#waiting.set(owner, { ...request, owner, done });
    this.#next();
  }

  forget(owner: object): void {
    this.#waiting.delete(owner);
    if (this.#running?.owner === owner) this.#running.done = () => {};
  }

  #next(): void {
    if (this.#running) return;
    // The newest first: it is what is being looked at.
    const job = [...this.#waiting.values()].at(-1);
    if (!job) return;
    this.#waiting.delete(job.owner);
    this.#running = job;
    this.#timer = setTimeout(() => this.#giveUp(), TIMEOUT_MS);
    try {
      this.#worker ??= this.start();
      this.#worker.onmessage = ({ data }) => this.#finish(data);
      this.#worker.onerror = () => this.#giveUp();
      this.#worker.postMessage({ code: job.code, language: job.language } satisfies HighlightRequest);
    } catch {
      this.#giveUp();
    }
  }

  #giveUp(): void {
    this.#worker?.terminate();
    this.#worker = null;
    this.#finish(null);
  }

  #finish(tree: HighlightNode | null): void {
    clearTimeout(this.#timer);
    const job = this.#running;
    this.#running = null;
    job?.done(tree);
    this.#next();
  }
}
