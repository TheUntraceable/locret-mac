import type {
  EventChannel,
  EventMap,
  IpcErrorCode,
  IpcResult,
  LocretApi,
  RequestChannel,
  RequestOf,
  ResponseOf,
} from '../../../shared/contract';
import {
  type AttachmentMeta,
  AUDIO_BYTES_PER_SECOND,
  AUDIO_FORMAT,
  type Chat,
  type ChatListFilter,
  DEFAULT_MANNER,
  type Download,
  type HfGgufFile,
  type HfRepoListing,
  type Id,
  type InstalledModel,
  type MemoryItem,
  type Message,
  type MessagePathPage,
  MIN_EXPORT_PASSPHRASE,
  type ModelFit,
  type ModelRuntimeState,
  type Project,
  type RecallSource,
  type RecoveryDraft,
  type RecoveryInfo,
  type SearchIndexStatus,
  type Settings,
  type VaultState,
  VOICE_FORMAT,
  VOICE_MODEL,
  type VoiceRecording,
  type WebSearch,
} from '../../../shared/types';
import { encodeWav } from '../chat/wav';
import { PASSAGES } from '../settings/voice-files';
import {
  AUDIO_MODEL,
  ago,
  attachmentMeta,
  createSeed,
  LONG_REPLY,
  MODELS,
  REASONING_PLANS,
  REPLIES,
  SEED_PROJECTS,
  type SeedAttachment,
  type SeedMessage,
  stats,
} from './seed';

// Searched for by scripts/verify-renderer-bundle.mjs: it must never appear in a production build.
export const MOCK_MARKER = 'LOCRET-DEV-MOCK';

