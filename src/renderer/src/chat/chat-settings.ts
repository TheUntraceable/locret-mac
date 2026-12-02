import type { Chat, ChatSettings, Id, InstalledModel } from '../../../shared/types';
import { drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import { createStore } from '../lib/store';
import { updateChat } from '../state/chats';
import { createChat } from '../state/conversations';
import { openChat } from '../state/ui';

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

/** The chat's own model, else the default, else the first one installed. */
export function chosenModel(
  settings: ChatSettings,
  defaultModelId: Id | null,
  installed: InstalledModel[],
): InstalledModel | null {
  return (
    installed.find((model) => model.id === settings.modelId) ??
    installed.find((model) => model.id === defaultModelId) ??
    installed[0] ??
    null
  );
}

/**
 * A new chat exists only once something needs it to: a message sent or a file attached. Its draft
 * and chosen settings move to it, and the view switches to it.
 */
export async function ensureChat(chatId: Id | null): Promise<Id | null> {
  if (chatId) return chatId;
  const chat = await createChat(newChatSettings.get());
  if (!chat) return null;
  newChatSettings.set({});
  drafts.move(NEW_CHAT_DRAFT, chat.id);
  openChat(chat.id);
  return chat.id;
}
