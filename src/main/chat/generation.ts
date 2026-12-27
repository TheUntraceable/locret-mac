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
import { hearsAudio, type ModelRecord, seesImages } from '../models/registry';
import { DEFAULT_CONTEXT_LENGTH } from '../runtime/llama-runtime';
import type { ChatMessage, ChatStats, ModelRuntime, ToolCall, ToolDefinition } from '../runtime/types';
import { MEMORY_BUDGET_CHARS, type MemoryStore, SAVE_MEMORY_TOOL } from '../search/memories';
import type { SearchIndex } from '../search/search-index';
import type { SearchWeb, WebPage } from '../web/exa';
import { type QueryContext, queryRefusal } from '../web/query-guard';
import { MAX_QUERY_CHARS, MAX_WEB_SEARCHES, searchQuery, WEB_SEARCH_TOOL } from '../web/tool';
import type { IncognitoChats } from './incognito';
import { buildPrompt, fitWebResults, type Prompt, type PromptInput } from './prompt';
import type { SealedChats } from './sealed';
import type { ChatStore, NewRecall, PathTurn } from './store';

export interface GenerationOptions {
  /** The vault's chats, and the global instructions every chat gets. */
  store: ChatStore;
  incognito: Pick<IncognitoChats, 'store' | 'hasChat' | 'hasMessage'>;
  sealed: Pick<SealedChats, 'store' | 'hasChat' | 'hasMessage' | 'save'>;
  runtime: ModelRuntime;
  models: { get(modelId: Id): ModelRecord | null; records(): ModelRecord[] };
  settings: { get(): Settings };
  autoLock: { hold(): () => void };
  /** The vault's session number; it changes on every lock and unlock. */
  session: () => number;
  emit: <E extends EventChannel>(event: E, payload: EventMap[E]) => void;
  search: SearchIndex;
  memories: MemoryStore;
  /** Reached only from a vault chat whose owner turned web search on, with a model that can call tools. */
  searchWeb: SearchWeb;
  /** How replies in this chat are to be worded while they are read aloud; empty when they are not. */
  manner?: (chatId: Id) => string;
  /** A chat is being deleted or closed: whatever else is being done with its text must end too. */
  onChatEnd?: (chatId: Id) => void;
  /** How the reply is getting on, for status shown outside the window; says nothing of the chat or its text. */
  onPhase?: (progress: ReplyProgress) => void;
  /**
   * Longest a reply waits for the query embedding that recall needs, counted from the start (it runs while
   * the model loads). Warm, it takes 5-10 ms; starting the embedding server takes about 600 ms.
   */
  recallWaitMs?: number;
  /** At most one delta event per interval: the renderer repaints per event, not per token. */
  deltaIntervalMs?: number;
  /** How often the partial reply is written, bounding what a crash can lose. */
  saveIntervalMs?: number;
}

/**
 * `private` is an incognito or sealed chat. An `interrupted` reply ended with no outcome the owner sees: the vault
 * locked, its sealed chat closed, or its chat was deleted.
 */
export type ReplyProgress =
  | { phase: 'started' | 'thinking' | 'writing'; private: boolean }
  | { phase: 'ended'; ending: 'complete' | 'stopped' | 'failed' | 'interrupted'; private: boolean };

interface Running {
  id: Id;
  /** The vault's, the incognito chat's or the open sealed chat's: everything about this reply is read from and written to it. */
  store: ChatStore;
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
  /** The outcome stored; still null when the reply was ended without one. */
  status: MessageStatus | null;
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
  firstReasoningAt: number | null;
  firstContentAt: number | null;
  promptTokens: number;
  omitted: number;
  /** The last request's stats; `earlier` holds those of requests that ended in tool calls. */
  stats: ChatStats | null;
  earlier: ChatStats[];
  /** Set when web search is offered. */
  web: WebAccess | null;
  /** Web search is on for the chat, but the model cannot call tools. */
  webUnavailable: boolean;
}

