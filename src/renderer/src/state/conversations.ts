import type { Chat, ChatSettings, Id, Message, StartedGeneration } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { applyStarted, mergeBranchPage, siblingStep } from '../lib/branches';
import { createStore } from '../lib/store';
import { rememberChat } from './chats';
import { generationFor, resumeReply, trackStarted } from './live';
import { replyBegan, stopSpeech } from './speech';

export interface Conversation {
  chatId: Id;
  chat: Chat | null;
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  messages: Message[];
  olderCursor: Id | null;
  loadingOlder: boolean;
  /** A message to bring into view (from search or recall); the nonce repeats a jump to the same one. */
  focus: { messageId: Id; nonce: number } | null;
}

export const conversations = createStore<Record<Id, Conversation>>({});

const PAGE = 40;
let focusNonce = 0;

function patch(chatId: Id, update: Partial<Conversation> | ((conversation: Conversation) => Partial<Conversation>)) {
  conversations.set((state) => {
    const conversation = state[chatId];
    if (!conversation) return state;
    const changes = typeof update === 'function' ? update(conversation) : update;
    return { ...state, [chatId]: { ...conversation, ...changes } };
  });
}

function blank(chatId: Id, chat: Chat | null = null): Conversation {
  return {
    chatId,
    chat,
    status: chat ? 'ready' : 'loading',
    error: null,
    messages: [],
    olderCursor: null,
    loadingOlder: false,
    focus: null,
  };
}

/** Ids of running generations by message, from `generation:active`, until their chat is first opened. */
export const activeGenerations = new Map<Id, Id>();

// A reply already running when this page loaded picks up from what main had stored when the chat
// was read; deltas from then on are appended to it.
function resumeStreaming(chatId: Id, messages: Message[]) {
  for (const message of messages) {
    const generationId = activeGenerations.get(message.id);
    if (message.status !== 'streaming' || !generationId) continue;
    resumeReply(generationId, chatId, message.id, message.content, message.reasoning ?? '');
    activeGenerations.delete(message.id);
  }
}

export async function loadConversation(chatId: Id, { force = false } = {}) {
  const existing = conversations.get()[chatId];
  if (existing && !force && existing.status !== 'error') return;
  conversations.set((state) => ({ ...state, [chatId]: { ...blank(chatId), focus: existing?.focus ?? null } }));
  try {
    const [chat, page] = await Promise.all([
      call('chats:get', { chatId }),
      call('messages:path', { chatId, limit: PAGE }),
    ]);
    rememberChat(chat);
    resumeStreaming(chatId, page.messages);
    patch(chatId, { chat, status: 'ready', messages: page.messages, olderCursor: page.olderCursor });
  } catch (error) {
    patch(chatId, { status: 'error', error: errorMessage(error) });
  }
}

export async function loadOlder(chatId: Id): Promise<boolean> {
  const conversation = conversations.get()[chatId];
  if (!conversation?.olderCursor || conversation.loadingOlder) return false;
  patch(chatId, { loadingOlder: true });
  try {
    const page = await call('messages:path', { chatId, before: conversation.olderCursor, limit: PAGE });
    patch(chatId, (current) => ({
      messages: [...page.messages.filter((m) => !current.messages.some((c) => c.id === m.id)), ...current.messages],
      olderCursor: page.olderCursor,
      loadingOlder: false,
    }));
    return true;
  } catch (error) {
    patch(chatId, { loadingOlder: false });
    toast('Couldn’t load earlier messages.', { description: errorMessage(error), tone: 'danger' });
    return false;
  }
}

const MAX_PAGES_TO_FIND = 25;

/**
 * Brings one message into view: pages back along the shown branch until it appears, and if it is on
 * another branch, makes that branch the one shown, as opening it from search or recall means.
 */
export async function focusMessage(chatId: Id, messageId: Id) {
  await loadConversation(chatId);
  const has = () => conversations.get()[chatId]?.messages.some((message) => message.id === messageId) ?? false;
  for (let pages = 0; !has() && pages < MAX_PAGES_TO_FIND; pages++) {
    if (!(await loadOlder(chatId))) break;
  }
  if (!has()) {
    try {
      const page = await call('messages:select-branch', { chatId, messageId, limit: PAGE });
      patch(chatId, { messages: page.messages, olderCursor: page.olderCursor });
    } catch (error) {
      toast('Couldn’t find that message.', { description: errorMessage(error), tone: 'danger' });
      return;
    }
  }
  patch(chatId, { focus: { messageId, nonce: ++focusNonce } });
}

export async function switchVersion(chatId: Id, message: Message, step: -1 | 1) {
  const target = siblingStep(message, step);
  if (!target) return;
  try {
    const page = await call('messages:select-branch', { chatId, messageId: target, limit: PAGE });
    patch(chatId, (current) => mergeBranchPage(current, page, target));
    const chat = conversations.get()[chatId]?.chat;
    if (chat) patch(chatId, { chat: { ...chat, activeLeafId: page.activeLeafId } });
  } catch (error) {
    toast('Couldn’t switch versions.', { description: errorMessage(error), tone: 'danger' });
  }
}

export async function createChat(
  settings: Partial<ChatSettings>,
  incognito = false,
  projectId?: Id,
): Promise<Chat | null> {
  try {
    const chat = await call('chats:create', { settings, incognito, ...(projectId ? { projectId } : {}) });
    conversations.set((state) => ({ ...state, [chat.id]: blank(chat.id, chat) }));
    rememberChat(chat);
    return chat;
  } catch (error) {
    toast('Couldn’t start a new chat.', { description: errorMessage(error), tone: 'danger' });
    return null;
  }
}

function started(chatId: Id, result: StartedGeneration, replaces: Id | null, queued = false) {
  patch(chatId, (current) => ({
    messages: applyStarted(current.messages, result, replaces),
    chat: current.chat && { ...current.chat, activeLeafId: result.assistantMessage.id },
  }));
  trackStarted(result);
  replyBegan(chatId, result.assistantMessage.id, queued);
}

/** `queued`: it waited for the reply before it, which may still be being read aloud. */
export async function sendMessage(chatId: Id, content: string, attachmentIds: Id[], queued = false): Promise<boolean> {
  try {
    started(chatId, await call('messages:send', { chatId, content, attachmentIds }), null, queued);
    return true;
  } catch (error) {
    toast('Couldn’t send your message.', { description: errorMessage(error), tone: 'danger' });
    return false;
  }
}

export async function editMessage(chatId: Id, messageId: Id, content: string, attachmentIds: Id[]) {
  try {
    started(chatId, await call('messages:edit', { messageId, content, attachmentIds }), messageId);
    return true;
  } catch (error) {
    toast('Couldn’t save your edit.', { description: errorMessage(error), tone: 'danger' });
    return false;
  }
}

export async function retryMessage(chatId: Id, messageId: Id, modelId?: Id) {
  try {
    started(chatId, await call('messages:retry', { messageId, modelId }), messageId);
    // Main makes the model chosen for a retry the chat's model from then on.
    if (modelId) {
      patch(chatId, (current) => ({
        chat: current.chat && { ...current.chat, settings: { ...current.chat.settings, modelId } },
      }));
    }
  } catch (error) {
    toast('Couldn’t retry.', { description: errorMessage(error), tone: 'danger' });
  }
}

export async function stopGeneration(chatId: Id) {
  stopSpeech();
  const generationId = generationFor(chatId);
  if (!generationId) return;
  try {
    await call('generation:stop', { generationId });
  } catch (error) {
    toast('Couldn’t stop the reply.', { description: errorMessage(error), tone: 'danger' });
  }
}
