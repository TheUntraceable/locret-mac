import { describe, expect, test } from 'vitest';
import type { ChatSummary } from '../../../shared/types';
import { type ChatList, chats, placeChat, placeInProjects, rememberChat } from './chats';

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

describe('a chat in a project', () => {
  const lists = { recents: list(['a', 'c']), starred: list(['s']), archived: list([]) };
  const projects = { trip: list(['t']), course: list([]), unloaded: list([], 'idle') };
  const both = (chatProjects: typeof projects, summary: ChatSummary | null) => ({
    lists: placeChat(lists, summary, 'c'),
    projects: placeInProjects(chatProjects, summary, 'c'),
  });

  test('moving it into a project takes it out of Recents and puts it under the project', () => {
    const next = both(projects, chat({ projectId: 'trip' }));
    expect(next.lists.recents.ids).toEqual(['a']);
    expect(next.projects.trip?.ids).toEqual(['c', 't']);
    expect(next.projects.course).toBe(projects.course);
  });

  test('moving it between projects takes it from one to the other', () => {
    const inTrip = placeInProjects(projects, chat({ projectId: 'trip' }), 'c');
    const next = placeInProjects(inTrip, chat({ projectId: 'course' }), 'c');
    expect(next.trip?.ids).toEqual(['t']);
    expect(next.course?.ids).toEqual(['c']);
  });

  test('moving it out puts it back in Recents', () => {
    const inTrip = both(projects, chat({ projectId: 'trip' }));
    const lists2 = placeChat(inTrip.lists, chat({ projectId: null }), 'c');
    const projects2 = placeInProjects(inTrip.projects, chat({ projectId: null }), 'c');
    expect(lists2.recents.ids).toEqual(['c', 'a']);
    expect(projects2.trip?.ids).toEqual(['t']);
  });

  test('starred, it is in Starred and still under its project, and not in Recents', () => {
    const next = both(projects, chat({ projectId: 'trip', starred: true }));
    expect(next.lists.starred.ids).toEqual(['c', 's']);
    expect(next.lists.recents.ids).toEqual(['a']);
    expect(next.projects.trip?.ids).toEqual(['c', 't']);
  });

  test('archived, it leaves its project’s list for Archived', () => {
    const inTrip = placeInProjects(projects, chat({ projectId: 'trip' }), 'c');
    const next = placeInProjects(inTrip, chat({ projectId: 'trip', archived: true }), 'c');
    expect(next.trip?.ids).toEqual(['t']);
    expect(placeChat(lists, chat({ projectId: 'trip', archived: true }), 'c').archived.ids).toEqual(['c']);
  });

  test('a project list not loaded yet is left alone, and a deleted chat leaves every project', () => {
    expect(placeInProjects(projects, chat({ projectId: 'unloaded' }), 'c').unloaded?.ids).toEqual([]);
    const inTrip = placeInProjects(projects, chat({ projectId: 'trip' }), 'c');
    expect(placeInProjects(inTrip, null, 'c').trip?.ids).toEqual(['t']);
  });
});

describe('rememberChat', () => {
  test('a chat nothing was sent in yet is known but stays out of the lists until main announces it', () => {
    chats.set({ byId: {}, lists: { recents: list([]), starred: list([]), archived: list([]) }, projects: {} });
    rememberChat({ ...chat({ id: 'fresh' }), settings: {} as never, activeLeafId: null });
    expect(chats.get().byId.fresh?.title).toBe('A chat');
    expect(chats.get().lists.recents.ids).toEqual([]);
    rememberChat(chat({ id: 'fresh', title: 'First message' }));
    expect(chats.get().lists.recents.ids).toEqual(['fresh']);
  });

  test('a chat announced in a project goes under it, not in Recents', () => {
    chats.set({
      byId: {},
      lists: { recents: list([]), starred: list([]), archived: list([]) },
      projects: { trip: list([]) },
    });
    rememberChat(chat({ id: 'new', projectId: 'trip' }));
    expect(chats.get().lists.recents.ids).toEqual([]);
    expect(chats.get().projects.trip?.ids).toEqual(['new']);
    expect(chats.get().byId.new?.projectId).toBe('trip');
  });
});
