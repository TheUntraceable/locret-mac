import type { Chat, ChatChanged, ChatListFilter, ChatPatch, ChatSummary, Id } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore } from '../lib/store';
import { conversations } from './conversations';
import { live } from './live';
import { replyQueue } from './queue';
import { isSealed } from './sealed';
import { openChat, ui } from './ui';

export interface ChatList {
  ids: Id[];
  cursor: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  loadingMore: boolean;
}

interface ChatsState {
  byId: Record<Id, ChatSummary>;
  lists: Record<ChatListFilter, ChatList>;
  /** Each project's chats, by project. */
  projects: Record<Id, ChatList>;
}

const emptyList: ChatList = { ids: [], cursor: null, status: 'idle', error: null, loadingMore: false };
const PAGE = 50;

export const chats = createStore<ChatsState>({
  byId: {},
  lists: { recents: emptyList, starred: emptyList, archived: emptyList },
  projects: {},
});

const summary = ({
  id,
  title,
  titleIsCustom,
  starred,
  archived,
  createdAt,
  updatedAt,
  projectId = null,
}: ChatSummary): ChatSummary => ({ id, title, titleIsCustom, starred, archived, createdAt, updatedAt, projectId });

function place<K extends string>(lists: Record<K, ChatList>, member: (key: K) => boolean, chatId: Id) {
  const next = { ...lists };
  for (const key of Object.keys(lists) as K[]) {
    const list = lists[key];
    const has = list.ids.includes(chatId);
    if (member(key) && !has && list.status === 'ready') next[key] = { ...list, ids: [chatId, ...list.ids] };
    if (!member(key) && has) next[key] = { ...list, ids: list.ids.filter((id) => id !== chatId) };
  }
  return next;
}

/**
 * Puts a chat in the lists its flags say it belongs to and takes it out of the others, as main files
 * them: a starred chat is in Starred only, and one in a project is under its project instead of Recents.
 * Lists not loaded yet are left alone; they will come from main whole.
 */
export function placeChat(lists: ChatsState['lists'], chat: ChatSummary | null, chatId: Id): ChatsState['lists'] {
  const member: Record<ChatListFilter, boolean> = {
    recents: chat !== null && !chat.archived && !chat.starred && !chat.projectId,
    starred: Boolean(chat?.starred && !chat.archived),
    archived: Boolean(chat?.archived),
  };
  return place(lists, (filter) => member[filter], chatId);
}

/** The same for projects' lists: a chat is under its project, starred or not, unless it is archived. */
export function placeInProjects(
  lists: ChatsState['projects'],
  chat: ChatSummary | null,
  chatId: Id,
): ChatsState['projects'] {
  return place(lists, (projectId) => Boolean(chat && !chat.archived && chat.projectId === projectId), chatId);
}

function setList(filter: ChatListFilter, patch: Partial<ChatList>) {
  chats.set((state) => ({ ...state, lists: { ...state.lists, [filter]: { ...state.lists[filter], ...patch } } }));
}

function setProjectList(projectId: Id, patch: Partial<ChatList>) {
  chats.set((state) => ({
    ...state,
    projects: { ...state.projects, [projectId]: { ...(state.projects[projectId] ?? emptyList), ...patch } },
  }));
}

export async function loadProjectChats(projectId: Id) {
  setProjectList(projectId, { status: 'loading', error: null });
  try {
    const page = await call('projects:chats', { projectId, limit: PAGE });
    chats.set((state) => ({
      ...state,
      byId: { ...state.byId, ...Object.fromEntries(page.items.map((chat) => [chat.id, chat])) },
      projects: {
        ...state.projects,
        [projectId]: {
          ids: page.items.map((chat) => chat.id),
          cursor: page.nextCursor,
          status: 'ready',
          error: null,
          loadingMore: false,
        },
      },
    }));
  } catch (error) {
    setProjectList(projectId, { status: 'error', error: errorMessage(error) });
  }
}

export async function loadMoreProjectChats(projectId: Id) {
  const list = chats.get().projects[projectId];
  if (!list?.cursor || list.loadingMore || list.status !== 'ready') return;
  setProjectList(projectId, { loadingMore: true });
  try {
    const page = await call('projects:chats', { projectId, cursor: list.cursor, limit: PAGE });
    chats.set((state) => {
      const current = state.projects[projectId] ?? emptyList;
      const ids = [...current.ids, ...page.items.map((chat) => chat.id).filter((id) => !current.ids.includes(id))];
      return {
        ...state,
        byId: { ...state.byId, ...Object.fromEntries(page.items.map((chat) => [chat.id, chat])) },
        projects: { ...state.projects, [projectId]: { ...current, ids, cursor: page.nextCursor, loadingMore: false } },
      };
    });
  } catch (error) {
    setProjectList(projectId, { loadingMore: false });
    toast('Couldn’t load more chats.', { description: errorMessage(error), tone: 'danger' });
  }
}

/** A deleted project's list goes; its chats are moved or deleted by their own events. */
export function forgetProjectChats(projectId: Id) {
  chats.set((state) => {
    if (!state.projects[projectId]) return state;
    const projects = { ...state.projects };
    delete projects[projectId];
    return { ...state, projects };
  });
}

export async function loadChatList(filter: ChatListFilter) {
  setList(filter, { status: 'loading', error: null });
  try {
    const page = await call('chats:list', { filter, limit: PAGE });
    chats.set((state) => ({
      ...state,
      byId: { ...state.byId, ...Object.fromEntries(page.items.map((chat) => [chat.id, chat])) },
      lists: {
        ...state.lists,
        [filter]: {
          ids: page.items.map((chat) => chat.id),
          cursor: page.nextCursor,
          status: 'ready',
          error: null,
          loadingMore: false,
        },
      },
    }));
  } catch (error) {
    setList(filter, { status: 'error', error: errorMessage(error) });
  }
}

