import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IslandAgentProcess, IslandCommand, IslandEvent } from './agent';
import { Island, type IslandOptions } from './coordinator';

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

/** Shows nothing; records what it was told, in order, with its stop. */
class FakeAgent implements IslandAgentProcess {
  readonly log: string[] = [];
  stopped = false;

  constructor(readonly emit: (event: IslandEvent) => void) {}

  send(command: IslandCommand): void {
    this.log.push(command);
  }

  stop(): void {
    this.stopped = true;
    this.log.push('(stopped)');
  }
}

function setup(options: Partial<IslandOptions> = {}) {
  const agents: FakeAgent[] = [];
  const state = { enabled: true, unlocked: true, focused: true, locksAt: null as number | null };
  const bringForward = vi.fn();
  const lock = vi.fn();
  const tick = vi.fn();
  const island = new Island({
    systemVersion: '27.3.0',
    installed: true,
    start: (listener) => {
      const agent = new FakeAgent(listener);
      agents.push(agent);
      return agent;
    },
    enabled: () => state.enabled,
    unlocked: () => state.unlocked,
    focused: () => state.focused,
    autoLock: { locksAt: () => state.locksAt, tick },
    bringForward,
    lock,
    ...options,
  });
  const agent = () => {
    const last = agents.at(-1);
    if (!last) throw new Error('no agent was started');
    return last;
  };
  /** Unlocks with the setting on and the agent ready; returns that agent. */
  const ready = () => {
    island.unlocked();
    agent().emit('ready');
    return agent();
  };
  const reply = (phase: 'started' | 'thinking' | 'writing', isPrivate = false) =>
    island.replyPhase({ phase, private: isPrivate });
  const ended = (ending: 'complete' | 'stopped' | 'failed' | 'interrupted', isPrivate = false) =>
    island.replyPhase({ phase: 'ended', ending, private: isPrivate });
  const focus = (focused: boolean) => {
    state.focused = focused;
    island.focusChanged();
  };
  return { island, agents, agent, state, bringForward, lock, tick, ready, reply, ended, focus };
}

