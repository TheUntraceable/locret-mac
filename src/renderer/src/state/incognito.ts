import type { Chat, Id } from '../../../shared/types';
import { setAttachProblem } from '../chat/attach';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import { createStore } from '../lib/store';
import { rememberChat } from './chats';
import { conversations } from './conversations';
import { live } from './live';
import { replyQueue } from './queue';
import type { Route } from './ui';

interface IncognitoState {
  /** The new chat on screen, not created yet, will be incognito. */
  pending: boolean;
  /** The incognito chat main holds; there is at most one. */
  chatId: Id | null;
  /** Where the person asked to go from an incognito chat with something in it, until they confirm. */
  leaving: Route | null;
}

export const incognito = createStore<IncognitoState>({ pending: false, chatId: null, leaving: null });

/** The switch on a new chat: before anything exists it is only a choice; after, main moves the chat. */
export async function setIncognito(chat: Chat | null, on: boolean) {
  if (!chat) {
    incognito.set((state) => ({ ...state, pending: on }));
    return;
  }
  try {
    const moved = await call('chats:update', { chatId: chat.id, patch: { incognito: on } });
    incognito.set((state) => ({ ...state, pending: false, chatId: on ? moved.id : null }));
    conversations.set((state) => {
      const conversation = state[chat.id];
      return conversation ? { ...state, [chat.id]: { ...conversation, chat: moved } } : state;
    });
    rememberChat(moved);
  } catch (error) {
    toast(on ? 'Couldn’t make this chat incognito.' : 'Couldn’t turn incognito off.', {
      description: errorMessage(error),
      tone: 'danger',
    });
  }
}

/** Once main has created the incognito chat the pending choice asked for. */
export const holdIncognito = (chatId: Id) => incognito.set((state) => ({ ...state, pending: false, chatId }));

function hasContent(chatId: Id | null): boolean {
  const draft = drafts.get(chatId ?? NEW_CHAT_DRAFT);
  if (draft.text.trim() || draft.attachments.length > 0) return true;
  if (chatId === null) return false;
  return (conversations.get()[chatId]?.messages.length ?? 0) > 0 || replyQueue.get(chatId).length > 0;
}

/**
 * Checked before every navigation. Opening any other chat, or a new one, leaves the incognito chat and so
 * discards it; Models and Settings do not, so a model or the instructions can be changed and the chat
 * picked up again. With anything in it the person confirms first. Returns whether navigation must wait.
 */
export function holdNavigation(route: Route): boolean {
  const { pending, chatId } = incognito.get();
  // A new chat in a project is not the incognito one: no incognito chat is ever in a project.
  const staying = route.name === 'chat' && route.chatId === chatId && !route.projectId;
  if ((!pending && chatId === null) || route.name !== 'chat' || staying) return false;
  if (hasContent(chatId)) {
    incognito.set((state) => ({ ...state, leaving: route }));
    return true;
  }
  discardIncognito();
  return false;
}

export const stayIncognito = () => incognito.set((state) => ({ ...state, leaving: null }));

/** Forgets the incognito chat here and in main, with its draft and queue: nothing of it is kept anywhere. */
export function discardIncognito() {
  const { chatId } = incognito.get();
  incognito.set({ pending: false, chatId: null, leaving: null });
  drafts.clear(chatId ?? NEW_CHAT_DRAFT);
  if (chatId === null) return;
  replyQueue.clear(chatId);
  setAttachProblem(chatId, null);
  conversations.set((state) => {
    const next = { ...state };
    delete next[chatId];
    return next;
  });
  live.set((replies) => Object.fromEntries(Object.entries(replies).filter(([, reply]) => reply.chatId !== chatId)));
  // Main also drops it with the next incognito chat, and at lock and quit.
  call('chats:delete', { chatId }).catch(() => {});
}
