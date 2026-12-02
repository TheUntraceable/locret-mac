import { describe, expect, test } from 'vitest';
import { latestOnly } from './latest';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('latestOnly', () => {
  test('an older reply that arrives last is discarded', async () => {
    const replies = new Map([
      ['s', deferred<string>()],
      ['so', deferred<string>()],
    ]);
    const search = latestOnly((query: string) => replies.get(query)?.promise ?? Promise.reject(new Error('unknown')));
    const first = search('s');
    const second = search('so');
    replies.get('so')?.resolve('results for so');
    replies.get('s')?.resolve('results for s');
    expect(await second).toEqual({ current: true, value: 'results for so' });
    expect(await first).toEqual({ current: false });
  });

  test('a single call is current', async () => {
    const search = latestOnly(async (query: string) => query.toUpperCase());
    expect(await search('abc')).toEqual({ current: true, value: 'ABC' });
  });

  test('a stale failure is swallowed, a current one is thrown', async () => {
    const pending = [deferred<string>(), deferred<string>()];
    let n = 0;
    const search = latestOnly(() => pending[n++]?.promise ?? Promise.reject(new Error('none')));
    const stale = search();
    const current = search();
    pending[0]?.reject(new Error('old failure'));
    pending[1]?.reject(new Error('new failure'));
    expect(await stale).toEqual({ current: false });
    await expect(current).rejects.toThrow('new failure');
  });
});
