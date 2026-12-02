import { describe, expect, test } from 'vitest';
import type { GenerationDelta } from '../../../shared/types';
import { applyDeltas, createFrameBatcher, endReply, startReply } from './stream';

const delta = (content: string, reasoning = '', messageId = 'm1'): GenerationDelta => ({
  generationId: 'g1',
  chatId: 'c1',
  messageId,
  content,
  reasoning,
});

describe('applyDeltas', () => {
  test('appends content and reasoning in arrival order', () => {
    const started = startReply({}, { generationId: 'g1', chatId: 'c1', messageId: 'm1' });
    const next = applyDeltas(started, [delta('Hel'), delta('lo'), delta(', world')], 0);
    expect(next.m1?.content).toBe('Hello, world');
    expect(next.m1?.reasoning).toBe('');
  });

  test('keeps replies apart by message', () => {
    const next = applyDeltas({}, [delta('a', '', 'm1'), delta('b', '', 'm2'), delta('c', '', 'm1')], 0);
    expect(next.m1?.content).toBe('ac');
    expect(next.m2?.content).toBe('b');
  });

  test('times reasoning from its first delta to the first answer delta', () => {
    let replies = applyDeltas({}, [delta('', 'Let me think')], 1_000);
    replies = applyDeltas(replies, [delta('', ' harder')], 4_000);
    expect(replies.m1?.reasoningEndedAt).toBeNull();
    replies = applyDeltas(replies, [delta('Answer')], 13_000);
    replies = applyDeltas(replies, [delta(' continues')], 15_000);
    expect(replies.m1?.reasoningStartedAt).toBe(1_000);
    expect(replies.m1?.reasoningEndedAt).toBe(13_000);
  });

  test('a reply without reasoning has no reasoning times', () => {
    const replies = applyDeltas({}, [delta('Just an answer')], 5);
    expect(replies.m1?.reasoningStartedAt).toBeNull();
    expect(replies.m1?.reasoningEndedAt).toBeNull();
  });

  test('returns the same object when there is nothing to apply', () => {
    const replies = startReply({}, { generationId: 'g1', chatId: 'c1', messageId: 'm1' });
    expect(applyDeltas(replies, [], 0)).toBe(replies);
  });

  test('does not mutate the previous state', () => {
    const before = startReply({}, { generationId: 'g1', chatId: 'c1', messageId: 'm1', content: 'So far' });
    applyDeltas(before, [delta(' more')], 0);
    expect(before.m1?.content).toBe('So far');
  });

  test('ending a reply removes it', () => {
    const replies = applyDeltas({}, [delta('x')], 0);
    expect(endReply(replies, 'm1')).toEqual({});
  });
});

describe('createFrameBatcher', () => {
  test('flushes everything pushed within one frame in a single call', () => {
    const frames: (() => void)[] = [];
    const flushed: number[][] = [];
    const batcher = createFrameBatcher<number>(
      (items) => flushed.push(items),
      (callback) => frames.push(callback),
    );
    batcher.push(1);
    batcher.push(2);
    batcher.push(3);
    expect(frames).toHaveLength(1);
    expect(flushed).toHaveLength(0);
    frames[0]?.();
    expect(flushed).toEqual([[1, 2, 3]]);
  });

  test('schedules a new frame for items pushed after a flush', () => {
    const frames: (() => void)[] = [];
    const flushed: number[][] = [];
    const batcher = createFrameBatcher<number>(
      (items) => flushed.push(items),
      (callback) => frames.push(callback),
    );
    batcher.push(1);
    frames[0]?.();
    batcher.push(2);
    expect(frames).toHaveLength(2);
    frames[1]?.();
    expect(flushed).toEqual([[1], [2]]);
  });

  test('flushNow delivers pending items at once and the scheduled frame then does nothing', () => {
    const frames: (() => void)[] = [];
    const flushed: number[][] = [];
    const batcher = createFrameBatcher<number>(
      (items) => flushed.push(items),
      (callback) => frames.push(callback),
    );
    batcher.push(7);
    batcher.flushNow();
    frames[0]?.();
    expect(flushed).toEqual([[7]]);
  });
});
