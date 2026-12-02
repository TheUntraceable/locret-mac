import { randomUUID } from 'node:crypto';
import type { EventChannel, EventMap } from '../../shared/contract';
import type {
  ActiveGeneration,
  AttachmentKind,
  Chat,
  Id,
  MessageStats,
  MessageStatus,
  ModelRuntimeState,
  Settings,
  StartedGeneration,
} from '../../shared/types';
import { AppError } from '../errors';
import type { ModelRecord } from '../models/registry';
import type { ChatStats, ModelRuntime } from '../runtime/types';
import { buildPrompt } from './prompt';
import type { ChatStore } from './store';

export interface GenerationOptions {
  store: ChatStore;
  runtime: ModelRuntime;
  models: { get(modelId: Id): ModelRecord | null };
  settings: { get(): Settings };
  autoLock: { hold(): () => void };
  /** The vault's session number; it changes on every lock and unlock. */
  session: () => number;
  emit: <E extends EventChannel>(event: E, payload: EventMap[E]) => void;
  /** At most one delta event per interval: the renderer repaints per event, not per token. */
  deltaIntervalMs?: number;
  /** How often the partial reply is written, bounding what a crash can lose. */
  saveIntervalMs?: number;
}

interface Running {
  id: Id;
  chatId: Id;
  messageId: Id;
  /** The user message being answered: the end of the path the model sees. */
  promptLeafId: Id;
  model: ModelRecord;
  settings: Chat['settings'];
  session: number;
  abort: AbortController;
  stopRequested: boolean;
  /** Set once the outcome is stored (or must never be): nothing about this reply is written or sent after. */
  closed: boolean;
  release: () => void;
  content: string;
  reasoning: string;
  unsentContent: string;
  unsentReasoning: string;
  contentChunks: number;
  reasoningChunks: number;
  flushTimer: NodeJS.Timeout | null;
  lastFlushAt: number;
  lastSaveAt: number;
  startedAt: number;
  requestAt: number | null;
  firstTokenAt: number | null;
  promptTokens: number;
  omitted: number;
  stats: ChatStats | null;
}

interface UserTurn {
  parentId: Id | null;
  content: string;
  attachmentIds: Id[];
}

const DEFAULT_REPLY_RESERVE = 4096;

/** Room kept for the reply: the chat's max tokens if set, else a quarter of the context; never over half. */
export function replyReserve(contextLength: number, maxTokens: number | null): number {
  const wanted = maxTokens ?? Math.min(DEFAULT_REPLY_RESERVE, Math.max(256, Math.floor(contextLength / 4)));
  return Math.min(wanted, Math.floor(contextLength / 2));
}

/**
 * Writes replies, one at a time across the app (there is one model slot). Requests return as soon as
 * the messages are stored; the reply streams by events and is stored as it goes.
 */
export class Generations {
  #running: Running | null = null;
  readonly #deltaIntervalMs: number;
  readonly #saveIntervalMs: number;

  constructor(private readonly options: GenerationOptions) {
    this.#deltaIntervalMs = options.deltaIntervalMs ?? 50;
    this.#saveIntervalMs = options.saveIntervalMs ?? 1000;
  }

  active(): ActiveGeneration[] {
    const running = this.#running;
    return running && !running.closed
      ? [{ generationId: running.id, chatId: running.chatId, messageId: running.messageId }]
      : [];
  }

  send(chatId: Id, content: string, attachmentIds: Id[]): StartedGeneration {
    const { store } = this.options;
    const chat = store.getChat(chatId);
    const model = this.#prepare(chat, null);
    const files = store.attachmentsFor(chatId, attachmentIds, null);
    this.#refuseImages(model, [...store.imagesOnPath(chat.activeLeafId), ...imageNames(files)]);
    return this.#start(chat, model, { parentId: chat.activeLeafId, content, attachmentIds }, null, null);
  }

  edit(messageId: Id, content: string, attachmentIds: Id[]): StartedGeneration {
    const { store } = this.options;
    const original = store.getMessage(messageId);
    if (original.role !== 'user') throw new AppError('invalid-request', 'Only your own messages can be edited');
    const chat = store.getChat(original.chatId);
    const model = this.#prepare(chat, null);
    const files = store.attachmentsFor(chat.id, attachmentIds, original.id);
    this.#refuseImages(model, [...store.imagesOnPath(original.parentId), ...imageNames(files)]);
    return this.#start(chat, model, { parentId: original.parentId, content, attachmentIds }, null, null);
  }

