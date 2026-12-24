import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { ATTACHMENT_LIMITS, type ChatListFilter, type ChatSettings, type Id, PROJECT_LIMITS } from '../shared/types';
import { type AttachmentHelpers, assertFileSize, prepareAttachment } from './chat/attachments';
import type { Generations } from './chat/generation';
import type { IncognitoChats } from './chat/incognito';
import type { SealedChats } from './chat/sealed';
import type { ChatStore, NewAttachment, StoreKind } from './chat/store';
import { AppError } from './errors';
import type { IpcRouter } from './ipc';
import type { ModelRegistry } from './models/registry';
import type { SearchIndex } from './search/search-index';

export interface ChatServices {
  store: ChatStore;
  incognito: IncognitoChats;
  sealed: SealedChats;
  generations: Generations;
  registry: Pick<ModelRegistry, 'get'>;
  search: Pick<SearchIndex, 'forgetChat' | 'indexMessage'>;
  /** Shows the open dialog over the window; resolves to the chosen paths, empty when cancelled. */
  chooseFiles: () => Promise<string[]>;
  /** Paths to the bundled native/locret-image and native/locret-audio helpers. */
  helpers: AttachmentHelpers;
}

const MAX_TITLE = 200;
const MAX_MESSAGE = 500_000;
const MAX_SYSTEM_PROMPT = 20_000;
export const MAX_INSTRUCTIONS = PROJECT_LIMITS.instructionsChars;
const MAX_ID = 100;
const PAGE_LIMIT = 200;
const INCOGNITO_PROJECT = 'An incognito chat can’t be in a project';
const SEALED_PROJECT = 'A sealed chat can’t be in a project';
const SEALED_LISTED = 'A sealed chat can’t be starred or archived';
const BOTH = 'A chat can’t be both incognito and sealed';
const INCOGNITO_WEB = 'An incognito chat can’t search the web';
const SEALED_WEB = 'A sealed chat can’t search the web';
const FILTERS: readonly ChatListFilter[] = ['recents', 'starred', 'archived'];