describe('island coordinator', () => {
  it('does nothing while the setting is off, and starts and stops the agent with it', () => {
    const t = setup();
    t.state.enabled = false;
    t.island.unlocked();
    t.island.focusChanged();
    t.reply('started');
    expect(t.agents).toEqual([]);

    t.state.enabled = true;
    t.island.update();
    expect(t.agents).toHaveLength(1);
    t.agent().emit('ready');
    expect(t.agent().log).toEqual(['vault unlocked']);
    // Nothing is sent when nothing changed.
    t.island.update();
    vi.advanceTimersByTime(60_000);
    expect(t.agent().log).toEqual(['vault unlocked']);

    t.state.enabled = false;
    t.island.update();
    expect(t.agent().log).toEqual(['vault unlocked', 'vault end', '(stopped)']);
    expect(t.agents).toHaveLength(1);
  });

  it.each([
    ['26.5.1', true, 'macos'],
    ['27.2.9', true, 'macos'],
    ['27.3.0', false, 'missing'],
  ] as const)('is unavailable on macOS %s with the agent installed %s', (systemVersion, installed, reason) => {
    const t = setup({ systemVersion, installed });
    expect(t.island.status()).toEqual({ available: false, reason });
    t.island.unlocked();
    expect(t.agents).toEqual([]);
  });

  it('is available on 27.3 and later', () => {
    for (const systemVersion of ['27.3.0', '27.4', '28.0.1']) {
      expect(setup({ systemVersion }).island.status()).toEqual({ available: true });
    }
  });

  it('tries again when macOS refuses, as after a death, and is refused only once the restarts are spent', () => {
    const t = setup();
    t.ready();
    t.focus(false);
    t.reply('started');
    for (let restart = 1; restart <= 3; restart++) {
      const refused = t.agent();
      refused.emit('unavailable');
      expect(refused.log.slice(-3)).toEqual(['reply end', 'vault end', '(stopped)']);
      expect(t.island.status()).toEqual({ available: true });
      vi.advanceTimersByTime(4_999);
      expect(t.agents).toHaveLength(restart);
      vi.advanceTimersByTime(1);
      expect(t.agents).toHaveLength(restart + 1);
      t.agent().emit('ready');
      expect(t.agent().log).toEqual(['vault unlocked', 'reply thinking']);
    }
    t.agent().emit('unavailable');
    expect(t.agent().stopped).toBe(true);
    expect(t.island.status()).toEqual({ available: false, reason: 'refused' });
    vi.advanceTimersByTime(60_000);
    t.island.update();
    expect(t.agents).toHaveLength(4);
  });

  it('ends everything at lock before stopping the agent, and sends nothing more until the next unlock', () => {
    const t = setup();
    const agent = t.ready();
    t.reply('started');
    t.focus(false);
    expect(agent.log).toEqual(['vault unlocked', 'reply thinking']);

    t.island.onLock();
    expect(agent.log).toEqual(['vault unlocked', 'reply thinking', 'reply end', 'vault end', '(stopped)']);
    // The vault reads as unlocked while its lock hooks run, and the reply's own end comes after this hook.
    t.ended('interrupted');
    t.focus(true);
    t.island.update();
    vi.advanceTimersByTime(60_000);
    agent.emit('lock');
    expect(t.lock).not.toHaveBeenCalled();
    expect(t.agents).toHaveLength(1);
    expect(agent.log.at(-1)).toBe('(stopped)');

    t.island.unlocked();
    expect(t.agents).toHaveLength(2);
    t.agent().emit('ready');
    expect(t.agent().log).toEqual(['vault unlocked']);
  });

  it('shows a reply only while the window is elsewhere, and Reply ready until it is back', () => {
    const t = setup();
    const agent = t.ready();
    t.reply('started');
    t.reply('thinking');
    expect(agent.log).toEqual(['vault unlocked']);

    t.focus(false);
    t.reply('writing');
    t.focus(true);
    t.focus(false);
    expect(agent.log.slice(1)).toEqual(['reply thinking', 'reply writing', 'reply end', 'reply writing']);

    t.ended('complete');
    expect(agent.log.at(-1)).toBe('reply ready');
    t.focus(true);
    expect(agent.log.at(-1)).toBe('reply end');
    // Seen: it does not come back.
    t.focus(false);
    expect(agent.log.at(-1)).toBe('reply end');
  });

  it('lets Reply ready go after ten minutes, and shows none for a reply finished in view', () => {
    const t = setup();
    const agent = t.ready();
    t.reply('started');
    t.focus(false);
    t.ended('complete');
    expect(agent.log.at(-1)).toBe('reply ready');
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(agent.log.at(-1)).toBe('reply ready');
    vi.advanceTimersByTime(1);
    expect(agent.log.at(-1)).toBe('reply end');

    t.focus(true);
    const before = agent.log.length;
    t.reply('started');
    t.reply('writing');
    t.ended('complete');
    t.focus(false);
    expect(agent.log.length).toBe(before);
  });

  it.each(['stopped', 'failed', 'interrupted'] as const)('just ends the activity for a reply %s', (ending) => {
    const t = setup();
    const agent = t.ready();
    t.focus(false);
    t.reply('started');
    t.reply('writing');
    t.ended(ending);
    expect(agent.log.slice(1)).toEqual(['reply thinking', 'reply writing', 'reply end']);
  });

  it('shows nothing for an incognito or sealed reply, and drops an earlier Reply ready when one starts', () => {
    const t = setup();
    const agent = t.ready();
    t.focus(false);
    t.reply('started', true);
    t.reply('thinking', true);
    t.reply('writing', true);
    t.ended('complete', true);
    expect(agent.log).toEqual(['vault unlocked']);

    t.reply('started');
    t.ended('complete');
    expect(agent.log.at(-1)).toBe('reply ready');
    t.reply('started', true);
    expect(agent.log.at(-1)).toBe('reply end');
    t.ended('complete', true);
    expect(agent.log.at(-1)).toBe('reply end');
  });

  it('does not show again a reply the owner dismissed', () => {
    const t = setup();
    const agent = t.ready();
    t.focus(false);
    t.reply('started');
    agent.emit('ended reply');
    t.reply('writing');
    t.ended('complete');
    expect(agent.log.slice(1)).toEqual(['reply thinking']);
    t.reply('started');
    expect(agent.log.at(-1)).toBe('reply thinking');
  });

  it('counts down in the last minute before auto-lock, and withdraws it as soon as the Mac is touched', () => {
    const t = setup();
    t.state.locksAt = NOW + 5 * 60_000;
    const agent = t.ready();
    expect(agent.log).toEqual(['vault unlocked']);

    // At auto-lock's pace until the deadline is within a minute.
    t.state.locksAt = Date.now() + 55_500;
    vi.advanceTimersByTime(9_999);
    expect(agent.log).toEqual(['vault unlocked']);
    vi.advanceTimersByTime(1);
    const until = Math.ceil(t.state.locksAt / 1000);
    expect(agent.log).toEqual(['vault unlocked', `vault until ${until}`]);

    // Then every second, asking auto-lock to look, with no update while the deadline stands (idle time is in
    // whole seconds, so it wobbles by one).
    t.tick.mockClear();
    t.state.locksAt += 600;
    vi.advanceTimersByTime(5_000);
    expect(t.tick).toHaveBeenCalledTimes(5);
    expect(agent.log).toHaveLength(2);

    t.state.locksAt = Date.now() + 5 * 60_000;
    vi.advanceTimersByTime(1_000);
    expect(agent.log.at(-1)).toBe('vault unlocked');
    t.tick.mockClear();
    vi.advanceTimersByTime(9_999);
    expect(t.tick).not.toHaveBeenCalled();

    // A reply holds auto-lock off.
    t.state.locksAt = Date.now() + 30_000;
    vi.advanceTimersByTime(1);
    expect(agent.log.at(-1)).toMatch(/^vault until /);
    t.state.locksAt = null;
    vi.advanceTimersByTime(1_000);
    expect(agent.log.at(-1)).toBe('vault unlocked');
  });

  it('asks again for the vault activity when macOS ends it while the vault is unlocked', () => {
    const t = setup();
    const agent = t.ready();
    agent.emit('ended vault');
    expect(agent.log).toEqual(['vault unlocked']);
    vi.advanceTimersByTime(10_000);
    expect(agent.log).toEqual(['vault unlocked', 'vault unlocked']);
  });

  it('restarts an agent that dies at most three times, with a pause, then gives up quietly', () => {
    const t = setup();
    t.ready();
    t.focus(false);
    t.reply('started');
    for (let restart = 1; restart <= 3; restart++) {
      t.agent().emit('exit');
      vi.advanceTimersByTime(4_999);
      expect(t.agents).toHaveLength(restart);
      vi.advanceTimersByTime(1);
      expect(t.agents).toHaveLength(restart + 1);
      t.agent().emit('ready');
      // A new agent is told everything again.
      expect(t.agent().log).toEqual(['vault unlocked', 'reply thinking']);
    }
    t.agent().emit('exit');
    expect(t.island.status()).toEqual({ available: false, reason: 'refused' });
    vi.advanceTimersByTime(60_000);
    t.island.update();
    t.island.onLock();
    t.island.unlocked();
    expect(t.agents).toHaveLength(4);
  });

  it('acts on open and lock only while unlocked with the setting on', () => {
    const t = setup();
    const agent = t.ready();
    agent.emit('open');
    agent.emit('lock');
    expect(t.bringForward).toHaveBeenCalledOnce();
    expect(t.lock).toHaveBeenCalledOnce();

    t.state.enabled = false;
    agent.emit('open');
    agent.emit('lock');
    t.state.enabled = true;
    t.state.unlocked = false;
    agent.emit('open');
    agent.emit('lock');
    expect(t.bringForward).toHaveBeenCalledOnce();
    expect(t.lock).toHaveBeenCalledOnce();

    // And never from an agent that was stopped.
    t.state.unlocked = true;
    t.island.onLock();
    agent.emit('open');
    agent.emit('lock');
    expect(t.bringForward).toHaveBeenCalledOnce();
    expect(t.lock).toHaveBeenCalledOnce();
  });
});
