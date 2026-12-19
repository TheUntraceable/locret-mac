import type { Chat, ChatSettings, Id, InstalledModel } from '../../../shared/types';
import { drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import { createStore, useStore } from '../lib/store';
import { updateChat } from '../state/chats';
import { createChat } from '../state/conversations';
import { holdIncognito, incognito } from '../state/incognito';
import { models, useChatModels } from '../state/models';
import { settings as appSettings } from '../state/settings';
import { openChat, ui } from '../state/ui';

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  modelId: null,
  systemPrompt: null,
  temperature: null,
  maxTokens: null,
  contextLength: null,
  recallEnabled: true,
};

/** Settings chosen for a chat that has not been created yet; they go into `chats:create`. */
export const newChatSettings = createStore<Partial<ChatSettings>>({});

export function effectiveSettings(chat: Chat | null, pending: Partial<ChatSettings>): ChatSettings {
  return chat ? chat.settings : { ...DEFAULT_CHAT_SETTINGS, ...pending };
}

export function changeChatSettings(chat: Chat | null, patch: Partial<ChatSettings>) {
  if (chat) void updateChat(chat.id, { settings: patch });
  else newChatSettings.set((pending) => ({ ...pending, ...patch }));
}

export interface ModelChoice {
  model: InstalledModel | null;
  /**
   * Main found no model of its own to use (none chosen for the chat, no default, none loaded), so the
   * one shown is only a guess here and must be made the chat's before sending.
   */
  implicit: boolean;
}

/** The model main will reply with: the chat's own, else the default, else the one loaded; else the first installed. */
export function chosenModel(
  settings: ChatSettings,
  defaultModelId: Id | null,
  loadedModelId: Id | null,
  installed: InstalledModel[],
): ModelChoice {
  for (const id of [settings.modelId, defaultModelId, loadedModelId]) {
    const model = installed.find((candidate) => candidate.id === id);
    if (model) return { model, implicit: false };
  }
  return { model: installed[0] ?? null, implicit: installed.length > 0 };
}

export function useChosenModel(settings: ChatSettings): ModelChoice {
  const installed = useChatModels();
  const defaultModelId = useStore(appSettings, (state) =>
    state.status === 'ready' ? state.value.defaultModelId : null,
  );
  const loadedModelId = useStore(models, (state) => state.runtime?.modelId ?? null);
  return chosenModel(settings, defaultModelId, loadedModelId, installed);
}

/** The project the new chat on screen will be made in, if any. */
export function newChatProject(): Id | null {
  const { route } = ui.get();
  return route.name === 'chat' && route.chatId === null ? (route.projectId ?? null) : null;
}

/** Whether the chosen model thinks before answering in this chat. */
export const thinkingOn = (settings: ChatSettings) => settings.thinking !== false;

export const webSearchOn = (settings: ChatSettings) => settings.webSearch === true;

/** For a chat made incognito or sealed: it never searches the web, and main refuses one that asks to. */
export function withoutWebSearch(settings: Partial<ChatSettings>): Partial<ChatSettings> {
  const { webSearch: _webSearch, ...rest } = settings;
  return rest;
}

/**
 * A new chat exists only once something needs it to: a message sent or a file attached. Its draft,
 * chosen settings and incognito switch move to it, and the view switches to it.
 */
export async function ensureChat(chatId: Id | null, extra: Partial<ChatSettings> = {}): Promise<Id | null> {
  if (chatId) return chatId;
  const projectId = newChatProject();
  const ghost = incognito.get().pending && !projectId;
  const settings = { ...newChatSettings.get(), ...extra };
  const chat = await createChat(ghost ? withoutWebSearch(settings) : settings, ghost, projectId ?? undefined);
  if (!chat) return null;
  if (chat.incognito) holdIncognito(chat.id);
  newChatSettings.set({});
  drafts.move(NEW_CHAT_DRAFT, chat.id);
  openChat(chat.id);
  return chat.id;
}
