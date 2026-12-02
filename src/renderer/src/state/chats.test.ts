import { describe, expect, test } from 'vitest';
import type { ChatSummary } from '../../../shared/types';
import { type ChatList, chats, placeChat, rememberChat } from './chats';

const list = (ids: string[], status: ChatList['status'] = 'ready'): ChatList => ({
  ids,
  cursor: null,
  status,
  error: null,
  loadingMore: false,
});

const chat = (flags: Partial<ChatSummary> = {}): ChatSummary => ({
  id: 'c',
  title: 'A chat',
  titleIsCustom: false,
  starred: false,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
  ...flags,
});

describe('placeChat', () => {
  const lists = { recents: list(['a', 'c']), starred: list([]), archived: list(['z']) };

  test('starring moves the chat from Recents to Starred, as main lists it', () => {
    const next = placeChat(lists, chat({ starred: true }), 'c');
    expect(next.starred.ids).toEqual(['c']);
    expect(next.recents.ids).toEqual(['a']);
  });

  test('unstarring moves it back to Recents', () => {
    const starred = placeChat(lists, chat({ starred: true }), 'c');
    const next = placeChat(starred, chat({ starred: false }), 'c');
    expect(next.starred.ids).toEqual([]);
    expect(next.recents.ids).toEqual(['c', 'a']);
  });

  test('archiving takes it out of Recents and Starred and into Archived', () => {
    const starred = placeChat(lists, chat({ starred: true }), 'c');
    const next = placeChat(starred, chat({ starred: true, archived: true }), 'c');
    expect(next.recents.ids).toEqual(['a']);
    expect(next.starred.ids).toEqual([]);
    expect(next.archived.ids).toEqual(['c', 'z']);
  });

  test('a list not loaded yet is left alone, to arrive whole from main', () => {
    const next = placeChat({ ...lists, archived: list([], 'idle') }, chat({ archived: true }), 'c');
    expect(next.archived.ids).toEqual([]);
  });

  test('a deleted chat leaves every list', () => {
    const next = placeChat(lists, null, 'c');
    expect(next.recents.ids).toEqual(['a']);
  });

  test('lists that do not change keep their identity, so rows do not re-render', () => {
    const next = placeChat(lists, chat(), 'c');
    expect(next.recents).toBe(lists.recents);
    expect(next.archived).toBe(lists.archived);
  });
});

describe('rememberChat', () => {
  test('a chat nothing was sent in yet is known but stays out of the lists until main announces it', () => {
    chats.set({ byId: {}, lists: { recents: list([]), starred: list([]), archived: list([]) } });
    rememberChat({ ...chat({ id: 'fresh' }), settings: {} as never, activeLeafId: null });
    expect(chats.get().byId.fresh?.title).toBe('A chat');
    expect(chats.get().lists.recents.ids).toEqual([]);
    rememberChat(chat({ id: 'fresh', title: 'First message' }));
    expect(chats.get().lists.recents.ids).toEqual(['fresh']);
  });
});
