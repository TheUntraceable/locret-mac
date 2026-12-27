import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIO_BYTES_PER_SECOND, type CallActivity, type CallEvent, type CallVerdict } from '../../shared/types';
import { AppError } from '../errors';
import type { IpcRouter } from '../ipc';
import { Calls, type CallsOptions } from './calls';
import { registerCallHandlers } from './handlers';
import { LISTEN_BLOCK_SAMPLES, type ListenProcess } from './listen';

const BLOCK_BYTES = LISTEN_BLOCK_SAMPLES * 2;

/** Hears speech in any block whose first byte is not zero, and has everyone finished at their first pause. */
class FakeListener implements ListenProcess {
  dead = false;
  readonly heard: Uint8Array[] = [];
  readonly judged: Uint8Array[] = [];
  verdict = 0.9;
  /** While set, `hear` waits for the helper to be killed. */
  holding = false;
  #reject: ((error: Error) => void) | null = null;

  async hear(samples: Uint8Array): Promise<number[]> {
    if (this.dead) throw new AppError('unavailable', 'The call stopped unexpectedly. Try again.');
    if (this.holding) {
      await new Promise((_, reject) => {
        this.#reject = reject;
      });
    }
    expect(samples.length % BLOCK_BYTES).toBe(0);
    this.heard.push(samples.slice());
    return Array.from({ length: samples.length / BLOCK_BYTES }, (_, block) => (samples[block * BLOCK_BYTES] ? 1 : 0));
  }

  async finished(samples: Uint8Array): Promise<number> {
    this.judged.push(samples.slice());
    return this.verdict;
  }

  kill(): void {
    this.dead = true;
    this.#reject?.(new Error('killed'));
  }
}

const sound = (blocks: number, value: number) => new Uint8Array(blocks * BLOCK_BYTES).fill(value);
const types = (verdict: CallVerdict | null) => verdict?.events.map((event: CallEvent) => event.type);