interface WebAccess {
  /** The most tokens a request may take with results in it. */
  limit: number;
  /** Searches this reply has sent. */
  sent: number;
  /** Pages have come back, so the model has read text from the web. */
  read: boolean;
  /** What each query is checked against before it is sent. */
  context: QueryContext;
}

interface UserTurn {
  parentId: Id | null;
  content: string;
  attachmentIds: Id[];
}

/**
 * With thinking off, Qwen3.5 sometimes opens its answer after a tool call with an empty think block, which
 * the server passes on as text. Only a leading, empty one is dropped; the tag anywhere else is the reply's.
 */
const EMPTY_THINK = /^\s*<think>\s*<\/think>\s*/;

/** Whether `text` is still the start of a possible EMPTY_THINK, so a few more characters must decide. */
function mayBeEmptyThink(text: string): boolean {
  const start = text.trimStart();
  if (start.length < '<think>'.length) return '<think>'.startsWith(start);
  if (!start.startsWith('<think>')) return false;
  const close = start.slice('<think>'.length).trimStart();
  return close.length < '</think>'.length && '</think>'.startsWith(close);
}

const NOT_SAVED_AFTER_WEB =
  'Not saved: nothing is saved to memory in a reply that has read web pages. If the user asked you to remember ' +
  'something, tell them to ask again in a message of its own.';

