import type { AutoLockMinutes } from '../../shared/types';

export interface AutoLockOptions {
  minutes: () => AutoLockMinutes;
  /** Seconds since the last keyboard or pointer input anywhere on the Mac. */
  systemIdleSeconds: () => number;
  isUnlocked: () => boolean;
  lock: () => void;
  now?: () => number;
}

/**
 * Idle means nobody has touched the Mac, not merely this app: someone working in another app is
 * still at the keyboard. Holds (a reply being generated) pause the clock, and releasing the last
 * hold restarts it, so a long reply does not lock the vault the moment it finishes.
 */
export class AutoLock {
  #holds = 0;
  #resumedAt: number;
  #timer: NodeJS.Timeout | null = null;
  readonly #now: () => number;

  constructor(private readonly options: AutoLockOptions) {
    this.#now = options.now ?? Date.now;
    this.#resumedAt = this.#now();
  }

  /** Returns the release function; calling it more than once is harmless. */
  hold(): () => void {
    this.#holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds--;
      if (this.#holds === 0) this.#resumedAt = this.#now();
    };
  }

  /** Call on unlock so idle time from before the unlock does not count. */
  restart(): void {
    this.#resumedAt = this.#now();
  }

  start(intervalMs = 10_000): void {
    this.#timer ??= setInterval(() => this.tick(), intervalMs);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  tick(): void {
    const at = this.locksAt();
    if (at !== null && at <= this.#now()) this.options.lock();
  }

  /** When the vault locks if nobody touches the Mac before then; null while nothing would lock it. */
  locksAt(): number | null {
    const minutes = this.options.minutes();
    if (minutes === null || this.#holds > 0 || !this.options.isUnlocked()) return null;
    const now = this.#now();
    const idleMs = Math.min(this.options.systemIdleSeconds() * 1000, now - this.#resumedAt);
    return now - idleMs + minutes * 60_000;
  }
}
