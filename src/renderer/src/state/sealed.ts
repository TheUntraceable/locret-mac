import type { Chat, Id, SealedChatChanged, SealedChatSummary } from '../../../shared/types';
import { setAttachProblem } from '../chat/attach';
import { newChatSettings, withoutWebSearch } from '../chat/chat-settings';
import { toast } from '../components/ui/toast';
import { call, errorCode, errorMessage } from '../ipc';
import { drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import { createStore } from '../lib/store';
import { rememberChat } from './chats';
import { conversations } from './conversations';
import { incognito } from './incognito';
import { live } from './live';
import { replyQueue } from './queue';
import { openChat, type Route, ui } from './ui';

interface SealedState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** Newest first, as main lists them: ids and dates, never titles. */
  items: SealedChatSummary[];
  /** The one main holds open; its conversation, draft and queue exist here only while it is. */
  openId: Id | null;
  /** Touch ID is being asked for, to open this chat or (with NEW_CHAT_DRAFT) to seal the new one. */
  asking: Id | null;
  /** Why the last try to open a chat did not, said calmly on that chat's page. */
  notOpened: { chatId: Id; message: string } | null;
}

export const sealed = createStore<SealedState>({
  status: 'idle',
  items: [],
  openId: null,
  asking: null,
  notOpened: null,
});

export const isSealed = (chatId: Id | null) =>
  chatId !== null && (sealed.get().openId === chatId || sealed.get().items.some((item) => item.id === chatId));

export async function loadSealed() {
  sealed.set((state) => ({ ...state, status: 'loading' }));
  try {
    const items = await call('sealed:list');
    sealed.set((state) => ({ ...state, status: 'ready', items }));
  } catch {
    sealed.set((state) => ({ ...state, status: 'error' }));
  }
}

export function applySealedChanged({ chatId, chat }: SealedChatChanged) {
  sealed.set((state) => {
    const rest = state.items.filter((item) => item.id !== chatId);
    const items = chat ? [chat, ...rest].sort((a, b) => b.updatedAt - a.updatedAt) : rest;
    return { ...state, items };
  });
}

/** Everything the page holds of a sealed chat: its messages, draft, queue and reply in progress. */
function forget(chatId: Id) {
  drafts.clear(chatId);
  replyQueue.clear(chatId);
  setAttachProblem(chatId, null);
  conversations.set((state) => {
    if (!state[chatId]) return state;
    const next = { ...state };
    delete next[chatId];
    return next;
  });
  live.set((replies) => {
    const kept = Object.entries(replies).filter(([, reply]) => reply.chatId !== chatId);
    return kept.length === Object.keys(replies).length ? replies : Object.fromEntries(kept);
  });
}

function held(chat: Chat) {
  conversations.set((state) => ({
    ...state,
    [chat.id]: {
      chatId: chat.id,
      chat,
      status: 'loading',
      error: null,
      messages: [],
      olderCursor: null,
      loadingOlder: false,
      focus: null,
    },
  }));
  sealed.set((state) => ({ ...state, openId: chat.id, notOpened: null }));
}

export async function openSealed(chatId: Id) {
  if (sealed.get().openId === chatId || sealed.get().asking) return;
  closeSealed();
  sealed.set((state) => ({ ...state, asking: chatId, notOpened: null }));
  try {
    const chat = await call('sealed:open', { chatId });
    held(chat);
    const page = await call('messages:path', { chatId, limit: 40 });
    conversations.set((state) => {
      const conversation = state[chatId];
      if (!conversation) return state;
      return {
        ...state,
        [chatId]: { ...conversation, status: 'ready', messages: page.messages, olderCursor: page.olderCursor },
      };
    });
  } catch (error) {
    const message =
      errorCode(error) === 'cancelled' ? 'Touch ID was cancelled, so it stays sealed.' : errorMessage(error);
    sealed.set((state) => ({ ...state, notOpened: { chatId, message } }));
  } finally {
    sealed.set((state) => ({ ...state, asking: null }));
  }
}

/** Main writes it and zeroes its key; here every trace of it goes. The page stays, showing it closed. */
export function closeSealed() {
  const { openId } = sealed.get();
  if (openId === null) return;
  sealed.set((state) => ({ ...state, openId: null }));
  forget(openId);
  call('sealed:close').catch(() => {});
}