export async function loadMoreChats(filter: ChatListFilter) {
  const list = chats.get().lists[filter];
  if (!list.cursor || list.loadingMore || list.status !== 'ready') return;
  setList(filter, { loadingMore: true });
  try {
    const page = await call('chats:list', { filter, cursor: list.cursor, limit: PAGE });
    chats.set((state) => {
      const current = state.lists[filter];
      const ids = [...current.ids, ...page.items.map((chat) => chat.id).filter((id) => !current.ids.includes(id))];
      return {
        ...state,
        byId: { ...state.byId, ...Object.fromEntries(page.items.map((chat) => [chat.id, chat])) },
        lists: { ...state.lists, [filter]: { ...current, ids, cursor: page.nextCursor, loadingMore: false } },
      };
    });
  } catch (error) {
    setList(filter, { loadingMore: false });
    toast('Couldn’t load more chats.', { description: errorMessage(error), tone: 'danger' });
  }
}

/** A chat nothing has been sent in yet is known but not listed: main announces it with its first message. */
export function rememberChat(chat: Chat | ChatSummary) {
  if (('incognito' in chat && chat.incognito) || chat.sealed) return;
  const empty = 'activeLeafId' in chat && chat.activeLeafId === null;
  chats.set((state) => ({
    byId: { ...state.byId, [chat.id]: summary(chat) },
    lists: empty ? state.lists : placeChat(state.lists, chat, chat.id),
    projects: empty ? state.projects : placeInProjects(state.projects, chat, chat.id),
  }));
}

export function applyChatChanged(event: ChatChanged) {
  if (event.change === 'deleted' || !event.chat) {
    forgetChat(event.chatId);
    return;
  }
  rememberChat(event.chat);
  conversations.set((state) => {
    const conversation = state[event.chatId];
    if (!conversation?.chat || !event.chat) return state;
    return { ...state, [event.chatId]: { ...conversation, chat: { ...conversation.chat, ...event.chat } } };
  });
}

function forgetChat(chatId: Id) {
  chats.set((state) => {
    const byId = { ...state.byId };
    delete byId[chatId];
    return {
      byId,
      lists: placeChat(state.lists, null, chatId),
      projects: placeInProjects(state.projects, null, chatId),
    };
  });
  conversations.set((state) => {
    if (!state[chatId]) return state;
    const next = { ...state };
    delete next[chatId];
    return next;
  });
  replyQueue.clear(chatId);
  // Deleting a chat ends its reply without a finished event.
  live.set((replies) => {
    const kept = Object.entries(replies).filter(([, reply]) => reply.chatId !== chatId);
    return kept.length === Object.keys(replies).length ? replies : Object.fromEntries(kept);
  });
  const route = ui.get().route;
  // A chat just sealed stays on screen, closed, to be opened again with Touch ID.
  if (route.name === 'chat' && route.chatId === chatId && !isSealed(chatId)) openChat(null);
}

const FAILURES: Record<keyof Omit<ChatPatch, 'incognito' | 'sealed'>, string> = {
  title: 'Couldn’t rename the chat.',
  starred: 'Couldn’t change the star.',
  archived: 'Couldn’t move the chat.',
  settings: 'Couldn’t save the chat settings.',
  projectId: 'Couldn’t move the chat.',
};

/** Shows the change at once and puts things back, with a toast, if main refuses it. */
export async function updateChat(chatId: Id, patch: ChatPatch): Promise<boolean> {
  const before = chats.get();
  const conversationBefore = conversations.get()[chatId];
  const known = conversationBefore?.chat ?? before.byId[chatId];
  if (known) {
    const { settings: _settings, ...flags } = patch;
    rememberChat({ ...known, ...flags });
  }
  if (patch.settings && conversationBefore?.chat) {
    const chat = { ...conversationBefore.chat, settings: { ...conversationBefore.chat.settings, ...patch.settings } };
    conversations.set((state) => ({ ...state, [chatId]: { ...conversationBefore, chat } }));
  }
  try {
    const chat = await call('chats:update', { chatId, patch });
    rememberChat(chat);
    conversations.set((state) => {
      const conversation = state[chatId];
      return conversation ? { ...state, [chatId]: { ...conversation, chat } } : state;
    });
    return true;
  } catch (error) {
    chats.set(before);
    if (conversationBefore) conversations.set((state) => ({ ...state, [chatId]: conversationBefore }));
    const field = (Object.keys(patch)[0] ?? 'settings') as keyof typeof FAILURES;
    toast(FAILURES[field], { description: errorMessage(error), tone: 'danger' });
    return false;
  }
}

export async function archiveChat(chatId: Id, archived: boolean) {
  if (!(await updateChat(chatId, { archived }))) return;
  toast(archived ? 'Chat archived.' : 'Chat moved back to recents.', {
    action: { label: 'Undo', onClick: () => void updateChat(chatId, { archived: !archived }) },
  });
}

/** `name` is the project's, for the toast; the Undo puts the chat back where it was. */
export async function moveChat(chatId: Id, projectId: Id | null, name: string | null) {
  const from = chats.get().byId[chatId]?.projectId ?? null;
  if (from === projectId || !(await updateChat(chatId, { projectId }))) return;
  toast(name ? `Moved to “${name}”.` : 'Moved out of the project.', {
    action: { label: 'Undo', onClick: () => void updateChat(chatId, { projectId: from }) },
  });
}

export async function deleteChat(chatId: Id) {
  try {
    await call('chats:delete', { chatId });
    forgetChat(chatId);
    toast('Chat deleted.');
  } catch (error) {
    toast('Couldn’t delete the chat.', { description: errorMessage(error), tone: 'danger' });
    throw error;
  }
}
