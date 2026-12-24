import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WebContents, WebFrameMain } from 'electron';
import type { RequestChannel, RequestOf, ResponseOf } from '../../shared/contract';
import type { Id, ModelRuntimeState } from '../../shared/types';
import { Generations, type ReplyProgress } from '../chat/generation';
import { IncognitoChats } from '../chat/incognito';
import { PdfReader } from '../chat/pdf';
import { SealedChats } from '../chat/sealed';
import { ChatStore } from '../chat/store';
import { registerChatHandlers } from '../chat-handlers';
import { registerCoreHandlers } from '../core-handlers';
import { AppError } from '../errors';
import { IpcRouter } from '../ipc';
import { hearsAudio, type ModelRecord, seesImages } from '../models/registry';
import type {
  ChatCapabilities,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  ChatStats,
  EmbeddingKind,
  EmbeddingStatus,
  ModelRuntime,
  StopReason,
  TokenCount,
  ToolDefinition,
} from '../runtime/types';
import { registerSearchHandlers } from '../search/handlers';
import { MemoryStore } from '../search/memories';
import { SearchIndex } from '../search/search-index';
import { fold } from '../search/text';
import { SettingsStore } from '../settings';
import type { KeyAgreementProvider } from '../vault/key-provider';
import { Recovery } from '../vault/recovery';
import { softwareKeyProvider } from '../vault/software-key';
import { Vault, vaultFiles } from '../vault/vault';
import type { WebPage } from '../web/exa';
import { launchTestPdfProcess } from './pdf-process';