/** Checked on every navigation: opening another chat, or a new one, closes the sealed one. */
export function leaveSealed(route: Route) {
  const { openId } = sealed.get();
  if (openId !== null && route.name === 'chat' && route.chatId !== openId) closeSealed();
}

export async function sealChat(chatId: Id): Promise<boolean> {
  sealed.set((state) => ({ ...state, asking: chatId }));
  try {
    await call('sealed:seal', { chatId });
    forget(chatId);
    toast('Chat sealed.', { description: 'It opens only with Touch ID or your Mac password now.' });
    return true;
  } catch (error) {
    if (errorCode(error) === 'cancelled') toast('Not sealed. Touch ID was cancelled.');
    else toast('Couldn’t seal the chat.', { description: errorMessage(error), tone: 'danger' });
    return false;
  } finally {
    sealed.set((state) => ({ ...state, asking: null }));
  }
}

export async function unsealChat(chatId: Id) {
  try {
    const chat = await call('sealed:unseal', { chatId });
    sealed.set((state) => ({ ...state, openId: null }));
    conversations.set((state) => {
      const conversation = state[chatId];
      return conversation ? { ...state, [chatId]: { ...conversation, chat } } : state;
    });
    rememberChat(chat);
    toast('Chat unsealed.', { description: 'It is back in Recents, and in search and recall.' });
  } catch (error) {
    toast('Couldn’t unseal the chat.', { description: errorMessage(error), tone: 'danger' });
  }
}

export async function deleteSealed(chatId: Id) {
  try {
    await call('chats:delete', { chatId });
    applySealedChanged({ chatId, change: 'deleted', chat: null });
    if (sealed.get().openId === chatId) sealed.set((state) => ({ ...state, openId: null }));
    forget(chatId);
    const { route } = ui.get();
    if (route.name === 'chat' && route.chatId === chatId) openChat(null);
    toast('Chat deleted.');
  } catch (error) {
    toast('Couldn’t delete the chat.', { description: errorMessage(error), tone: 'danger' });
    throw error;
  }
}

/**
 * The switch on a new chat. Turning it on asks for Touch ID and makes the chat sealed (the one on screen,
 * or a new one with the settings chosen so far), held open by main and stored with its first message.
 * Off, it goes back to being an ordinary new chat. Either way its draft stays with it.
 */
export async function setSealed(chat: Chat | null, on: boolean) {
  if (!on) {
    if (!chat) return;
    try {
      const moved = await call('chats:update', { chatId: chat.id, patch: { sealed: false } });
      sealed.set((state) => ({ ...state, openId: null }));
      conversations.set((state) => {
        const conversation = state[chat.id];
        return conversation ? { ...state, [chat.id]: { ...conversation, chat: moved } } : state;
      });
      rememberChat(moved);
    } catch (error) {
      toast('Couldn’t turn sealed off.', { description: errorMessage(error), tone: 'danger' });
    }
    return;
  }
  sealed.set((state) => ({ ...state, asking: chat?.id ?? NEW_CHAT_DRAFT }));
  try {
    const made = chat
      ? await call('chats:update', { chatId: chat.id, patch: { sealed: true } })
      : await call('chats:create', { settings: withoutWebSearch(newChatSettings.get()), sealed: true });
    incognito.set((state) => ({ ...state, pending: false, chatId: chat?.incognito ? null : state.chatId }));
    held(made);
    conversations.set((state) => {
      const conversation = state[made.id];
      return conversation ? { ...state, [made.id]: { ...conversation, status: 'ready' } } : state;
    });
    if (!chat) {
      newChatSettings.set({});
      drafts.move(NEW_CHAT_DRAFT, made.id);
      openChat(made.id);
    }
  } catch (error) {
    if (errorCode(error) === 'cancelled') toast('Not sealed. Touch ID was cancelled.');
    else toast('Couldn’t seal this chat.', { description: errorMessage(error), tone: 'danger' });
  } finally {
    sealed.set((state) => ({ ...state, asking: null }));
  }
}
