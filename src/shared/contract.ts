import type {
  ActiveGeneration,
  AppCommand,
  AttachmentData,
  AttachmentMeta,
  CallActivity,
  CallVerdict,
  Chat,
  ChatChanged,
  ChatListFilter,
  ChatPatch,
  ChatSettings,
  ChatSummary,
  Download,
  DownloadProgress,
  ExportResult,
  GenerationDelta,
  GenerationFinished,
  GenerationMemorySaved,
  GenerationRecall,
  GenerationWebSearch,
  HfAccountStatus,
  HfPage,
  HfResolveResult,
  HfSignInState,
  Id,
  ImportResult,
  InstalledModel,
  IslandStatus,
  MemoryItem,
  MessagePathPage,
  ModelKind,
  ModelRuntimeState,
  NativeMenuRequest,
  Page,
  Project,
  ProjectChanged,
  ProjectPatch,
  RecoveryDraft,
  RecoveryInfo,
  SealedChatChanged,
  SealedChatSummary,
  SearchIndexStatus,
  SearchResults,
  Settings,
  SpeechChunk,
  SpeechSource,
  StartedGeneration,
  SystemInfo,
  VaultInfo,
  VaultState,
  VaultStatus,
  VaultVerifyResult,
  VoiceRecording,
} from './types';

type Request<Req, Res> = { req: Req; res: Res };

/** Every renderer → main request. `undefined` means the call takes no argument. */
export interface RequestMap {
  'vault:status': Request<undefined, VaultStatus>;
  'vault:create': Request<undefined, VaultStatus>;
  'vault:unlock': Request<undefined, VaultStatus>;
  'vault:lock': Request<undefined, undefined>;
  'vault:info': Request<undefined, VaultInfo>;
  /** Main shows the save dialog; the renderer never handles file paths. */
  'vault:export': Request<{ passphrase: string }, ExportResult>;
  /** Main shows the open dialog. Replaces the current vault, so the UI confirms first; ends locked or unlocked per result. */
  'vault:import': Request<{ passphrase: string }, ImportResult>;
  /**
   * New master key, database re-encrypted under it, new keys on this Mac. Locks on the way, which reloads
   * the page; the reloaded page learns the outcome from `vault:status`.
   */
  'vault:rotate': Request<undefined, undefined>;
  /** Checks every page's authentication code and the database's structure. */
  'vault:verify': Request<undefined, VaultVerifyResult>;

  /**
   * A new recovery secret split into shares, after Touch ID. Nothing is written
   * until `recovery:confirm`; a lock or another create drops it.
   */
  'recovery:create': Request<{ threshold: number; shares: number }, RecoveryDraft>;
  /** Main shows the save dialog and writes the share, which must be one of the draft's, as a text file. */
  'recovery:save-share': Request<{ draftId: Id; share: string }, ExportResult>;
  /** The owner types back the share the draft asked for; only then is vault.recovery written, replacing any before. */
  'recovery:confirm': Request<{ draftId: Id; share: string }, RecoveryInfo>;
  /** Whether these shares rebuild this vault's recovery key. Nothing is unwrapped or changed. */
  'recovery:check': Request<{ shares: string[] }, RecoveryInfo>;
  'recovery:remove': Request<undefined, undefined>;
  /** Opens a locked vault with shares and keeps it on this Mac under new keys: one Touch ID. */
  'recovery:recover': Request<{ shares: string[] }, VaultStatus>;

  'settings:get': Request<undefined, Settings>;
  'settings:update': Request<Partial<Settings>, Settings>;

  /** Shows a system menu over the window until the owner picks from it or dismisses it; null when dismissed. */
  'menu:popup': Request<NativeMenuRequest, string | null>;

  'system:info': Request<undefined, SystemInfo>;
  'island:status': Request<undefined, IslandStatus>;

  /** Accepts a repo URL, a file URL or `user/repo`. */
  'models:resolve': Request<{ input: string }, HfResolveResult>;
  'models:list': Request<undefined, InstalledModel[]>;
  'models:delete': Request<{ modelId: Id }, undefined>;
  'models:load': Request<{ modelId: Id; contextLength?: number }, ModelRuntimeState>;
  'models:unload': Request<undefined, ModelRuntimeState>;
  'models:runtime': Request<undefined, ModelRuntimeState>;