export function modelRecord(id: Id, displayName: string, vision: boolean, audio = false): ModelRecord {
  return {
    id,
    kind: 'chat',
    repoId: `test/${id}`,
    revision: 'r',
    dir: id,
    files: [`${id}.gguf`],
    projector: vision || audio ? `mmproj-${id}.gguf` : null,
    ...(vision || audio ? { projectorInputs: { vision, audio } } : {}),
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
  listener: modelRecord('listener', 'Listener', false, true),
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

/**
 * Counts a character as a quarter token and an image as 1024, as the real runtime estimates images. Tools
 * offered cost their JSON and the words a template puts around them.
 */
export function countTokens(messages: ChatMessage[], tools: ToolDefinition[] = []): number {
  let tokens = tools.length > 0 ? 200 + Math.ceil(JSON.stringify(tools).length / 4) : 0;
  for (const message of messages) {
    tokens += 4;
    if (typeof message.content === 'string') tokens += Math.ceil(message.content.length / 4);
    else for (const part of message.content) tokens += part.type === 'text' ? Math.ceil(part.text.length / 4) : 1024;
  }
  return tokens;
}

// Words that mean the same thing to the fake embedder, so a paraphrase sharing no words still matches.
const CONCEPTS: Record<string, string> = {
  portugal: 'lisbon',
  lisboa: 'lisbon',
  holiday: 'trip',
  vacation: 'trip',
  travel: 'trip',
  journey: 'trip',
  bread: 'sourdough',
  loaf: 'sourdough',
  levain: 'sourdough',
  starter: 'sourdough',
  canine: 'dog',
  puppy: 'dog',
  pet: 'dog',
  veggie: 'vegetarian',
  meatless: 'vegetarian',
};
const STOPWORDS = new Set(
  "a an and are as at be by can do for from has have how i i'm in is it its me my of on or our so that the this to we what when where which with you your".split(
    ' ',
  ),
);

/**
 * A deterministic stand-in for EmbeddingGemma: a bag of concepts hashed into the first 256 of 768
 * dimensions, so cosine similarity is the overlap of the two texts' content words.
 */
export function fakeEmbedding(text: string): Float32Array {
  const vector = new Float32Array(768);
  for (const word of fold(text).match(/[a-z0-9]+/g) ?? []) {
    if (STOPWORDS.has(word)) continue;
    const concept = CONCEPTS[word] ?? word.replace(/(ing|ed|s)$/, '');
    let hash = 2166136261;
    for (const char of concept) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    vector[hash % 256] = (vector[hash % 256] ?? 0) + 1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  // An empty text still gets a unit vector, on an axis no word uses.
  if (norm === 0) vector[700] = 1;
  else for (let index = 0; index < vector.length; index++) vector[index] = (vector[index] ?? 0) / Math.sqrt(norm);
  return vector;
}

/** Qwen's chat template, among others, fails on messages with no user turn, whether asked to count or to reply. */
function requireUserMessage(messages: ChatMessage[]): void {
  if (!messages.some((message) => message.role === 'user')) {
    throw new AppError('unavailable', 'The model server failed: No user query found in messages.');
  }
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
  tools = false;
  embeddingState: EmbeddingStatus = 'stopped';
  readonly embeds: { texts: string[]; kind: EmbeddingKind }[] = [];
  embedding: (text: string, kind: EmbeddingKind) => Float32Array = fakeEmbedding;
  failEmbed: Error | null = null;
  #embedGate: Promise<void> | null = null;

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
      vision: seesImages(record),
      audio: hearsAudio(record),
      reasoning: true,
      tools: this.tools,
      trainedContextLength: record.maxContextLength,
      contextLength: this.#state.contextLength,
    };
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatEvent, void, undefined> {
    if (this.#state.status !== 'loaded') throw new AppError('unavailable', 'No model is loaded');
    requireUserMessage(request.messages);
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

  async countTokens(messages: ChatMessage[], tools?: ToolDefinition[]): Promise<TokenCount> {
    if (this.#state.status !== 'loaded') throw new AppError('unavailable', 'No model is loaded');
    requireUserMessage(messages);
    return { tokens: countTokens(messages, tools), exact: true };
  }

  /** Embedding requests wait until the returned function is called. */
  holdEmbeds(): () => void {
    let release = () => {};
    this.#embedGate = new Promise((resolve) => {
      release = () => {
        this.#embedGate = null;
        resolve();
      };
    });
    return release;
  }

  async embed(texts: string[], kind: EmbeddingKind): Promise<Float32Array[]> {
    if (this.embeddingState === 'missing') throw new AppError('unavailable', 'The embedding model is not installed');
    this.embeds.push({ texts, kind });
    if (this.#embedGate) await this.#embedGate;
    else await new Promise((resolve) => setTimeout(resolve, 1));
    if (this.failEmbed) throw this.failEmbed;
    return texts.map((text) => this.embedding(text, kind));
  }

  embeddingStatus(): EmbeddingStatus {
    return this.embeddingState;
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

/**
 * Stands in for Exa. Each query waits for the test to answer it (`answer`/`fail`), or is answered at once with
 * `auto` when that is set. An abort rejects it with 'cancelled', as the real client does, unless `ignoreAbort`.
 */
export class FakeWebSearch {
  readonly queries: string[] = [];
  /** Searches sent and not answered yet, oldest first. */
  readonly waiting: { query: string; resolve: (pages: WebPage[]) => void; reject: (error: Error) => void }[] = [];
  auto: WebPage[] | null = null;
  ignoreAbort = false;
  /** Runs as a search is sent, before anything is answered. */
  onSearch: ((query: string) => void) | null = null;

  readonly search = (query: string, signal: AbortSignal): Promise<WebPage[]> => {
    this.queries.push(query);
    this.onSearch?.(query);
    if (this.auto) return Promise.resolve(this.auto);
    return new Promise((resolve, reject) => {
      this.waiting.push({ query, resolve, reject });
      if (!this.ignoreAbort) {
        signal.addEventListener('abort', () => reject(new AppError('cancelled', 'Cancelled')), { once: true });
      }
    });
  };

  answer(pages: WebPage[]): void {
    this.waiting.shift()?.resolve(pages);
  }

  fail(error: Error): void {
    this.waiting.shift()?.reject(error);
  }
}

const trustedFrame = {} as WebFrameMain;

/** The real image and audio helpers, as `bun run build:native` leaves them. */
export const IMAGE_HELPER = join(__dirname, '..', '..', '..', 'resources', 'bin', 'locret-image', 'locret-image');
export const AUDIO_HELPER = join(__dirname, '..', '..', '..', 'resources', 'bin', 'locret-audio', 'locret-audio');
export const HELPERS = { image: IMAGE_HELPER, audio: AUDIO_HELPER, pdf: new PdfReader(launchTestPdfProcess) };

export type Event = [string, unknown];

/**
 * The chat handlers wired as in index.ts, over a real encrypted vault in a temp directory, with the
 * scripted runtime in place of llama-server. Requests go through the IPC router, guard included.
 */
export async function chatHarness(
  dir: string,
  options: {
    deltaIntervalMs?: number;
    saveIntervalMs?: number;
    recallWaitMs?: number;
    retryMs?: number;
    imageHelper?: string;
    provider?: KeyAgreementProvider;
    /** False leaves the data directory with no vault. */
    create?: boolean;
  } = {},
) {
  const vault = new Vault(vaultFiles(dir), options.provider ?? softwareKeyProvider);
  if (options.create !== false) await vault.create();
  const settings = new SettingsStore(join(dir, 'settings.json'));
  const runtime = new ScriptedRuntime(MODELS);
  /** The installed models; tests remove some to see what is left, or add the one that hears audio. */
  const installed: ModelRecord[] = [MODELS.seer, MODELS.plain];
  const registry = {
    get: (modelId: Id) => installed.find((record) => record.id === modelId) ?? null,
    records: () => [...installed],
  };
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
  const incognito = new IncognitoChats();
  let speechEnds = 0;
  const sealed = new SealedChats({
    vault,
    runtime,
    endReply: (chatId) => generations.endChat(chatId),
    endSpeech: () => {
      speechEnds++;
    },
    emit: (event, payload) => {
      emitted.push([event, payload]);
      router.emit(event, payload);
    },
    onSecret: (secret) => recovery.coverSeal(secret),
  });
  const recovery = new Recovery({ vault, sealSecret: () => sealed.recoverySecret() });
  /** Where the core handlers' dialogs answer; null is a cancelled dialog. */
  const paths: { export: string | null; import: string | null; share: string | null } = {
    export: null,
    import: null,
    share: null,
  };
  registerCoreHandlers(
    router,
    vault,
    settings,
    {
      exportPath: async () => paths.export,
      importPath: async () => paths.import,
      sharePath: async (name) => (paths.share === null ? null : join(paths.share, name)),
    },
    sealed,
    recovery,
  );
  const embedder = { model: 'test/embedder@1' as string | null };
  const search = new SearchIndex({
    db: () => vault.database,
    embed: (texts, kind) => runtime.embed(texts, kind),
    session: () => vault.session,
    unlocked: () => vault.state === 'unlocked',
    embeddingModel: () => embedder.model,
    modelState: () => {
      const state = runtime.embeddingStatus();
      return state === 'stopped' ? 'ready' : state;
    },
    emit: (status) => {
      emitted.push(['search:status', status]);
      router.emit('search:status', status);
    },
    statusIntervalMs: 20,
    modelPollMs: 10,
    retryMs: options.retryMs ?? 50,
  });
  const memories = new MemoryStore(
    () => vault.database,
    () => store.stamp(),
  );
  /** What the generation code reported of each reply's progress. */
  const phases: ReplyProgress[] = [];
  const web = new FakeWebSearch();
  const generations = new Generations({
    store,
    incognito,
    sealed,
    runtime,
    models: registry,
    settings,
    autoLock,
    session: () => vault.session,
    emit: (event, payload) => {
      emitted.push([event, payload]);
      router.emit(event, payload);
    },
    search,
    memories,
    searchWeb: web.search,
    deltaIntervalMs: options.deltaIntervalMs ?? 20,
    saveIntervalMs: options.saveIntervalMs ?? 100,
    recallWaitMs: options.recallWaitMs ?? 500,
    onPhase: (progress) => phases.push(progress),
  });
  const picked: string[] = [];
  const pdf = new PdfReader(launchTestPdfProcess);
  registerChatHandlers(router, {
    store,
    incognito,
    sealed,
    generations,
    registry,
    search,
    chooseFiles: async () => picked,
    helpers: { image: options.imageHelper ?? IMAGE_HELPER, audio: AUDIO_HELPER, pdf },
  });
  registerSearchHandlers(router, { search, memories });
  vault.onLock(() => pdf.reset());
  vault.onLock(() => generations.onLock());
  vault.onLock(() => incognito.discard());
  vault.onLock(() => sealed.onLock());
  vault.onLock(() => search.onLock());
  vault.onLock(() => runtime.wipeConversationState());
  vault.onLock(() => recovery.onLock());
  vault.onStateChange((state) => {
    if (state === 'unlocked') {
      recovery.heal();
      store.recoverInterrupted();
      store.pruneDrafts();
      search.start();
    }
  });
  search.start();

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

  /** A chat of [user message, reply] turns, each reply finished before the next message is sent. */
  async function converse(turns: [string, string][], settings: Record<string, unknown> = {}) {
    const chat = await call('chats:create', { settings: { modelId: 'seer', ...settings } });
    for (const [content, reply] of turns) {
      runtime.next().content(reply).done();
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

  /** Resolves once every chunk has a vector from the current model. */
  function indexed(timeoutMs = 3000) {
    return until(() => {
      const status = search.status();
      return status.pendingChunks === 0 && status.indexedChunks > 0 ? status : undefined;
    }, timeoutMs);
  }

  return {
    vault,
    /** How often sealing a chat ended speech. */
    speechEnds: () => speechEnds,
    settings,
    runtime,
    installed,
    store,
    incognito,
    sealed,
    recovery,
    paths,
    search,
    memories,
    web,
    embedder,
    indexed,
    generations,
    router,
    emitted,
    delivered,
    phases,
    picked,
    holds: () => holds,
    call,
    refused,
    until,
    finished,
    chatWith,
    converse,
    rawBytes,
  };
}