const DEFAULT_REPLY_RESERVE = 4096;
/** Room for web search results across one reply: at most this, and never over a quarter of the context. */
const WEB_RESULTS_TOKENS = 4096;
/** Requests per reply: tool calls get answered at most twice before the model must reply in words. */
const MAX_ROUNDS = 3;
const MAX_CALLS_PER_ROUND = 3;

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
  readonly #recallWaitMs: number;

  constructor(private readonly options: GenerationOptions) {
    this.#deltaIntervalMs = options.deltaIntervalMs ?? 50;
    this.#saveIntervalMs = options.saveIntervalMs ?? 1000;
    this.#recallWaitMs = options.recallWaitMs ?? 1000;
  }

  active(): ActiveGeneration[] {
    const running = this.#running;
    return running && !running.closed
      ? [{ generationId: running.id, chatId: running.chatId, messageId: running.messageId }]
      : [];
  }

  send(chatId: Id, content: string, attachmentIds: Id[]): StartedGeneration {
    const store = this.#storeOfChat(chatId);
    const chat = store.getChat(chatId);
    const model = this.#prepare(chat, null);
    const files = store.attachmentsFor(chatId, attachmentIds, null);
    this.#refuseMedia(model, [...store.mediaOnPath(chat.activeLeafId), ...files]);
    return this.#start(store, chat, model, { parentId: chat.activeLeafId, content, attachmentIds }, null, null);
  }

  edit(messageId: Id, content: string, attachmentIds: Id[]): StartedGeneration {
    const store = this.#storeOf(messageId);
    const original = store.getMessage(messageId);
    if (original.role !== 'user') throw new AppError('invalid-request', 'Only your own messages can be edited');
    const chat = store.getChat(original.chatId);
    const model = this.#prepare(chat, null);
    const files = store.attachmentsFor(chat.id, attachmentIds, original.id);
    this.#refuseMedia(model, [...store.mediaOnPath(original.parentId), ...files]);
    return this.#start(store, chat, model, { parentId: original.parentId, content, attachmentIds }, null, null);
  }

  retry(messageId: Id, modelId: Id | null): StartedGeneration {
    const { models } = this.options;
    const store = this.#storeOf(messageId);
    const original = store.getMessage(messageId);
    if (original.role !== 'assistant' || original.parentId === null) {
      throw new AppError('invalid-request', 'Only replies can be retried');
    }
    if (modelId !== null && models.get(modelId)?.kind !== 'chat') {
      throw new AppError('not-found', 'That model is not installed');
    }
    const chat = store.getChat(original.chatId);
    const model = this.#prepare(chat, modelId);
    this.#refuseMedia(model, store.mediaOnPath(original.parentId));
    return this.#start(store, chat, model, null, original.parentId, modelId);
  }

  /** A reply's text as far as it has been written, for reading aloud. Throws once the message is gone. */
  replyText(messageId: Id): { chatId: Id; content: string; finished: boolean; private: boolean } {
    const store = this.#storeOf(messageId);
    const running = this.#running;
    if (running && !running.closed && running.messageId === messageId) {
      return { chatId: running.chatId, content: running.content, finished: false, private: store.kind !== 'vault' };
    }
    const { chatId, role, content, status } = store.getMessage(messageId);
    if (role !== 'assistant') throw new AppError('invalid-request', 'Only replies can be read aloud');
    return { chatId, content, finished: status !== 'streaming', private: store.kind !== 'vault' };
  }

  /** The model a reply in this chat would come from now, or null when there is none to choose. */
  replyModel(chatId: Id): ModelRecord | null {
    return this.#choose(this.#storeOfChat(chatId).getChat(chatId), null);
  }

  #storeOfChat(chatId: Id): ChatStore {
    const { incognito, sealed } = this.options;
    if (incognito.hasChat(chatId)) return incognito.store;
    return sealed.hasChat(chatId) ? sealed.store : this.options.store;
  }

  #storeOf(messageId: Id): ChatStore {
    const { incognito, sealed } = this.options;
    if (incognito.hasMessage(messageId)) return incognito.store;
    return sealed.hasMessage(messageId) ? sealed.store : this.options.store;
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
    this.options.onChatEnd?.(chatId);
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
    if (running) this.#endNow(running);
  }

  /** The same for one chat, as a sealed chat closes: its reply is stored, as far as it got, before it is written. */
  endChat(chatId: Id): void {
    this.options.onChatEnd?.(chatId);
    const running = this.#running;
    if (running?.chatId === chatId) this.#endNow(running);
  }

  #endNow(running: Running): void {
    if (running.closed) return;
    running.closed = true;
    running.abort.abort();
    try {
      running.store.finishMessage(running.messageId, {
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
    const model = this.#choose(chat, override);
    if (model) return model;
    throw new AppError(
      'unavailable',
      'No model to reply with. Download a chat model, or choose one for this chat or as the default in Settings.',
    );
  }

  #choose(chat: Chat, override: Id | null): ModelRecord | null {
    const { models, settings, runtime } = this.options;
    const candidates = [override, chat.settings.modelId, settings.get().defaultModelId, runtime.state().modelId];
    for (const modelId of candidates) {
      const record = modelId ? models.get(modelId) : null;
      if (record?.kind === 'chat') return record;
    }
    const installed = models.records().filter((record) => record.kind === 'chat');
    return installed.length === 1 && installed[0] ? installed[0] : null;
  }

  /** Before anything is written: a model is never asked about images or audio it has no encoder for. */
  #refuseMedia(model: ModelRecord, files: { kind: AttachmentKind; name: string }[]): void {
    const named = (kind: AttachmentKind) => files.filter((file) => file.kind === kind).map((file) => `“${file.name}”`);
    const images = seesImages(model) ? [] : named('image');
    if (images.length > 0) {
      throw new AppError(
        'invalid-request',
        `${model.displayName} cannot see images, and this conversation has ${images.length === 1 ? 'one' : 'some'} ` +
          `(${images.join(', ')}). Choose a model with vision for this chat, or start a new chat.`,
      );
    }
    const audio = hearsAudio(model) ? [] : named('audio');
    if (audio.length > 0) {
      throw new AppError(
        'invalid-request',
        `${model.displayName} cannot hear audio, and this conversation has ${audio.length === 1 ? 'a recording' : 'some'} ` +
          `(${audio.join(', ')}). Choose a model that takes audio for this chat, or start a new chat.`,
      );
    }
  }

  #start(
    store: ChatStore,
    chat: Chat,
    model: ModelRecord,
    user: UserTurn | null,
    replyParent: Id | null,
    newModelId: Id | null,
  ): StartedGeneration {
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

    if (userMessageId && store.kind === 'vault') this.options.search.indexMessage(userMessageId);
    if (store.sealed) this.#saveSealed();
    const now = performance.now();
    const releaseLock = this.options.autoLock.hold();
    const releaseIndex = this.options.search.hold();
    const running: Running = {
      id: randomUUID(),
      store,
      chatId: chat.id,
      messageId: assistantId,
      promptLeafId,
      model,
      settings: store.getChat(chat.id).settings,
      session: this.options.session(),
      abort: new AbortController(),
      stopRequested: false,
      closed: false,
      status: null,
      release: () => {
        releaseLock();
        releaseIndex();
      },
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
      firstReasoningAt: null,
      firstContentAt: null,
      promptTokens: 0,
      omitted: 0,
      stats: null,
      earlier: [],
      web: null,
      webUnavailable: false,
    };
    this.#running = running;
    this.options.onPhase?.({ phase: 'started', private: store.kind !== 'vault' });

    // A chat appears in the sidebar with its first message; until then it was never announced. An
    // incognito chat never is; a sealed one is announced only to the view showing it (`sealed` is set).
    if (!store.incognito) {
      this.options.emit('chats:changed', {
        chatId: chat.id,
        change: chat.activeLeafId === null ? 'created' : 'updated',
        chat: store.summary(chat.id),
      });
    }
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
    const { runtime, emit } = this.options;
    const { store } = running;
    // Started before the model loads, so the query embedding usually costs no time at all.
    const context = this.#context(running);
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
      const has = (kind: AttachmentKind) => turns.some((turn) => turn.attachments.some((file) => file.kind === kind));
      if (!capabilities.vision && has('image')) {
        throw new AppError('invalid-request', `${running.model.displayName} cannot see images in this conversation`);
      }
      if (!capabilities.audio && has('audio')) {
        throw new AppError('invalid-request', `${running.model.displayName} cannot hear audio in this conversation`);
      }
      // Only a vault chat searches, whatever a setting read from another store says.
      const webOn = store.kind === 'vault' && running.settings.webSearch === true;
      running.webUnavailable = webOn && !capabilities.tools;
      const tools: ToolDefinition[] =
        capabilities.tools && store.kind === 'vault' ? [SAVE_MEMORY_TOOL, ...(webOn ? [WEB_SEARCH_TOOL] : [])] : [];
      const reserve = replyReserve(capabilities.contextLength, running.settings.maxTokens);
      const webRoom = tools.includes(WEB_SEARCH_TOOL)
        ? Math.min(WEB_RESULTS_TOKENS, Math.floor(capabilities.contextLength / 4))
        : 0;
      const { vector, recall } = await context;
      if (this.#over(running)) return;
      // A sealed chat reads them but has no query vector: its text never reaches the embedding model.
      const memories = store.incognito
        ? { texts: [], partial: false }
        : this.options.memories.forPrompt(Math.min(MEMORY_BUDGET_CHARS, capabilities.contextLength), (text) =>
            vector ? this.options.search.memoryRelevance(vector, text) : null,
          );
      const input = {
        instructions: this.options.store.instructions(),
        manner: this.options.manner?.(running.chatId) ?? '',
        project: store.chatProject(running.chatId),
        systemPrompt: running.settings.systemPrompt,
        memories,
        turns,
      };
      const build = (withRecall: NewRecall[]) =>
        buildPrompt(
          { ...input, recall: withRecall },
          // With the tools, as the request will carry them: the model's template writes their definitions
          // out with words of its own, a few hundred tokens that would otherwise come out of the reply's room.
          async (messages) => (await runtime.countTokens(messages, tools)).tokens,
          {
            contextLength: capabilities.contextLength,
            reserve,
            ...(webRoom > 0 ? { webSearch: webRoom } : {}),
          },
        );
      let shown = recall;
      let prompt: Prompt;
      try {
        prompt = await build(shown);
      } catch (error) {
        // Recall is extra: a message that fits only without it goes without it.
        if (shown.length === 0 || !(error instanceof AppError) || error.code !== 'invalid-request') throw error;
        shown = [];
        prompt = await build(shown);
      }
      if (this.#over(running)) return;
      running.promptTokens = prompt.tokens;
      running.omitted = prompt.omitted;
      if (webRoom > 0) {
        running.web = {
          limit: capabilities.contextLength - reserve,
          sent: 0,
          read: false,
          context: this.#queryContext(store, { ...input, turns: turns.slice(prompt.omitted), recall: shown }),
        };
      }
      if (shown.length > 0) {
        store.saveRecall(running.messageId, shown);
        const sources = store.getMessage(running.messageId).recall;
        emit('generation:recall', {
          generationId: running.id,
          chatId: running.chatId,
          messageId: running.messageId,
          sources,
        });
      }
      if (running.abort.signal.aborted) {
        this.#finish(running, 'stopped', null);
        return;
      }

      running.requestAt = performance.now();
      await this.#converse(running, prompt.messages, tools);
      if (this.#over(running)) return;
      // Stopped while a tool call was out: no request was streaming to end as stopped.
      if (running.stats === null && running.abort.signal.aborted) {
        this.#finish(running, 'stopped', null);
        return;
      }
      const stopReason = running.stats?.stopReason;
      if (!stopReason) throw new AppError('unavailable', 'The model server ended the reply without finishing it');
      if (stopReason === 'tool-calls' && !running.content.trim()) {
        throw new AppError('unavailable', 'The model kept calling tools instead of answering. Try again.');
      }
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

  /**
   * The new message as a query vector (for recall, and for choosing memories when they do not all fit),
   * and what it recalls from other chats. Never throws and never waits past recallWaitMs: a reply goes
   * ahead without recall rather than fail or stall for it.
   */
  async #context(running: Running): Promise<{ vector: Float32Array | null; recall: NewRecall[] }> {
    const { search, settings, memories } = this.options;
    const { store } = running;
    // An incognito or sealed chat recalls nothing, so its text never reaches the embedding model.
    if (store.kind !== 'vault') return { vector: null, recall: [] };
    try {
      const recallOn = settings.get().recallEnabled && running.settings.recallEnabled;
      if (!recallOn && memories.totalChars() <= MEMORY_BUDGET_CHARS) return { vector: null, recall: [] };
      const text = store.getMessage(running.promptLeafId).content;
      const vector = await search.queryVector(text, this.#recallWaitMs);
      if (!vector || !recallOn || this.#over(running)) return { vector, recall: [] };
      const recall = search.recall(running.chatId, vector, store.recalledOnPath(running.promptLeafId));
      return {
        vector,
        recall: recall.map((candidate) => ({
          sourceSeq: candidate.sourceSeq,
          chatTitle: candidate.chatTitle,
          role: candidate.role,
          createdAt: candidate.createdAt,
          snippet: candidate.snippet,
          score: candidate.score,
        })),
      };
    } catch (error) {
      console.warn('Recall skipped:', error instanceof Error ? error.message : error);
      return { vector: null, recall: [] };
    }
  }

  /** What a web search may and may not say, from what the model is shown for this reply. */
  #queryContext(store: ChatStore, input: PromptInput): QueryContext {
    const { turns, project } = input;
    const earlier = turns.slice(0, -1);
    const files = turns.flatMap((turn) => turn.attachments);
    const said = (role: PathTurn['role']) => earlier.filter((turn) => turn.role === role).map((turn) => turn.content);
    return {
      message: turns.at(-1)?.content ?? '',
      sent: earlier.flatMap((turn) => store.webSearches(turn.id).map((search) => search.query)),
      private: [
        input.instructions,
        input.manner ?? '',
        project ? `${project.name}\n${project.instructions}` : '',
        input.systemPrompt ?? '',
        ...input.memories.texts,
        ...[...input.recall, ...turns.flatMap((turn) => turn.recall)].map(
          (excerpt) => `${excerpt.chatTitle}\n${excerpt.snippet}`,
        ),
        ...files.map((file) => `${file.name}\n${file.text ?? ''}`),
      ],
      typed: said('user'),
      replies: said('assistant'),
      steerable: files.length > 0,
    };
  }

  /**
   * Streams the reply. When the model calls a tool, the call is carried out and answered and the model
   * continues, at most MAX_ROUNDS requests in all; the text of every request is one reply.
   */
  async #converse(running: Running, messages: ChatMessage[], tools: ToolDefinition[]): Promise<void> {
    const { runtime } = this.options;
    let history = messages;
    for (let round = 1; ; round++) {
      let content = '';
      let reasoning = '';
      // The start of this request's text, held back while it could still be an empty think block.
      let held: string | null = '';
      let dropped = false;
      const add = (kind: 'content' | 'reasoning', text: string) => {
        if (kind === 'content' && !content && running.content && !/\s$/.test(running.content)) {
          this.#push(running, 'content', '\n\n');
        }
        if (kind === 'content') content += text;
        else reasoning += text;
        this.#push(running, kind, text);
      };
      running.stats = null;
      for await (const event of runtime.chat({
        messages: history,
        temperature: running.settings.temperature ?? undefined,
        maxTokens: running.settings.maxTokens ?? undefined,
        ...(tools.length > 0 ? { tools } : {}),
        reasoning: running.settings.thinking !== false,
        signal: running.abort.signal,
      })) {
        if (this.#over(running)) return;
        if (event.type === 'done') {
          running.stats = event.stats;
          continue;
        }
        if (event.type === 'content' && held !== null) {
          held += event.text;
          const block = EMPTY_THINK.exec(held);
          if (block) {
            held = held.slice(block[0].length);
            dropped = true;
          }
          if (dropped ? !held.trim() : mayBeEmptyThink(held)) continue;
          add('content', dropped ? held.trimStart() : held);
          held = null;
          continue;
        }
        add(event.type, event.text);
      }
      if (this.#over(running)) return;
      if (held && !dropped) add('content', held);
      const stats = running.stats;
      if (this.#over(running) || stats?.stopReason !== 'tool-calls' || round >= MAX_ROUNDS) return;
      running.earlier.push(stats);
      const calls = stats.toolCalls.map((call, index) => ({ ...call, id: call.id || `call-${round}-${index}` }));
      const answered: ChatMessage[] = [
        ...history,
        { role: 'assistant', content, ...(reasoning ? { reasoning } : {}), toolCalls: calls },
      ];
      for (const [index, call] of calls.entries()) {
        const result =
          index < MAX_CALLS_PER_ROUND
            ? await this.#toolCall(running, call, tools, answered)
            : `Not run: at most ${MAX_CALLS_PER_ROUND} tool calls at a time.`;
        if (this.#over(running)) return;
        // Stopped while this call was out: the round's other calls are not run, so no further query leaves.
        if (running.abort.signal.aborted) {
          running.stats = null;
          return;
        }
        answered.push({ role: 'tool', toolCallId: call.id, content: result });
      }
      history = answered;
    }
  }

  /** `history` is the request so far, ending with this round's tool calls and the answers given to them. */
  async #toolCall(running: Running, call: ToolCall, tools: ToolDefinition[], history: ChatMessage[]): Promise<string> {
    // `web` is set exactly when the tool was offered.
    const { web } = running;
    if (call.name === WEB_SEARCH_TOOL.name && web) return this.#webSearch(running, web, call, tools, history);
    if (call.name !== SAVE_MEMORY_TOOL.name) {
      const names = tools.map((tool) => tool.name);
      const offered =
        names.length === 0
          ? 'There are no tools.'
          : names.length === 1
            ? `The only tool is ${names[0]}.`
            : `The tools are ${names.join(' and ')}.`;
      return `There is no tool named "${call.name}". ${offered}`;
    }
    // Whatever the user said, the page's words are now among those the model could be passing off as theirs.
    if (web?.read) return NOT_SAVED_AFTER_WEB;
    const outcome = this.options.memories.saveFromTool(
      call.arguments,
      { chatId: running.chatId, messageId: running.messageId },
      running.store.getMessage(running.promptLeafId).content,
    );
    if (outcome.saved) {
      this.options.emit('generation:memory-saved', {
        generationId: running.id,
        chatId: running.chatId,
        messageId: running.messageId,
        memory: outcome.saved,
      });
    }
    return outcome.result;
  }

  /**
   * Checks the query, records it, then sends it: the row is written before anything leaves, so what was sent is on record
   * even if the vault locks before the answer, after which nothing more is written. The pages are cut to the
   * room set aside when the prompt was built; only their titles and URLs are stored.
   */
  async #webSearch(
    running: Running,
    web: WebAccess,
    call: ToolCall,
    tools: ToolDefinition[],
    history: ChatMessage[],
  ): Promise<string> {
    const { store } = running;
    const query = searchQuery(call.arguments);
    if (query === null) return `Not run: the query must be text of 1 to ${MAX_QUERY_CHARS} characters.`;
    if (web.sent >= MAX_WEB_SEARCHES) {
      return `Not run: at most ${MAX_WEB_SEARCHES} web searches per reply. Answer now with what you have.`;
    }
    const refusal = queryRefusal(query, web.context);
    if (refusal !== null) return refusal;
    web.sent++;
    web.context.sent.push(query);
    const searchId = store.addWebSearch(running.chatId, running.messageId, query);
    this.#emitWebSearch(running, searchId);
    let pages: WebPage[];
    try {
      pages = await this.options.searchWeb(query, running.abort.signal);
    } catch (error) {
      if (this.#over(running)) return '';
      const reason = running.abort.signal.aborted
        ? 'Stopped before the results came back.'
        : error instanceof AppError
          ? error.message
          : 'The web search failed.';
      store.finishWebSearch(searchId, { results: [], error: reason });
      this.#emitWebSearch(running, searchId);
      return `The web search failed: ${reason} Answer with what you know, and tell the user the search did not work.`;
    }
    if (this.#over(running)) return '';
    if (pages.length > 0) {
      web.read = true;
      web.context.steerable = true;
    }
    store.finishWebSearch(searchId, { results: pages.map(({ title, url }) => ({ title, url })), error: null });
    this.#emitWebSearch(running, searchId);
    const { runtime } = this.options;
    return fitWebResults(
      { query, fetchedAt: new Date(), pages },
      async (text) =>
        (await runtime.countTokens([...history, { role: 'tool', toolCallId: call.id, content: text }], tools)).tokens,
      web.limit,
    );
  }

  #emitWebSearch(running: Running, searchId: Id): void {
    const search = running.store.webSearches(running.messageId).find((item) => item.id === searchId);
    if (!search) return;
    this.options.emit('generation:web-search', {
      generationId: running.id,
      chatId: running.chatId,
      messageId: running.messageId,
      search,
    });
  }

  /** Uses the loaded model when it is the one needed, else loads it; the UI follows along through models:runtime. */
  async #ensureLoaded(running: Running): Promise<void> {
    const { runtime } = this.options;
    // A chat without its own setting gets the default, not whatever another chat loaded the model with.
    const contextLength =
      running.settings.contextLength ??
      Math.min(DEFAULT_CONTEXT_LENGTH, running.model.maxContextLength ?? DEFAULT_CONTEXT_LENGTH);
    let loads = 0;
    for (;;) {
      if (this.#over(running) || running.abort.signal.aborted) return;
      const state = runtime.state();
      const same = state.modelId === running.model.id && state.contextLength === contextLength;
      if (same && state.status === 'loaded') return;
      if (same && state.status === 'loading') {
        await this.#nextState(running);
        continue;
      }
      if (loads > 0) throw new AppError('unavailable', state.error ?? 'The model could not be loaded');
      loads++;
      const loaded = await this.#unlessStopped(running, runtime.load(running.model.id, contextLength));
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
    const now = performance.now();
    running.firstTokenAt ??= now;
    const isPrivate = running.store.kind !== 'vault';
    if (kind === 'reasoning' && running.firstReasoningAt === null && running.firstContentAt === null) {
      this.options.onPhase?.({ phase: 'thinking', private: isPrivate });
    }
    if (kind === 'content' && running.firstContentAt === null) {
      this.options.onPhase?.({ phase: 'writing', private: isPrivate });
    }
    if (kind === 'reasoning') running.firstReasoningAt ??= now;
    else running.firstContentAt ??= now;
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
      running.store.savePartial(running.messageId, running.content, running.reasoning);
      running.lastSaveAt = now;
    }
  }

  #finish(running: Running, status: MessageStatus, error: string | null): void {
    const { emit } = this.options;
    const { store } = running;
    this.#flush(running);
    running.closed = true;
    running.status = status;
    store.finishMessage(running.messageId, {
      content: running.content,
      reasoning: running.reasoning,
      status,
      error,
      stats: this.#stats(running, status),
    });
    if (!store.findChat(running.chatId)) return;
    store.touch(running.chatId);
    if (store.kind === 'vault') this.options.search.indexMessage(running.messageId);
    if (store.sealed) this.#saveSealed();
    if (!store.incognito) {
      emit('chats:changed', { chatId: running.chatId, change: 'updated', chat: store.summary(running.chatId) });
    }
    const message = store.findMessage(running.messageId);
    if (message) emit('generation:finished', { generationId: running.id, chatId: running.chatId, message });
  }

  #stats(running: Running, status: MessageStatus): MessageStats {
    const reported = running.stats;
    const now = performance.now();
    const requestAt = running.requestAt ?? running.startedAt;
    const generatingMs = running.firstTokenAt === null ? 0 : now - running.firstTokenAt;
    // llama-server streams at most one token per chunk and does not report reasoning tokens apart; the
    // answer's chunks are nearly its tokens, and the rest of the reported total is the thinking.
    const counted = running.contentChunks + running.reasoningChunks;
    const rounds = [...running.earlier, ...(reported ? [reported] : [])];
    const completionTokens =
      rounds.length > 0 ? rounds.reduce((sum, round) => sum + round.completionTokens, 0) : counted;
    const reasoningStart = running.firstReasoningAt;
    const answerStart =
      reasoningStart !== null && running.firstContentAt !== null && running.firstContentAt > reasoningStart
        ? running.firstContentAt
        : now;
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
        rounds[0]?.timeToFirstTokenMs ??
        (running.firstTokenAt === null ? 0 : Math.round(running.firstTokenAt - requestAt)),
      durationMs: (rounds.length === 1 ? reported?.durationMs : undefined) ?? Math.round(now - requestAt),
      reasoningMs: reasoningStart === null ? null : Math.round(answerStart - reasoningStart),
      stopReason:
        status === 'complete'
          ? reported?.stopReason === 'max-tokens'
            ? 'max-tokens'
            : 'end'
          : status === 'stopped'
            ? 'stopped'
            : 'error',
      omittedMessages: running.omitted,
      ...(running.webUnavailable ? { webSearchUnavailable: true } : {}),
    };
  }

  // The reply goes on in memory either way; the next save, or the close, writes it.
  #saveSealed(): void {
    try {
      this.options.sealed.save();
    } catch (error) {
      console.error('Could not store the sealed chat', error instanceof Error ? error.message : error);
    }
  }

  #over(running: Running): boolean {
    return running.closed || this.options.session() !== running.session;
  }

  // Runs more than once for a reply ended from outside (lock, close, delete); only the first is its end.
  #close(running: Running): void {
    if (running.flushTimer) clearTimeout(running.flushTimer);
    running.flushTimer = null;
    running.release();
    if (this.#running !== running) return;
    this.#running = null;
    const { status } = running;
    this.options.onPhase?.({
      phase: 'ended',
      ending: status === 'complete' ? 'complete' : status === 'stopped' ? 'stopped' : status ? 'failed' : 'interrupted',
      private: running.store.kind !== 'vault',
    });
  }
}