  'hf:status': Request<undefined, HfAccountStatus>;
  /** Starts the device flow and opens its page in the browser; the outcome arrives as `hf:sign-in`. */
  'hf:sign-in': Request<undefined, HfSignInState>;
  'hf:cancel-sign-in': Request<undefined, undefined>;
  /** Forgets the token. Hugging Face has no way to revoke it from here; its settings page does. */
  'hf:sign-out': Request<undefined, HfAccountStatus>;
  'hf:open': Request<HfPage, undefined>;

  'downloads:list': Request<undefined, Download[]>;
  'downloads:start': Request<
    { kind: ModelKind; repoId: string; revision: string; filePath: string; projectorPath: string | null },
    Download
  >;
  'downloads:pause': Request<{ downloadId: Id }, Download>;
  'downloads:resume': Request<{ downloadId: Id }, Download>;
  'downloads:cancel': Request<{ downloadId: Id }, undefined>;

  'chats:list': Request<{ filter: ChatListFilter; cursor?: string; limit?: number }, Page<ChatSummary>>;
  'chats:get': Request<{ chatId: Id }, Chat>;
  /**
   * An incognito chat replaces any incognito chat main still holds, and cannot be made in a project. A
   * sealed one asks for Touch ID and is held open; it is stored once its first message is sent. Any new
   * chat closes the sealed chat that was open.
   */
  'chats:create': Request<
    { settings?: Partial<ChatSettings>; incognito?: boolean; sealed?: boolean; projectId?: Id },
    Chat
  >;
  'chats:update': Request<{ chatId: Id; patch: ChatPatch }, Chat>;
  /** For an incognito chat, discards it and everything in it. A sealed chat is deleted without opening it. */
  'chats:delete': Request<{ chatId: Id }, undefined>;

  /** Every sealed chat, newest first, without titles. */
  'sealed:list': Request<undefined, SealedChatSummary[]>;
  /** Asks for Touch ID and holds the chat open (closing any other); then the chat and message calls serve it. */
  'sealed:open': Request<{ chatId: Id }, Chat>;
  /** Stores and closes the open sealed chat, if there is one. */
  'sealed:close': Request<undefined, undefined>;
  /** Asks for Touch ID and moves a chat out of the vault's tables into a sealed one, closed. */
  'sealed:seal': Request<{ chatId: Id }, undefined>;
  /** Moves the open sealed chat back into the vault's tables, ids kept. */
  'sealed:unseal': Request<{ chatId: Id }, Chat>;

  /** The active path ending at the chat's active leaf, newest page first; `before` pages towards the root. */
  'messages:path': Request<{ chatId: Id; before?: Id; limit?: number }, MessagePathPage>;
  /** Makes the given message's branch active (descending to its most recent leaf) and returns the new path. */
  'messages:select-branch': Request<{ chatId: Id; messageId: Id; limit?: number }, MessagePathPage>;
  /** Appends to the active leaf and starts a reply. Attachments must have been added to this chat first. */
  'messages:send': Request<{ chatId: Id; content: string; attachmentIds: Id[] }, StartedGeneration>;
  /** Adds an edited sibling of a user message and starts a reply under it. */
  'messages:edit': Request<{ messageId: Id; content: string; attachmentIds: Id[] }, StartedGeneration>;
  /** Adds a new sibling of an assistant message, optionally with another model. */
  'messages:retry': Request<{ messageId: Id; modelId?: Id }, StartedGeneration>;

  'generation:stop': Request<{ generationId: Id }, undefined>;
  'generation:active': Request<undefined, ActiveGeneration[]>;

  'attachments:pick': Request<{ chatId: Id }, AttachmentMeta[]>;
  /** For drag-and-drop and paste: the renderer reads the file and sends its bytes. */
  'attachments:add': Request<{ chatId: Id; name: string; mimeType: string; bytes: Uint8Array }, AttachmentMeta>;
  'attachments:get': Request<{ attachmentId: Id }, AttachmentData>;
  /** Only for attachments not yet sent with a message. */
  'attachments:remove': Request<{ attachmentId: Id }, undefined>;

  'search:query': Request<{ query: string; limit?: number }, SearchResults>;
  'search:status': Request<undefined, SearchIndexStatus>;

  'memory:list': Request<undefined, MemoryItem[]>;
  'memory:add': Request<{ text: string }, MemoryItem>;
  'memory:update': Request<{ memoryId: Id; text: string }, MemoryItem>;
  'memory:delete': Request<{ memoryId: Id }, undefined>;

  'instructions:get': Request<undefined, { text: string }>;
  'instructions:set': Request<{ text: string }, { text: string }>;

