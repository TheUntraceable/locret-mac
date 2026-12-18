import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IslandAgent, type IslandEvent } from './agent';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const AGENT =
  '/Applications/Locret.app/Contents/Resources/bin/locret-island/Locret Island.app/Contents/MacOS/Locret Island';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** An agent over two in-memory pipes, as if the real one were at the other end. */
function setup() {
  const events: IslandEvent[] = [];
  const living = new Set<number>([4242]);
  /** What each living process id runs: the agent, until the system gives its id to something else. */
  const running = new Map<number, string>([[4242, AGENT]]);
  const killed: number[] = [];
  const agent = new IslandAgent(AGENT, (event) => events.push(event), {
    alive: (pid) => living.has(pid),
    executable: async (pid) => running.get(pid) ?? null,
    kill: (pid) => {
      killed.push(pid);
      living.delete(pid);
    },
  });
  const output = new PassThrough();
  const input = new PassThrough();
  const written: string[] = [];
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => written.push(...chunk.split('\n').filter(Boolean)));
  let inputEnded = false;
  input.on('end', () => {
    inputEnded = true;
  });
  const answered = vi.fn();
  agent.listen(output, answered);
  agent.connect(input);
  const say = async (text: string) => {
    output.write(text);
    await flush();
  };
  return { agent, events, living, running, killed, written, answered, say, inputEnded: () => inputEnded };
}

describe('island agent protocol', () => {
  it('sends the nonce first, then commands only once the agent is ready', async () => {
    const { agent, events, written, answered, say } = setup();
    agent.send('vault unlocked');
    await flush();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^nonce [0-9a-f]{32}$/);

    await say('ready 1 4242\n');
    expect(events).toEqual(['ready']);
    expect(answered).toHaveBeenCalledOnce();
    agent.send('vault until 1797613446');
    agent.send('reply thinking');
    await flush();
    expect(written.slice(1)).toEqual(['vault until 1797613446', 'reply thinking']);

    await say('open\nlock\nended vault\n');
    await say('ended reply\nunavailable\n');
    expect(events).toEqual(['ready', 'open', 'lock', 'ended vault', 'ended reply', 'unavailable']);
  });

  it('takes a line split across reads', async () => {
    const { events, say } = setup();
    await say('rea');
    await say('dy 1 4242\nop');
    await say('en\n');
    expect(events).toEqual(['ready', 'open']);
  });

  it.each([
    ['an unknown line', 'ready 1 4242\nhello\n'],
    ['a click before it is ready', 'open\n'],
    ['ready twice', 'ready 1 4242\nready 1 4242\n'],
    ['another protocol version', 'ready 2 4242\n'],
    ['a malformed process id', 'ready 1 04242\n'],
    ['a chat title where a word belongs', 'ready 1 4242\nended Tax return\n'],
    ['a line with trailing space', 'ready 1 4242\nlock \n'],
    ['a line that never ends', `ready 1 4242\n${'x'.repeat(65)}`],
  ])('kills the agent for %s', async (_case, text) => {
    const { agent, events, written, killed, say, inputEnded } = setup();
    await say(text);
    expect(events.at(-1)).toBe('exit');
    expect(events.filter((event) => event === 'exit')).toHaveLength(1);
    expect(inputEnded()).toBe(true);
    agent.send('vault unlocked');
    await flush();
    expect(written.filter((line) => line.startsWith('vault'))).toEqual([]);
    // Anything it says afterwards is not heard.
    await say('lock\n');
    expect(events.filter((event) => event === 'lock')).toEqual([]);
    // Given a moment to end its activities, then killed if it is still there.
    vi.advanceTimersByTime(2_000);
    await flush();
    expect(killed).toEqual(events[0] === 'ready' ? [4242] : []);
  });

  it('reports the agent gone when its process ends', async () => {
    const { events, living, killed, say } = setup();
    await say('ready 1 4242\n');
    living.delete(4242);
    vi.advanceTimersByTime(1_000);
    expect(events).toEqual(['ready', 'exit']);
    vi.advanceTimersByTime(5_000);
    expect(killed).toEqual([]);
  });

  it('stops by quit and the end of its input, killing it only if it lingers, and reports nothing after', async () => {
    const { agent, events, written, living, killed, say, inputEnded } = setup();
    await say('ready 1 4242\n');
    agent.stop();
    await flush();
    expect(written.at(-1)).toBe('quit');
    expect(inputEnded()).toBe(true);
    vi.advanceTimersByTime(1_999);
    await flush();
    expect(killed).toEqual([]);
    vi.advanceTimersByTime(1);
    await flush();
    expect(killed).toEqual([4242]);
    living.delete(4242);
    vi.advanceTimersByTime(5_000);
    expect(events).toEqual(['ready']);

    const exited = setup();
    await exited.say('ready 1 4242\n');
    exited.agent.stop();
    exited.living.delete(4242);
    vi.advanceTimersByTime(2_000);
    await flush();
    expect(exited.killed).toEqual([]);
  });

  it('never kills a process that has taken over the agent’s id, or one it cannot tell', async () => {
    for (const other of ['/Applications/Mail.app/Contents/MacOS/Mail', null]) {
      const t = setup();
      await t.say('ready 1 4242\n');
      t.agent.stop();
      // The agent exited and the system gave its id to another process (or ps could not say).
      if (other === null) t.running.delete(4242);
      else t.running.set(4242, other);
      vi.advanceTimersByTime(2_000);
      await flush();
      expect(t.killed).toEqual([]);
      expect(t.living.has(4242)).toBe(true);
    }
  });
});
