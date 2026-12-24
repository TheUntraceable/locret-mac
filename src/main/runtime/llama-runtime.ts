import { join } from 'node:path';
import { AUDIO_BYTES_PER_SECOND, AUDIO_FORMAT, type Id, type ModelRuntimeState } from '../../shared/types';
import { AppError } from '../errors';
import { templateSupportsReasoning } from '../models/gguf';
import type { ModelRecord, ModelRegistry } from '../models/registry';
import { LlamaServer, readText, ServerExitedError, serverError } from './server-process';
import type {
  AudioPart,
  ChatCapabilities,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  EmbeddingKind,
  EmbeddingStatus,
  ModelRuntime,
  StopReason,
  TokenCount,
  ToolCall,
  ToolDefinition,
} from './types';

/**
 * 16K tokens holds a long conversation with a pasted document or two, and its KV cache stays small next
 * to the weights on a 48 GB Mac (about 2 GB for an 8B model, 4 GB for a 32B one). Defaulting to a model's
 * full trained context (often 128K-256K) would reserve tens of GB up front for every load.
 */
export const DEFAULT_CONTEXT_LENGTH = 16_384;
const MIN_CONTEXT_LENGTH = 512;
/** One text per request is at most this many tokens; search chunks are far shorter. */
const EMBEDDING_CONTEXT = 2048;
const EMBEDDING_BATCH = 32;
const EMBEDDING_IDLE_MS = 10 * 60_000;
// Vision encoders turn one image into a few hundred to about a thousand tokens; this errs high so history
// trimming leaves room rather than overflowing. Dynamic-resolution encoders (Qwen-VL) would give a
// 12-megapixel photo about 4000 tokens, so the server is told to scale images down to this many.
const IMAGE_TOKEN_ESTIMATE = 1024;
// Only when the server cannot be asked (see #audioTokens): the densest audio encoders in use make 25 tokens
// of a second (Whisper's 50 frames, halved), so this errs high as the image estimate does.
const AUDIO_TOKENS_PER_SECOND = 25;
const AUDIO_TOKENS_OVERHEAD = 8;

/** Prompt formats an embedding model was trained with, by repo; models not listed get the text as is. */
export const EMBEDDING_PREFIXES: Record<string, Record<EmbeddingKind, string>> = {
  'ggml-org/embeddinggemma-2-GGUF': { query: 'task: search result | query: ', document: 'title: none | text: ' },
  'ggml-org/embeddinggemma-300M-GGUF': { query: 'task: search result | query: ', document: 'title: none | text: ' },
};

const UNLOADED: ModelRuntimeState = { status: 'unloaded', modelId: null, contextLength: null, error: null };

interface ChatServer {
  server: LlamaServer;
  record: ModelRecord;
  contextLength: number;
  capabilities: ChatCapabilities;
  /** Set once conversation text has been sent; a clean server need not be restarted on lock. */
  dirty: boolean;
  /** Why the server died on its own; a reply cut short by this is an error, not a stop the user asked for. */
  crashed: string | null;
  /** Tokens each recording takes, by its bytes: only for as long as a prompt being built holds them. */
  audioTokens: WeakMap<Uint8Array, Promise<number | null>>;
  /** Tokens of the message a recording is counted inside, so they can be taken off again. */
  audioBaseline: Promise<number> | null;
}

interface EmbeddingServer {
  server: LlamaServer;
  record: ModelRecord;
  idle: NodeJS.Timeout | null;
}

export interface LlamaRuntimeOptions {
  binary: string;
  runDir: string;
  registry: ModelRegistry;
  readyTimeoutMs?: number;
}

export class LlamaRuntime implements ModelRuntime {
  #state: ModelRuntimeState = UNLOADED;
  #chat: ChatServer | null = null;
  #generation = 0;
  readonly #inflight = new Set<AbortController>();
  readonly #listeners = new Set<(state: ModelRuntimeState) => void>();
  #embedding: EmbeddingServer | null = null;
  #embeddingStart: Promise<EmbeddingServer> | null = null;
  #embeddingError: string | null = null;
  #embeddingGeneration = 0;

