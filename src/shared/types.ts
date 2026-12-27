// Everything here crosses the IPC boundary, so it must stay structured-clone friendly:
// plain objects, arrays, strings, numbers, booleans, null and Uint8Array. No classes, Dates or Maps.

export type Id = string;
/** Milliseconds since the Unix epoch. */
export type Timestamp = number;

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` to fetch the next page; null when there is nothing more. */
  nextCursor: string | null;
}

// Vault

/** Characters in the passphrase of a new export. */
export const MIN_EXPORT_PASSPHRASE = 12;

export type VaultState = 'no-vault' | 'locked' | 'unlocked';

/** An import, a key rotation, or recovery shares retired by one. */
export type VaultReplaced = 'imported' | 'rotated' | 'shares-replaced' | 'shares-removed';

export interface VaultStatus {
  state: VaultState;
  /** True only for the first status read after launch, so the lock screen prompts once on its own. */
  autoPrompt: boolean;
  /** A development-only software key is in use; the UI must say so plainly. */
  insecureDevKey: boolean;
  /** Set only for the first status read after an open vault was swapped for another, which reloads the page. */
  replaced?: VaultReplaced | null;
  /** With 'no-vault': a vault's database is here without its key file. Creating or importing sets it aside. */
  keyMissing?: boolean;
  /** How many shares open the vault, when vault.recovery exists; read from that public file even while locked. */
  recovery: { threshold: number } | null;
}

/** Read from vault.key as it is on disk. */
export interface VaultKeyInfo {
  version: 1 | 2;
  provider: 'secure-enclave' | 'software' | 'recovery';
  /** What the wrapping key is derived from: one exchange in version 1, two in version 2. */
  agreement: string[];
  derivation: string;
  wrap: string;
  /** Start of a SHA-256 over the key file's public keys, to recognise the key by. */
  fingerprint: string;
}

/** Read from the open database's cipher settings. */
export interface VaultDatabaseInfo {
  /** SQLite3 Multiple Ciphers' scheme and its version, e.g. SQLCipher 4. */
  format: string;
  pageCipher: string;
  pageMac: string;
  /** How the page key comes from the master key. */
  keyDerivation: string;
  macKeyDerivation: string;
  pageSize: number;
  pageCount: number;
  library: string;
}

export interface VaultInfo {
  createdAt: Timestamp;
  schemaVersion: number;
  /** When the master key was last replaced; null if it is the one the vault was created with. */
  keyRotatedAt: Timestamp | null;
  key: VaultKeyInfo;
  database: VaultDatabaseInfo;
  sealed: SealedInfo;
  /** Null when there are no recovery shares. */
  recovery: RecoveryInfo | null;
}

export const RECOVERY_PRESETS = [
  { threshold: 2, shares: 3 },
  { threshold: 3, shares: 5 },
] as const;

/** Read from vault.recovery, which holds public keys and wrapped keys only. */
export type RecoveryInfo =
  | {
      state: 'ready';
      threshold: number;
      shares: number;
      createdAt: Timestamp;
      /** Printed on every share of the set, to tell sets apart. */
      kitId: string;
      key: VaultKeyInfo;
      /** 'pending': the vault has sealed chats, and the file gains their key the next time Touch ID opens one. */
      sealed: 'covered' | 'pending' | 'none';
    }
  /** Damaged, or not made for this vault as it is now; it opens nothing Locret will act on until replaced. */
  | { state: 'unrecognised' };

/**
 * New shares, shown once. Nothing is written until the owner types back share `confirmNumber`; this
 * and the share text sent back to be saved are the only times key material crosses IPC.
 */
export interface RecoveryDraft {
  draftId: Id;
  kitId: string;
  threshold: number;
  shares: { number: number; words: string[] }[];
  confirmNumber: number;
  coversSealed: boolean;
}

/** The second layer: read from the wrapped seal secret in the database, which has no secret part. */
export interface SealedInfo {
  /** Null until the first chat is sealed. */
  key: VaultKeyInfo | null;
  /** The per-chat key's derivation and the cipher each sealed chat is stored under. */
  chatKey: string;
  chatCipher: string;
  count: number;
}

export interface VaultVerifyResult {
  ok: boolean;
  pages: number;
  elapsedMs: number;
  /** Plain descriptions of what failed; empty when ok. */
  problems: string[];
}

export type ExportResult = { status: 'saved'; fileName: string } | { status: 'cancelled' };
export type ImportResult = { status: 'imported' } | { status: 'cancelled' };

// Settings (stored unencrypted, so nothing here may describe chat content)

export const AUTO_LOCK_OPTIONS = [1, 5, 15, 30, null] as const;
/** Minutes of inactivity before locking; null means never. */
export type AutoLockMinutes = (typeof AUTO_LOCK_OPTIONS)[number];

export interface Settings {
  autoLockMinutes: AutoLockMinutes;
  defaultModelId: Id | null;
  recallEnabled: boolean;
  /** A window preference, kept here because the renderer's own storage is wiped on every lock. */
  sidebarCollapsed?: boolean;
  /** Projects shown open in the sidebar, kept for the same reason; random ids that say nothing of their contents. */
  expandedProjects?: Id[];
  /** Absent means 'locret'. 'macos' borrows the system's sidebar material, typefaces, accent colour and menus. */
  appearance?: Appearance;
  /** Each new reply is read aloud as it is written, once there is a voice to read it in. */
  speakReplies?: boolean;
  /** Against the owner's own pace, taken from their recordings. Absent means 1. */
  speechSpeed?: SpeechSpeed;
  /** Talking over a reply on a call stops it. Absent means on. */
  voiceInterrupts?: boolean;
  /** Fixed status words in the Dynamic Island, which macOS keeps outside the vault. Absent means off. */
  dynamicIsland?: boolean;
}

/** Whether the Dynamic Island can show Locret's status; if not, why not. */
export type IslandStatus = { available: true } | { available: false; reason: 'macos' | 'missing' | 'refused' };

export const SPEECH_SPEEDS = [0.8, 0.9, 1, 1.15] as const;
export type SpeechSpeed = (typeof SPEECH_SPEEDS)[number];

export const APPEARANCES = ['locret', 'macos'] as const;
export type Appearance = (typeof APPEARANCES)[number];

// Native menus: the renderer describes one, main shows it with the system's own menu.

export type NativeMenuEntry =
  | { type: 'item'; id: string; label: string; enabled?: boolean; checked?: boolean }
  | { type: 'submenu'; label: string; enabled?: boolean; items: NativeMenuEntry[] }
  | { type: 'separator' };

export interface NativeMenuRequest {
  items: NativeMenuEntry[];
  /** Window coordinates of the menu's top left; absent means at the pointer. */
  at?: { x: number; y: number };
}

/** What main accepts. Labels include project names, so they are allowed to be as long as one. */
export const NATIVE_MENU_LIMITS = {
  items: 120,
  labelChars: 100,
  idChars: 16,
  depth: 2,
} as const;

// Models and downloads (installed list and files are unencrypted by design)

/** `voice` speaks replies; it is several files that only native/locret-voice reads, and there is just the one. */
export type ModelKind = 'chat' | 'embedding' | 'voice';

export type ModelFit = 'recommended' | 'fits' | 'tight' | 'too-large';

export interface HfGgufFile {
  /** Path inside the repo; for split models, the first shard. */
  path: string;
  sizeBytes: number;
  quantization: string | null;
  shardCount: number;
  fit: ModelFit;
}

export interface HfRepoListing {
  repoId: string;
  revision: string;
  files: HfGgufFile[];
  /** Projector files (mmproj) found in the repo; one is downloaded alongside a chat model to enable images or audio. */
  projectors: HfGgufFile[];
  /**
   * What Hugging Face says the repo's models take besides text, which is what its projector is for. Null when
   * it does not say; the installed model then tells (see `InstalledModel.vision` and `audio`).
   */
  projectorInput: 'vision' | 'audio' | null;
  recommendedPath: string | null;
  /** The file the pasted link pointed at (a /blob/ or /resolve/ link), so the UI can preselect it. */
  linkedPath?: string | null;
}

/** What `models:resolve` found: a listing, or a gated repo this account cannot download yet. */
export type HfResolveResult =
  | { status: 'found'; listing: HfRepoListing }
  /** `sign-in`: no account is signed in. `no-access`: the account has not been let in (terms not accepted). */
  | { status: 'gated'; repoId: string; access: 'sign-in' | 'no-access' };

/** All the renderer learns of the Hugging Face account; the token stays in main. */
export interface HfAccountStatus {
  signedIn: boolean;
  username: string | null;
}

export type HfSignInState =
  | { status: 'waiting'; userCode: string; verificationUri: string }
  | { status: 'signed-in'; username: string | null }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'error'; message: string };

/** Pages main may open in the browser; it builds the URL itself. `sign-in` is the waiting sign-in's page. */
export type HfPage = { page: 'sign-in' } | { page: 'connected-applications' } | { page: 'repo'; repoId: string };

/** The embedding model search and memory use; install it with `downloads:start` and `kind: 'embedding'`. */
export const DEFAULT_EMBEDDING_MODEL = {
  repoId: 'ggml-org/embeddinggemma-2-GGUF',
  revision: '6ea3e3a309d12a4779cfda98b8c19800d2d5da71',
  filePath: 'embeddinggemma-2-Q8_0.gguf',
  sizeBytes: 309_855_456,
  dimensions: 768,
} as const;

/**
 * The model that speaks replies; install it with `downloads:start` and `kind: 'voice'`. Main fetches the files
 * it pins by hash (`VOICE_MODEL_FILES`), whatever else the request says.
 */
export const VOICE_MODEL = {
  repoId: 'mlx-community/Ming-3.0-tts-0.5B-bf16',
  revision: '283b3c342c6fb69a7a87832c97f9799567efe05d',
  filePath: 'model.safetensors',
  displayName: 'Ming 3.0',
  sizeBytes: 2_998_207_914,
} as const;

export interface InstalledModel {
  id: Id;
  kind: ModelKind;
  repoId: string;
  fileName: string;
  displayName: string;
  sizeBytes: number;
  quantization: string | null;
  vision: boolean;
  /** Takes audio you attach or record. */
  audio: boolean;
  reasoning: boolean;
  maxContextLength: number | null;
  installedAt: Timestamp;
}

export type ModelRuntimeStatus = 'unloaded' | 'loading' | 'loaded' | 'unloading' | 'error';

export interface ModelRuntimeState {
  status: ModelRuntimeStatus;
  modelId: Id | null;
  contextLength: number | null;
  error: string | null;
}

export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'verifying' | 'completed' | 'failed' | 'cancelled';

export interface Download {
  id: Id;
  kind: ModelKind;
  repoId: string;
  filePath: string;
  projectorPath: string | null;
  status: DownloadStatus;
  receivedBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
  error: string | null;
  startedAt: Timestamp;
}

export interface DownloadProgress {
  id: Id;
  status: DownloadStatus;
  receivedBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
}

export interface SystemInfo {
  chip: string;
  totalMemoryBytes: number;
  freeDiskBytes: number;
}

// Chats

export type ChatListFilter = 'recents' | 'starred' | 'archived';

export interface ChatSummary {
  id: Id;
  title: string;
  /** False until the user renames; while false the title tracks the first user message. */
  titleIsCustom: boolean;
  starred: boolean;
  archived: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** The project it is filed in; null or absent for none. Listed under the project instead of Recents. */
  projectId?: Id | null;
  /**
   * The open sealed chat: its title and settings are for the view showing it only. It is never listed by
   * title; the Sealed section lists it as a SealedChatSummary. Absent for every other chat.
   */
  sealed?: boolean;
}

/** Null fields fall back to the model's or the app's defaults. */
export interface ChatSettings {
  modelId: Id | null;
  systemPrompt: string | null;
  temperature: number | null;
  maxTokens: number | null;
  contextLength: number | null;
  recallEnabled: boolean;
  /** Whether a model that can reason does so for this chat; null or absent means it does. */
  thinking?: boolean | null;
  /**
   * The model may search the web while replying in this chat: the searches it writes go to Exa. Absent or
   * false means off; always off for an incognito or sealed chat.
   */
  webSearch?: boolean;
}

export interface Chat extends ChatSummary {
  settings: ChatSettings;
  /** Leaf of the branch currently shown; the visible conversation is the path from the root to here. */
  activeLeafId: Id | null;
  /**
   * Held only in main's memory, never in the vault: not listed, searched, recalled or given memories,
   * and gone when the owner leaves it or the vault locks. Absent for chats in the vault.
   */
  incognito?: boolean;
}

export interface ChatPatch {
  title?: string;
  starred?: boolean;
  archived?: boolean;
  settings?: Partial<ChatSettings>;
  /** Moves a chat nothing has been sent in yet into or out of incognito; refused after the first message. */
  incognito?: boolean;
  /** Moves the chat into a project, or out of any with null. An incognito or sealed chat is never in one. */
  projectId?: Id | null;
  /** Moves a chat nothing has been sent in yet into or out of sealed; sealing asks for Touch ID. */
  sealed?: boolean;
}

// Projects: related chats kept together, with instructions every chat in them gets.

/** What main accepts; the renderer counts against the same numbers. */
export const PROJECT_LIMITS = {
  count: 100,
  nameChars: 100,
  instructionsChars: 8000,
} as const;

export interface Project {
  id: Id;
  /** Unique, ignoring case. */
  name: string;
  /** Given to the model in each of its chats, after the global instructions; empty when unset. */
  instructions: string;
  /** Its chats that have messages, archived ones included. */
  chatCount: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface ProjectPatch {
  name?: string;
  instructions?: string;
}

export interface ProjectChanged {
  projectId: Id;
  change: 'created' | 'updated' | 'deleted';
  /** Present for created/updated. */
  project: Project | null;
}

// Messages form a tree: edits and retries create siblings under the same parent.

export type MessageRole = 'user' | 'assistant';

export type MessageStatus = 'complete' | 'streaming' | 'stopped' | 'error';

export interface MessageStats {
  modelId: Id;
  modelName: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number | null;
  tokensPerSecond: number;
  timeToFirstTokenMs: number;
  durationMs: number;
  /** How long the model spent reasoning before its answer began; absent when it did not reason. */
  reasoningMs?: number | null;
  stopReason: 'end' | 'max-tokens' | 'stopped' | 'error';
  /**
   * Messages at the start of the conversation left out of what the model saw, so the rest fitted its
   * context. They are still in the chat. 0 or absent when the model saw everything.
   */
  omittedMessages?: number;
  /** Web search was on for the chat, but the model could not call tools, so it replied without searching. */
  webSearchUnavailable?: boolean;
}

export interface MessageSiblings {
  /** Ids of all siblings in creation order, this message included. */
  ids: Id[];
  index: number;
}

export interface Message {
  id: Id;
  chatId: Id;
  parentId: Id | null;
  role: MessageRole;
  content: string;
  /** Reasoning ("thinking") text, kept apart from the answer; null when the model produced none. */
  reasoning: string | null;
  status: MessageStatus;
  error: string | null;
  createdAt: Timestamp;
  siblings: MessageSiblings;
  attachments: AttachmentMeta[];
  stats: MessageStats | null;
  /** Snippets from other chats that were given to the model for this reply. */
  recall: RecallSource[];
  /** Memories the model saved while writing this reply. */
  savedMemories: MemoryItem[];
  /** The web searches the model ran for this reply, in the order they were sent. */
  webSearches: WebSearch[];
}

/** A query the model sent to the web search service, and what came back. The pages' text is never kept. */
export interface WebSearch {
  id: Id;
  query: string;
  /** In the order the service ranked them; empty while out, after a failure, or when nothing was found. */
  results: WebSearchResult[];
  /** Why no results came back, for the owner; null while out and when the search worked. */
  error: string | null;
  /** Sent, and the reply is still waiting for it. */
  pending: boolean;
}

export interface WebSearchResult {
  title: string;
  url: string;
}

/** A slice of the active path, oldest first. Long chats load from the end backwards. */
export interface MessagePathPage {
  chatId: Id;
  activeLeafId: Id | null;
  messages: Message[];
  /** Pass as `before` to load older messages; null when the root is included. */
  olderCursor: Id | null;
}

export interface StartedGeneration {
  generationId: Id;
  chatId: Id;
  /** The new user message, or null for a retry. */
  userMessage: Message | null;
  /** The assistant message being written (status 'streaming'). */
  assistantMessage: Message;
}

export interface ActiveGeneration {
  generationId: Id;
  chatId: Id;
  messageId: Id;
}

// Generation stream events, keyed by generationId.

export interface GenerationDelta {
  generationId: Id;
  chatId: Id;
  messageId: Id;
  /** Appended text since the previous delta; either may be empty. */
  content: string;
  reasoning: string;
}

export interface GenerationRecall {
  generationId: Id;
  chatId: Id;
  messageId: Id;
  sources: RecallSource[];
}

export interface GenerationMemorySaved {
  generationId: Id;
  chatId: Id;
  messageId: Id;
  memory: MemoryItem;
}

/** Sent once as the search leaves, and again with its outcome. */
export interface GenerationWebSearch {
  generationId: Id;
  chatId: Id;
  messageId: Id;
  search: WebSearch;
}

export interface GenerationFinished {
  generationId: Id;
  chatId: Id;
  /** The final stored message, including stats. */
  message: Message;
}

/**
 * A chat held encrypted under its own key even while the vault is open; only Touch ID opens it. Listed
 * with no title, which is inside the sealed part.
 */
export interface SealedChatSummary {
  id: Id;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface SealedChatChanged {
  chatId: Id;
  change: 'created' | 'updated' | 'deleted';
  /** Present for created/updated. */
  chat: SealedChatSummary | null;
}

export interface ChatChanged {
  chatId: Id;
  change: 'created' | 'updated' | 'deleted';
  /** Present for created/updated. */
  chat: ChatSummary | null;
}

// Attachments (stored inside the vault)

/** What main accepts; the renderer checks the same numbers before sending. */
export const ATTACHMENT_LIMITS = {
  imageBytes: 20 * 1024 * 1024,
  textBytes: 2 * 1024 * 1024,
  pdfBytes: 32 * 1024 * 1024,
  pdfPages: 2000,
  /** About 250K tokens: more than any context Locret loads by default, so the cap only stops absurd files. */
  extractedChars: 1_000_000,
  /** Decoded size guards against small files that expand to gigabytes of pixels in the model server. */
  imageSide: 16_384,
  imagePixels: 100_000_000,
  /** An audio file as picked; what is stored is `AUDIO_FORMAT`, however it arrived. */
  audioBytes: 32 * 1024 * 1024,
  /** Ten minutes is about 19 MB stored and 8K to 15K tokens, depending on the model. */
  audioSeconds: 600,
  perMessage: 10,
} as const;

/**
 * Every audio attachment is stored as this and nothing else: a WAV file of exactly a 44-byte header and
 * 16-bit mono PCM at 16 kHz, the rate speech models listen at. So its length is known from its size, the
 * model server decodes it without help, and no tag from the original file (title, device, place) is kept.
 */
export const AUDIO_FORMAT = { sampleRate: 16_000, channels: 1, bitsPerSample: 16, headerBytes: 44 } as const;

/** Recordings of the owner's voice and the speech made from them: the same kind of WAV, at the voice model's rate. */
export const VOICE_FORMAT = { ...AUDIO_FORMAT, sampleRate: 44_100 } as const;

export const VOICE_LIMITS = {
  recordings: 20,
  mannerChars: 2000,
  /** As recorded, before the silence at either end is taken off. */
  rawSeconds: 60,
  minSeconds: 3,
  /** The voice model holds the recording and what it is saying in one small window; longer leaves too little of it. */
  maxSeconds: 20,
  transcriptChars: 600,
} as const;

/** What the model is told of how to word a reply that is read aloud, until the owner writes their own. */
export const DEFAULT_MANNER =
  'Talk to me like a mate would, not like an essay. Keep it short and relaxed, use contractions and everyday ' +
  'words, and pick up the slang I use. No headings, lists or bullet points.';

/** One recording of the owner's voice and what is said in it. Its sound is fetched with `voice:audio`. */
export interface VoiceRecording {
  id: Id;
  transcript: string;
  seconds: number;
  createdAt: Timestamp;
  /** The one whose manner is imitated; the others still steady what the voice sounds like. Exactly one is. */
  chosen: boolean;
}

/** What `speech:start` reads aloud: a message, finished or still being written, or a set line to try the voice. */
export type SpeechSource = { messageId: Id } | { sample: true };

/** The next stretch of speech: 16-bit little-endian mono samples at `VOICE_FORMAT.sampleRate`. */
export interface SpeechChunk {
  samples: Uint8Array;
}

// Calls: the owner talks, main works out when a turn begins and ends, and each turn is sent as a recording

/** The most sound one `call:feed` may carry; what has queued up beyond it goes in the next. */
export const CALL_FEED_SECONDS = 2;

/**
 * What the page was doing while it heard the sound it sends. `thinking` is from the end of a turn until any of the
 * reply to it is heard, `speaking` is while a reply is coming out, and `quiet` is neither.
 */
export const CALL_ACTIVITIES = ['quiet', 'thinking', 'speaking'] as const;
export type CallActivity = (typeof CALL_ACTIVITIES)[number];

/** Something the page must act on. Places in the sound are counted in samples since the call began. */
export type CallEvent =
  | { type: 'began'; from: number }
  /** The turn that last ended had not: it is open again, from where it first began. */
  | { type: 'carried-on' }
  | { type: 'ended'; from: number; to: number }
  /** Someone may be talking over the reply. `dismissed` or `interrupted` follows. */
  | { type: 'suspected' }
  | { type: 'dismissed' }
  /** The owner has cut in, and a turn has begun with what they are saying. */
  | { type: 'interrupted'; from: number };

export interface CallVerdict {
  /** Speech is being heard at this moment, whether or not it has come to anything. */
  hearing: boolean;
  /** No later event will point to sound before this, a turn that is carried on with aside. */
  keepFrom: number;
  /** In the order they happened; most feeds have none, and a long one can have several. */
  events: CallEvent[];
}

/** Bytes of one second of `AUDIO_FORMAT`. */
export const AUDIO_BYTES_PER_SECOND =
  (AUDIO_FORMAT.sampleRate * AUDIO_FORMAT.channels * AUDIO_FORMAT.bitsPerSample) / 8;

export type AttachmentKind = 'image' | 'text' | 'pdf' | 'audio';

export interface AttachmentMeta {
  id: Id;
  kind: AttachmentKind;
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** Characters of extracted text for text/PDF files; null for images. */
  extractedChars: number | null;
  pageCount: number | null;
  /** Length of an audio attachment; null for everything else. */
  durationMs: number | null;
  createdAt: Timestamp;
}

export interface AttachmentData {
  meta: AttachmentMeta;
  bytes: Uint8Array;
}

// Search

export type SearchMatch = 'keyword' | 'semantic' | 'both';

export interface ChatSearchHit {
  chat: ChatSummary;
}

export interface MessageSearchHit {
  chatId: Id;
  chatTitle: string;
  /** The chat's project, if it is in one. */
  projectId?: Id | null;
  messageId: Id;
  role: MessageRole;
  snippet: string;
  /** [start, end) character ranges inside `snippet` to emphasise. */
  highlights: [number, number][];
  match: SearchMatch;
  score: number;
}

export interface SearchResults {
  query: string;
  chats: ChatSearchHit[];
  messages: MessageSearchHit[];
}

export interface SearchIndexStatus {
  embeddingModel: 'missing' | 'downloading' | 'loading' | 'ready' | 'error';
  indexedChunks: number;
  pendingChunks: number;
}

// Memory and recall

export interface MemoryItem {
  id: Id;
  text: string;
  source: 'user' | 'model';
  /** Where a model-saved memory came from; null for ones the user wrote. */
  chatId: Id | null;
  messageId: Id | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** What main accepts; Settings counts against the same numbers. */
export const MEMORY_LIMITS = {
  /** Characters in one memory, runs of whitespace counting as one space. */
  chars: 300,
  count: 200,
} as const;

export interface RecallSource {
  chatId: Id;
  chatTitle: string;
  messageId: Id;
  snippet: string;
  score: number;
}

// Menu commands main sends to the renderer; the renderer owns what each one does.

export type AppCommand = 'new-chat' | 'open-search' | 'open-settings' | 'export-vault' | 'import-vault';