  retry(messageId: Id, modelId: Id | null): StartedGeneration {
    const { store, models } = this.options;
    const original = store.getMessage(messageId);
    if (original.role !== 'assistant' || original.parentId === null) {
      throw new AppError('invalid-request', 'Only replies can be retried');
    }
    if (modelId !== null && models.get(modelId)?.kind !== 'chat') {
      throw new AppError('not-found', 'That model is not installed');
    }
    const chat = store.getChat(original.chatId);
    const model = this.#prepare(chat, modelId);
    this.#refuseImages(model, store.imagesOnPath(original.parentId));
    return this.#start(chat, model, null, original.parentId, modelId);
  }

  /** Stopping a reply that already ended is not an error: the click and the end can cross. */
  stop(generationId: Id): void {
    const running = this.#running;
    if (!running || running.id !== generationId || running.closed) return;
    running.stopRequested = true;
    running.abort.abort();
  }

  /** Before a chat is deleted: its reply ends without writing anything more. */
  cancelChat(chatId: Id): void {
    const running = this.#running;
    if (!running || running.chatId !== chatId) return;
    running.closed = true;
    running.abort.abort();
    this.#close(running);
  }

  /**
   * Registered with vault.onLock, so it runs synchronously before the database closes: the reply so far
   * is stored as stopped from memory, and the loop, which resumes only after the lock, finds itself closed.
   */
  onLock(): void {
    const running = this.#running;
    if (!running || running.closed) return;
    running.closed = true;
    running.abort.abort();
    try {
      this.options.store.finishMessage(running.messageId, {
        content: running.content,
        reasoning: running.reasoning,
        status: 'stopped',
        error: null,
        stats: this.#stats(running, 'stopped'),
      });
    } catch (error) {
      console.error('Could not store the reply in progress at lock', error);
    }
    this.#close(running);
  }

