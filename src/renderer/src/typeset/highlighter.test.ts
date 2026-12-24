import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { HighlightNode } from './highlight';
import { Highlighter, type HighlightRequest } from './highlighter';

const tree = (value: string): HighlightNode => ({ type: 'root', children: [{ type: 'text', value }] });

/** Workers that answer only when told to. */
function setup() {
  const workers: { asked: HighlightRequest[]; ended: boolean; answer: () => void; fail: () => void }[] = [];
  const highlighter = new Highlighter(() => {
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as (() => void) | null,
      postMessage: (request: HighlightRequest) => void state.asked.push(request),
      terminate: () => {
        state.ended = true;
      },
    };
    const state = {
      asked: [] as HighlightRequest[],
      ended: false,
      answer: () => worker.onmessage?.({ data: tree(state.asked.at(-1)?.code ?? '') } as MessageEvent),
      fail: () => worker.onerror?.(),
    };
    workers.push(state);
    return worker as unknown as Worker;
  });
  return { highlighter, workers };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('highlighting long code', () => {
  test('ends the worker when code takes too long, shows it plain, and goes on with the rest', () => {
    const { highlighter, workers } = setup();
    const [slow, next] = [vi.fn(), vi.fn()];
    highlighter.want({}, { code: 'slow', language: 'ini' }, slow);
    highlighter.want({}, { code: 'next', language: 'ts' }, next);
    vi.advanceTimersByTime(999);
    expect(slow).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(workers[0]?.ended).toBe(true);
    expect(slow).toHaveBeenCalledExactlyOnceWith(null);
    workers[1]?.answer();
    expect(next).toHaveBeenCalledExactlyOnceWith(tree('next'));
    vi.advanceTimersByTime(5_000);
    expect(workers[1]?.ended).toBe(false);
  });

  test('while code is being written, asks for the newest only and still gives each answer', () => {
    const { highlighter, workers } = setup();
    const owner = {};
    const shown: string[] = [];
    for (const code of ['a', 'ab', 'abc']) highlighter.want(owner, { code, language: 'ts' }, () => shown.push(code));
    workers[0]?.answer();
    workers[0]?.answer();
    expect(workers[0]?.asked.map((request) => request.code)).toEqual(['a', 'abc']);
    expect(shown).toEqual(['a', 'abc']);
  });

  test('tells nobody about code that is gone', () => {
    const { highlighter, workers } = setup();
    const [running, waiting] = [{}, {}];
    const done = vi.fn();
    highlighter.want(running, { code: 'a', language: 'ts' }, done);
    highlighter.want(waiting, { code: 'b', language: 'ts' }, done);
    highlighter.forget(running);
    highlighter.forget(waiting);
    workers[0]?.answer();
    expect(done).not.toHaveBeenCalled();
    expect(workers[0]?.asked).toHaveLength(1);
  });

  test('shows code plain when no worker will start or one fails', () => {
    const done = vi.fn();
    new Highlighter(() => {
      throw new Error('blocked');
    }).want({}, { code: 'a', language: 'ts' }, done);
    const { highlighter, workers } = setup();
    highlighter.want({}, { code: 'b', language: 'ts' }, done);
    workers[0]?.fail();
    expect(done.mock.calls).toEqual([[null], [null]]);
  });
});
