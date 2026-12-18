import type { IslandStatus } from '../../shared/types';
import type { ReplyProgress } from '../chat/generation';
import type { IslandAgentProcess, IslandEvent } from './agent';

export interface IslandOptions {
  /** `process.getSystemVersion()`. */
  systemVersion: string;
  /** Whether this copy of Locret has the agent app. */
  installed: boolean;
  start: (listener: (event: IslandEvent) => void) => IslandAgentProcess;
  /** The setting. */
  enabled: () => boolean;
  unlocked: () => boolean;
  /** Whether Locret's window has focus. */
  focused: () => boolean;
  autoLock: { locksAt(): number | null; tick(): void };
  bringForward: () => void;
  lock: () => void;
}

const COUNTDOWN_MS = 60_000;
/** AutoLock's own pace. */
const CHECK_MS = 10_000;
const COUNTDOWN_CHECK_MS = 1_000;
const READY_SHOWN_MS = 10 * 60_000;
const RESTARTS = 3;
const RESTART_PAUSE_MS = 5_000;

type ReplyShown = 'thinking' | 'writing' | 'ready';

/**
 * Decides what Locret shows in the Dynamic Island, through native/locret-island: the key while the vault is
 * unlocked, counting down in its last minute, and a reply being written while the window is elsewhere. Opt-in,
 * since macOS keeps the status outside the vault; it says nothing but fixed words and when the vault locks. The
 * agent runs only while it is on and the vault unlocked.
 */
export class Island {
  readonly #options: IslandOptions;
  #agent: IslandAgentProcess | null = null;
  #ready = false;
  #restarts = 0;
  #gaveUp = false;
  #restartTimer: NodeJS.Timeout | null = null;
  #checkTimer: NodeJS.Timeout | null = null;
  #readyTimer: NodeJS.Timeout | null = null;
  /** From the lock hook to the next unlock: the vault still reads as unlocked while its lock hooks run. */
  #locking = false;
  #reply: ReplyShown | null = null;
  #replyDismissed = false;
  /** What the agent was last told to show; null for nothing. */
  #shownVault: { until: number | null } | null = null;
  #shownReply: ReplyShown | null = null;

  constructor(options: IslandOptions) {
    this.#options = options;
  }

  status(): IslandStatus {
    const [major = 0, minor = 0] = this.#options.systemVersion.split('.').map(Number);
    if (major < 27 || (major === 27 && minor < 3)) return { available: false, reason: 'macos' };
    if (!this.#options.installed) return { available: false, reason: 'missing' };
    if (this.#gaveUp) return { available: false, reason: 'refused' };
    return { available: true };
  }

  /** The setting changed. */
  update(): void {
    this.#sync();
  }

  unlocked(): void {
    this.#locking = false;
    this.#sync();
  }

  /** A lock hook: the island is told to end everything, and nothing else, before the agent is stopped. */
  onLock(): void {
    this.#locking = true;
    this.#clearReply();
    this.#stop();
  }

  focusChanged(): void {
    if (this.#options.focused() && this.#reply === 'ready') this.#clearReply();
    this.#sync();
  }

  replyPhase(progress: ReplyProgress): void {
    if (this.#locking) return;
    if (progress.phase === 'ended') {
      const ready =
        this.#reply !== null && !this.#replyDismissed && progress.ending === 'complete' && !this.#options.focused();
      this.#clearReply();
      if (ready) {
        this.#reply = 'ready';
        this.#readyTimer = setTimeout(() => {
          this.#clearReply();
          this.#sync();
        }, READY_SHOWN_MS);
      }
    } else {
      if (progress.phase === 'started') this.#clearReply();
      if (!progress.private) this.#reply = progress.phase === 'writing' ? 'writing' : 'thinking';
    }
    this.#sync();
  }

  #clearReply(): void {
    this.#reply = null;
    this.#replyDismissed = false;
    if (this.#readyTimer) clearTimeout(this.#readyTimer);
    this.#readyTimer = null;
  }

  #wanted(): boolean {
    return this.status().available && this.#options.enabled() && this.#options.unlocked() && !this.#locking;
  }

  #sync(): void {
    if (!this.#wanted()) {
      this.#stop();
      return;
    }
    if (!this.#agent) {
      if (!this.#restartTimer) this.#start();
      return;
    }
    if (this.#ready) this.#show(this.#agent);
  }

  #start(): void {
    const agent = this.#options.start((event) => this.#heard(agent, event));
    this.#agent = agent;
  }

  #heard(agent: IslandAgentProcess, event: IslandEvent): void {
    if (agent !== this.#agent) return;
    switch (event) {
      case 'ready':
        this.#ready = true;
        this.#sync();
        return;
      // Perhaps one request refused, or the foreground trick failing for a moment: tried again as after a death.
      case 'unavailable':
        this.#stop();
        this.#retry();
        return;
      case 'open':
        if (this.#wanted()) this.#options.bringForward();
        return;
      case 'lock':
        if (this.#wanted()) this.#options.lock();
        return;
      // Asked for again at the next check: an activity lasts at most eight hours.
      case 'ended vault':
        this.#shownVault = null;
        return;
      case 'ended reply':
        this.#shownReply = null;
        this.#replyDismissed = true;
        return;
      case 'exit':
        this.#died();
        return;
    }
  }

  #died(): void {
    this.#forget();
    this.#retry();
  }

  #retry(): void {
    if (!this.#wanted()) return;
    if (this.#restarts >= RESTARTS) {
      this.#gaveUp = true;
      return;
    }
    this.#restarts++;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      this.#sync();
    }, RESTART_PAUSE_MS);
  }

  #stop(): void {
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    const agent = this.#agent;
    if (!agent) return;
    if (this.#ready) {
      if (this.#shownReply) agent.send('reply end');
      if (this.#shownVault) agent.send('vault end');
    }
    this.#forget();
    agent.stop();
  }

  #forget(): void {
    this.#agent = null;
    this.#ready = false;
    this.#shownVault = null;
    this.#shownReply = null;
    if (this.#checkTimer) clearTimeout(this.#checkTimer);
    this.#checkTimer = null;
  }

  #show(agent: IslandAgentProcess): void {
    const at = this.#options.autoLock.locksAt();
    const until = at !== null && at - Date.now() <= COUNTDOWN_MS ? Math.ceil(at / 1000) : null;
    if (!this.#shownVault || !sameDeadline(this.#shownVault.until, until)) {
      agent.send(until === null ? 'vault unlocked' : `vault until ${until}`);
      this.#shownVault = { until };
    }
    const reply = this.#replyDismissed || this.#options.focused() ? null : this.#reply;
    if (reply !== this.#shownReply) {
      agent.send(reply ? `reply ${reply}` : 'reply end');
      this.#shownReply = reply;
    }
    if (this.#checkTimer) clearTimeout(this.#checkTimer);
    const counting = until !== null;
    this.#checkTimer = setTimeout(
      () => {
        this.#checkTimer = null;
        // Auto-lock looks only every ten seconds; while counting down, the lock comes when the count ends.
        if (counting) this.#options.autoLock.tick();
        this.#sync();
      },
      counting ? COUNTDOWN_CHECK_MS : CHECK_MS,
    );
  }
}

/** Idle time comes in whole seconds, so the same deadline can come out a second either way. */
function sameDeadline(shown: number | null, next: number | null): boolean {
  return shown === next || (shown !== null && next !== null && Math.abs(shown - next) <= 1);
}