  #prepare(chat: Chat, override: Id | null): ModelRecord {
    if (this.#running && !this.#running.closed) {
      throw new AppError('busy', 'A reply is still being written. Stop it or wait for it to finish.');
    }
    const { models, settings, runtime } = this.options;
    const candidates = [override, chat.settings.modelId, settings.get().defaultModelId, runtime.state().modelId];
    for (const modelId of candidates) {
      const record = modelId ? models.get(modelId) : null;
      if (record?.kind === 'chat') return record;
    }
    throw new AppError(
      'unavailable',
      'No model to reply with. Download a chat model, or choose one for this chat or as the default in Settings.',
    );
  }

  #refuseImages(model: ModelRecord, images: string[]): void {
    if (images.length === 0 || model.projector !== null) return;
    const names = images.map((name) => `“${name}”`).join(', ');
    throw new AppError(
      'invalid-request',
      `${model.displayName} cannot see images, and this conversation has ${images.length === 1 ? 'one' : 'some'} ` +
        `(${names}). Choose a model with vision for this chat, or start a new chat.`,
    );
  }

  #start(
    chat: Chat,
    model: ModelRecord,
    user: UserTurn | null,
    replyParent: Id | null,
    newModelId: Id | null,
  ): StartedGeneration {
    const { store } = this.options;
    const { userMessageId, assistantId, promptLeafId } = store.transaction(() => {
      if (newModelId) store.setChatModel(chat.id, newModelId);
      let parentId = replyParent;
      let userMessageId: Id | null = null;
      if (user) {
        userMessageId = store.insertMessage({
          chatId: chat.id,
          parentId: user.parentId,
          role: 'user',
          content: user.content,
          status: 'complete',
        });
        store.attach(userMessageId, user.attachmentIds);
        parentId = userMessageId;
      }
      if (parentId === null) throw new AppError('internal', 'A reply needs a message to answer');
      const assistantId = store.insertMessage({
        chatId: chat.id,
        parentId,
        role: 'assistant',
        content: '',
        status: 'streaming',
      });
      store.setActiveLeaf(chat.id, assistantId);
      store.refreshTitle(chat.id);
      store.touch(chat.id);
      return { userMessageId, assistantId, promptLeafId: parentId };
    });

    const now = performance.now();
    const running: Running = {
      id: randomUUID(),
      chatId: chat.id,
      messageId: assistantId,
      promptLeafId,
      model,
      settings: store.getChat(chat.id).settings,
      session: this.options.session(),
      abort: new AbortController(),
      stopRequested: false,
      closed: false,
      release: this.options.autoLock.hold(),
      content: '',
      reasoning: '',
      unsentContent: '',
      unsentReasoning: '',
      contentChunks: 0,
      reasoningChunks: 0,
      flushTimer: null,
      lastFlushAt: 0,
      lastSaveAt: now,
      startedAt: now,
      requestAt: null,
      firstTokenAt: null,
      promptTokens: 0,
      omitted: 0,
      stats: null,
    };
    this.#running = running;

    // A chat appears in the sidebar with its first message; until then it was never announced.
    this.options.emit('chats:changed', {
      chatId: chat.id,
      change: chat.activeLeafId === null ? 'created' : 'updated',
      chat: store.summary(chat.id),
    });
    const started: StartedGeneration = {
      generationId: running.id,
      chatId: chat.id,
      userMessage: userMessageId ? store.getMessage(userMessageId) : null,
      assistantMessage: store.getMessage(assistantId),
    };
    void this.#run(running);
    return started;
  }

  async #run(running: Running): Promise<void> {
    const { runtime, store } = this.options;
    try {
      await this.#ensureLoaded(running);
      if (this.#over(running)) return;
      if (running.abort.signal.aborted) {
        this.#finish(running, 'stopped', null);
        return;
      }
      const capabilities = runtime.capabilities();
      if (!capabilities) throw new AppError('unavailable', 'The model was unloaded before the reply started');
      const turns = store.turns(running.promptLeafId);
      if (!capabilities.vision && turns.some((turn) => turn.attachments.some((file) => file.kind === 'image'))) {
        throw new AppError('invalid-request', `${running.model.displayName} cannot see images in this conversation`);
      }
      const prompt = await buildPrompt(
        { instructions: store.instructions(), systemPrompt: running.settings.systemPrompt, turns },
        async (messages) => (await runtime.countTokens(messages)).tokens,
        {
          contextLength: capabilities.contextLength,
          reserve: replyReserve(capabilities.contextLength, running.settings.maxTokens),
        },
      );
      if (this.#over(running)) return;
      running.promptTokens = prompt.tokens;
      running.omitted = prompt.omitted;
      if (running.abort.signal.aborted) {
        this.#finish(running, 'stopped', null);
        return;
      }

      running.requestAt = performance.now();
      for await (const event of runtime.chat({
        messages: prompt.messages,
        temperature: running.settings.temperature ?? undefined,
        maxTokens: running.settings.maxTokens ?? undefined,
        signal: running.abort.signal,
      })) {
        if (this.#over(running)) return;
        if (event.type === 'done') running.stats = event.stats;
        else this.#push(running, event.type, event.text);
      }
      if (this.#over(running)) return;
      const stopReason = running.stats?.stopReason;
      if (!stopReason) throw new AppError('unavailable', 'The model server ended the reply without finishing it');
      // The runtime also reports 'stopped' when something else aborted the request (a model load, the
      // server being restarted); only a stop the user asked for is a stop.
      if (stopReason === 'stopped' && !running.stopRequested) {
        throw new AppError('unavailable', 'The model was unloaded or restarted before the reply finished');
      }
      this.#finish(running, stopReason === 'stopped' ? 'stopped' : 'complete', null);
    } catch (error) {
      if (this.#over(running)) return;
      if (!(error instanceof AppError)) console.error('Reply failed', error);
      this.#finish(
        running,
        'error',
        error instanceof AppError ? error.message : 'Something went wrong while writing the reply',
      );
    } finally {
      this.#close(running);
    }
  }

  /** Uses the loaded model when it is the one needed, else loads it; the UI follows along through models:runtime. */
  async #ensureLoaded(running: Running): Promise<void> {
    const { runtime } = this.options;
    const contextLength = running.settings.contextLength;
    let loads = 0;
    for (;;) {
      if (this.#over(running) || running.abort.signal.aborted) return;
      const state = runtime.state();
      const same =
        state.modelId === running.model.id && (contextLength === null || state.contextLength === contextLength);
      if (same && state.status === 'loaded') return;
      if (same && state.status === 'loading') {
        await this.#nextState(running);
        continue;
      }
      if (loads > 0) throw new AppError('unavailable', state.error ?? 'The model could not be loaded');
      loads++;
      const loaded = await this.#unlessStopped(running, runtime.load(running.model.id, contextLength ?? undefined));
      if (loaded === null) return;
      if (loaded.status === 'error') throw new AppError('unavailable', loaded.error ?? 'The model could not be loaded');
    }
  }

  #nextState(running: Running): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        off();
        running.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const off = this.options.runtime.onState(done);
      running.abort.signal.addEventListener('abort', done, { once: true });
    });
  }

  #unlessStopped(running: Running, loading: Promise<ModelRuntimeState>): Promise<ModelRuntimeState | null> {
    if (running.abort.signal.aborted) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const stopped = () => resolve(null);
      running.abort.signal.addEventListener('abort', stopped, { once: true });
      loading.then(resolve, reject).finally(() => running.abort.signal.removeEventListener('abort', stopped));
    });
  }

  #push(running: Running, kind: 'content' | 'reasoning', text: string): void {
    if (kind === 'content') {
      running.content += text;
      running.unsentContent += text;
      running.contentChunks++;
    } else {
      running.reasoning += text;
      running.unsentReasoning += text;
      running.reasoningChunks++;
    }
    running.firstTokenAt ??= performance.now();
    if (running.flushTimer) return;
    const wait = Math.max(0, running.lastFlushAt + this.#deltaIntervalMs - performance.now());
    running.flushTimer = setTimeout(() => {
      running.flushTimer = null;
      this.#flush(running);
    }, wait);
  }

  #flush(running: Running): void {
    if (this.#over(running) || (!running.unsentContent && !running.unsentReasoning)) return;
    this.options.emit('generation:delta', {
      generationId: running.id,
      chatId: running.chatId,
      messageId: running.messageId,
      content: running.unsentContent,
      reasoning: running.unsentReasoning,
    });
    running.unsentContent = '';
    running.unsentReasoning = '';
    const now = performance.now();
    running.lastFlushAt = now;
    if (now - running.lastSaveAt >= this.#saveIntervalMs) {
      this.options.store.savePartial(running.messageId, running.content, running.reasoning);
      running.lastSaveAt = now;
    }
  }

  #finish(running: Running, status: MessageStatus, error: string | null): void {
    const { store, emit } = this.options;
    this.#flush(running);
    running.closed = true;
    store.finishMessage(running.messageId, {
      content: running.content,
      reasoning: running.reasoning,
      status,
      error,
      stats: this.#stats(running, status),
    });
    if (!store.findChat(running.chatId)) return;
    store.touch(running.chatId);
    emit('chats:changed', { chatId: running.chatId, change: 'updated', chat: store.summary(running.chatId) });
    const message = store.findMessage(running.messageId);
    if (message) emit('generation:finished', { generationId: running.id, chatId: running.chatId, message });
  }

  #stats(running: Running, status: MessageStatus): MessageStats {
    const reported = running.stats;
    const requestAt = running.requestAt ?? running.startedAt;
    const generatingMs = running.firstTokenAt === null ? 0 : performance.now() - running.firstTokenAt;
    // llama-server streams at most one token per chunk and does not report reasoning tokens apart; the
    // answer's chunks are nearly its tokens, and the rest of the reported total is the thinking.
    const counted = running.contentChunks + running.reasoningChunks;
    const completionTokens = reported?.completionTokens ?? counted;
    return {
      modelId: running.model.id,
      modelName: running.model.displayName,
      promptTokens: reported?.promptTokens || running.promptTokens,
      completionTokens,
      reasoningTokens:
        running.reasoningChunks > 0
          ? Math.max(running.reasoningChunks, completionTokens - running.contentChunks)
          : null,
      tokensPerSecond: reported?.tokensPerSecond ?? (generatingMs > 0 ? (counted / generatingMs) * 1000 : 0),
      timeToFirstTokenMs:
        reported?.timeToFirstTokenMs ??
        (running.firstTokenAt === null ? 0 : Math.round(running.firstTokenAt - requestAt)),
      durationMs: reported?.durationMs ?? Math.round(performance.now() - requestAt),
      stopReason:
        status === 'complete'
          ? reported?.stopReason === 'max-tokens'
            ? 'max-tokens'
            : 'end'
          : status === 'stopped'
            ? 'stopped'
            : 'error',
      omittedMessages: running.omitted,
    };
  }

  #over(running: Running): boolean {
    return running.closed || this.options.session() !== running.session;
  }

  #close(running: Running): void {
    if (running.flushTimer) clearTimeout(running.flushTimer);
    running.flushTimer = null;
    running.release();
    if (this.#running === running) this.#running = null;
  }
}

function imageNames(files: { kind: AttachmentKind; name: string }[]): string[] {
  return files.filter((file) => file.kind === 'image').map((file) => file.name);
}
