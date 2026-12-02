import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WebContents, WebFrameMain } from 'electron';
import type { RequestChannel, RequestOf, ResponseOf } from '../../shared/contract';
import type { Id, ModelRuntimeState } from '../../shared/types';
import { Generations } from '../chat/generation';
import { ChatStore } from '../chat/store';
import { registerChatHandlers } from '../chat-handlers';
import { AppError } from '../errors';
import { IpcRouter } from '../ipc';
import type { ModelRecord } from '../models/registry';
import type {
  ChatCapabilities,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  ChatStats,
  EmbeddingStatus,
  ModelRuntime,
  StopReason,
  TokenCount,
} from '../runtime/types';
import { SettingsStore } from '../settings';
import { softwareKeyProvider } from '../vault/software-key';
import { Vault, vaultFiles } from '../vault/vault';

export function modelRecord(id: Id, displayName: string, vision: boolean): ModelRecord {
  return {
    id,
    kind: 'chat',
    repoId: `test/${id}`,
    revision: 'r',
    dir: id,
    files: [`${id}.gguf`],
    projector: vision ? `mmproj-${id}.gguf` : null,
    sizeBytes: 1,
    quantization: null,
    displayName,
    architecture: null,
    maxContextLength: 32_768,
    reasoning: true,
    installedAt: 0,
  };
}

export const MODELS = {
  seer: modelRecord('seer', 'Seer', true),
  plain: modelRecord('plain', 'Plain', false),
};

export function stats(stopReason: StopReason, extra: Partial<ChatStats> = {}): ChatStats {
  return {
    stopReason,
    toolCalls: [],
    promptTokens: 100,
    cachedPromptTokens: 0,
    completionTokens: 10,
    timeToFirstTokenMs: 5,
    tokensPerSecond: 50,
    durationMs: 200,
    ...extra,
  };
}

/** A reply the test drives event by event; like the real runtime, an abort ends it with 'stopped'. */
export class ScriptedReply {
  readonly #queue: (ChatEvent | Error)[] = [];
  #wake: (() => void) | null = null;

  content(text: string): this {
    return this.#add({ type: 'content', text });
  }

  reasoning(text: string): this {
    return this.#add({ type: 'reasoning', text });
  }

  done(stopReason: StopReason = 'end', extra: Partial<ChatStats> = {}): this {
    return this.#add({ type: 'done', stats: stats(stopReason, extra) });
  }

  fail(error: Error): this {
    return this.#add(error);
  }

  #add(item: ChatEvent | Error): this {
    this.#queue.push(item);
    this.#wake?.();
    return this;
  }

  async *stream(signal?: AbortSignal): AsyncGenerator<ChatEvent, void, undefined> {
    for (;;) {
      while (this.#queue.length === 0) {
        if (signal?.aborted) {
          yield { type: 'done', stats: stats('stopped') };
          return;
        }
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        this.#wake = null;
      }
      const next = this.#queue.shift();
      if (next instanceof Error) throw next;
      if (!next) continue;
      // Like the real runtime, nothing more arrives once the request is aborted.
      if (signal?.aborted && next.type !== 'done') {
        yield { type: 'done', stats: stats('stopped') };
        return;
      }
      yield next;
      if (next.type === 'done') return;
    }
  }
}

/** Counts a character as a quarter token and an image as 1024, as the real runtime estimates images. */
export function countTokens(messages: ChatMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += 4;
    if (typeof message.content === 'string') tokens += Math.ceil(message.content.length / 4);
    else for (const part of message.content) tokens += part.type === 'text' ? Math.ceil(part.text.length / 4) : 1024;
  }
  return tokens;
}

export class ScriptedRuntime implements ModelRuntime {
  #state: ModelRuntimeState = { status: 'unloaded', modelId: null, contextLength: null, error: null };
  readonly #listeners = new Set<(state: ModelRuntimeState) => void>();
  readonly #inflight = new Set<AbortController>();
  defaultContextLength = 4096;
  readonly loads: { modelId: Id; contextLength: number | undefined }[] = [];
  readonly requests: ChatRequest[] = [];
  readonly replies: ScriptedReply[] = [];
  wipes = 0;
  failLoad: string | null = null;

  constructor(private readonly models: Record<string, ModelRecord>) {}

  /** The next chat request gets this reply; one is made up if the test queued none. */
  next(): ScriptedReply {
    const reply = new ScriptedReply();
    this.replies.push(reply);
    return reply;
  }

