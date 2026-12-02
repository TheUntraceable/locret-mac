import { describe, expect, test } from 'vitest';
import type { MemoryItem } from '../../../shared/types';
import { memoryLength, placeMemory } from './memory-list';

const memory = (id: string, createdAt: number, text = id): MemoryItem => ({
  id,
  text,
  source: 'user',
  chatId: null,
  messageId: null,
  createdAt,
  updatedAt: createdAt,
});

describe('placing a memory in the list', () => {
  const list = [memory('b', 20), memory('a', 10)];

  test('a new one goes first, as main lists newest first', () => {
    expect(placeMemory(list, memory('c', 30)).map((m) => m.id)).toEqual(['c', 'b', 'a']);
  });

  test('one main already had (a duplicate) is not listed twice', () => {
    expect(placeMemory(list, memory('a', 10)).map((m) => m.id)).toEqual(['b', 'a']);
  });

  test('an edited one keeps its place', () => {
    const edited = { ...memory('a', 10, 'changed'), updatedAt: 99 };
    expect(placeMemory(list, edited)).toEqual([list[0], edited]);
  });
});

test('length is counted the way main counts it', () => {
  expect(memoryLength('  I live   in\nPorto  ')).toBe('I live in Porto'.length);
});
