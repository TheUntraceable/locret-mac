import type { Id, ModelRuntimeState } from '../../shared/types';

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image';
  bytes: Uint8Array;
  mimeType: string;
}

/** A recording in the stored form (`AUDIO_FORMAT`: 16-bit mono WAV at 16 kHz). */
export interface AudioPart {
  type: 'audio';
  bytes: Uint8Array;
}

export type UserPart = TextPart | ImagePart | AudioPart;

export interface ToolCall {
  id: string;
  name: string;
  /** JSON text exactly as the model wrote it; parse and validate before use. */
  arguments: string;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | UserPart[] }
  | { role: 'assistant'; content: string; reasoning?: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: ToolDefinition[];
  /** Ask a reasoning-capable template to think first; ignored by templates that cannot. Defaults to true. */
  reasoning?: boolean;
  signal?: AbortSignal;
}

export type StopReason = 'end' | 'max-tokens' | 'tool-calls' | 'stopped';

export interface ChatStats {
  stopReason: StopReason;
  /** Complete tool calls, in the order the model made them; empty unless stopReason is 'tool-calls'. */
  toolCalls: ToolCall[];
  promptTokens: number;
  /** Prompt tokens served from the slot's cache rather than processed again. */
  cachedPromptTokens: number;
  completionTokens: number;
  /** From the request being sent to the first content or reasoning text; null if none arrived. */
  timeToFirstTokenMs: number | null;
  tokensPerSecond: number;
  durationMs: number;
}

export type ChatEvent =
  | { type: 'content'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'done'; stats: ChatStats };

export interface ChatCapabilities {
  vision: boolean;
  audio: boolean;
  reasoning: boolean;
  tools: boolean;
  trainedContextLength: number | null;
  contextLength: number;
}

export interface TokenCount {
  tokens: number;
  /** False when images or audio were counted by estimate rather than by the model's own encoder. */
  exact: boolean;
}

export type EmbeddingKind = 'query' | 'document';

export type EmbeddingStatus = 'missing' | 'stopped' | 'loading' | 'ready' | 'error';

/**
 * The model runtime. One chat model at a time, plus the installed embedding model started on first use.
 * Every method that takes conversation text sends it only to the local server over its private socket.
 */
export interface ModelRuntime {
  state(): ModelRuntimeState;
  onState(listener: (state: ModelRuntimeState) => void): () => void;

  /** Resolves when the model is loaded or has failed; the returned state says which. */
  load(modelId: Id, contextLength?: number): Promise<ModelRuntimeState>;
  unload(): Promise<ModelRuntimeState>;
  /** Null unless a chat model is loaded. */
  capabilities(): ChatCapabilities | null;

  /**
   * Streams one reply. Yields content and reasoning deltas as they arrive and always ends with one
   * 'done' event, including when `signal` aborts (stopReason 'stopped'). Throws AppError if no model
   * is loaded, the request is invalid, or the server fails mid-reply.
   */
  chat(request: ChatRequest): AsyncGenerator<ChatEvent, void, undefined>;
  /**
   * Tokens the messages take once the chat template is applied, without generating anything; with `tools`,
   * as a request that offers them. The messages must be ones a request could carry, a user message among
   * them: templates fail on anything else (Qwen's on a system message alone).
   */
  countTokens(messages: ChatMessage[], tools?: ToolDefinition[]): Promise<TokenCount>;

  /** Unit-length vectors, one per text, in order. Applies the model's query/document prefixes itself. */
  embed(texts: string[], kind: EmbeddingKind): Promise<Float32Array[]>;
  embeddingStatus(): EmbeddingStatus;

  /** Synchronous; registered with vault.onLock. Afterwards no server process holds conversation text. */
  wipeConversationState(): void;
  /** Kills every server process; for app quit. */
  shutdown(): void;
}
