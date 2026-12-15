import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { RequestChannel } from '../../../shared/contract';
import type { Chat, ChatSettings, InstalledModel } from '../../../shared/types';
import { changeChatSettings, chosenModel, DEFAULT_CHAT_SETTINGS, newChatSettings, thinkingOn } from './chat-settings';

const model = (id: string, reasoning = false): InstalledModel => ({
  id,
  kind: 'chat',
  repoId: `org/${id}`,
  fileName: `${id}.gguf`,
  displayName: id,
  sizeBytes: 1,
  quantization: null,
  vision: false,
  audio: false,
  reasoning,
  maxContextLength: null,
  installedAt: 0,
});

const installed = [model('a'), model('b', true), model('c')];
const settings = (extra: Partial<ChatSettings> = {}): ChatSettings => ({ ...DEFAULT_CHAT_SETTINGS, ...extra });

describe('chosenModel', () => {
  test('follows main: the chat’s model, then the default, then the one loaded', () => {
    expect(chosenModel(settings({ modelId: 'c' }), 'b', 'a', installed)).toEqual({
      model: installed[2],
      implicit: false,
    });
    expect(chosenModel(settings(), 'b', 'a', installed)).toEqual({ model: installed[1], implicit: false });
    expect(chosenModel(settings(), null, 'a', installed)).toEqual({ model: installed[0], implicit: false });
  });

  test('a default or loaded model that is no longer installed is passed over', () => {
    expect(chosenModel(settings(), 'gone', 'c', installed).model?.id).toBe('c');
  });

  test('when main would find no model, the first installed is shown and marked as a guess to pin', () => {
    expect(chosenModel(settings(), null, null, installed)).toEqual({ model: installed[0], implicit: true });
    expect(chosenModel(settings(), null, null, [])).toEqual({ model: null, implicit: false });
  });
});

describe('the thinking control', () => {
  const calls: { channel: RequestChannel; request: unknown }[] = [];
  const chat: Chat = {
    id: 'chat',
    title: 'A chat',
    titleIsCustom: false,
    starred: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    settings: settings(),
    activeLeafId: 'leaf',
  };

  beforeEach(() => {
    calls.length = 0;
    newChatSettings.set({});
    vi.stubGlobal('window', {
      locret: {
        invoke: async (channel: RequestChannel, request: unknown) => {
          calls.push({ channel, request });
          return { ok: true, value: { ...chat, settings: { ...chat.settings, thinking: false } } };
        },
        on: () => () => {},
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  test('thinking is on unless the chat turned it off', () => {
    expect(thinkingOn(settings())).toBe(true);
    expect(thinkingOn(settings({ thinking: null }))).toBe(true);
    expect(thinkingOn(settings({ thinking: false }))).toBe(false);
  });

  test('turning it off in a chat sends only that setting to main', async () => {
    changeChatSettings(chat, { thinking: false });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      channel: 'chats:update',
      request: { chatId: 'chat', patch: { settings: { thinking: false } } },
    });
  });

  test('in a chat not created yet it waits for chats:create', () => {
    changeChatSettings(null, { thinking: false });
    expect(calls).toEqual([]);
    expect(newChatSettings.get()).toEqual({ thinking: false });
  });
});