export function registerChatHandlers(router: IpcRouter, services: ChatServices): void {
  const { store, incognito, sealed, generations, registry, search } = services;
  const storeFor = (chatId: Id) =>
    incognito.hasChat(chatId) ? incognito.store : sealed.hasChat(chatId) ? sealed.store : store;
  const storeForAttachment = (attachmentId: Id) =>
    incognito.hasAttachment(attachmentId) ? incognito.store : sealed.hasAttachment(attachmentId) ? sealed.store : store;
  const discardIncognito = () => {
    const held = incognito.chatId;
    if (held) generations.cancelChat(held);
    incognito.discard();
  };
  const saved = <T>(target: ChatStore, value: T): T => {
    if (target.sealed) sealed.save();
    return value;
  };
  const refuseWhileReplying = (chatId: Id) => {
    if (generations.active().some((running) => running.chatId === chatId)) {
      throw new AppError('busy', 'A reply is still being written. Stop it or wait for it to finish.');
    }
  };

  router.handle('chats:list', (request) => {
    const filter = field(request, 'filter');
    if (!FILTERS.includes(filter as ChatListFilter)) throw invalid('filter must be recents, starred or archived');
    const cursor = optional(request, 'cursor', (value) => string(value, 'cursor', 1000));
    return store.listChats(filter as ChatListFilter, cursor ?? null, limit(request, 50));
  });
  router.handle('chats:get', (request) => {
    const chatId = id(request, 'chatId');
    return storeFor(chatId).getChat(chatId);
  });
  router.handle('chats:create', async (request) => {
    const patch = chatSettings(field(request, 'settings') ?? {}, registry);
    const settings: ChatSettings = {
      modelId: null,
      systemPrompt: null,
      temperature: null,
      maxTokens: null,
      contextLength: null,
      // Off only when set for this chat: the global switch is read at reply time, so a chat made while it
      // was off recalls once it is back on.
      recallEnabled: true,
      thinking: null,
      // The network is reached only from a chat the owner turned this on for.
      webSearch: false,
      ...patch,
    };
    const projectId = optional(request, 'projectId', (value) => string(value, 'projectId', MAX_ID));
    const wantsIncognito = optional(request, 'incognito', (value) => boolean(value, 'incognito'));
    const wantsSealed = optional(request, 'sealed', (value) => boolean(value, 'sealed'));
    if (wantsIncognito && wantsSealed) throw invalid(BOTH);
    if (projectId !== undefined && (wantsIncognito || wantsSealed)) {
      throw invalid(wantsSealed ? SEALED_PROJECT : INCOGNITO_PROJECT);
    }
    if (settings.webSearch && (wantsIncognito || wantsSealed)) throw invalid(wantsSealed ? SEALED_WEB : INCOGNITO_WEB);
    if (projectId !== undefined) store.getProject(projectId);
    // Starting any new chat leaves the sealed one that was open.
    sealed.close();
    if (wantsSealed) return sealed.create(settings);
    if (!wantsIncognito) return store.createChat(settings, undefined, projectId ?? null);
    discardIncognito();
    return incognito.create(settings);
  });
  router.handle('chats:update', async (request) => {
    const chatId = id(request, 'chatId');
    const patch = field(request, 'patch');
    if (!isObject(patch)) throw invalid('patch must be an object');
    const known = ['title', 'starred', 'archived', 'settings', 'incognito', 'sealed', 'projectId'];
    for (const key of Object.keys(patch)) if (!known.includes(key)) throw invalid(`Unknown chat field ${key}`);
    const title = optional(patch, 'title', (value) => string(value, 'title', MAX_TITLE, true));
    const wantsIncognito = optional(patch, 'incognito', (value) => boolean(value, 'incognito'));
    const wantsSealed = optional(patch, 'sealed', (value) => boolean(value, 'sealed'));
    const starred = optional(patch, 'starred', (value) => boolean(value, 'starred'));
    const archived = optional(patch, 'archived', (value) => boolean(value, 'archived'));
    const projectId = optional(patch, 'projectId', (value) =>
      nullable(value, () => string(value, 'projectId', MAX_ID)),
    );
    const settings = patch.settings === undefined ? undefined : chatSettings(patch.settings, registry);
    if (wantsIncognito && wantsSealed) throw invalid(BOTH);
    let target = storeFor(chatId);
    const before = target.getChat(chatId);
    // Turning one off (incognito: false on an incognito chat) moves the chat into the vault.
    const kind: StoreKind = wantsSealed
      ? 'sealed'
      : wantsIncognito
        ? 'incognito'
        : (wantsSealed === false && target.sealed) || (wantsIncognito === false && target.incognito)
          ? 'vault'
          : target.kind;
    const inProject = projectId === undefined ? Boolean(before.projectId) : projectId !== null;
    if (kind === 'incognito' && inProject) throw invalid(INCOGNITO_PROJECT);
    if (kind === 'sealed' && inProject) throw invalid(SEALED_PROJECT);
    if (kind === 'sealed' && (starred || archived)) throw invalid(SEALED_LISTED);
    if (settings?.webSearch && kind !== 'vault') throw invalid(kind === 'sealed' ? SEALED_WEB : INCOGNITO_WEB);
    if (projectId) store.getProject(projectId);
    if (kind !== target.kind) {
      if (before.activeLeafId !== null) {
        throw invalid(
          kind === 'sealed' || target.sealed
            ? 'Only a new chat can change to or from sealed, before its first message is sent. Use Seal chat instead.'
            : 'Only a new chat can change to or from incognito, before its first message is sent',
        );
      }
      target = await moveNewChat(target, chatId, kind);
    }
    const chat = target.updateChat(chatId, {
      // A blank name hands the title back to the first message.
      ...(title !== undefined ? { title: title.trim() ? title.trim() : null } : {}),
      starred,
      archived,
      settings,
      projectId,
    });
    saved(target, chat);
    if (before.activeLeafId !== null && !target.incognito) {
      const { settings: _settings, activeLeafId: _leaf, ...summary } = chat;
      router.emit('chats:changed', { chatId, change: 'updated', chat: summary });
    }
    return chat;
  });
  router.handle('chats:delete', (request) => {
    const chatId = id(request, 'chatId');
    if (sealed.isSealed(chatId)) {
      generations.cancelChat(chatId);
      sealed.delete(chatId);
      return undefined;
    }
    if (storeFor(chatId).getChat(chatId).incognito) {
      discardIncognito();
      return undefined;
    }
    generations.cancelChat(chatId);
    search.forgetChat(chatId);
    store.deleteChat(chatId);
    router.emit('chats:changed', { chatId, change: 'deleted', chat: null });
    return undefined;
  });

  router.handle('sealed:list', () => sealed.list());
  router.handle('sealed:open', (request) => sealed.open(id(request, 'chatId')));
  router.handle('sealed:close', () => {
    sealed.close();
    return undefined;
  });
  router.handle('sealed:seal', async (request) => {
    const chatId = id(request, 'chatId');
    if (incognito.hasChat(chatId)) throw invalid('An incognito chat can’t be sealed');
    if (sealed.isSealed(chatId)) throw invalid('That chat is sealed already');
    // Any chat's reply, not only this one's: sealing wipes the model server, which would cut it off.
    const refuseDuringAnyReply = () => {
      if (generations.active().length > 0) {
        throw new AppError('busy', 'A reply is still being written. Stop it or wait for it to finish.');
      }
    };
    refuseDuringAnyReply();
    await sealed.seal(chatId, () => {
      refuseDuringAnyReply();
      search.forgetChat(chatId);
    });
    router.emit('chats:changed', { chatId, change: 'deleted', chat: null });
    return undefined;
  });
  router.handle('sealed:unseal', (request) => {
    const chatId = id(request, 'chatId');
    refuseWhileReplying(chatId);
    for (const messageId of sealed.unseal(chatId)) search.indexMessage(messageId);
    const chat = store.getChat(chatId);
    const { settings: _settings, activeLeafId: _leaf, ...summary } = chat;
    if (chat.activeLeafId !== null) router.emit('chats:changed', { chatId, change: 'created', chat: summary });
    return chat;
  });

  router.handle('messages:path', (request) => {
    const before = optional(request, 'before', (value) => string(value, 'before', MAX_ID));
    const chatId = id(request, 'chatId');
    return storeFor(chatId).path(chatId, before ?? null, limit(request, 40));
  });
  router.handle('messages:select-branch', (request) => {
    const chatId = id(request, 'chatId');
    const messageId = id(request, 'messageId');
    const page = limit(request, 40);
    const target = storeFor(chatId);
    const leaf = target.branchLeaf(chatId, messageId);
    const retitled = target.transaction(() => {
      target.setActiveLeaf(chatId, leaf);
      return target.refreshTitle(chatId);
    });
    saved(target, null);
    if (retitled && !target.incognito) {
      router.emit('chats:changed', { chatId, change: 'updated', chat: target.summary(chatId) });
    }
    return target.path(chatId, null, page);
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
    storeFor(chatId).getChat(chatId);
    const paths = await services.chooseFiles();
    if (paths.length > ATTACHMENT_LIMITS.perMessage) {
      throw invalid(`Choose at most ${ATTACHMENT_LIMITS.perMessage} files at a time`);
    }
    // All or nothing: a file that cannot be attached is named in the error and none are added.
    const prepared: NewAttachment[] = [];
    for (const path of paths) {
      const name = basename(path);
      assertFileSize(name, (await stat(path)).size);
      prepared.push(await prepareAttachment(name, '', new Uint8Array(await readFile(path)), services.helpers));
    }
    // Looked up again: the chat may have been left (or the vault locked) while the files were read.
    const target = storeFor(chatId);
    target.getChat(chatId);
    return saved(
      target,
      target.transaction(() => prepared.map((attachment) => target.addAttachment(chatId, attachment))),
    );
  });
  router.handle('attachments:add', async (request) => {
    const chatId = id(request, 'chatId');
    storeFor(chatId).getChat(chatId);
    const bytes = field(request, 'bytes');
    if (!(bytes instanceof Uint8Array)) throw invalid('bytes must be a Uint8Array');
    const attachment = await prepareAttachment(
      string(field(request, 'name'), 'name', 1000, true),
      string(field(request, 'mimeType'), 'mimeType', 200, true),
      bytes,
      services.helpers,
    );
    const target = storeFor(chatId);
    target.getChat(chatId);
    return saved(target, target.addAttachment(chatId, attachment));
  });
  router.handle('attachments:get', (request) => {
    const attachmentId = id(request, 'attachmentId');
    return storeForAttachment(attachmentId).attachmentData(attachmentId);
  });
  router.handle('attachments:remove', (request) => {
    const attachmentId = id(request, 'attachmentId');
    const target = storeForAttachment(attachmentId);
    target.removeUnsentAttachment(attachmentId);
    return saved(target, undefined);
  });

  router.handle('instructions:get', () => ({ text: store.instructions() }));
  router.handle('instructions:set', (request) => {
    const text = string(field(request, 'text'), 'text', MAX_INSTRUCTIONS, true);
    return { text: store.setInstructions(text.trim()) };
  });

  router.handle('projects:list', () => store.listProjects());
  router.handle('projects:create', (request) => {
    const instructions = optional(request, 'instructions', (value) =>
      string(value, 'instructions', MAX_INSTRUCTIONS, true),
    );
    const project = store.createProject(projectName(field(request, 'name')), instructions?.trim() ?? '');
    router.emit('projects:changed', { projectId: project.id, change: 'created', project });
    return project;
  });
  router.handle('projects:update', (request) => {
    const projectId = id(request, 'projectId');
    const patch = field(request, 'patch');
    if (!isObject(patch)) throw invalid('patch must be an object');
    for (const key of Object.keys(patch)) {
      if (key !== 'name' && key !== 'instructions') throw invalid(`Unknown project field ${key}`);
    }
    const name = optional(patch, 'name', projectName);
    const instructions = optional(patch, 'instructions', (value) =>
      string(value, 'instructions', MAX_INSTRUCTIONS, true),
    );
    const project = store.updateProject(projectId, { name, instructions: instructions?.trim() });
    router.emit('projects:changed', { projectId, change: 'updated', project });
    return project;
  });
  router.handle('projects:delete', (request) => {
    const projectId = id(request, 'projectId');
    const deleteChats = optional(request, 'deleteChats', (value) => boolean(value, 'deleteChats')) ?? false;
    store.getProject(projectId);
    const chats = store.projectChats(projectId);
    if (deleteChats) {
      for (const chat of chats) {
        generations.cancelChat(chat.id);
        search.forgetChat(chat.id);
      }
    }
    store.deleteProject(projectId, deleteChats);
    for (const chat of chats) {
      if (!chat.listed) continue;
      router.emit(
        'chats:changed',
        deleteChats
          ? { chatId: chat.id, change: 'deleted', chat: null }
          : { chatId: chat.id, change: 'updated', chat: store.summary(chat.id) },
      );
    }
    router.emit('projects:changed', { projectId, change: 'deleted', project: null });
    return undefined;
  });
  router.handle('projects:chats', (request) => {
    const projectId = id(request, 'projectId');
    store.getProject(projectId);
    const cursor = optional(request, 'cursor', (value) => string(value, 'cursor', 1000));
    return store.listProjectChats(projectId, cursor ?? null, limit(request, 50));
  });

  /**
   * A chat nothing has been sent in yet moves between the vault, incognito and sealed with its settings and
   * the files already added to it, ids kept, so the draft showing them still holds. Returns its new store.
   */
  async function moveNewChat(from: ChatStore, chatId: Id, kind: StoreKind): Promise<ChatStore> {
    const chat = from.getChat(chatId);
    const files = from.unsentAttachments(chatId);
    let to: ChatStore;
    if (kind === 'sealed') {
      await sealed.create(chat.settings, chatId);
      // Touch ID took a while; the chat may have been sent in or left meanwhile.
      if (from.findChat(chatId)?.activeLeafId !== null) {
        sealed.discard(chatId);
        throw new AppError('busy', 'That chat changed while Touch ID was being asked for');
      }
      to = sealed.store;
    } else if (kind === 'incognito') {
      discardIncognito();
      incognito.create(chat.settings, chatId);
      to = incognito.store;
    } else {
      store.createChat(chat.settings, chatId);
      to = store;
    }
    to.transaction(() => {
      for (const file of files) to.addAttachment(chatId, file, file.id);
    });
    if (from.sealed) sealed.discard(chatId);
    else if (from.incognito) incognito.discard();
    else store.deleteChat(chatId);
    return to;
  }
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
    'webSearch',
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
  const webSearch = optional(value, 'webSearch', (raw) => boolean(raw, 'webSearch'));
  if (webSearch !== undefined) settings.webSearch = webSearch;
  return settings;
}

/** One line, trimmed: a name is shown in lists and menus. */
function projectName(value: unknown): string {
  const name = string(value, 'name', PROJECT_LIMITS.nameChars * 2)
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) throw invalid('A project needs a name');
  if (name.length > PROJECT_LIMITS.nameChars) {
    throw invalid(`A project name can be at most ${PROJECT_LIMITS.nameChars} characters`);
  }
  return name;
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