  constructor(private readonly options: LlamaRuntimeOptions) {}

  state(): ModelRuntimeState {
    return { ...this.#state };
  }

  onState(listener: (state: ModelRuntimeState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  capabilities(): ChatCapabilities | null {
    return this.#chat ? { ...this.#chat.capabilities } : null;
  }

  async load(modelId: Id, contextLength?: number): Promise<ModelRuntimeState> {
    const record = this.options.registry.get(modelId);
    if (!record) throw new AppError('not-found', 'That model is not installed, or its file is missing');
    if (record.kind !== 'chat') throw new AppError('invalid-request', 'Only chat models can be loaded for chat');
    const trained = record.maxContextLength;
    const context = contextLength ?? Math.min(DEFAULT_CONTEXT_LENGTH, trained ?? DEFAULT_CONTEXT_LENGTH);
    if (!Number.isInteger(context) || context < MIN_CONTEXT_LENGTH || (trained !== null && context > trained)) {
      throw new AppError(
        'invalid-request',
        `Context length must be a whole number from ${MIN_CONTEXT_LENGTH}${trained ? ` to ${trained}` : ''}`,
      );
    }

    // A newer load or an unload supersedes this one; its result is then discarded.
    const generation = ++this.#generation;
    this.#stopChat();
    this.#set({ status: 'loading', modelId, contextLength: context, error: null });

    const modelDir = this.options.registry.folderOf(record);
    const args = [
      '--model',
      join(modelDir, record.files[0] ?? ''),
      ...(record.projector
        ? ['--mmproj', join(modelDir, record.projector), '--image-max-tokens', String(IMAGE_TOKEN_ESTIMATE)]
        : []),
      '--ctx-size',
      String(context),
      '--gpu-layers',
      'all',
      '--parallel',
      '1',
      '--jinja',
      '--reasoning-format',
      'deepseek',
      // A control token written in a message, a file or a web page stays text; only the template's own count.
      '--no-chat-input-special',
    ];
    let server: LlamaServer;
    try {
      server = await LlamaServer.start({
        binary: this.options.binary,
        runDir: this.options.runDir,
        name: 'chat',
        modelDir,
        args,
        readyTimeoutMs: this.options.readyTimeoutMs,
      });
    } catch (error) {
      if (generation !== this.#generation) return this.state();
      const message = error instanceof AppError ? error.message : 'The model server could not be started';
      this.#set({ status: 'error', modelId, contextLength: context, error: message });
      return this.state();
    }
    if (generation !== this.#generation) {
      server.kill();
      return this.state();
    }

    let capabilities: ChatCapabilities;
    try {
      capabilities = await readCapabilities(server, context, record);
    } catch (error) {
      server.kill();
      if (generation !== this.#generation) return this.state();
      const message = error instanceof AppError ? error.message : 'The model server did not describe the model';
      this.#set({ status: 'error', modelId, contextLength: context, error: message });
      return this.state();
    }
    if (generation !== this.#generation) {
      server.kill();
      return this.state();
    }

    const chat: ChatServer = {
      server,
      record,
      contextLength: context,
      capabilities,
      dirty: false,
      crashed: null,
      audioTokens: new WeakMap(),
      audioBaseline: null,
    };
    this.#chat = chat;
    server.onExit((reason) => {
      if (this.#chat !== chat) return;
      this.#chat = null;
      chat.crashed = reason;
      this.#abortInflight();
      this.#set({
        status: 'error',
        modelId,
        contextLength: context,
        error: `The model stopped unexpectedly (${reason}). Load it again to continue.`,
      });
    });
    this.#set({ status: 'loaded', modelId, contextLength: context, error: null });
    return this.state();
  }

  async unload(): Promise<ModelRuntimeState> {
    this.#generation++;
    this.#stopChat();
    this.#set(UNLOADED);
    return this.state();
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatEvent, void, undefined> {
    const chat = this.#requireChat();
    const abort = new AbortController();
    const forward = () => abort.abort();
    request.signal?.addEventListener('abort', forward, { once: true });
    if (request.signal?.aborted) abort.abort();
    this.#inflight.add(abort);

    const started = performance.now();
    let firstTokenAt: number | null = null;
    let chunks = 0;
    let promptTokens = 0;
    let cachedPromptTokens = 0;
    let completionTokens: number | null = null;
    let tokensPerSecond: number | null = null;
    let finish: string | null = null;
    const calls = new Map<number, ToolCall>();

    try {
      chat.dirty = true;
      const body = {
        messages: request.messages.map(toWireMessage),
        stream: true,
        stream_options: { include_usage: true },
        return_progress: true,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
        ...(request.tools?.length ? { tools: request.tools.map(toWireTool) } : {}),
        chat_template_kwargs: { enable_thinking: request.reasoning ?? true },
      };
      const response = await chat.server.request('POST', '/v1/chat/completions', body, abort.signal);
      if ((response.statusCode ?? 500) >= 400) {
        const text = await readText(response);
        throw serverError(safeJson(text), response.statusCode ?? 500);
      }

      for await (const event of sseEvents(response)) {
        if (event.error) throw serverError(event, 500);
        const progress = event.prompt_progress as { total?: number; cache?: number } | undefined;
        if (typeof progress?.total === 'number') {
          promptTokens = progress.total;
          cachedPromptTokens = progress.cache ?? 0;
        }
        const choice = (event.choices as Record<string, unknown>[] | undefined)?.[0];
        const delta = choice?.delta as Record<string, unknown> | undefined;
        if (delta) {
          const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
          const content = typeof delta.content === 'string' ? delta.content : '';
          const toolDeltas = Array.isArray(delta.tool_calls) ? (delta.tool_calls as Record<string, unknown>[]) : [];
          if (reasoning || content || toolDeltas.length > 0) {
            chunks++;
            firstTokenAt ??= performance.now();
          }
          if (reasoning) yield { type: 'reasoning', text: reasoning };
          if (content) yield { type: 'content', text: content };
          for (const part of toolDeltas) mergeToolCall(calls, part);
        }
        if (typeof choice?.finish_reason === 'string') finish = choice.finish_reason;
        const usage = event.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (usage) {
          promptTokens = usage.prompt_tokens ?? promptTokens;
          completionTokens = usage.completion_tokens ?? completionTokens;
        }
        const timings = event.timings as { predicted_per_second?: number; cache_n?: number } | undefined;
        if (timings) {
          tokensPerSecond = timings.predicted_per_second ?? tokensPerSecond;
          cachedPromptTokens = timings.cache_n ?? cachedPromptTokens;
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    } finally {
      this.#inflight.delete(abort);
      request.signal?.removeEventListener('abort', forward);
    }
    if (chat.crashed && !request.signal?.aborted) {
      throw new ServerExitedError(`The model stopped unexpectedly (${chat.crashed}). Load it again to continue.`);
    }

    const ended = performance.now();
    const stopped = abort.signal.aborted;
    const generated = completionTokens ?? chunks;
    const generatingMs = firstTokenAt === null ? 0 : ended - firstTokenAt;
    const stopReason: StopReason = stopped
      ? 'stopped'
      : finish === 'length'
        ? 'max-tokens'
        : finish === 'tool_calls' || calls.size > 0
          ? 'tool-calls'
          : 'end';
    yield {
      type: 'done',
      stats: {
        stopReason,
        toolCalls:
          stopReason === 'tool-calls' ? [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call) : [],
        promptTokens,
        cachedPromptTokens,
        completionTokens: generated,
        timeToFirstTokenMs: firstTokenAt === null ? null : Math.round(firstTokenAt - started),
        tokensPerSecond: tokensPerSecond ?? (generatingMs > 0 ? (generated / generatingMs) * 1000 : 0),
        durationMs: Math.round(ended - started),
      },
    };
  }

  async countTokens(messages: ChatMessage[], tools?: ToolDefinition[]): Promise<TokenCount> {
    const chat = this.#requireChat();
    chat.dirty = true;
    let images = 0;
    const audio: AudioPart[] = [];
    const textOnly = messages.map((message) => {
      if (message.role !== 'user' || typeof message.content === 'string') return toWireMessage(message);
      for (const part of message.content) {
        if (part.type === 'image') images++;
        else if (part.type === 'audio') audio.push(part);
      }
      return {
        role: 'user',
        content: message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
      };
    });
    const abort = new AbortController();
    this.#inflight.add(abort);
    try {
      // Counted as a chat request is, not by tokenizing the applied template: there a control token written in a
      // message could not be told from the template's own, and would count as one token where the model reads several.
      const counted = (await chat.server.json(
        'POST',
        '/v1/chat/completions/input_tokens',
        { messages: textOnly, ...(tools?.length ? { tools: tools.map(toWireTool) } : {}) },
        abort.signal,
      )) as { input_tokens?: unknown };
      if (typeof counted.input_tokens !== 'number') {
        throw new AppError('unavailable', 'The model server did not count the prompt');
      }
      let tokens = counted.input_tokens + images * IMAGE_TOKEN_ESTIMATE;
      let exact = images === 0;
      for (const part of audio) {
        const taken = await this.#audioTokens(chat, part, abort.signal);
        exact &&= taken !== null;
        tokens += taken ?? estimateAudioTokens(part);
      }
      return { tokens, exact };
    } finally {
      this.#inflight.delete(abort);
    }
  }

  /**
   * What one recording takes, markers included, as the server's own tokenizer counts it: how many tokens a
   * second of sound becomes differs several times over between audio encoders, so no fixed rate fits them
   * all. The server sizes the audio without encoding it. Null when it cannot say; the caller then estimates.
   */
  #audioTokens(chat: ChatServer, part: AudioPart, signal: AbortSignal): Promise<number | null> {
    const cached = chat.audioTokens.get(part.bytes);
    if (cached) return cached;
    const count = async (content: unknown) => {
      const reply = (await chat.server.json(
        'POST',
        '/v1/chat/completions/input_tokens',
        { messages: [{ role: 'user', content }] },
        signal,
      )) as { input_tokens?: unknown };
      if (typeof reply.input_tokens !== 'number') throw new Error('no token count');
      return reply.input_tokens;
    };
    const filler = { type: 'text', text: 'a' };
    chat.audioBaseline ??= count([filler]);
    const baseline = chat.audioBaseline;
    const counted = Promise.all([baseline, count([toWireAudio(part), filler])]).then(
      ([without, withAudio]) => Math.max(0, withAudio - without),
      () => {
        if (chat.audioBaseline === baseline) chat.audioBaseline = null;
        return null;
      },
    );
    // A count cut short by a stop or a lock is not an answer; the next prompt asks again.
    void counted.then((value) => {
      if (value === null) chat.audioTokens.delete(part.bytes);
    });
    chat.audioTokens.set(part.bytes, counted);
    return counted;
  }

  embeddingStatus(): EmbeddingStatus {
    if (this.#embedding?.server.alive) return 'ready';
    if (this.#embeddingStart) return 'loading';
    if (!this.#embeddingRecord()) return 'missing';
    return this.#embeddingError ? 'error' : 'stopped';
  }

  async embed(texts: string[], kind: EmbeddingKind): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const embedding = await this.#embeddingServer();
    if (embedding.idle) clearTimeout(embedding.idle);
    const prefix = EMBEDDING_PREFIXES[embedding.record.repoId]?.[kind] ?? '';
    const abort = new AbortController();
    this.#inflight.add(abort);
    const vectors: Float32Array[] = [];
    try {
      for (let start = 0; start < texts.length; start += EMBEDDING_BATCH) {
        const input = texts.slice(start, start + EMBEDDING_BATCH).map((text) => prefix + text);
        const reply = (await embedding.server.json('POST', '/v1/embeddings', { input }, abort.signal)) as {
          data?: { index: number; embedding: number[] }[];
        };
        const data = [...(reply.data ?? [])].sort((a, b) => a.index - b.index);
        if (data.length !== input.length)
          throw new AppError('unavailable', 'The embedding model returned the wrong number of vectors');
        for (const item of data) vectors.push(Float32Array.from(item.embedding));
      }
    } finally {
      this.#inflight.delete(abort);
      if (this.#embedding === embedding) {
        embedding.idle = setTimeout(() => this.#stopEmbedding(), EMBEDDING_IDLE_MS);
        embedding.idle.unref();
      }
    }
    return vectors;
  }

  /**
   * llama-server's slot "erase" clears the KV cache but keeps the last request (prompt and reply text)
   * for its debug view, and needs --slot-save-path to be callable at all. So a server that has seen
   * conversation text is killed instead, and the same model is started again in the background: the
   * weights are memory-mapped and still in the page cache, so the reload is quick.
   */
  wipeConversationState(): void {
    this.#abortInflight();
    this.#stopEmbedding();
    const chat = this.#chat;
    if (!chat?.dirty) return;
    this.#generation++;
    this.#stopChat();
    this.#set({ status: 'loading', modelId: chat.record.id, contextLength: chat.contextLength, error: null });
    void this.load(chat.record.id, chat.contextLength).catch(() => {
      this.#set({
        status: 'error',
        modelId: chat.record.id,
        contextLength: chat.contextLength,
        error: 'The model could not be reloaded',
      });
    });
  }

  shutdown(): void {
    this.#generation++;
    this.#abortInflight();
    this.#stopChat();
    this.#stopEmbedding();
  }

  /** Stops the embedding server if it runs this model; the next embed starts it again. */
  releaseModel(modelId: Id): void {
    if (this.#embedding?.record.id === modelId) this.#stopEmbedding();
  }

  #requireChat(): ChatServer {
    if (!this.#chat || this.#state.status !== 'loaded') throw new AppError('unavailable', 'No model is loaded');
    return this.#chat;
  }

  #stopChat(): void {
    const chat = this.#chat;
    this.#chat = null;
    this.#abortInflight();
    chat?.server.kill();
  }

  #abortInflight(): void {
    for (const abort of this.#inflight) abort.abort();
    this.#inflight.clear();
  }

  #embeddingRecord(): ModelRecord | null {
    return this.options.registry.records().find((record) => record.kind === 'embedding') ?? null;
  }

  #embeddingServer(): Promise<EmbeddingServer> {
    if (this.#embedding?.server.alive) return Promise.resolve(this.#embedding);
    if (this.#embeddingStart) return this.#embeddingStart;
    const record = this.#embeddingRecord();
    if (!record) return Promise.reject(new AppError('unavailable', 'The embedding model is not installed'));
    const generation = this.#embeddingGeneration;
    const modelDir = this.options.registry.folderOf(record);
    const start = LlamaServer.start({
      binary: this.options.binary,
      runDir: this.options.runDir,
      name: 'embedding',
      modelDir,
      args: [
        '--model',
        join(modelDir, record.files[0] ?? ''),
        '--embedding',
        '--ctx-size',
        String(EMBEDDING_CONTEXT),
        // Non-causal models embed a whole input in one micro-batch.
        '--batch-size',
        String(EMBEDDING_CONTEXT),
        '--ubatch-size',
        String(EMBEDDING_CONTEXT),
        '--gpu-layers',
        'all',
        '--parallel',
        '1',
      ],
      readyTimeoutMs: this.options.readyTimeoutMs,
    }).then(
      (server) => {
        if (generation !== this.#embeddingGeneration) {
          server.kill();
          throw new AppError('cancelled', 'The vault locked while the embedding model was starting');
        }
        const embedding: EmbeddingServer = { server, record, idle: null };
        this.#embedding = embedding;
        this.#embeddingError = null;
        server.onExit(() => {
          if (this.#embedding === embedding) this.#embedding = null;
        });
        return embedding;
      },
      (error: unknown) => {
        if (generation !== this.#embeddingGeneration) throw error;
        this.#embeddingError = error instanceof AppError ? error.message : 'The embedding model could not be started';
        throw error;
      },
    );
    this.#embeddingStart = start;
    const clear = () => {
      if (this.#embeddingStart === start) this.#embeddingStart = null;
    };
    start.then(clear, clear);
    return start;
  }

  #stopEmbedding(): void {
    this.#embeddingGeneration++;
    this.#embeddingStart = null;
    const embedding = this.#embedding;
    this.#embedding = null;
    if (embedding?.idle) clearTimeout(embedding.idle);
    embedding?.server.kill();
  }

  #set(state: ModelRuntimeState): void {
    this.#state = { ...state };
    for (const listener of this.#listeners) listener(this.state());
  }
}

async function readCapabilities(
  server: LlamaServer,
  contextLength: number,
  record: ModelRecord,
): Promise<ChatCapabilities> {
  const props = (await server.json('GET', '/props')) as {
    modalities?: { vision?: boolean; audio?: boolean };
    chat_template?: string;
    chat_template_caps?: { supports_tools?: boolean };
  };
  const models = (await server.json('GET', '/v1/models')) as { data?: { meta?: { n_ctx_train?: number } }[] };
  const trained = models.data?.[0]?.meta?.n_ctx_train;
  return {
    vision: props.modalities?.vision === true,
    audio: props.modalities?.audio === true,
    // The server works out whether a template can think but does not report it; the template text says.
    reasoning: templateSupportsReasoning(props.chat_template ?? null),
    tools: props.chat_template_caps?.supports_tools === true,
    trainedContextLength: typeof trained === 'number' && trained > 0 ? trained : record.maxContextLength,
    contextLength,
  };
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case 'system':
      return { role: 'system', content: message.content };
    case 'user':
      return {
        role: 'user',
        content:
          typeof message.content === 'string'
            ? message.content
            : message.content.map((part) =>
                part.type === 'text'
                  ? { type: 'text', text: part.text }
                  : part.type === 'audio'
                    ? toWireAudio(part)
                    : // Only inline data: URLs, so the server never fetches anything from the network.
                      {
                        type: 'image_url',
                        image_url: {
                          url: `data:${part.mimeType};base64,${Buffer.from(part.bytes).toString('base64')}`,
                        },
                      },
              ),
      };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        ...(message.reasoning ? { reasoning_content: message.reasoning } : {}),
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
}

function toWireTool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

/** Inline base64, as images are: the server is never given a path or a URL to read. */
function toWireAudio(part: AudioPart): Record<string, unknown> {
  return { type: 'input_audio', input_audio: { data: Buffer.from(part.bytes).toString('base64'), format: 'wav' } };
}

function estimateAudioTokens(part: AudioPart): number {
  const seconds = Math.max(0, part.bytes.byteLength - AUDIO_FORMAT.headerBytes) / AUDIO_BYTES_PER_SECOND;
  return Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND) + AUDIO_TOKENS_OVERHEAD;
}

function mergeToolCall(calls: Map<number, ToolCall>, part: Record<string, unknown>): void {
  const index = typeof part.index === 'number' ? part.index : calls.size;
  const fn = (part.function ?? {}) as { name?: unknown; arguments?: unknown };
  const current = calls.get(index) ?? { id: '', name: '', arguments: '' };
  if (typeof part.id === 'string' && part.id) current.id = part.id;
  if (typeof fn.name === 'string') current.name += fn.name;
  if (typeof fn.arguments === 'string') current.arguments += fn.arguments;
  calls.set(index, current);
}

async function* sseEvents(stream: AsyncIterable<unknown>): AsyncGenerator<Record<string, unknown>> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk as Buffer, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      const parsed = safeJson(data);
      if (parsed && typeof parsed === 'object') yield parsed as Record<string, unknown>;
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