  /** Every project, by name. */
  'projects:list': Request<undefined, Project[]>;
  'projects:create': Request<{ name: string; instructions?: string }, Project>;
  'projects:update': Request<{ projectId: Id; patch: ProjectPatch }, Project>;
  /** Its chats go back to Recents, or with `deleteChats` are deleted with it. */
  'projects:delete': Request<{ projectId: Id; deleteChats?: boolean }, undefined>;
  /** A project's chats that have messages and are not archived, newest first; starred ones included. */
  'projects:chats': Request<{ projectId: Id; cursor?: string; limit?: number }, Page<ChatSummary>>;

  /** The owner's recordings of their own voice, oldest first. Each change answers with the new list. */
  'voice:list': Request<undefined, VoiceRecording[]>;
  /** `bytes` is a `VOICE_FORMAT` WAV and `transcript` exactly what is said in it. The first one added is chosen. */
  'voice:add': Request<{ bytes: Uint8Array; transcript: string }, VoiceRecording[]>;
  'voice:choose': Request<{ recordingId: Id }, VoiceRecording[]>;
  'voice:delete': Request<{ recordingId: Id }, VoiceRecording[]>;
  'voice:audio': Request<{ recordingId: Id }, { bytes: Uint8Array }>;
  /** How replies read aloud are worded; empty leaves the wording alone. */
  'voice:manner': Request<undefined, { text: string }>;
  'voice:set-manner': Request<{ text: string }, { text: string }>;

  /** Begins reading something aloud, in place of whatever was being read. The sound is pulled with `speech:next`. */
  'speech:start': Request<SpeechSource, { speechId: Id }>;
  /**
   * The next stretch of speech once it is ready, or null at the end (or once stopped). Ask again only as
   * playback nears the end of what it has: nothing is made that was not asked for.
   */
  'speech:next': Request<{ speechId: Id }, SpeechChunk | null>;
  'speech:stop': Request<{ speechId: Id }, undefined>;
  /**
   * Main shows the save dialog, then makes the whole of a finished reply, as it is read aloud, into one WAV file.
   * It takes the place of whatever was being read, and `speech:start` takes its place: that too answers `cancelled`.
   */
  'speech:save': Request<{ messageId: Id }, ExportResult>;
  /** Ends the save in progress, if there is one. */
  'speech:cancel-save': Request<undefined, undefined>;

  /** Begins a call in a chat, in place of any other. It is over once ten seconds pass without a `call:feed`. */
  'call:start': Request<{ chatId: Id }, { callId: Id }>;
  /**
   * What the microphone has heard since the last one, as bare `AUDIO_FORMAT` samples, at most `CALL_FEED_SECONDS` of
   * them; one at a time. Null once the call is over. No sound is stored or sent back.
   */
  'call:feed': Request<{ callId: Id; samples: Uint8Array; activity: CallActivity }, CallVerdict | null>;
  'call:end': Request<{ callId: Id }, undefined>;
}

/** Every main → renderer event. */
export interface EventMap {
  'app:command': AppCommand;
  'settings:changed': Settings;

  'models:changed': InstalledModel[];
  'models:runtime': ModelRuntimeState;
  'hf:sign-in': HfSignInState;
  'downloads:progress': DownloadProgress;
  'downloads:changed': Download;

  'chats:changed': ChatChanged;
  'projects:changed': ProjectChanged;
  'sealed:changed': SealedChatChanged;

  'generation:delta': GenerationDelta;
  'generation:recall': GenerationRecall;
  'generation:memory-saved': GenerationMemorySaved;
  'generation:web-search': GenerationWebSearch;
  'generation:finished': GenerationFinished;

  'search:status': SearchIndexStatus;
}

export type RequestChannel = keyof RequestMap;
export type EventChannel = keyof EventMap;
export type RequestOf<C extends RequestChannel> = RequestMap[C]['req'];
export type ResponseOf<C extends RequestChannel> = RequestMap[C]['res'];
export type RequestArgs<C extends RequestChannel> = RequestOf<C> extends undefined ? [] : [RequestOf<C>];