describe('Calls', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup(options: Partial<CallsOptions> = {}) {
    const listeners: FakeListener[] = [];
    let holds = 0;
    const calls = new Calls({
      hears: () => true,
      canSpeak: () => true,
      interrupts: () => true,
      autoLock: {
        hold: () => {
          holds++;
          let released = false;
          return () => {
            if (!released) holds--;
            released = true;
          };
        },
      },
      open: () => {
        const listener = new FakeListener();
        listeners.push(listener);
        return listener;
      },
      ...options,
    });
    const begin = () => {
      const { callId } = calls.start('c1');
      return (blocks: number, value: number, activity: CallActivity = 'quiet') =>
        calls.feed(callId, sound(blocks, value), activity);
    };
    return { calls, listeners, holds: () => holds, begin };
  }

  it('makes whole blocks of whatever it is fed, losing and repeating nothing', async () => {
    const { calls, listeners } = setup();
    const { callId } = calls.start('c1');
    const all = Uint8Array.from({ length: BLOCK_BYTES * 7 + 10 }, (_, index) => index % 251);
    let at = 0;
    for (const size of [2, 1000, 24, 0, 3000, BLOCK_BYTES, 998, all.length]) {
      await calls.feed(callId, all.slice(at, at + size), 'quiet');
      at += size;
    }
    expect(Buffer.concat(listeners[0]?.heard ?? []).equals(Buffer.from(all.slice(0, BLOCK_BYTES * 7)))).toBe(true);
  });

  it('tells the page where a turn begins and ends, and holds off auto-lock only in between', async () => {
    const { listeners, holds, begin } = setup();
    const feed = begin();
    expect(await feed(20, 0)).toMatchObject({ hearing: false, events: [] });
    expect(holds()).toBe(0);
    const speaking = await feed(20, 1);
    expect(speaking).toMatchObject({ hearing: true, events: [{ type: 'began', from: 11 * LISTEN_BLOCK_SAMPLES }] });
    expect(holds()).toBe(1);
    expect((await feed(20, 0))?.events).toEqual([
      { type: 'ended', from: 11 * LISTEN_BLOCK_SAMPLES, to: 49 * LISTEN_BLOCK_SAMPLES },
    ]);
    expect(holds()).toBe(0);
    // The turn so far, from just before its first word.
    expect(listeners[0]?.judged.map((samples) => samples.length / BLOCK_BYTES)).toEqual([38]);
  });

  it('puts a pause to the judge again with the silence there has been since', async () => {
    const { listeners, begin } = setup();
    const feed = begin();
    const listener = listeners[0] as FakeListener;
    listener.verdict = 0.1;
    await feed(20, 1);
    expect(types(await feed(9 + 13, 0))).toEqual([]);
    expect(listener.judged.map((samples) => samples.length / BLOCK_BYTES)).toEqual([29, 42]);
    listener.verdict = 0.9;
    expect(types(await feed(13, 0))).toEqual(['ended']);
  });

  it('judges at most the last eight seconds, and none of a turn that is over', async () => {
    const { listeners, begin } = setup();
    const feed = begin();
    for (let second = 0; second < 12; second++) await feed(31, 1);
    await feed(20, 0);
    expect(listeners[0]?.judged[0]?.length).toBe(250 * BLOCK_BYTES);
    await feed(20, 2);
    await feed(20, 0);
    const second = listeners[0]?.judged[1] ?? new Uint8Array();
    expect(second.includes(1)).toBe(false);
    expect(second.includes(2)).toBe(true);
  });

  it('takes the page to be waiting for the reply for the rest of a feed in which a turn ends', async () => {
    const { calls } = setup();
    const { callId } = calls.start('c1');
    await calls.feed(callId, sound(20, 1), 'quiet');
    const crossing = Buffer.concat([sound(9, 0), sound(16, 1)]);
    expect(types(await calls.feed(callId, crossing, 'quiet'))).toEqual(['ended', 'carried-on']);
  });

  it('holds off auto-lock again while the owner carries on, or cuts in', async () => {
    const { holds, begin } = setup();
    const feed = begin();
    await feed(20, 1);
    await feed(9, 0);
    expect(types(await feed(16, 1, 'thinking'))).toEqual(['carried-on']);
    expect(holds()).toBe(1);
    await feed(9, 0);
    expect(holds()).toBe(0);
    for (let second = 0; second < 4; second++) await feed(31, 0, 'speaking');
    expect(types(await feed(8, 1, 'speaking'))).toEqual(['suspected']);
    expect(holds()).toBe(0);
    expect(types(await feed(11, 1))).toEqual(['interrupted']);
    expect(holds()).toBe(1);
  });

  it('reads whether talking over a reply stops it as each sound arrives', async () => {
    let interrupts = false;
    const { begin } = setup({ interrupts: () => interrupts });
    const feed = begin();
    for (let second = 0; second < 4; second++) await feed(31, 1, 'speaking');
    interrupts = true;
    expect(types(await feed(8, 1, 'speaking'))).toEqual(['suspected']);
  });

  it.each([
    ['a lock', (calls: Calls, _callId: string) => calls.reset()],
    ['the end of the call', (calls: Calls, callId: string) => calls.end(callId)],
    ['the end of its chat', (calls: Calls, _callId: string) => calls.chatEnded('c1')],
  ])('is over at once at %s, part way through a turn', async (_, finish) => {
    const { calls, listeners, holds } = setup();
    const { callId } = calls.start('c1');
    await calls.feed(callId, sound(20, 1), 'quiet');
    const listener = listeners[0] as FakeListener;
    listener.holding = true;
    const feeding = calls.feed(callId, sound(20, 1), 'quiet');
    expect(holds()).toBe(1);
    finish(calls, callId);
    expect(listener.dead).toBe(true);
    expect(holds()).toBe(0);
    expect(calls.active('c1')).toBe(false);
    expect(await feeding).toBeNull();
    expect(await calls.feed(callId, sound(1, 1), 'quiet')).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(holds()).toBe(0);
  });

  it('is not ended by another chat, or by the end of an earlier call', () => {
    const { calls, listeners } = setup();
    const first = calls.start('c1');
    calls.start('c2');
    expect(listeners.map((listener) => listener.dead)).toEqual([true, false]);
    calls.chatEnded('c1');
    calls.end(first.callId);
    expect(calls.active('c1')).toBe(false);
    expect(calls.active('c2')).toBe(true);
    expect(listeners[1]?.dead).toBe(false);
  });

  it('does not outlive a page that stopped sending sound', async () => {
    const { calls, listeners, holds } = setup({ abandonedMs: 1000 });
    const { callId } = calls.start('c1');
    await vi.advanceTimersByTimeAsync(900);
    await calls.feed(callId, sound(20, 1), 'quiet');
    await vi.advanceTimersByTimeAsync(900);
    expect(holds()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(holds()).toBe(0);
    expect(listeners[0]?.dead).toBe(true);
    expect(await calls.feed(callId, sound(1, 1), 'quiet')).toBeNull();
  });

  it('says what is missing, starting nothing', () => {
    const deaf = setup({ hears: () => false });
    expect(() => deaf.calls.start('c1')).toThrow(/can’t hear audio/);
    const mute = setup({ canSpeak: () => false });
    expect(() => mute.calls.start('c1')).toThrow(/record your voice/);
    expect([...deaf.listeners, ...mute.listeners]).toEqual([]);
    expect(mute.calls.active('c1')).toBe(false);
  });

  it('ends with an error when the helper dies, and is not started again by itself', async () => {
    const { calls, listeners, holds } = setup();
    const { callId } = calls.start('c1');
    await calls.feed(callId, sound(20, 1), 'quiet');
    listeners[0]?.kill();
    await expect(calls.feed(callId, sound(1, 1), 'quiet')).rejects.toThrow(/stopped unexpectedly/);
    expect(holds()).toBe(0);
    expect(await calls.feed(callId, sound(1, 1), 'quiet')).toBeNull();
    expect(listeners).toHaveLength(1);
  });

  it('takes from the page only a little sound at a time, in whole samples', async () => {
    const { calls } = setup();
    const handlers: Record<string, (request: object) => unknown> = {};
    const router = {
      handle: (channel: string, handler: (request: object) => unknown) => {
        handlers[channel] = handler;
      },
    };
    registerCallHandlers(router as unknown as IpcRouter, calls);
    const { callId } = calls.start('c1');
    const feed = (request: object) => handlers['call:feed']?.({ callId, activity: 'quiet', ...request });
    await expect(feed({ samples: new Uint8Array(2 * AUDIO_BYTES_PER_SECOND) })).resolves.toMatchObject({ events: [] });
    expect(() => feed({ samples: new Uint8Array(2 * AUDIO_BYTES_PER_SECOND + 2) })).toThrow(/samples/);
    expect(() => feed({ samples: new Uint8Array(3) })).toThrow(/samples/);
    expect(() => feed({ samples: 'sound' })).toThrow(/samples/);
    expect(() => feed({ samples: new Uint8Array(2), activity: 'singing' })).toThrow(/activity/);
  });

  it('refuses a second feed while the first is being listened to', async () => {
    const { calls, listeners } = setup();
    const { callId } = calls.start('c1');
    (listeners[0] as FakeListener).holding = true;
    const first = calls.feed(callId, sound(1, 0), 'quiet');
    await expect(calls.feed(callId, sound(1, 0), 'quiet')).rejects.toThrow(/still being listened to/);
    expect(calls.active('c1')).toBe(true);
    calls.reset();
    expect(await first).toBeNull();
  });
});