class MockError extends Error {
  constructor(
    readonly code: IpcErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type Handlers = { [C in RequestChannel]: (request: RequestOf<C>) => ResponseOf<C> | Promise<ResponseOf<C>> };

/** A reply as a real model streamed it (scripts/film/replies): when each piece arrived, and llama-server's timings. */
export interface RecordedReply {
  /** [ms since the request, content, reasoning] */
  events: [number, string, string][];
  timings: { prompt_n: number; cache_n: number; predicted_n: number; predicted_per_second: number };
  recall: RecallSource[];
}

export interface MockControls {
  pauseStreams(): void;
  resumeStreams(): void;
  emit<E extends EventChannel>(event: E, payload: EventMap[E]): void;
  failNext(channel: RequestChannel, code: IpcErrorCode, message: string): void;
  /** The next reply is this recording, at the pace it was recorded, in place of the canned text. */
  playReply(reply: RecordedReply): void;
}

declare global {
  interface Window {
    __locretMock?: MockControls;
  }
}

const GB = 1_000_000_000;
const VOICE_INSTALLED: InstalledModel = {
  id: 'model-voice',
  kind: 'voice',
  repoId: VOICE_MODEL.repoId,
  fileName: VOICE_MODEL.filePath,
  displayName: VOICE_MODEL.displayName,
  sizeBytes: VOICE_MODEL.sizeBytes,
  quantization: null,
  vision: false,
  audio: false,
  reasoning: false,
  maxContextLength: null,
  installedAt: 0,
};

/** A quiet hum standing in for speech, as bare samples or as a recording's WAV. */
function tone(seconds: number, wav: boolean): Uint8Array {
  const samples = new Float32Array(Math.round(seconds * VOICE_FORMAT.sampleRate)).map(
    (_, index) => Math.sin((index * 2 * Math.PI * 180) / VOICE_FORMAT.sampleRate) * 0.05,
  );
  const bytes = encodeWav(samples, VOICE_FORMAT.sampleRate);
  return wav ? bytes : bytes.slice(VOICE_FORMAT.headerBytes);
}
const MEMORY_BYTES = 36 * 1024 ** 3;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let idCounter = 0;
const CANNED_PAGES = [
  { title: 'Lisbon tram network: routes and timetables', url: 'https://example.com/lisbon/trams' },
  { title: 'Weekend weather for Lisbon', url: 'https://example.org/weather/lisbon' },
  // Goes to example.net, whatever its start says.
  {
    title: 'What changed in the latest release',
    url: 'https://www.trusted.example.releases.and.downloads.for.every.system@example.net/blog/release-notes?from=search&page=1',
  },
];

const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++idCounter}`;

export async function installMock(params: URLSearchParams): Promise<void> {
  const vaultParam = params.get('vault');
  let vaultState: VaultState = vaultParam === 'locked' || vaultParam === 'no-vault' ? vaultParam : 'unlocked';
  const embedding =
    (['ready', 'missing', 'downloading'] as const).find((v) => v === params.get('embedding')) ?? 'ready';
  const seed = createSeed({
    withChats: params.get('chats') !== 'none',
    withModels: params.get('models') !== 'none',
    embedding,
  });
  const latency = Number(params.get('latency') ?? 60);
  const streamMode = params.get('stream') ?? 'normal';
  const loadMs = Number(params.get('load') ?? 1_200);
  const failParam = new Set((params.get('fail') ?? '').split(',').filter(Boolean));
  // `unlock=hold` leaves Touch ID asking forever; a number is how long it takes.
  const unlockParam = params.get('unlock');
  // As main grants it: only the first status read after launch may prompt by itself.
  let autoPrompt = params.has('autoprompt');
  // Set by the mock rotation on its way through the reload, as main reports it: once.
  let rotated = params.has('rotated');
  // `key=v1` is a vault from before the post-quantum key; `key=software` the dev software key.
  const keyParam = params.get('key');
  // `recovery=ready|covered|pending|unrecognised` gives the vault a slot; `ready` covers no sealed chats.
  let recoveryState = params.get('recovery') ?? 'none';
  let recoveryPreset = { threshold: 2, shares: 3 };
  let recoveryDraft: RecoveryDraft | null = null;
  const recoveryOut = (): RecoveryInfo | null =>
    recoveryState === 'none'
      ? null
      : recoveryState === 'unrecognised'
        ? { state: 'unrecognised' }
        : {
            state: 'ready',
            ...recoveryPreset,
            createdAt: ago(9),
            kitId: '7C3E-19A4',
            key: {
              version: 2,
              provider: 'recovery',
              agreement: ['ECDH P-256', 'ML-KEM-1024'],
              derivation: 'HKDF-SHA256',
              wrap: 'AES-256-GCM',
              fingerprint: 'D41A 6E07 92BC 3F58',
            },
            sealed: recoveryState === 'covered' ? 'covered' : recoveryState === 'pending' ? 'pending' : 'none',
          };
  const recoveryStatus = () => (recoveryState === 'none' ? null : { threshold: recoveryPreset.threshold });
  const failOnce = new Map<RequestChannel, { code: IpcErrorCode; message: string }>();

  const chats = new Map(seed.chats.map((chat) => [chat.id, chat]));
  const messages = new Map<Id, SeedMessage>(seed.messages.map((message) => [message.id, message]));
  const attachments = new Map<Id, SeedAttachment>(seed.attachments.map((a) => [a.meta.id, a]));
  // `models=audio` adds a model that hears audio and makes it the default, so the composer offers Record.
  const audioFirst = params.get('models') === 'audio';
  let installed: InstalledModel[] = audioFirst ? [AUDIO_MODEL, ...seed.models] : seed.models;
  const downloads = new Map<Id, Download>(
    params.get('downloads') === 'none' ? [] : seed.downloads.map((d) => [d.id, d]),
  );
  let memory: MemoryItem[] = seed.memory;
  // `voice=ready` has the voice model and two recordings of the owner; `voice=model` the model alone.
  const voiceParam = params.get('voice');
  if (voiceParam === 'ready' || voiceParam === 'model') installed = [...installed, VOICE_INSTALLED];
  let recordings: VoiceRecording[] =
    voiceParam === 'ready'
      ? PASSAGES.slice(0, 2).map((transcript, index) => ({
          id: `voice-${index}`,
          transcript,
          seconds: 9.4 - index * 1.2,
          createdAt: ago(1),
          chosen: index === 0,
        }))
      : [];
  let speechPassages = 0;
  let savingSpeech = false;
  let manner = DEFAULT_MANNER;
  let mockCall: { id: Id; heard: number; quietSince: number; talkingSince: number | null } | null = null;
  // `projects=some` files a few seeded chats in three projects; `projects=many` adds five more.
  const projectsParam = params.get('projects');
  const seededProjects =
    projectsParam === 'many' ? SEED_PROJECTS : projectsParam === 'some' ? SEED_PROJECTS.slice(0, 3) : [];
  const projects = new Map<Id, Omit<Project, 'chatCount'>>(
    seededProjects.map(({ id, name, instructions }, i) => [
      id,
      { id, name, instructions, createdAt: ago(40 - i), updatedAt: ago(10 - i) },
    ]),
  );
  for (const { id, chats: filed } of seededProjects) {
    for (const chatId of filed) {
      const chat = chats.get(chatId);
      if (chat) chats.set(chatId, { ...chat, projectId: id });
    }
  }
  // `sealed=some` seals two seeded chats; `touch=hold` leaves Touch ID asking forever, a number is how long it takes.
  if (params.get('sealed') === 'some') {
    for (const id of ['chat-branches', 'chat-long']) {
      const chat = chats.get(id);
      if (chat) chats.set(id, { ...chat, sealed: true, starred: false, projectId: null });
    }
  }
  const touchParam = params.get('touch');
  const askTouchId = async () => {
    if (touchParam === 'hold') await new Promise<never>(() => {});
    await sleep(Number(touchParam ?? 500));
  };
  let openSealedId: Id | null = null;
  const sealedOut = (chat: Chat) => ({ id: chat.id, createdAt: chat.createdAt, updatedAt: chat.updatedAt });
  let instructions =
    'Answer briefly, with the conclusion first. Use metric units and British spelling. When I ask for a recipe, give quantities for two.';
  let settings: Settings = {
    autoLockMinutes: 15,
    defaultModelId: audioFirst
      ? AUDIO_MODEL.id
      : installed.some((m) => m.id === MODELS.qwen.id)
        ? MODELS.qwen.id
        : null,
    recallEnabled: true,
    // `expanded=proj-garden,proj-work` opens those projects in the sidebar.
    expandedProjects: (params.get('expanded') ?? '').split(',').filter(Boolean),
    // `appearance=macos` starts in the macOS appearance.
    ...(params.get('appearance') === 'macos' ? { appearance: 'macos' } : {}),
  };
  let runtime: ModelRuntimeState = settings.defaultModelId
    ? { status: 'loaded', modelId: settings.defaultModelId, contextLength: 16_384, error: null }
    : { status: 'unloaded', modelId: null, contextLength: null, error: null };
  let search: SearchIndexStatus = {
    embeddingModel: embedding === 'ready' ? 'ready' : embedding,
    indexedChunks: embedding === 'ready' ? 1_832 : 0,
    pendingChunks: embedding === 'ready' ? 0 : 1_832,
  };

  const listeners = new Map<EventChannel, Set<(payload: never) => void>>();
  function emit<E extends EventChannel>(event: E, payload: EventMap[E]) {
    const copy = structuredClone(payload);
    setTimeout(() => {
      for (const listener of listeners.get(event) ?? []) (listener as (p: EventMap[E]) => void)(copy);
    }, 0);
  }

  // Message tree helpers.
  const childrenOf = (chatId: Id, parentId: Id | null) =>
    [...messages.values()]
      .filter((m) => m.chatId === chatId && m.parentId === parentId)
      .sort((a, b) => a.createdAt - b.createdAt);

  function withSiblings(message: SeedMessage): Message {
    const ids = childrenOf(message.chatId, message.parentId).map((m) => m.id);
    return { ...message, siblings: { ids, index: ids.indexOf(message.id) } };
  }

  function pathTo(leafId: Id | null): SeedMessage[] {
    const path: SeedMessage[] = [];
    let cursor = leafId ? messages.get(leafId) : undefined;
    while (cursor) {
      path.unshift(cursor);
      cursor = cursor.parentId ? messages.get(cursor.parentId) : undefined;
    }
    return path;
  }

  function page(chatId: Id, before?: Id, limit = 40): MessagePathPage {
    const chat = requireChat(chatId);
    const path = pathTo(chat.activeLeafId);
    const end = before ? path.findIndex((m) => m.id === before) : path.length;
    const start = Math.max(0, end - limit);
    return {
      chatId,
      activeLeafId: chat.activeLeafId,
      messages: path.slice(start, end).map(withSiblings),
      olderCursor: start > 0 ? (path[start]?.id ?? null) : null,
    };
  }

  function newestLeaf(messageId: Id): Id {
    let current = messages.get(messageId);
    while (current) {
      const next = childrenOf(current.chatId, current.id).at(-1);
      if (!next) return current.id;
      current = next;
    }
    return messageId;
  }

  function requireChat(chatId: Id): Chat {
    const chat = chats.get(chatId);
    if (!chat || (chat.sealed && openSealedId !== chatId))
      throw new MockError('not-found', 'That chat no longer exists.');
    return chat;
  }

  const summary = ({ settings: _s, activeLeafId: _l, ...rest }: Chat) => rest;

  function touch(chat: Chat, patch: Partial<Chat> = {}) {
    const next = { ...chat, ...patch, updatedAt: Date.now() };
    chats.set(chat.id, next);
    if (!chat.incognito) emit('chats:changed', { chatId: chat.id, change: 'updated', chat: summary(next) });
    if (chat.sealed) emit('sealed:changed', { chatId: chat.id, change: 'updated', chat: sealedOut(next) });
    return next;
  }

  // Streaming.
  interface Running {
    generationId: Id;
    chatId: Id;
    messageId: Id;
    stop: boolean;
  }
  const running = new Map<Id, Running>();
  let paused = false;
  const waiting: (() => void)[] = [];
  let recallTurn = 0;
  let recorded: RecordedReply | null = null;
  const untilResumed = () => (paused ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve());

  // As main chooses: the retry's model, the chat's, the default, then whichever is loaded.
  function modelFor(chat: Chat, override?: Id): InstalledModel {
    for (const id of [override, chat.settings.modelId, settings.defaultModelId, runtime.modelId]) {
      const model = installed.find((m) => m.id === id && m.kind === 'chat');
      if (model) return model;
    }
    throw new MockError(
      'unavailable',
      'No model to reply with. Download a chat model, or choose one for this chat or as the default in Settings.',
    );
  }

  // Main loads (or switches) the model as part of the reply, before the first token.
  async function ensureLoaded(model: InstalledModel, contextLength: number | null) {
    if (runtime.modelId === model.id && runtime.status === 'loaded' && contextLength === null) return;
    if (runtime.modelId === model.id && runtime.status === 'loaded' && runtime.contextLength === contextLength) return;
    const loading: ModelRuntimeState = {
      status: 'loading',
      modelId: model.id,
      contextLength: contextLength ?? 16_384,
      error: null,
    };
    setRuntime(loading);
    await sleep(loadMs);
    setRuntime({ ...loading, status: 'loaded' });
  }

  function pieces(text: string): string[] {
    const words = text.split(/(?<=\s)/);
    const out: string[] = [];
    for (let i = 0; i < words.length; ) {
      const n = 1 + Math.floor(Math.random() * 3);
      out.push(words.slice(i, i + n).join(''));
      i += n;
    }
    return out;
  }

  async function stream(run: Running, model: InstalledModel, userText: string, chat: Chat) {
    const message = messages.get(run.messageId);
    if (!message) return;
    const lower = userText.toLowerCase();
    const fails = lower.includes('error');
    const content = lower.includes('long') ? LONG_REPLY : (REPLIES[userText.length % REPLIES.length] ?? '');
    const thinks = model.reasoning && chat.settings.thinking !== false;
    const reasoning = thinks ? (REASONING_PLANS[userText.length % REASONING_PLANS.length] ?? '') : '';
    const pace = streamMode === 'slow' ? 4 : 1;
    // Roughly a token per 3.6 characters; a chat's max tokens cuts the reply, thinking included.
    const budget = chat.settings.maxTokens === null ? Number.POSITIVE_INFINITY : chat.settings.maxTokens * 3.6;
    let spent = 0;
    let reasoningMs: number | null = null;

    await ensureLoaded(model, chat.settings.contextLength);
    const started = performance.now();

    const recording = recorded;
    recorded = null;
    if (recording) {
      await replay(run, model, chat, message, recording, started);
      return;
    }

    const recalls = !chat.incognito && !chat.sealed && chat.settings.recallEnabled && settings.recallEnabled;
    if (recalls && recallTurn++ % 2 === 0) {
      const sources = [...messages.values()]
        .filter(
          (m) =>
            m.chatId !== chat.id && !chats.get(m.chatId)?.sealed && m.role === 'assistant' && m.content.length > 80,
        )
        .slice(0, 3)
        .map((m) => ({
          chatId: m.chatId,
          chatTitle: chats.get(m.chatId)?.title ?? '',
          messageId: m.id,
          snippet: m.content.slice(0, 90),
          score: 0.7,
        }));
      message.recall = sources;
      emit('generation:recall', { ...run, sources });
    }

    // As main does: only a vault chat with the switch on searches, and only titles and URLs are kept.
    if (chat.settings.webSearch && !chat.incognito && !chat.sealed) {
      const search: WebSearch = {
        id: newId('web'),
        query: userText.replace(/\s+/g, ' ').trim().slice(0, 400) || 'search',
        results: [],
        error: null,
        pending: true,
      };
      message.webSearches = [search];
      emit('generation:web-search', { ...run, search });
      await sleep(900 * pace);
      const done: WebSearch = { ...search, pending: false, results: CANNED_PAGES };
      message.webSearches = [done];
      emit('generation:web-search', { ...run, search: done });
    }

    const emitDelta = (contentDelta: string, reasoningDelta: string) => {
      message.content += contentDelta;
      message.reasoning = reasoningDelta || message.reasoning ? (message.reasoning ?? '') + reasoningDelta : null;
      emit('generation:delta', { ...run, content: contentDelta, reasoning: reasoningDelta });
    };

    const reasoningPieces = pieces(reasoning);
    for (const [i, piece] of reasoningPieces.entries()) {
      if (run.stop || spent >= budget) break;
      if (streamMode === 'hold-reasoning' && i === Math.floor(reasoningPieces.length / 2)) paused = true;
      await untilResumed();
      await sleep((60 + Math.random() * 60) * pace);
      emitDelta('', piece);
      spent += piece.length;
    }
    if (reasoning) reasoningMs = Math.round(performance.now() - started);
    const contentPieces = pieces(content);
    const stopAt = fails ? Math.floor(contentPieces.length * 0.3) : contentPieces.length;
    for (const [i, piece] of contentPieces.entries()) {
      if (run.stop || i >= stopAt || spent >= budget) break;
      spent += piece.length;
      if (streamMode === 'hold' && i === Math.floor(contentPieces.length * 0.45)) paused = true;
      await untilResumed();
      await sleep((25 + Math.random() * 35) * pace);
      emitDelta(piece, '');
    }

    if (lower.includes('remember') && !chat.incognito && !chat.sealed) {
      const item: MemoryItem = {
        id: newId('mem'),
        text: userText.replace(/^.*remember( that)?/i, '').trim() || userText,
        source: 'model',
        chatId: chat.id,
        messageId: message.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      memory = [item, ...memory];
      message.savedMemories = [...message.savedMemories, item];
      emit('generation:memory-saved', { ...run, memory: item });
    }

    const completionTokens = Math.round(message.content.length / 3.6);
    message.status = run.stop ? 'stopped' : fails ? 'error' : 'complete';
    message.error = fails ? 'The model stopped responding. It may have run out of memory.' : null;
    message.stats = stats(model, completionTokens, {
      reasoningTokens: reasoning ? Math.round(reasoning.length / 3.6) : null,
      durationMs: Math.round(performance.now() - started),
      reasoningMs,
      stopReason: run.stop ? 'stopped' : fails ? 'error' : spent >= budget ? 'max-tokens' : 'end',
      omittedMessages: 0,
    });
    running.delete(run.generationId);
    emit('generation:finished', { generationId: run.generationId, chatId: run.chatId, message: withSiblings(message) });
    touch(requireChat(chat.id));
  }

  async function replay(
    run: Running,
    model: InstalledModel,
    chat: Chat,
    message: SeedMessage,
    recording: RecordedReply,
    started: number,
  ) {
    if (recording.recall.length > 0) {
      message.recall = recording.recall;
      emit('generation:recall', { ...run, sources: recording.recall });
    }
    let reasoningMs: number | null = null;
    for (const [at, content, reasoning] of recording.events) {
      await sleep(started + at - performance.now());
      if (run.stop) break;
      if (content && message.reasoning && reasoningMs === null) reasoningMs = at;
      message.content += content;
      if (reasoning) message.reasoning = (message.reasoning ?? '') + reasoning;
      emit('generation:delta', { ...run, content, reasoning });
    }
    const { timings } = recording;
    message.status = run.stop ? 'stopped' : 'complete';
    message.stats = stats(model, timings.predicted_n, {
      promptTokens: timings.prompt_n + timings.cache_n,
      reasoningTokens: recording.events.filter(([, , reasoning]) => reasoning).length,
      tokensPerSecond: Math.round(timings.predicted_per_second * 10) / 10,
      timeToFirstTokenMs: recording.events[0]?.[0] ?? 0,
      durationMs: Math.round(performance.now() - started),
      reasoningMs,
      stopReason: run.stop ? 'stopped' : 'end',
    });
    running.delete(run.generationId);
    emit('generation:finished', { generationId: run.generationId, chatId: run.chatId, message: withSiblings(message) });
    touch(requireChat(chat.id));
  }

  function startReply(chat: Chat, parentId: Id | null, userText: string, modelOverride?: Id) {
    const model = modelFor(chat, modelOverride);
    const assistant: SeedMessage = {
      id: newId('msg'),
      chatId: chat.id,
      parentId,
      role: 'assistant',
      content: '',
      reasoning: null,
      status: 'streaming',
      error: null,
      createdAt: Date.now(),
      attachments: [],
      stats: null,
      recall: [],
      savedMemories: [],
      webSearches: [],
    };
    messages.set(assistant.id, assistant);
    chats.set(chat.id, { ...chat, activeLeafId: assistant.id });
    const run: Running = { generationId: newId('gen'), chatId: chat.id, messageId: assistant.id, stop: false };
    running.set(run.generationId, run);
    void stream(run, model, userText, chat);
    return { run, assistant };
  }

  function addUserMessage(chat: Chat, parentId: Id | null, content: string, attachmentIds: Id[]): SeedMessage {
    const metas = attachmentIds.map((id) => {
      const stored = attachments.get(id);
      if (!stored || stored.chatId !== chat.id) {
        throw new MockError('invalid-request', 'An attachment was not added to this chat.');
      }
      stored.pending = false;
      return stored.meta;
    });
    const user: SeedMessage = {
      id: newId('msg'),
      chatId: chat.id,
      parentId,
      role: 'user',
      content,
      reasoning: null,
      status: 'complete',
      error: null,
      createdAt: Date.now(),
      attachments: metas,
      stats: null,
      recall: [],
      savedMemories: [],
      webSearches: [],
    };
    messages.set(user.id, user);
    return user;
  }

  // Models and downloads.
  let hfUser: string | null = null;
  let signInTimer: ReturnType<typeof setTimeout> | undefined;
  function fitFor(bytes: number): ModelFit {
    const ratio = bytes / MEMORY_BYTES;
    if (ratio < 0.35) return 'fits';
    if (ratio < 0.6) return 'tight';
    return 'too-large';
  }

  function resolve(input: string): HfRepoListing {
    const trimmed = input.trim();
    const match =
      /^(?:https?:\/\/)?(?:www\.)?huggingface\.co\/([\w.-]+\/[\w.-]+)(?:\/(?:blob|resolve)\/[\w.-]+\/(.+\.gguf))?\/?$/i.exec(
        trimmed,
      ) ?? /^([\w.-]+\/[\w.-]+)$/.exec(trimmed);
    if (!match?.[1]) {
      throw new MockError(
        'invalid-request',
        'That isn’t a Hugging Face link. Paste a link like huggingface.co/user/model, or user/model.',
      );
    }
    const repoId = match[1];
    const lower = repoId.toLowerCase();
    if (lower.includes('missing')) throw new MockError('not-found', `Hugging Face has no model called ${repoId}.`);
    if (lower.includes('offline'))
      throw new MockError('unavailable', 'Can’t reach Hugging Face. Check your connection and try again.');
    if (lower.includes('nogguf')) {
      return { repoId, revision: 'main', files: [], projectors: [], projectorInput: null, recommendedPath: null };
    }

    const params = Number(/(\d+(?:\.\d+)?)b/i.exec(repoId)?.[1] ?? 8);
    const base = repoId.split('/')[1]?.replace(/-GGUF$/i, '') ?? 'model';
    const quants: [string, number][] = [
      ['Q2_K', 0.36],
      ['Q3_K_M', 0.47],
      ['Q4_K_S', 0.56],
      ['Q4_K_M', 0.6],
      ['Q5_K_M', 0.7],
      ['Q6_K', 0.82],
      ['Q8_0', 1.06],
      ['F16', 2],
    ];
    const files: HfGgufFile[] = quants.map(([quantization, bytesPerParam]) => {
      const sizeBytes = Math.round(params * bytesPerParam * GB);
      const split = sizeBytes > 50 * GB;
      return {
        path: split ? `${quantization}/${base}-${quantization}-00001-of-00002.gguf` : `${base}-${quantization}.gguf`,
        sizeBytes,
        quantization,
        shardCount: split ? 2 : 1,
        fit: fitFor(sizeBytes),
      };
    });
    const best = [...files].reverse().find((f) => f.fit === 'fits' && f.quantization !== 'F16');
    if (best) best.fit = 'recommended';
    // Real repos also hold files whose names carry no quantisation; the list must stay readable with them.
    const patchBytes = Math.round(params * 0.5 * GB);
    files.push({
      path: `patches/${base}-abliterated-patch-all-0.gguf`,
      sizeBytes: patchBytes,
      quantization: null,
      shardCount: 1,
      fit: fitFor(patchBytes),
    });
    const hears = /audio|realtime|omni|voice/i.test(repoId);
    const projectors: HfGgufFile[] =
      hears || /vl|vision|gemma-3|mistral-small/i.test(repoId)
        ? [
            {
              path: 'mmproj-F16.gguf',
              sizeBytes: Math.round(0.85 * GB),
              quantization: 'F16',
              shardCount: 1,
              fit: 'fits',
            },
          ]
        : [];
    const named = match[2] && files.find((f) => f.path === match[2]) ? match[2] : null;
    return {
      repoId,
      revision: 'main',
      files,
      projectors,
      projectorInput: projectors.length === 0 ? null : hears ? 'audio' : 'vision',
      recommendedPath: named ?? best?.path ?? null,
    };
  }

  function finishDownload(download: Download) {
    download.status = 'verifying';
    emit('downloads:changed', download);
    setTimeout(() => {
      download.status = 'completed';
      emit('downloads:changed', download);
      const fileName = download.filePath.split('/').at(-1) ?? download.filePath;
      const model: InstalledModel = {
        id: newId('model'),
        kind: download.kind,
        repoId: download.repoId,
        fileName,
        displayName: fileName
          .replace(/\.gguf$/, '')
          .replace(/-(Q\d.*|F16)$/i, '')
          .replace(/[_-]/g, ' '),
        sizeBytes: download.totalBytes,
        quantization: /(Q\d_\w+|Q\d_0|F16)/.exec(fileName)?.[1] ?? null,
        vision: download.projectorPath !== null && !/audio|realtime|omni|voice/i.test(download.repoId),
        audio: download.projectorPath !== null && /audio|realtime|omni|voice/i.test(download.repoId),
        reasoning: false,
        maxContextLength: 32_768,
        installedAt: Date.now(),
      };
      installed = [...installed, model];
      emit('models:changed', installed);
      if (download.kind === 'embedding') {
        search = { embeddingModel: 'ready', indexedChunks: 1_832, pendingChunks: 0 };
        emit('search:status', search);
      }
    }, 1_200);
  }

  setInterval(() => {
    for (const download of downloads.values()) {
      if (download.status !== 'downloading') continue;
      const speed = (download.kind === 'embedding' ? 12_000_000 : 38_000_000) * (0.85 + Math.random() * 0.3);
      download.bytesPerSecond = Math.round(speed);
      download.receivedBytes = Math.min(download.totalBytes, download.receivedBytes + speed / 2);
      emit('downloads:progress', {
        id: download.id,
        status: download.status,
        receivedBytes: download.receivedBytes,
        totalBytes: download.totalBytes,
        bytesPerSecond: download.bytesPerSecond,
      });
      if (download.receivedBytes >= download.totalBytes) finishDownload(download);
    }
  }, 500);

  function setRuntime(next: ModelRuntimeState) {
    runtime = next;
    emit('models:runtime', runtime);
  }

  const pngCache = new Map<Id, Promise<Uint8Array>>();
  function picture(id: Id): Promise<Uint8Array> {
    const cached = pngCache.get(id);
    if (cached) return cached;
    const made = (async () => {
      const canvas = new OffscreenCanvas(960, 600);
      const g = canvas.getContext('2d');
      if (!g) return new Uint8Array();
      g.fillStyle = '#f4f4f2';
      g.fillRect(0, 0, 960, 600);
      g.strokeStyle = '#9a9a96';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(80, 60);
      g.lineTo(80, 520);
      g.lineTo(900, 520);
      g.stroke();
      g.strokeStyle = '#222';
      g.lineWidth = 5;
      g.beginPath();
      const values = [210, 190, 220, 205, 230, 215, 240, 380, 420, 410, 440, 455];
      values.forEach((v, i) => {
        const x = 110 + i * 70;
        const y = 520 - v;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      });
      g.stroke();
      g.fillStyle = '#555';
      g.font = '28px sans-serif';
      g.fillText('Daily energy use (kWh)', 100, 46);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      return new Uint8Array(await blob.arrayBuffer());
    })();
    pngCache.set(id, made);
    return made;
  }

  const unreadable = (name: string) =>
    `“${name}” is not a file Locret can read. Attach images (JPEG, PNG, HEIC, GIF, WebP and the like), PDFs, or text files.`;

  // Search.
  const SYNONYMS: Record<string, string[]> = {
    run: ['10k', 'training', 'run'],
    money: ['budget', 'mortgage', 'tax', 'deposit'],
    code: ['typescript', 'sql', 'git', 'python', 'css'],
    food: ['pasta', 'risotto', 'curry', 'pancakes', 'bread'],
    trip: ['lisbon', 'edinburgh', 'camping'],
    pay: ['salary', 'offer'],
  };

  function snippetAround(text: string, at: number, words: string[]) {
    const start = Math.max(0, text.lastIndexOf(' ', Math.max(0, at - 60)) + 1);
    const endGuess = Math.min(text.length, start + 160);
    const end = endGuess < text.length ? text.lastIndexOf(' ', endGuess) : text.length;
    const body = text.slice(start, end).replace(/\s+/g, ' ');
    const snippet = `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
    const lower = snippet.toLowerCase();
    const highlights: [number, number][] = [];
    for (const word of words) {
      for (let i = lower.indexOf(word); i !== -1; i = lower.indexOf(word, i + word.length)) {
        highlights.push([i, i + word.length]);
      }
    }
    return { snippet, highlights: highlights.sort((a, b) => a[0] - b[0]) };
  }

  const visibleChats = () => [...chats.values()].filter((c) => !c.archived && !c.incognito && !c.sealed);

  function projectOut(project: Omit<Project, 'chatCount'>): Project {
    const chatCount = [...chats.values()].filter((c) => c.projectId === project.id && c.activeLeafId !== null).length;
    return { ...project, chatCount };
  }

  function requireProject(projectId: Id) {
    const project = projects.get(projectId);
    if (!project) throw new MockError('not-found', 'That project no longer exists.');
    return project;
  }

  function projectName(raw: string, except: Id | null) {
    const name = raw.replace(/\s+/g, ' ').trim();
    if (!name) throw new MockError('invalid-request', 'A project needs a name');
    const taken = [...projects.values()].find((p) => p.id !== except && p.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new MockError('invalid-request', `You already have a project called “${name}”`);
    return name;
  }

  function listPage(all: Chat[], cursor: string | undefined, limit: number) {
    const offset = Number(cursor ?? 0);
    const items = all.slice(offset, offset + limit).map(summary);
    return { items, nextCursor: offset + limit < all.length ? String(offset + limit) : null };
  }

  const handlers: Handlers = {
    'vault:status': () => {
      const prompt = autoPrompt;
      autoPrompt = false;
      const reloaded = rotated;
      rotated = false;
      return {
        state: vaultState,
        autoPrompt: prompt,
        insecureDevKey: keyParam === 'software',
        replaced: reloaded ? 'rotated' : null,
        keyMissing: vaultState === 'no-vault' && params.has('keyless'),
        recovery: recoveryStatus(),
      };
    },
    'vault:create': async () => {
      await sleep(400);
      vaultState = 'unlocked';
      return { state: vaultState, autoPrompt: false, insecureDevKey: false, recovery: null };
    },
    'vault:unlock': async () => {
      if (unlockParam === 'hold') await new Promise<never>(() => {});
      await sleep(Number(unlockParam ?? 400));
      vaultState = 'unlocked';
      return { state: vaultState, autoPrompt: false, insecureDevKey: false, recovery: recoveryStatus() };
    },
    'vault:lock': () => {
      const url = new URL(location.href);
      url.searchParams.set('vault', 'locked');
      history.replaceState(null, '', url);
      setTimeout(() => location.reload(), 50);
      return undefined;
    },
    'vault:info': () => ({
      createdAt: ago(122),
      schemaVersion: 5,
      keyRotatedAt: params.has('rotated') ? Date.now() : null,
      key: {
        version: keyParam === 'v1' ? 1 : 2,
        provider: keyParam === 'software' ? 'software' : 'secure-enclave',
        agreement: keyParam === 'v1' ? ['ECDH P-256'] : ['ECDH P-256', 'ML-KEM-1024'],
        derivation: 'HKDF-SHA256',
        wrap: 'AES-256-GCM',
        fingerprint: keyParam === 'v1' ? '9C41 07BE 2F3A 44D0' : '3F2A 9C11 E6D8 5B07',
      },
      database: {
        format: 'SQLCipher 4',
        pageCipher: 'AES-256-CBC',
        pageMac: 'HMAC-SHA-512',
        keyDerivation: 'None: the 256-bit master key is the page key',
        macKeyDerivation: 'PBKDF2-HMAC-SHA-512, 2 iterations',
        pageSize: 4096,
        pageCount: 1843,
        library: 'SQLite3 Multiple Ciphers 2.7.1',
      },
      sealed: {
        key: [...chats.values()].some((chat) => chat.sealed)
          ? {
              version: 2,
              provider: keyParam === 'software' ? 'software' : 'secure-enclave',
              agreement: ['ECDH P-256', 'ML-KEM-1024'],
              derivation: 'HKDF-SHA256',
              wrap: 'AES-256-GCM',
              fingerprint: 'B71E 04C9 3A5D 8F20',
            }
          : null,
        chatKey: 'HKDF-SHA256 from the seal secret and the chat’s id',
        chatCipher: 'AES-256-GCM, a new nonce on every save',
        count: [...chats.values()].filter((chat) => chat.sealed && chat.activeLeafId !== null).length,
      },
      recovery: recoveryOut(),
    }),
    'vault:verify': async () => {
      await sleep(900);
      return params.get('verify') === 'fail'
        ? {
            ok: false,
            pages: 1843,
            elapsedMs: 214,
            problems: ['Page 1207 failed its authentication check.', 'Page 1208 failed its authentication check.'],
          }
        : { ok: true, pages: 1843, elapsedMs: 214, problems: [] };
    },
    'vault:rotate': async () => {
      await sleep(900);
      // As main does: the vault locks on the way, which reloads this page, and the call never returns.
      const url = new URL(location.href);
      url.searchParams.set('rotated', '1');
      history.replaceState(null, '', url);
      location.reload();
      return new Promise<never>(() => {});
    },
    'vault:export': async ({ passphrase }) => {
      if (passphrase.length < MIN_EXPORT_PASSPHRASE)
        throw new MockError('invalid-request', `The passphrase must be at least ${MIN_EXPORT_PASSPHRASE} characters.`);
      await sleep(700);
      return { status: 'saved', fileName: 'Locret 2026-12-02.locret' };
    },
    'vault:import': async ({ passphrase }) => {
      await sleep(700);
      if (passphrase === 'wrong') throw new MockError('auth-failed', 'That passphrase doesn’t open this file.');
      // As main does: an open vault is locked first, which reloads this page, and the call never returns.
      if (vaultState === 'unlocked') {
        location.reload();
        return new Promise<never>(() => {});
      }
      vaultState = 'unlocked';
      return { status: 'imported' };
    },

    'recovery:create': async ({ threshold, shares }) => {
      await askTouchId();
      recoveryPreset = { threshold, shares };
      recoveryDraft = {
        draftId: newId('draft'),
        kitId: '7C3E-19A4',
        threshold,
        shares: Array.from({ length: shares }, (_, index) => ({ number: index + 1, words: mockShare(index) })),
        confirmNumber: Math.min(2, shares),
        coversSealed: [...chats.values()].some((chat) => chat.sealed),
      };
      return recoveryDraft;
    },
    'recovery:save-share': async ({ share }) => {
      await sleep(200);
      const number = (recoveryDraft?.shares.findIndex((s) => s.words.join(' ') === share) ?? 0) + 1;
      return {
        status: 'saved',
        fileName: `Locret recovery share ${number} of ${recoveryPreset.shares} (7C3E-19A4).txt`,
      };
    },
    'recovery:confirm': async ({ share }) => {
      await sleep(300);
      const asked = recoveryDraft?.shares[recoveryDraft.confirmNumber - 1]?.words ?? [];
      const typed = share.trim().toLowerCase().split(/\s+/);
      const wrong = asked.findIndex((word, index) => typed[index] !== word);
      if (wrong !== -1) {
        throw new MockError(
          'invalid-request',
          typed.length !== asked.length
            ? `That share has ${typed.length} words; a share has 33.`
            : `That share: word ${wrong + 1} doesn’t fit with the others. Check it against your copy.`,
        );
      }
      recoveryState = [...chats.values()].some((chat) => chat.sealed) ? 'covered' : 'ready';
      recoveryDraft = null;
      return recoveryOut() as RecoveryInfo;
    },
    'recovery:check': async ({ shares }) => {
      await sleep(400);
      const short = shares.findIndex((share) => share.trim().split(/\s+/).length !== 33);
      if (short !== -1) {
        const count = shares[short]?.trim().split(/\s+/).length ?? 0;
        throw new MockError(
          'invalid-request',
          `The ${['first', 'second', 'third'][short]} share has ${count} words; a share has 33.`,
        );
      }
      return recoveryOut() as RecoveryInfo;
    },
    'recovery:remove': () => {
      recoveryState = 'none';
      return undefined;
    },
    'recovery:recover': async ({ shares }) => {
      await sleep(500);
      const short = shares.findIndex((share) => share.trim().split(/\s+/).length !== 33);
      if (short !== -1) {
        throw new MockError(
          'invalid-request',
          `The ${['first', 'second', 'third'][short]} share: word 9, “zebraa”, isn’t one of the share words. Check it against your copy.`,
        );
      }
      await askTouchId();
      vaultState = 'unlocked';
      return { state: vaultState, autoPrompt: false, insecureDevKey: false, recovery: recoveryStatus() };
    },

    'settings:get': () => settings,
    'settings:update': (patch) => {
      settings = { ...settings, ...patch };
      emit('settings:changed', settings);
      return settings;
    },
    // Offscreen there is no system menu to show; it is as if each one were dismissed.
    'menu:popup': () => null,
    'system:info': () => ({ chip: 'Apple M3 Pro', totalMemoryBytes: MEMORY_BYTES, freeDiskBytes: 412 * GB }),
    'island:status': () => ({ available: true }),

    'models:resolve': async ({ input }) => {
      await sleep(500);
      const listing = resolve(input);
      const lower = listing.repoId.toLowerCase();
      if (lower.includes('gated') && (!hfUser || lower.includes('terms'))) {
        return { status: 'gated', repoId: listing.repoId, access: hfUser ? 'no-access' : 'sign-in' };
      }
      return { status: 'found', listing };
    },
    'models:list': () => installed,
    'models:delete': ({ modelId }) => {
      installed = installed.filter((m) => m.id !== modelId);
      if (runtime.modelId === modelId)
        setRuntime({ status: 'unloaded', modelId: null, contextLength: null, error: null });
      emit('models:changed', installed);
      return undefined;
    },
    'models:load': ({ modelId, contextLength }) => {
      const loading: ModelRuntimeState = {
        status: 'loading',
        modelId,
        contextLength: contextLength ?? 16_384,
        error: null,
      };
      setRuntime(loading);
      setTimeout(() => setRuntime({ ...loading, status: 'loaded' }), 1_500);
      return loading;
    },
    'models:unload': () => {
      setRuntime({ ...runtime, status: 'unloading' });
      setTimeout(() => setRuntime({ status: 'unloaded', modelId: null, contextLength: null, error: null }), 500);
      return { ...runtime, status: 'unloading' };
    },
    'models:runtime': () => runtime,

    'hf:status': () => ({ signedIn: hfUser !== null, username: hfUser }),
    'hf:sign-in': () => {
      clearTimeout(signInTimer);
      signInTimer = setTimeout(() => {
        hfUser = 'owner';
        emit('hf:sign-in', { status: 'signed-in', username: hfUser });
      }, 4_000);
      return { status: 'waiting', userCode: 'WDJB-MJHT', verificationUri: 'https://hf.co/oauth/device' };
    },
    'hf:cancel-sign-in': () => {
      clearTimeout(signInTimer);
      return undefined;
    },
    'hf:sign-out': () => {
      hfUser = null;
      return { signedIn: false, username: null };
    },
    'hf:open': () => undefined,

    'downloads:list': () => [...downloads.values()],
    'downloads:start': (request) => {
      const voiceBytes = request.kind === 'voice' ? VOICE_MODEL.sizeBytes : null;
      const listing = resolve(request.repoId);
      const file = listing.files.find((f) => f.path === request.filePath);
      const projector = listing.projectors.find((p) => p.path === request.projectorPath);
      const download: Download = {
        id: newId('dl'),
        kind: request.kind,
        repoId: request.repoId,
        filePath: request.filePath,
        projectorPath: request.projectorPath,
        status: 'downloading',
        receivedBytes: 0,
        totalBytes: voiceBytes ?? (file?.sizeBytes ?? MODELS.embedding.sizeBytes) + (projector?.sizeBytes ?? 0),
        bytesPerSecond: null,
        error: null,
        startedAt: Date.now(),
      };
      downloads.set(download.id, download);
      if (request.kind === 'embedding') {
        search = { ...search, embeddingModel: 'downloading' };
        emit('search:status', search);
      }
      return download;
    },
    'downloads:pause': ({ downloadId }) => {
      const download = downloads.get(downloadId);
      if (!download) throw new MockError('not-found', 'That download no longer exists.');
      download.status = 'paused';
      download.bytesPerSecond = null;
      emit('downloads:changed', download);
      return download;
    },
    'downloads:resume': ({ downloadId }) => {
      const download = downloads.get(downloadId);
      if (!download) throw new MockError('not-found', 'That download no longer exists.');
      download.status = 'downloading';
      download.error = null;
      emit('downloads:changed', download);
      return download;
    },
    'downloads:cancel': ({ downloadId }) => {
      const download = downloads.get(downloadId);
      if (download) {
        download.status = 'cancelled';
        emit('downloads:changed', download);
        downloads.delete(downloadId);
      }
      return undefined;
    },

    'chats:list': ({ filter, cursor, limit = 30 }) => {
      const matches: Record<ChatListFilter, (chat: Chat) => boolean> = {
        recents: (c) => !c.archived && !c.starred && !c.projectId,
        starred: (c) => !c.archived && c.starred,
        archived: (c) => c.archived,
      };
      const all = [...chats.values()]
        .filter((chat) => chat.activeLeafId !== null && !chat.incognito && !chat.sealed && matches[filter](chat))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return listPage(all, cursor, limit);
    },
    'chats:get': ({ chatId }) => requireChat(chatId),
    'chats:create': async ({ settings: chatSettings, incognito, sealed, projectId }) => {
      if (chatSettings?.webSearch && (incognito || sealed)) {
        throw new MockError('invalid-request', `A${sealed ? ' sealed' : 'n incognito'} chat can’t search the web`);
      }
      if (projectId && incognito) throw new MockError('invalid-request', 'An incognito chat can’t be in a project');
      if (projectId && sealed) throw new MockError('invalid-request', 'A sealed chat can’t be in a project');
      if (projectId) requireProject(projectId);
      openSealedId = null;
      if (sealed) await askTouchId();
      // As main holds it: one incognito chat at a time, never listed or searched.
      if (incognito) for (const held of [...chats.values()]) if (held.incognito) chats.delete(held.id);
      const at = Date.now();
      const chat: Chat = {
        id: newId('chat'),
        title: 'New chat',
        titleIsCustom: false,
        starred: false,
        archived: false,
        createdAt: at,
        updatedAt: at,
        settings: {
          modelId: null,
          systemPrompt: null,
          temperature: null,
          maxTokens: null,
          contextLength: null,
          recallEnabled: true,
          ...chatSettings,
        },
        activeLeafId: null,
        projectId: projectId ?? null,
        ...(incognito ? { incognito: true } : {}),
        ...(sealed ? { sealed: true } : {}),
      };
      // Announced with its first message; a chat nothing is sent in is never listed.
      chats.set(chat.id, chat);
      if (sealed) openSealedId = chat.id;
      return chat;
    },
    'chats:update': async ({ chatId, patch }) => {
      const chat = requireChat(chatId);
      if (patch.sealed !== undefined && patch.sealed !== Boolean(chat.sealed)) {
        if (chat.activeLeafId !== null) {
          throw new MockError(
            'invalid-request',
            'Only a new chat can change to or from sealed. Use Seal chat instead.',
          );
        }
        if (patch.sealed) await askTouchId();
        const moved: Chat = {
          ...chat,
          incognito: undefined,
          sealed: patch.sealed || undefined,
          settings: { ...chat.settings, webSearch: false },
        };
        chats.set(chatId, moved);
        openSealedId = patch.sealed ? chatId : null;
        return moved;
      }
      if (patch.settings?.webSearch && (chat.incognito || chat.sealed || patch.incognito)) {
        throw new MockError('invalid-request', 'An incognito or sealed chat can’t search the web');
      }
      if (chat.sealed && (patch.starred || patch.archived || patch.projectId)) {
        throw new MockError('invalid-request', 'A sealed chat can’t be starred, archived or in a project');
      }
      if (patch.incognito !== undefined && patch.incognito !== Boolean(chat.incognito) && chat.activeLeafId !== null) {
        throw new MockError(
          'invalid-request',
          'Only a new chat can change to or from incognito, before its first message is sent',
        );
      }
      if (patch.projectId && (chat.incognito || patch.incognito)) {
        throw new MockError('invalid-request', 'An incognito chat can’t be in a project');
      }
      if (patch.projectId) requireProject(patch.projectId);
      const next: Chat = {
        ...chat,
        ...(patch.projectId === undefined ? {} : { projectId: patch.projectId }),
        ...(patch.incognito === undefined ? {} : { incognito: patch.incognito || undefined }),
        ...(patch.title !== undefined ? { title: patch.title, titleIsCustom: true } : {}),
        ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
        settings: { ...chat.settings, ...patch.settings, ...(patch.incognito ? { webSearch: false } : {}) },
      };
      chats.set(chatId, next);
      if (chat.activeLeafId !== null && !chat.incognito) {
        emit('chats:changed', { chatId, change: 'updated', chat: summary(next) });
      }
      return next;
    },
    'chats:delete': ({ chatId }) => {
      const chat = chats.get(chatId);
      if (!chat) throw new MockError('not-found', 'That chat no longer exists.');
      chats.delete(chatId);
      for (const message of [...messages.values()]) if (message.chatId === chatId) messages.delete(message.id);
      if (chat.sealed) {
        if (openSealedId === chatId) openSealedId = null;
        emit('sealed:changed', { chatId, change: 'deleted', chat: null });
      } else if (!chat.incognito) {
        emit('chats:changed', { chatId, change: 'deleted', chat: null });
      }
      return undefined;
    },

    'sealed:list': () =>
      [...chats.values()]
        .filter((chat) => chat.sealed && chat.activeLeafId !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(sealedOut),
    'sealed:open': async ({ chatId }) => {
      openSealedId = null;
      const chat = chats.get(chatId);
      if (!chat?.sealed) throw new MockError('not-found', 'That chat no longer exists.');
      await askTouchId();
      openSealedId = chatId;
      return chat;
    },
    'sealed:close': () => {
      openSealedId = null;
      return undefined;
    },
    'sealed:seal': async ({ chatId }) => {
      const chat = requireChat(chatId);
      await askTouchId();
      const next: Chat = {
        ...chat,
        sealed: true,
        starred: false,
        archived: false,
        projectId: null,
        settings: { ...chat.settings, webSearch: false },
      };
      chats.set(chatId, next);
      emit('sealed:changed', { chatId, change: 'created', chat: sealedOut(next) });
      emit('chats:changed', { chatId, change: 'deleted', chat: null });
      return undefined;
    },
    'sealed:unseal': ({ chatId }) => {
      const chat = requireChat(chatId);
      const next: Chat = { ...chat, sealed: undefined };
      chats.set(chatId, next);
      openSealedId = null;
      emit('sealed:changed', { chatId, change: 'deleted', chat: null });
      emit('chats:changed', { chatId, change: 'created', chat: summary(next) });
      return next;
    },

    'messages:path': ({ chatId, before, limit }) => page(chatId, before, limit),
    'messages:select-branch': ({ chatId, messageId, limit }) => {
      const chat = requireChat(chatId);
      chats.set(chatId, { ...chat, activeLeafId: newestLeaf(messageId) });
      return page(chatId, undefined, limit);
    },
    'messages:send': ({ chatId, content, attachmentIds }) => {
      if (running.size > 0) {
        throw new MockError('busy', 'A reply is still being written. Stop it or wait for it to finish.');
      }
      const chat = requireChat(chatId);
      const first = chat.activeLeafId === null;
      modelFor(chat);
      const user = addUserMessage(chat, chat.activeLeafId, content, attachmentIds);
      const titled = !chat.titleIsCustom && first ? { title: content.replace(/\s+/g, ' ').trim().slice(0, 60) } : {};
      const { run, assistant } = startReply({ ...chat, ...titled }, user.id, content);
      const next = { ...requireChat(chatId), ...titled, updatedAt: Date.now() };
      chats.set(chatId, next);
      if (!chat.incognito)
        emit('chats:changed', { chatId, change: first ? 'created' : 'updated', chat: summary(next) });
      if (chat.sealed) emit('sealed:changed', { chatId, change: first ? 'created' : 'updated', chat: sealedOut(next) });
      return {
        generationId: run.generationId,
        chatId,
        userMessage: withSiblings(user),
        assistantMessage: withSiblings(assistant),
      };
    },
    'messages:edit': ({ messageId, content, attachmentIds }) => {
      const original = messages.get(messageId);
      if (!original) throw new MockError('not-found', 'That message no longer exists.');
      const chat = requireChat(original.chatId);
      const user = addUserMessage(chat, original.parentId, content, attachmentIds);
      const { run, assistant } = startReply(chat, user.id, content);
      return {
        generationId: run.generationId,
        chatId: chat.id,
        userMessage: withSiblings(user),
        assistantMessage: withSiblings(assistant),
      };
    },
    'messages:retry': ({ messageId, modelId }) => {
      const original = messages.get(messageId);
      if (!original) throw new MockError('not-found', 'That message no longer exists.');
      const chat = requireChat(original.chatId);
      const userText = original.parentId ? (messages.get(original.parentId)?.content ?? '') : '';
      const { run, assistant } = startReply(chat, original.parentId, userText, modelId);
      return {
        generationId: run.generationId,
        chatId: chat.id,
        userMessage: null,
        assistantMessage: withSiblings(assistant),
      };
    },

    'generation:stop': ({ generationId }) => {
      const run = running.get(generationId);
      if (run) run.stop = true;
      if (paused) resumeAll();
      return undefined;
    },
    'generation:active': () =>
      [...running.values()].map(({ generationId, chatId, messageId }) => ({ generationId, chatId, messageId })),

    'attachments:pick': async ({ chatId }) => {
      requireChat(chatId);
      await sleep(300);
      if (params.get('pick') === 'refused')
        throw new MockError('invalid-request', unreadable('Screen Recording 2026-11-30.mov'));
      const picked = [
        attachmentMeta(newId('att'), 'image', 'receipt.png', 248_000, { createdAt: Date.now() }),
        attachmentMeta(newId('att'), 'pdf', 'Boiler manual.pdf', 1_820_000, { createdAt: Date.now(), pageCount: 24 }),
      ];
      for (const meta of picked) attachments.set(meta.id, { meta, chatId, pending: true, bytes: null });
      return picked;
    },
    'attachments:add': ({ chatId, name, mimeType, bytes }) => {
      requireChat(chatId);
      if (/\.(mov|mp4|zip|dmg|exe)$/i.test(name)) throw new MockError('invalid-request', unreadable(name));
      const kind: AttachmentMeta['kind'] = mimeType.startsWith('image/')
        ? 'image'
        : mimeType.startsWith('audio/')
          ? 'audio'
          : mimeType === 'application/pdf'
            ? 'pdf'
            : 'text';
      const meta = attachmentMeta(newId('att'), kind, name, bytes.byteLength, {
        mimeType,
        createdAt: Date.now(),
        // As main works it out for the recordings it stores.
        ...(kind === 'audio'
          ? { durationMs: Math.round(((bytes.byteLength - AUDIO_FORMAT.headerBytes) / AUDIO_BYTES_PER_SECOND) * 1000) }
          : {}),
      });
      attachments.set(meta.id, { meta, chatId, pending: true, bytes });
      return meta;
    },
    'attachments:get': async ({ attachmentId }) => {
      const stored = attachments.get(attachmentId);
      if (!stored) throw new MockError('not-found', 'That attachment no longer exists.');
      const bytes = stored.bytes ?? (stored.meta.kind === 'image' ? await picture(attachmentId) : new Uint8Array(16));
      return { meta: stored.meta, bytes };
    },
    'attachments:remove': ({ attachmentId }) => {
      const stored = attachments.get(attachmentId);
      if (!stored?.pending) throw new MockError('invalid-request', 'Only attachments not yet sent can be removed.');
      attachments.delete(attachmentId);
      return undefined;
    },

    'search:query': async ({ query, limit = 20 }) => {
      await sleep(80 + Math.random() * 320);
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length === 0) return { query, chats: [], messages: [] };
      const chatHits = visibleChats()
        .filter((c) => words.every((w) => c.title.toLowerCase().includes(w)))
        .slice(0, 5)
        .map((c) => ({ chat: summary(c) }));
      const hits = new Map<Id, ResponseOf<'search:query'>['messages'][number]>();
      for (const message of messages.values()) {
        const chat = chats.get(message.chatId);
        if (!chat || chat.archived || chat.incognito || chat.sealed) continue;
        const lower = message.content.toLowerCase();
        const at = lower.indexOf(words[0] ?? '');
        if (at !== -1 && words.every((w) => lower.includes(w))) {
          hits.set(message.id, {
            chatId: chat.id,
            chatTitle: chat.title,
            projectId: chat.projectId ?? null,
            messageId: message.id,
            role: message.role,
            ...snippetAround(message.content, at, words),
            match: 'keyword',
            score: 0.9,
          });
        }
      }
      if (search.embeddingModel === 'ready') {
        const related = words.flatMap(
          (w) => Object.entries(SYNONYMS).find(([k, v]) => k === w || v.includes(w))?.[1] ?? [],
        );
        for (const message of messages.values()) {
          const chat = chats.get(message.chatId);
          if (!chat || chat.archived || chat.incognito || chat.sealed || message.role !== 'assistant') continue;
          const lower = message.content.toLowerCase();
          const term = related.find((r) => lower.includes(r) || chat.title.toLowerCase().includes(r));
          if (!term) continue;
          const existing = hits.get(message.id);
          if (existing) existing.match = 'both';
          else if (hits.size < limit) {
            hits.set(message.id, {
              chatId: chat.id,
              chatTitle: chat.title,
              projectId: chat.projectId ?? null,
              messageId: message.id,
              role: message.role,
              ...snippetAround(message.content, Math.max(0, lower.indexOf(term)), [term]),
              match: 'semantic',
              score: 0.6,
            });
          }
        }
      }
      // Best first and, among equals, the newest, as main ranks them.
      const ranked = [...hits.values()].sort(
        (x, y) =>
          y.score - x.score ||
          (messages.get(y.messageId)?.createdAt ?? 0) - (messages.get(x.messageId)?.createdAt ?? 0),
      );
      return { query, chats: chatHits, messages: ranked.slice(0, limit) };
    },
    'search:status': () => search,

    'memory:list': () => [...memory].sort((a, b) => b.createdAt - a.createdAt),
    'memory:add': ({ text }) => {
      if (text.length > 300) throw new MockError('invalid-request', 'A memory can be at most 300 characters');
      const existing = memory.find((m) => m.text.toLowerCase() === text.toLowerCase());
      if (existing) return existing;
      const item: MemoryItem = {
        id: newId('mem'),
        text,
        source: 'user',
        chatId: null,
        messageId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      memory = [item, ...memory];
      return item;
    },
    'memory:update': ({ memoryId, text }) => {
      const item = memory.find((m) => m.id === memoryId);
      if (!item) throw new MockError('not-found', 'That memory no longer exists.');
      const next = { ...item, text, updatedAt: Date.now() };
      memory = memory.map((m) => (m.id === memoryId ? next : m));
      return next;
    },
    'memory:delete': ({ memoryId }) => {
      memory = memory.filter((m) => m.id !== memoryId);
      return undefined;
    },
    'instructions:get': () => ({ text: instructions }),
    'instructions:set': ({ text }) => {
      instructions = text;
      return { text };
    },

    'voice:list': () => [...recordings],
    'voice:add': ({ bytes, transcript }) => {
      const seconds = (bytes.byteLength - VOICE_FORMAT.headerBytes) / (VOICE_FORMAT.sampleRate * 2);
      const chosen = recordings.length === 0;
      recordings = [...recordings, { id: newId('voice'), transcript, seconds, createdAt: Date.now(), chosen }];
      return recordings;
    },
    'voice:choose': ({ recordingId }) => {
      recordings = recordings.map((item) => ({ ...item, chosen: item.id === recordingId }));
      return recordings;
    },
    'voice:delete': ({ recordingId }) => {
      recordings = recordings.filter((item) => item.id !== recordingId);
      if (!recordings.some((item) => item.chosen)) {
        recordings = recordings.map((item, index) => ({ ...item, chosen: index === 0 }));
      }
      return recordings;
    },
    'voice:manner': () => ({ text: manner }),
    'voice:set-manner': ({ text }) => {
      manner = text;
      return { text };
    },
    'voice:audio': () => ({ bytes: tone(2, true) }),
    'speech:start': () => {
      savingSpeech = false;
      speechPassages = 4;
      return { speechId: newId('speech') };
    },
    'speech:next': async () => {
      await sleep(400);
      return speechPassages-- > 0 ? { samples: tone(1.5, false) } : null;
    },
    'speech:stop': () => {
      speechPassages = 0;
      return undefined;
    },
    'speech:save': async () => {
      savingSpeech = true;
      for (let passage = 0; passage < 8 && savingSpeech; passage++) await sleep(400);
      if (!savingSpeech) return { status: 'cancelled' };
      savingSpeech = false;
      return { status: 'saved', fileName: 'Locret reply 2026-12-27 2130.wav' };
    },
    'speech:cancel-save': () => {
      savingSpeech = false;
      return undefined;
    },

    // Whoever is on the call pauses, talks for a while and waits for the answer, over and over. They never carry on
    // or cut in.
    'call:start': () => {
      mockCall = { id: newId('call'), heard: 0, quietSince: 0, talkingSince: null };
      return { callId: mockCall.id };
    },
    'call:feed': ({ callId, samples, activity }) => {
      if (mockCall?.id !== callId) return null;
      mockCall.heard += samples.byteLength / 2;
      const { heard, talkingSince } = mockCall;
      if (talkingSince !== null) {
        if (heard - talkingSince < 3 * AUDIO_FORMAT.sampleRate) {
          return { hearing: true, keepFrom: talkingSince, events: [] };
        }
        mockCall.talkingSince = null;
        mockCall.quietSince = heard;
        return { hearing: false, keepFrom: heard, events: [{ type: 'ended', from: talkingSince, to: heard }] };
      }
      if (activity !== 'quiet') mockCall.quietSince = heard;
      if (heard - mockCall.quietSince < 2.5 * AUDIO_FORMAT.sampleRate) {
        return { hearing: false, keepFrom: heard, events: [] };
      }
      mockCall.talkingSince = heard;
      return { hearing: true, keepFrom: heard, events: [{ type: 'began', from: heard }] };
    },
    'call:end': () => {
      mockCall = null;
      return undefined;
    },

    'projects:list': () =>
      [...projects.values()]
        .map(projectOut)
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    'projects:create': ({ name, instructions: text = '' }) => {
      const at = Date.now();
      const project = {
        id: newId('proj'),
        name: projectName(name, null),
        instructions: text.trim(),
        createdAt: at,
        updatedAt: at,
      };
      projects.set(project.id, project);
      const out = projectOut(project);
      emit('projects:changed', { projectId: project.id, change: 'created', project: out });
      return out;
    },
    'projects:update': ({ projectId, patch }) => {
      const project = requireProject(projectId);
      const next = {
        ...project,
        ...(patch.name === undefined ? {} : { name: projectName(patch.name, projectId) }),
        ...(patch.instructions === undefined ? {} : { instructions: patch.instructions.trim() }),
        updatedAt: Date.now(),
      };
      projects.set(projectId, next);
      const out = projectOut(next);
      emit('projects:changed', { projectId, change: 'updated', project: out });
      return out;
    },
    'projects:delete': ({ projectId, deleteChats }) => {
      requireProject(projectId);
      for (const chat of [...chats.values()]) {
        if (chat.projectId !== projectId) continue;
        if (deleteChats) {
          chats.delete(chat.id);
          for (const message of [...messages.values()]) if (message.chatId === chat.id) messages.delete(message.id);
          if (chat.activeLeafId !== null) emit('chats:changed', { chatId: chat.id, change: 'deleted', chat: null });
        } else {
          const next = { ...chat, projectId: null };
          chats.set(chat.id, next);
          if (chat.activeLeafId !== null)
            emit('chats:changed', { chatId: chat.id, change: 'updated', chat: summary(next) });
        }
      }
      projects.delete(projectId);
      emit('projects:changed', { projectId, change: 'deleted', project: null });
      return undefined;
    },
    'projects:chats': ({ projectId, cursor, limit = 50 }) => {
      requireProject(projectId);
      const all = [...chats.values()]
        .filter((chat) => chat.projectId === projectId && chat.activeLeafId !== null && !chat.archived && !chat.sealed)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return listPage(all, cursor, limit);
    },
  };

  function resumeAll() {
    paused = false;
    for (const resume of waiting.splice(0)) resume();
  }

  const api: LocretApi = {
    async invoke(channel, ...args) {
      await sleep(latency * (0.6 + Math.random() * 0.8));
      const once = failOnce.get(channel);
      if (once) {
        failOnce.delete(channel);
        return { ok: false, error: once };
      }
      const backendOnly = failParam.has('backend') && !/^(vault|settings):/.test(channel);
      if (failParam.has(channel) || backendOnly) {
        return { ok: false, error: { code: 'internal', message: `${channel} is not implemented` } };
      }
      try {
        const handler = handlers[channel] as (request: unknown) => unknown;
        const value = await handler(args[0]);
        return { ok: true, value: structuredClone(value) } as IpcResult<ResponseOf<typeof channel>>;
      } catch (error) {
        if (error instanceof MockError) return { ok: false, error: { code: error.code, message: error.message } };
        console.error(error);
        return { ok: false, error: { code: 'internal', message: 'Something went wrong' } };
      }
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      set.add(listener as (payload: never) => void);
      return () => set.delete(listener as (payload: never) => void);
    },
  };

  // What main puts in every page (window.ts): the system accent, here the default blue.
  const root = document.documentElement.style;
  root.setProperty('--system-accent', 'rgb(0 122 255)');
  root.setProperty('--system-accent-fg', '#ffffff');
  root.setProperty('--system-selection', 'rgb(63 99 139)');
  root.setProperty('--system-window', 'rgb(30 30 30)');

  window.locret = api;
  window.__locretMock = {
    pauseStreams: () => {
      paused = true;
    },
    resumeStreams: resumeAll,
    emit,
    failNext: (channel, code, message) => failOnce.set(channel, { code, message }),
    playReply: (reply) => {
      recorded = reply;
    },
  };
  console.info(`${MOCK_MARKER}: window.locret is an in-memory mock`);
}

// Real BIP39 words, so the mock shares look like the real ones; the mock checks nothing but their order.
const SHARE_WORDS = (
  'bamboo artist hole marble ecology ramp orbit sand sure insect broccoli certain this obvious virtual dignity ' +
  'ozone leader brief image ladder grid cloth evidence place phone humor stock quality edit surround useful exile ' +
  'embody north verify skull receive short mirror super ten ill tiny discover social faint flight jacket pretty'
).split(' ');

function mockShare(index: number): string[] {
  return Array.from({ length: 33 }, (_, position) =>
    position === 0 ? 'bamboo' : (SHARE_WORDS[(position * 7 + index * 13) % SHARE_WORDS.length] ?? 'abandon'),
  );
}