// Runtime lists: `satisfies` makes the compiler reject a channel that is missing here or not in the maps above.
export const REQUEST_CHANNELS = Object.keys({
  'vault:status': 1,
  'vault:create': 1,
  'vault:unlock': 1,
  'vault:lock': 1,
  'vault:info': 1,
  'vault:export': 1,
  'vault:import': 1,
  'vault:rotate': 1,
  'vault:verify': 1,
  'recovery:create': 1,
  'recovery:save-share': 1,
  'recovery:confirm': 1,
  'recovery:check': 1,
  'recovery:remove': 1,
  'recovery:recover': 1,
  'settings:get': 1,
  'settings:update': 1,
  'menu:popup': 1,
  'system:info': 1,
  'island:status': 1,
  'models:resolve': 1,
  'models:list': 1,
  'models:delete': 1,
  'models:load': 1,
  'models:unload': 1,
  'models:runtime': 1,
  'hf:status': 1,
  'hf:sign-in': 1,
  'hf:cancel-sign-in': 1,
  'hf:sign-out': 1,
  'hf:open': 1,
  'downloads:list': 1,
  'downloads:start': 1,
  'downloads:pause': 1,
  'downloads:resume': 1,
  'downloads:cancel': 1,
  'chats:list': 1,
  'chats:get': 1,
  'chats:create': 1,
  'chats:update': 1,
  'chats:delete': 1,
  'sealed:list': 1,
  'sealed:open': 1,
  'sealed:close': 1,
  'sealed:seal': 1,
  'sealed:unseal': 1,
  'messages:path': 1,
  'messages:select-branch': 1,
  'messages:send': 1,
  'messages:edit': 1,
  'messages:retry': 1,
  'generation:stop': 1,
  'generation:active': 1,
  'attachments:pick': 1,
  'attachments:add': 1,
  'attachments:get': 1,
  'attachments:remove': 1,
  'search:query': 1,
  'search:status': 1,
  'memory:list': 1,
  'memory:add': 1,
  'memory:update': 1,
  'memory:delete': 1,
  'instructions:get': 1,
  'instructions:set': 1,
  'projects:list': 1,
  'projects:create': 1,
  'projects:update': 1,
  'projects:delete': 1,
  'projects:chats': 1,
  'voice:list': 1,
  'voice:add': 1,
  'voice:choose': 1,
  'voice:delete': 1,
  'voice:audio': 1,
  'voice:manner': 1,
  'voice:set-manner': 1,
  'speech:start': 1,
  'speech:next': 1,
  'speech:stop': 1,
  'speech:save': 1,
  'speech:cancel-save': 1,
  'call:start': 1,
  'call:feed': 1,
  'call:end': 1,
} satisfies Record<RequestChannel, 1>) as RequestChannel[];

export const EVENT_CHANNELS = Object.keys({
  'app:command': 1,
  'settings:changed': 1,
  'models:changed': 1,
  'models:runtime': 1,
  'hf:sign-in': 1,
  'downloads:progress': 1,
  'downloads:changed': 1,
  'chats:changed': 1,
  'projects:changed': 1,
  'sealed:changed': 1,
  'generation:delta': 1,
  'generation:recall': 1,
  'generation:memory-saved': 1,
  'generation:web-search': 1,
  'generation:finished': 1,
  'search:status': 1,
} satisfies Record<EventChannel, 1>) as EventChannel[];

/**
 * The locked guard. Any channel not listed here is served only while the vault is unlocked,
 * and any event is delivered only while unlocked. Adding a channel here is a security decision.
 */
export const CHANNEL_STATES: Partial<Record<RequestChannel, readonly VaultState[]>> = {
  'vault:status': ['no-vault', 'locked', 'unlocked'],
  'vault:create': ['no-vault'],
  'vault:unlock': ['locked'],
  // Restoring onto a new Mac starts from no vault; the file is protected by its own passphrase.
  'vault:import': ['no-vault', 'unlocked'],
  // A restored backup on a new Mac. Its only input is share text, checked in main; the vault opens only
  // if the key the shares rebuild unwraps a master key that opens vault.db.
  // Without a vault.key, main finds no vault, but the shares still open a database that is there.
  'recovery:recover': ['locked', 'no-vault'],
};

export function channelAllowed(channel: RequestChannel, state: VaultState): boolean {
  return (CHANNEL_STATES[channel] ?? ['unlocked']).includes(state);
}

export type IpcErrorCode =
  | 'locked'
  | 'invalid-request'
  | 'not-found'
  | 'cancelled'
  | 'unavailable'
  | 'auth-failed'
  | 'corrupt'
  | 'busy'
  | 'internal';

export interface IpcError {
  code: IpcErrorCode;
  message: string;
}

/** Errors cannot cross contextBridge with their properties intact, so failures travel as values. */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

/** The object preload exposes as `window.locret`. */
export interface LocretApi {
  invoke<C extends RequestChannel>(channel: C, ...args: RequestArgs<C>): Promise<IpcResult<ResponseOf<C>>>;
  on<E extends EventChannel>(event: E, listener: (payload: EventMap[E]) => void): () => void;
}
