import { describe, expect, test } from 'vitest';
import type { Message, StartedGeneration } from '../../../shared/types';
import { applyStarted, mergeBranchPage, replaceMessage, siblingStep } from './branches';

function message(id: string, parentId: string | null, siblings: string[] = [id], role: Message['role'] = 'user') {
  return {
    id,
    chatId: 'c',
    parentId,
    role,
    content: id,
    reasoning: null,
    status: 'complete',
    error: null,
    createdAt: 0,
    siblings: { ids: siblings, index: siblings.indexOf(id) },
    attachments: [],
    stats: null,
    recall: [],
    savedMemories: [],
    webSearches: [],
  } satisfies Message;
}

// a1 → b1 → c1 → d1, where c1 has a sibling c2 whose branch is c2 → d2 → e2.
const a1 = message('a1', null);
const b1 = message('b1', 'a1', ['b1'], 'assistant');
const c1 = message('c1', 'b1', ['c1', 'c2']);
const d1 = message('d1', 'c1', ['d1'], 'assistant');
const c2 = message('c2', 'b1', ['c1', 'c2']);
const d2 = message('d2', 'c2', ['d2'], 'assistant');
const e2 = message('e2', 'd2');

describe('siblingStep', () => {
  test('steps left and right and stops at the ends', () => {
    expect(siblingStep(c1, 1)).toBe('c2');
    expect(siblingStep(c1, -1)).toBeNull();
    expect(siblingStep(c2, -1)).toBe('c1');
    expect(siblingStep(c2, 1)).toBeNull();
  });
});

describe('mergeBranchPage', () => {
  test('keeps the loaded messages above the switch and replaces everything below it', () => {
    const current = { messages: [a1, b1, c1, d1], olderCursor: null };
    const page = { chatId: 'c', activeLeafId: 'e2', messages: [b1, c2, d2, e2], olderCursor: 'b1' };
    const merged = mergeBranchPage(current, page, 'c2');
    expect(merged.messages.map((m) => m.id)).toEqual(['a1', 'b1', 'c2', 'd2', 'e2']);
    expect(merged.olderCursor).toBeNull();
  });

  test('keeps the older cursor of what was loaded, not of the shorter page', () => {
    const current = { messages: [b1, c1, d1], olderCursor: 'b1' };
    const page = { chatId: 'c', activeLeafId: 'e2', messages: [c2, d2, e2], olderCursor: 'c2' };
    expect(mergeBranchPage(current, page, 'c2').olderCursor).toBe('b1');
  });

  test('switching a root message takes the page as it is', () => {
    const r1 = message('r1', null, ['r1', 'r2']);
    const r2 = message('r2', null, ['r1', 'r2']);
    const reply = message('x', 'r2', ['x'], 'assistant');
    const merged = mergeBranchPage(
      { messages: [r1], olderCursor: null },
      { chatId: 'c', activeLeafId: 'x', messages: [r2, reply], olderCursor: null },
      'r2',
    );
    expect(merged.messages.map((m) => m.id)).toEqual(['r2', 'x']);
  });

  test('when the new branch is longer than a page, shows the page and pages back from it', () => {
    const current = { messages: [a1, b1, c1, d1], olderCursor: null };
    const page = { chatId: 'c', activeLeafId: 'e2', messages: [d2, e2], olderCursor: 'd2' };
    const merged = mergeBranchPage(current, page, 'c2');
    expect(merged.messages.map((m) => m.id)).toEqual(['d2', 'e2']);
    expect(merged.olderCursor).toBe('d2');
  });
});

describe('applyStarted', () => {
  const reply = message('r', 'd1', ['r'], 'assistant');

  test('a send appends the user message and the reply', () => {
    const user = message('u', 'd1');
    const started: StartedGeneration = { generationId: 'g', chatId: 'c', userMessage: user, assistantMessage: reply };
    expect(applyStarted([a1, b1, c1, d1], started, null).map((m) => m.id)).toEqual(['a1', 'b1', 'c1', 'd1', 'u', 'r']);
  });

  test('an edit replaces the edited message and everything after it', () => {
    const edited = message('c3', 'b1', ['c1', 'c2', 'c3']);
    const started: StartedGeneration = { generationId: 'g', chatId: 'c', userMessage: edited, assistantMessage: reply };
    expect(applyStarted([a1, b1, c1, d1], started, 'c1').map((m) => m.id)).toEqual(['a1', 'b1', 'c3', 'r']);
  });

  test('a retry replaces only the retried reply', () => {
    const retried = message('d3', 'c1', ['d1', 'd3'], 'assistant');
    const started: StartedGeneration = { generationId: 'g', chatId: 'c', userMessage: null, assistantMessage: retried };
    expect(applyStarted([a1, b1, c1, d1], started, 'd1').map((m) => m.id)).toEqual(['a1', 'b1', 'c1', 'd3']);
  });
});

describe('replaceMessage', () => {
  test('swaps in the stored message and leaves the array untouched when it is not loaded', () => {
    const final = { ...d1, content: 'final' };
    const list = [a1, d1];
    expect(replaceMessage(list, final)[1]?.content).toBe('final');
    expect(replaceMessage([a1], final)).toEqual([a1]);
  });
});
