import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { ATTACHMENT_LIMITS, type ChatListFilter, type ChatSettings, type Id } from '../shared/types';
import { assertFileSize, prepareAttachment } from './chat/attachments';
import type { Generations } from './chat/generation';
import type { ChatStore, NewAttachment } from './chat/store';
import { AppError } from './errors';
import type { IpcRouter } from './ipc';
import type { ModelRegistry } from './models/registry';
import type { SearchIndex } from './search/search-index';

export interface ChatServices {
  store: ChatStore;
  generations: Generations;
  registry: Pick<ModelRegistry, 'get'>;
  search: Pick<SearchIndex, 'forgetChat'>;
  /** Shows the open dialog over the window; resolves to the chosen paths, empty when cancelled. */
  chooseFiles: () => Promise<string[]>;
}

const MAX_TITLE = 200;
const MAX_MESSAGE = 500_000;
const MAX_SYSTEM_PROMPT = 20_000;
export const MAX_INSTRUCTIONS = 8_000;
const MAX_ID = 100;
const PAGE_LIMIT = 200;
const FILTERS: readonly ChatListFilter[] = ['recents', 'starred', 'archived'];

export function registerChatHandlers(router: IpcRouter, services: ChatServices): void {
  const { store, generations, registry, search } = services;

  router.handle('chats:list', (request) => {
    const filter = field(request, 'filter');
    if (!FILTERS.includes(filter as ChatListFilter)) throw invalid('filter must be recents, starred or archived');
    const cursor = optional(request, 'cursor', (value) => string(value, 'cursor', 1000));
    return store.listChats(filter as ChatListFilter, cursor ?? null, limit(request, 50));
  });
  router.handle('chats:get', (request) => store.getChat(id(request, 'chatId')));
  router.handle('chats:create', (request) => {
    const patch = chatSettings(field(request, 'settings') ?? {}, registry);
    return store.createChat({
      modelId: null,
      systemPrompt: null,
      temperature: null,
      maxTokens: null,
      contextLength: null,
      // Off only when set for this chat: the global switch is read at reply time, so a chat made while it
      // was off recalls once it is back on.
      recallEnabled: true,
      thinking: null,
      ...patch,
    });
  });
  router.handle('chats:update', (request) => {
    const chatId = id(request, 'chatId');
    const patch = field(request, 'patch');
    if (!isObject(patch)) throw invalid('patch must be an object');
    const known = ['title', 'starred', 'archived', 'settings'];
    for (const key of Object.keys(patch)) if (!known.includes(key)) throw invalid(`Unknown chat field ${key}`);
    const title = optional(patch, 'title', (value) => string(value, 'title', MAX_TITLE, true));
    const before = store.getChat(chatId);
    const chat = store.updateChat(chatId, {
      // A blank name hands the title back to the first message.
      ...(title !== undefined ? { title: title.trim() ? title.trim() : null } : {}),
      starred: optional(patch, 'starred', (value) => boolean(value, 'starred')),
      archived: optional(patch, 'archived', (value) => boolean(value, 'archived')),
      settings: patch.settings === undefined ? undefined : chatSettings(patch.settings, registry),
    });
    if (before.activeLeafId !== null) {
      const { settings: _settings, activeLeafId: _leaf, ...summary } = chat;
      router.emit('chats:changed', { chatId, change: 'updated', chat: summary });
    }
    return chat;
  });
  router.handle('chats:delete', (request) => {
    const chatId = id(request, 'chatId');
    store.getChat(chatId);
    generations.cancelChat(chatId);
    search.forgetChat(chatId);
    store.deleteChat(chatId);
    router.emit('chats:changed', { chatId, change: 'deleted', chat: null });
    return undefined;
  });

  router.handle('messages:path', (request) => {
    const before = optional(request, 'before', (value) => string(value, 'before', MAX_ID));
    return store.path(id(request, 'chatId'), before ?? null, limit(request, 40));
  });
  router.handle('messages:select-branch', (request) => {
    const chatId = id(request, 'chatId');
    const messageId = id(request, 'messageId');
    const page = limit(request, 40);
    const leaf = store.branchLeaf(chatId, messageId);
    const retitled = store.transaction(() => {
      store.setActiveLeaf(chatId, leaf);
      return store.refreshTitle(chatId);
    });
    if (retitled) router.emit('chats:changed', { chatId, change: 'updated', chat: store.summary(chatId) });
    return store.path(chatId, null, page);
  });
  router.handle('messages:send', (request) => {
    const { content, attachmentIds } = messageBody(request);
    return generations.send(id(request, 'chatId'), content, attachmentIds);
  });
  router.handle('messages:edit', (request) => {
    const { content, attachmentIds } = messageBody(request);
    return generations.edit(id(request, 'messageId'), content, attachmentIds);
  });
  router.handle('messages:retry', (request) => {
    const modelId = optional(request, 'modelId', (value) => string(value, 'modelId', MAX_ID));
    return generations.retry(id(request, 'messageId'), modelId ?? null);
  });

  router.handle('generation:stop', (request) => {
    generations.stop(id(request, 'generationId'));
    return undefined;
  });
  router.handle('generation:active', () => generations.active());

  router.handle('attachments:pick', async (request) => {
    const chatId = id(request, 'chatId');
    store.getChat(chatId);
    const paths = await services.chooseFiles();
    if (paths.length > ATTACHMENT_LIMITS.perMessage) {
      throw invalid(`Choose at most ${ATTACHMENT_LIMITS.perMessage} files at a time`);
    }
    // All or nothing: a file that cannot be attached is named in the error and none are added.
    const prepared: NewAttachment[] = [];
    for (const path of paths) {
      const name = basename(path);
      assertFileSize(name, (await stat(path)).size);
      prepared.push(await prepareAttachment(name, '', new Uint8Array(await readFile(path))));
    }
    store.getChat(chatId);
    return store.transaction(() => prepared.map((attachment) => store.addAttachment(chatId, attachment)));
  });
  router.handle('attachments:add', async (request) => {
    const chatId = id(request, 'chatId');
    store.getChat(chatId);
    const bytes = field(request, 'bytes');
    if (!(bytes instanceof Uint8Array)) throw invalid('bytes must be a Uint8Array');
    const attachment = await prepareAttachment(
      string(field(request, 'name'), 'name', 1000, true),
      string(field(request, 'mimeType'), 'mimeType', 200, true),
      bytes,
    );
    store.getChat(chatId);
    return store.addAttachment(chatId, attachment);
  });
  router.handle('attachments:get', (request) => store.attachmentData(id(request, 'attachmentId')));
  router.handle('attachments:remove', (request) => {
    store.removeUnsentAttachment(id(request, 'attachmentId'));
    return undefined;
  });

  router.handle('instructions:get', () => ({ text: store.instructions() }));
  router.handle('instructions:set', (request) => {
    const text = string(field(request, 'text'), 'text', MAX_INSTRUCTIONS, true);
    return { text: store.setInstructions(text.trim()) };
  });
}

