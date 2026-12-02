import { describe, expect, test } from 'vitest';
import type { ChatSummary, MessageSearchHit, Project } from '../../../shared/types';
import type { Action } from '../lib/actions';
import { activeIndex, matchingChats, matchingProjects, namesAction, withoutTitleEchoes } from './palette';

const chat = (id: string, title: string, updatedAt: number, archived = false): ChatSummary => ({
  id,
  title,
  titleIsCustom: false,
  starred: false,
  archived,
  createdAt: 0,
  updatedAt,
});

describe('chats in the palette', () => {
  const known = [
    chat('old', 'Sourdough starter smells odd', 1),
    chat('new', 'Sourdough loaves come out flat', 5),
    chat('other', 'Lisbon in May', 9),
    chat('gone', 'Sourdough archive', 9, true),
  ];

  test('titles holding every word typed, newest first, archived ones left out', () => {
    expect(matchingChats(known, 'sourdough', []).map((c) => c.id)).toEqual(['new', 'old']);
    expect(matchingChats(known, 'FLAT sour', []).map((c) => c.id)).toEqual(['new']);
  });

  test('main’s finds follow without moving the rows already shown, and are not repeated', () => {
    const found = [chat('old', 'Sourdough starter smells odd', 1), chat('far', 'Sourdough in 2025', 0)];
    expect(matchingChats(known, 'sourdough', found).map((c) => c.id)).toEqual(['new', 'old', 'far']);
  });

  test('nothing typed, no chats', () => {
    expect(matchingChats(known, '  ', [])).toEqual([]);
  });

  test('at most six', () => {
    const many = Array.from({ length: 9 }, (_, i) => chat(`c${i}`, `Trip ${i}`, i));
    expect(matchingChats(many, 'trip', [])).toHaveLength(6);
  });
});

describe('the highlighted row', () => {
  test('is the first until the person moves', () => {
    expect(activeIndex(['chat-a', 'message-b'], null)).toBe(0);
  });

  test('stays on the item moved to when results above it arrive', () => {
    expect(activeIndex(['chat-a', 'message-b', 'message-c'], 'message-c')).toBe(2);
    expect(activeIndex(['chat-z', 'chat-a', 'message-b', 'message-c'], 'message-c')).toBe(3);
  });

  test('goes back to the first when the item moved to is gone', () => {
    expect(activeIndex(['chat-a', 'action-lock'], 'message-c')).toBe(0);
  });

  test('is none when there is nothing to choose', () => {
    expect(activeIndex([], null)).toBe(-1);
  });
});

describe('message hits beside chat hits', () => {
  const hit = (chatId: string, role: 'user' | 'assistant', snippet: string): MessageSearchHit => ({
    chatId,
    chatTitle: '',
    messageId: `${chatId}-${role}-${snippet.length}`,
    role,
    snippet,
    highlights: [],
    match: 'both',
    score: 1,
  });
  const listed = [chat('a', 'My sourdough starter smells like nail polish remover and my…', 1)];

  test('the first message of a chat listed above is left out, even when its title was cut short', () => {
    const first = hit('a', 'user', 'My sourdough starter smells like nail polish remover and my loaves come out flat.');
    expect(withoutTitleEchoes([first], listed)).toEqual([]);
  });

  test('replies, later messages and chats not listed stay', () => {
    const kept = [
      hit('a', 'assistant', 'My sourdough starter smells like nail polish remover and my… you said'),
      hit('a', 'user', 'Also, how often should I feed it?'),
      hit('b', 'user', 'My sourdough starter smells like nail polish remover and my loaves'),
    ];
    expect(withoutTitleEchoes(kept, listed)).toEqual(kept);
  });
});

describe('commands named in the query', () => {
  const action = (title: string, keywords: string[] = []): Action => ({ id: title, title, keywords, run: () => {} });
  const actions = [action('Open settings', ['preferences']), action('Lock', ['touch', 'id'])];

  test('the words typed start words of a command’s title', () => {
    expect(namesAction(actions, 'settings')).toBe(true);
    expect(namesAction(actions, 'open set')).toBe(true);
    expect(namesAction(actions, 'LOCK')).toBe(true);
  });

  test('a keyword alone, or a word the title lacks, does not', () => {
    expect(namesAction(actions, 'preferences')).toBe(false);
    expect(namesAction(actions, 'lock code')).toBe(false);
    expect(namesAction([], 'lock')).toBe(false);
  });
});

describe('projects in the palette', () => {
  const project = (id: string, name: string, updatedAt: number): Project => ({
    id,
    name,
    instructions: '',
    chatCount: 0,
    createdAt: 0,
    updatedAt,
  });
  const all = [
    project('garden', 'Garden rebuild', 1),
    project('trip', 'Lisbon trip', 2),
    project('road', 'Road trip to Wales', 3),
  ];

  test('names holding every word typed, those starting with the first word first', () => {
    expect(matchingProjects(all, 'trip').map((p) => p.id)).toEqual(['road', 'trip']);
    expect(matchingProjects(all, 'TRIP lis').map((p) => p.id)).toEqual(['trip']);
    expect(matchingProjects(all, 'lisbon').map((p) => p.id)).toEqual(['trip']);
  });

  test('nothing typed, no projects; at most four', () => {
    expect(matchingProjects(all, ' ')).toEqual([]);
    const many = Array.from({ length: 7 }, (_, i) => project(`p${i}`, `Course ${i}`, i));
    expect(matchingProjects(many, 'course')).toHaveLength(4);
  });
});