  state(): ModelRuntimeState {
    return { ...this.#state };
  }

  onState(listener: (state: ModelRuntimeState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async load(modelId: Id, contextLength?: number): Promise<ModelRuntimeState> {
    this.loads.push({ modelId, contextLength });
    const context = contextLength ?? this.defaultContextLength;
    this.#set({ status: 'loading', modelId, contextLength: context, error: null });
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.#state.modelId !== modelId) return this.state();
    this.#set(
      this.failLoad
        ? { status: 'error', modelId, contextLength: context, error: this.failLoad }
        : { status: 'loaded', modelId, contextLength: context, error: null },
    );
    return this.state();
  }

  async unload(): Promise<ModelRuntimeState> {
    this.#set({ status: 'unloaded', modelId: null, contextLength: null, error: null });
    return this.state();
  }

  capabilities(): ChatCapabilities | null {
    const record = this.#state.modelId ? this.models[this.#state.modelId] : undefined;
    if (this.#state.status !== 'loaded' || !record || this.#state.contextLength === null) return null;
    return {
      vision: record.projector !== null,
      reasoning: true,
      tools: false,
      trainedContextLength: record.maxContextLength,
      contextLength: this.#state.contextLength,
    };
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatEvent, void, undefined> {
    if (this.#state.status !== 'loaded') throw new AppError('unavailable', 'No model is loaded');
    this.requests.push(request);
    const reply = this.replies.shift() ?? new ScriptedReply().content('OK').done();
    const abort = new AbortController();
    const forward = () => abort.abort();
    request.signal?.addEventListener('abort', forward, { once: true });
    if (request.signal?.aborted) abort.abort();
    this.#inflight.add(abort);
    try {
      yield* reply.stream(abort.signal);
    } finally {
      this.#inflight.delete(abort);
      request.signal?.removeEventListener('abort', forward);
    }
  }

  async countTokens(messages: ChatMessage[]): Promise<TokenCount> {
    if (this.#state.status !== 'loaded') throw new AppError('unavailable', 'No model is loaded');
    return { tokens: countTokens(messages), exact: true };
  }

  async embed(): Promise<Float32Array[]> {
    return [];
  }

  embeddingStatus(): EmbeddingStatus {
    return 'missing';
  }

  wipeConversationState(): void {
    this.wipes++;
    for (const abort of this.#inflight) abort.abort();
    this.#inflight.clear();
  }

  shutdown(): void {
    this.wipeConversationState();
  }

  #set(state: ModelRuntimeState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(this.state());
  }
}

const trustedFrame = {} as WebFrameMain;

export type Event = [string, unknown];

/**
 * The chat handlers wired as in index.ts, over a real encrypted vault in a temp directory, with the
 * scripted runtime in place of llama-server. Requests go through the IPC router, guard included.
 */
export async function chatHarness(dir: string, options: { deltaIntervalMs?: number; saveIntervalMs?: number } = {}) {
  const vault = new Vault(vaultFiles(dir), softwareKeyProvider);
  await vault.create();
  const settings = new SettingsStore(join(dir, 'settings.json'));
  const runtime = new ScriptedRuntime(MODELS);
  const registry = { get: (modelId: Id) => (MODELS as Record<string, ModelRecord>)[modelId] ?? null };
  let holds = 0;
  const autoLock = {
    hold: () => {
      holds++;
      let released = false;
      return () => {
        if (!released) holds--;
        released = true;
      };
    },
  };
  /** Everything the generation code emitted, whether or not the router delivered it. */
  const emitted: Event[] = [];
  /** What actually reached the window. */
  const delivered: Event[] = [];
  const contents = {
    isDestroyed: () => false,
    send: (event: string, payload: unknown) => delivered.push([event, payload]),
  } as unknown as WebContents;
  const router = new IpcRouter(
    vault,
    (frame) => frame === trustedFrame,
    () => [contents],
  );
  const store = new ChatStore(() => vault.database);
  const generations = new Generations({
    store,
    runtime,
    models: registry,
    settings,
    autoLock,
    session: () => vault.session,
    emit: (event, payload) => {
      emitted.push([event, payload]);
      router.emit(event, payload);
    },
    deltaIntervalMs: options.deltaIntervalMs ?? 20,
    saveIntervalMs: options.saveIntervalMs ?? 100,
  });
  const picked: string[] = [];
  registerChatHandlers(router, { store, generations, settings, registry, chooseFiles: async () => picked });
  vault.onLock(() => generations.onLock());
  vault.onLock(() => runtime.wipeConversationState());
  vault.onStateChange((state) => {
    if (state === 'unlocked') {
      store.recoverInterrupted();
      store.pruneDrafts();
    }
  });

  async function call<C extends RequestChannel>(channel: C, request?: RequestOf<C>): Promise<ResponseOf<C>> {
    const result = await router.dispatch(channel, trustedFrame, request);
    if (!result.ok) throw new AppError(result.error.code, result.error.message);
    return result.value as ResponseOf<C>;
  }

  async function refused<C extends RequestChannel>(channel: C, request?: RequestOf<C>) {
    const result = await router.dispatch(channel, trustedFrame, request);
    if (result.ok) throw new Error(`${channel} succeeded`);
    return result.error;
  }

  async function until<T>(check: () => T | undefined | null | false, timeoutMs = 3000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  function finished(generationId: Id) {
    return until(() => {
      const event = emitted.find(
        ([name, payload]) =>
          name === 'generation:finished' && (payload as { generationId: Id }).generationId === generationId,
      );
      return event ? (event[1] as import('../../shared/types').GenerationFinished).message : undefined;
    });
  }

  /** A chat with the given model and a reply per message, each finished before the next is sent. */
  async function chatWith(messages: string[], settings: Record<string, unknown> = { modelId: 'seer' }) {
    const chat = await call('chats:create', { settings });
    for (const content of messages) {
      runtime.next().content(`re: ${content}`).done();
      const started = await call('messages:send', { chatId: chat.id, content, attachmentIds: [] });
      await finished(started.generationId);
    }
    return chat;
  }

  function rawBytes(): Buffer {
    const database = vault.files.database;
    return Buffer.concat(
      ['', '-wal', '-shm', '-journal']
        .map((suffix) => `${database}${suffix}`)
        .filter((file) => existsSync(file))
        .map((file) => readFileSync(file)),
    );
  }

  return {
    vault,
    settings,
    runtime,
    store,
    generations,
    router,
    emitted,
    delivered,
    picked,
    holds: () => holds,
    call,
    refused,
    until,
    finished,
    chatWith,
    rawBytes,
  };
}
