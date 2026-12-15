import { describe, expect, test } from 'vitest';
import type { AttachmentMeta } from '../../../shared/types';
import { createDrafts, type Draft } from './drafts';
import { createReplyQueue } from './queue';

const file = (id: string): AttachmentMeta => ({
  id,
  kind: 'image',
  name: `${id}.png`,
  mimeType: 'image/png',
  sizeBytes: 10,
  extractedChars: null,
  pageCount: null,
  durationMs: null,
  createdAt: 0,
});

const message = (text: string, attachments: AttachmentMeta[] = []): Draft => ({ text, attachments });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A queue over fake sends and stops that records what happened, in order. */
function setup({ refuse = false } = {}) {
  const drafts = createDrafts();
  const streaming = new Set<string>();
  const log: string[] = [];
  const discarded: string[] = [];
  const queue = createReplyQueue({
    drafts,
    streaming: (chatId) => streaming.has(chatId),
    send: async (chatId, sent) => {
      log.push(`send ${chatId}: ${sent.text}${sent.attachments.map((a) => ` +${a.id}`).join('')}`);
      if (refuse) return false;
      streaming.add(chatId);
      return true;
    },
    stop: async (chatId) => {
      log.push(`stop ${chatId}`);
    },
    discard: (attachments) => discarded.push(...attachments.map((a) => a.id)),
  });
  /** As main reports it: the reply in that chat ended. */
  const finish = async (chatId: string, status: 'complete' | 'stopped' | 'error') => {
    streaming.delete(chatId);
    queue.finished(chatId, status);
    await settle();
  };
  const texts = (chatId: string) => queue.get(chatId).map((queued) => queued.text);
  return { drafts, streaming, log, discarded, queue, finish, texts };
}

describe('reply queue', () => {
  test('queued messages wait, then go one at a time, in order, as each reply finishes', async () => {
    const { queue, streaming, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('second', [file('x')]));
    queue.add('a', message('third'));
    expect(texts('a')).toEqual(['second', 'third']);
    expect(log).toEqual([]);

    await finish('a', 'complete');
    expect(log).toEqual(['send a: second +x']);
    expect(texts('a')).toEqual(['third']);
    await finish('a', 'complete');
    expect(log).toEqual(['send a: second +x', 'send a: third']);
    expect(texts('a')).toEqual([]);
    await finish('a', 'complete');
    expect(log).toHaveLength(2);
  });

  test('a reply that ends in an error sends nothing; the queue waits until asked', async () => {
    const { queue, streaming, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('next'));
    queue.add('a', message('after'));
    expect(queue.waiting('a')).toBe(false);
    await finish('a', 'error');
    expect(log).toEqual([]);
    expect(texts('a')).toEqual(['next', 'after']);
    expect(queue.waiting('a')).toBe(true);

    queue.sendNext('a');
    await settle();
    expect(log).toEqual(['send a: next']);
    expect(queue.waiting('a')).toBe(false);
    await finish('a', 'complete');
    expect(log).toEqual(['send a: next', 'send a: after']);
  });

  test('a reply stopped some other way sends nothing either', async () => {
    const { queue, streaming, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('next'));
    await finish('a', 'stopped');
    expect(log).toEqual([]);
    expect(texts('a')).toEqual(['next']);
  });

  test('stop hands the whole queue back to the composer, in order, ahead of what is being typed', async () => {
    const { queue, streaming, drafts, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('first queued', [file('x')]));
    queue.add('a', message('  second queued  ', [file('y')]));
    drafts.setText('a', 'still typing');
    drafts.addAttachments('a', [file('z')]);

    await queue.stop('a');
    expect(log).toEqual(['stop a']);
    expect(texts('a')).toEqual([]);
    expect(queue.waiting('a')).toBe(false);
    expect(drafts.get('a')).toEqual({
      text: 'first queued\n\nsecond queued\n\nstill typing',
      attachments: [file('x'), file('y'), file('z')],
    });
    // The stopped reply's end sends nothing, even had it finished just before the stop arrived.
    await finish('a', 'complete');
    expect(log).toEqual(['stop a']);
  });

  test('stop with nothing queued just stops and leaves the composer alone', async () => {
    const { queue, streaming, drafts, log } = setup();
    streaming.add('a');
    drafts.setText('a', 'typing');
    await queue.stop('a');
    expect(log).toEqual(['stop a']);
    expect(drafts.get('a').text).toBe('typing');
  });

  test('send now stops the reply, sends once it has ended, and the queue follows after', async () => {
    const { queue, streaming, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('queued'));
    await queue.sendNow('a', message('urgent', [file('u')]));
    expect(log).toEqual(['stop a']);
    expect(texts('a')).toEqual(['queued']);

    await finish('a', 'stopped');
    expect(log).toEqual(['stop a', 'send a: urgent +u']);
    expect(texts('a')).toEqual(['queued']);
    await finish('a', 'complete');
    expect(log).toEqual(['stop a', 'send a: urgent +u', 'send a: queued']);
  });

  test('send now while nothing is being written just sends, and a refused one returns to the composer', async () => {
    const { queue, log } = setup();
    await queue.sendNow('a', message('hello'));
    expect(log).toEqual(['send a: hello']);

    const refused = setup({ refuse: true });
    refused.drafts.setText('a', 'newer');
    await refused.queue.sendNow('a', message('hello', [file('h')]));
    expect(refused.drafts.get('a')).toEqual({ text: 'hello\n\nnewer', attachments: [file('h')] });
  });

  test('a queued message main refuses goes back to the front of the queue', async () => {
    const { queue, streaming, log, finish, texts } = setup({ refuse: true });
    streaming.add('a');
    queue.add('a', message('one'));
    queue.add('a', message('two'));
    await finish('a', 'complete');
    expect(log).toEqual(['send a: one']);
    expect(texts('a')).toEqual(['one', 'two']);
    expect(queue.waiting('a')).toBe(true);
  });

  test('remove takes one message out and lets main drop its files', async () => {
    const { queue, streaming, discarded, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('keep'));
    queue.add('a', message('drop', [file('d')]));
    queue.add('a', message('also keep'));
    const [, drop] = queue.get('a');
    queue.remove('a', drop?.id ?? '');
    expect(texts('a')).toEqual(['keep', 'also keep']);
    expect(discarded).toEqual(['d']);
    await finish('a', 'complete');
    expect(log).toEqual(['send a: keep']);
  });

  test('each chat has its own queue, and a reply finishing in one sends nothing in another', async () => {
    const { queue, streaming, drafts, log, finish, texts } = setup();
    streaming.add('a');
    queue.add('a', message('for a'));
    queue.add('b', message('for b'));
    await finish('b', 'complete');
    expect(log).toEqual(['send b: for b']);
    expect(texts('a')).toEqual(['for a']);

    await queue.stop('b');
    expect(drafts.get('a').text).toBe('');
    expect(texts('a')).toEqual(['for a']);
    queue.clear('a');
    expect(texts('a')).toEqual([]);
    await finish('a', 'complete');
    expect(log).toEqual(['send b: for b', 'stop b']);
  });

  test('reads return the same array until that queue changes, and changes notify', () => {
    const { queue } = setup();
    let notified = 0;
    queue.subscribe(() => notified++);
    expect(queue.get('a')).toBe(queue.get('b'));
    queue.add('a', message('x'));
    const first = queue.get('a');
    queue.add('b', message('y'));
    expect(queue.get('a')).toBe(first);
    queue.clear('c');
    expect(notified).toBe(2);
  });
});