function chatSettings(value: unknown, registry: Pick<ModelRegistry, 'get'>): Partial<ChatSettings> {
  if (!isObject(value)) throw invalid('settings must be an object');
  const known: (keyof ChatSettings)[] = [
    'modelId',
    'systemPrompt',
    'temperature',
    'maxTokens',
    'contextLength',
    'recallEnabled',
    'thinking',
  ];
  for (const key of Object.keys(value)) {
    if (!known.includes(key as keyof ChatSettings)) throw invalid(`Unknown chat setting ${key}`);
  }
  const settings: Partial<ChatSettings> = {};
  const modelId = optional(value, 'modelId', (raw) => nullable(raw, () => string(raw, 'modelId', MAX_ID)));
  if (modelId !== undefined) {
    if (modelId !== null && registry.get(modelId)?.kind !== 'chat') {
      throw new AppError('not-found', 'That model is not installed');
    }
    settings.modelId = modelId;
  }
  const systemPrompt = optional(value, 'systemPrompt', (raw) =>
    nullable(raw, () => string(raw, 'systemPrompt', MAX_SYSTEM_PROMPT, true)),
  );
  if (systemPrompt !== undefined) settings.systemPrompt = systemPrompt?.trim() ? systemPrompt : null;
  const temperature = optional(value, 'temperature', (raw) => nullable(raw, () => number(raw, 'temperature', 0, 2)));
  if (temperature !== undefined) settings.temperature = temperature;
  const maxTokens = optional(value, 'maxTokens', (raw) =>
    nullable(raw, () => number(raw, 'maxTokens', 1, 1_048_576, true)),
  );
  if (maxTokens !== undefined) settings.maxTokens = maxTokens;
  const contextLength = optional(value, 'contextLength', (raw) =>
    nullable(raw, () => number(raw, 'contextLength', 512, 1_048_576, true)),
  );
  if (contextLength !== undefined) settings.contextLength = contextLength;
  const recall = optional(value, 'recallEnabled', (raw) => boolean(raw, 'recallEnabled'));
  if (recall !== undefined) settings.recallEnabled = recall;
  const thinking = optional(value, 'thinking', (raw) => nullable(raw, () => boolean(raw, 'thinking')));
  if (thinking !== undefined) settings.thinking = thinking;
  return settings;
}

function messageBody(request: unknown): { content: string; attachmentIds: Id[] } {
  const content = string(field(request, 'content'), 'content', MAX_MESSAGE, true);
  const ids = field(request, 'attachmentIds') ?? [];
  if (!Array.isArray(ids) || ids.length > ATTACHMENT_LIMITS.perMessage) {
    throw invalid(`attachmentIds must be a list of at most ${ATTACHMENT_LIMITS.perMessage} ids`);
  }
  const attachmentIds = ids.map((value) => string(value, 'attachmentIds', MAX_ID));
  if (new Set(attachmentIds).size !== attachmentIds.length) throw invalid('An attachment is listed twice');
  if (!content.trim() && attachmentIds.length === 0) throw invalid('The message is empty');
  return { content, attachmentIds };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(request: unknown, key: string): unknown {
  return isObject(request) ? request[key] : undefined;
}

function optional<T>(request: unknown, key: string, parse: (value: unknown) => T): T | undefined {
  const value = field(request, key);
  return value === undefined ? undefined : parse(value);
}

function nullable<T>(value: unknown, parse: () => T): T | null {
  return value === null ? null : parse();
}

function id(request: unknown, key: string): Id {
  return string(field(request, key), key, MAX_ID);
}

function string(value: unknown, key: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > max) {
    throw invalid(`${key} must be ${allowEmpty ? 'a' : 'a non-empty'} string of at most ${max} characters`);
  }
  return value;
}

function number(value: unknown, key: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw invalid(`${key} must be a number from ${min} to ${max}`);
  }
  if (integer && !Number.isInteger(value)) throw invalid(`${key} must be a whole number`);
  return value;
}

function boolean(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') throw invalid(`${key} must be true or false`);
  return value;
}

function limit(request: unknown, fallback: number): number {
  return optional(request, 'limit', (value) => number(value, 'limit', 1, PAGE_LIMIT, true)) ?? fallback;
}

function invalid(message: string): AppError {
  return new AppError('invalid-request', message);
}
