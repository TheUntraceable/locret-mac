# Locret

Private, local-only AI chat for macOS. Electron + Vite + React + TypeScript + Tailwind v4. Package manager: bun.

## Commands

- `bun run dev` — app with the Secure Enclave key, data in `~/Library/Application Support/Locret-dev`
- `bun run dev:insecure` — same, with a software key (no Touch ID), data in `Locret-dev-insecure`
- `bun run typecheck` / `lint` (Biome, warnings fail) / `test` (Vitest) / `build`
- `bun run package` — `dist/mac-arm64/Locret.app`, arm64, ad-hoc signed, fuses flipped, `THIRD_PARTY_NOTICES.txt`
  rewritten, and the result checked by `scripts/verify-package.mjs`
- `bun run check` — typecheck + lint + native helpers + test + build; must pass before handing work back. `test` on
  its own needs the helpers there already (`build:native`)

## Layout

- `src/main` — main process. `vault/` (key wrap, encrypted DB, lock, auto-lock, key rotation in `vault.ts`,
  export/import in `transfer.ts`, Verify and the cipher facts the Security page shows in `verify.ts`, the sealed-chat
  key derivation and blob cipher in `seal.ts`, recovery shares: the slot in `recovery.ts`, the word format and Shamir
  split in `shares.ts`, the BIP39 list in `bip39-english.ts`), `ipc.ts` (router + locked guard), `core-handlers.ts` (vault and settings handlers), `window.ts` (window, `app://`
  protocol, renderer session), `paths.ts`
- `src/main/models` — Hugging Face resolution (`hf.ts`), sign-in with Hugging Face (`hf-auth.ts`), network
  allowlist (`net.ts`), downloads, installed-model registry (`models.json`; every install has a folder of its own,
  older ones share one per repo), GGUF header reader (bounded, it runs in main on unvetted files);
  `model-handlers.ts` registers their IPC
- `src/main/runtime` — `ModelRuntime` (`types.ts`) and its llama-server implementation: one chat server, one embedding
  server started on first use. Generation code programs against `ModelRuntime`, never against llama-server directly
- `src/main/chat` — chat and project storage (`store.ts`), the reply loop (`generation.ts`, one reply at a time), prompt assembly
  and context fitting (`prompt.ts`, the one place that decides what the model sees; `untrusted.ts` disarms the control
  tokens and fence tags in text from outside the conversation), attachment sniffing and limits
  (`attachments.ts`), PDF text (`pdf.ts`, over a process of its own: `pdf-process.ts` starts it, `pdf-worker.ts`
  is what runs there), the image and audio helpers' callers (`image-helper.ts`,
  `audio-helper.ts`, both over `helper-process.ts`), the incognito chat (`incognito.ts`), sealed chats
  (`sealed.ts`); `chat-handlers.ts` registers their IPC
- `src/main/search` — chunking and Markdown-to-text (`text.ts`), the keyword (FTS5) and vector index with its
  background embedding loop, hybrid search and recall selection (`search-index.ts`), in-memory vectors
  (`vectors.ts`), saved memories and the `save_memory` tool (`memories.ts`); `handlers.ts` registers their IPC
- `src/main/web` — web search for chats that turned it on: the `web_search` tool and its limits (`tool.ts`), what a
  query may not say (`query-guard.ts`, over the everyday words in `common-words.ts`), the Exa client behind
  `SearchWeb` (`exa.ts`). What the model reads of the results is built in `chat/prompt.ts`
- `src/main/speech` — replies read aloud in the owner's voice: their recordings (`voices.ts`), Markdown to what is
  said (`spoken-text.ts`, `numbers.ts`), one reply at a time (`speaker.ts`), lines the model rushed slowed to the
  owner's own pace (`pace.ts`), the helper's caller
  (`voice-helper.ts`); `handlers.ts` registers their IPC. The renderer side is `state/speech.ts` (pulls passages with
  `speech:next` and plays them) and `settings/Voice.tsx`
- `src/main/call` — calls: when the owner's turns begin and end and when they cut in (`turns.ts`: pure, counted in
  32 ms blocks, every threshold in `TURN_RULES`), the one call there can be (`calls.ts`); `handlers.ts` registers its
  IPC. The renderer side is `state/call.ts` (the microphone, the recording each turn is cut from, sending it) and
  `chat/CallBar.tsx`. `listen-helper.ts` is `locret-listen`'s caller (`ListenProcess` in `listen.ts`). It and
  `voice-helper.ts` talk to their helpers through `src/main/helper-channel.ts`: the framing, the time limits, the kill
- `src/main/island` — status in the Dynamic Island: the agent's caller and its line protocol (`agent.ts`), and what
  to show when (`coordinator.ts`: the key while unlocked, counting down in the last minute before auto-lock, and a
  reply being written while the window is elsewhere); `island:status` tells the General page whether it can be on
- `src/preload` — exposes `window.locret` (`invoke`, `on`) with a channel allowlist; nothing else
- `src/renderer` — React UI; talks to main only through `call()` in `src/ipc.ts`. `projects/` holds the project page,
  its delete dialog and the chat menus' Move to project; the sidebar's Projects and Sealed sections are in
  `shell/Sidebar.tsx`. Sealed chats: `state/sealed.ts` (the list, the one open, Touch ID in progress) and
  `chat/sealing.tsx` (the closed view, seal/unseal/delete dialogs)
- `src/shared` — `contract.ts` is the single source of truth for every IPC channel and event; `types.ts` its payloads
- `native/shared` — the sandbox the image, audio, voice and listening helpers put themselves in, compiled into each
- `native/locret-key` — Swift Secure Enclave helper, built to `resources/bin/locret-key/Locret`: `create`/`agree`
  (P-256), `create-hybrid`/`agree-hybrid` (P-256 + ML-KEM-1024, macOS 26+, one `LAContext` for both keys). An agree
  request names its Touch ID reason from a fixed list (`AuthReason` in `key-provider.ts`); no text reaches the sheet
- `native/locret-image` — Swift ImageIO helper that turns HEIC, AVIF, TIFF and camera JPEGs into a plain JPEG/PNG,
  built to `resources/bin/locret-image/locret-image`; spawned by `src/main/chat/image-helper.ts`. Kept apart from
  the key helper so that one stays minimal
- `native/locret-audio` — Swift AudioToolbox helper that turns M4A, MP3, AIFF, FLAC, CAF, Ogg and any WAV into
  the one stored form (`AUDIO_FORMAT`: 16 kHz mono 16-bit WAV, a 44-byte header and samples, nothing else), built
  to `resources/bin/locret-audio/locret-audio`; spawned by `src/main/chat/audio-helper.ts`
- `native/locret-voice` — Swift package over `mlx-audio-swift` (pinned) that runs the voice model, Ming 3.0, built to
  `resources/bin/locret-voice/`; spawned by `src/main/speech/voice-helper.ts` and kept running between passages.
  Built without Xcode, so its Metal shaders come from `scripts/fetch-mlx-metallib.mjs` (pinned wheel + SHA-256),
  which must be the MLX version in `Package.resolved`: bump the two together. `build.sh` corrects one line of the
  pinned checkout (Ming's length limit, which cut sentences off) and fails if that line has moved.
  The same package builds `locret-listen` beside it: whether each 32 ms of a call is speech (Silero VAD) and whether
  the speaker has finished (Smart Turn), on the processor, so with no shader compiler or cache in its sandbox. What the
  two programs share is `Shared/Helper.swift`, symlinked into both like the sandbox
- `scripts/fetch-listen-models.mjs` — places those two models in `resources/bin/locret-voice/listen/` (pinned commits +
  SHA-256); part of `build:native`, and shipped in the app. A new one needs its licence in `licenses/` and in
  `third-party-notices.mjs`, and its files in `verify-package.mjs`
- `native/locret-island` — Swift agent app (`Locret Island.app`, LSUIElement, `app.locret.desktop.island`) with a
  WidgetKit extension inside, built by swiftc against the macOS 27.3 SDK or later to `resources/bin/locret-island/`.
  An older SDK skips it with a warning, which is fine for development; `verify-package.mjs` fails without it.
  macOS takes Live Activities only from an app LaunchServices started, so `src/main/island/agent.ts` starts it with
  `open`; the extension must stay signed with the app sandbox (`widget.entitlements`). Lock now is a `Link` to its
  URL scheme, since App Intents need a team id
- `native/locret-server` — C++ host for llama-server, built to `resources/bin/locret-server/locret-server`: the program
  the app starts. It watches for the app's exit, enters its sandbox, then calls the `llama_server()` that
  llama-server's own `main` calls, in `../llama-server/libllama-server-impl.dylib` (so a local build of llama.cpp has
  to be one with shared libraries). Built after `fetch-llama-server.mjs`, which places that library
- `scripts/fetch-llama-server.mjs` — places a pinned llama.cpp release (tag + SHA-256) in `resources/bin/llama-server/`;
  part of `build:native`. Bump both constants together. `--local-build <checkout>` puts a build from source there
  instead, for development while no release has a change the app needs (stamped with its commit, announced on
  every run, the pinned copy set aside in `node_modules/.cache`); `--restore-pinned` goes back, and
  `bun run package` refuses a local build, or any file whose SHA-256 is not the one in `HASHES` (`--pinned-only`)
- `scripts/entitlements.mjs` — what each packaged executable may hold; `after-pack.mjs` signs the ones no build.sh of
  ours does and takes Electron's unused keys out of Info.plist, and `verify-package.mjs` fails the packaging on any
  difference. A new executable must be listed there
- `scripts/third-party-notices.mjs` — writes `THIRD_PARTY_NOTICES.txt` from the licence files on disk, for what the
  bundles' source maps and the linker's object list say is shipped; texts not on disk are listed in it as missing.
  `licenses/` holds the texts nothing on disk has, llama.cpp's own per release: a new `TAG` needs a new folder there
- `scripts/web-page.mjs` — zeroes the chat page built into llama-server's library in the packaged app: Locret never
  serves it, and its fonts and pictures are for non-commercial use only. `verify-package.mjs` fails if any is left
- `docs` — the README's pictures (from `bun run screenshots`) and film
- `resources/bin/<tool>/` — bundled executables (and their dylibs), shipped outside the asar; find them with
  `bundledBinary(tool, executable)` from `src/main/paths.ts`
- Schema changes: append to `MIGRATIONS` in `src/main/vault/database.ts`; never edit a shipped entry

## Adding IPC

Add the channel to `RequestMap`/`EventMap` **and** the runtime list in `src/shared/contract.ts`, then
`router.handle(channel, fn)` in main. Do not call `ipcMain` directly. Throw `AppError` for failures the user should see.
Register anything that holds decrypted content with `vault.onLock()`; wrap long work (a reply being generated) in
`autoLock.hold()` and release it when done.

## Security invariants (do not break)

- Key material (master key, shared secrets, SE key blob use) lives only in the main process. Never send it over IPC,
  log it, put it in argv/env, or keep a copy of the buffer from `vault.withMasterKey`.
- Nothing decrypted is written to disk: all chat data goes in `vault.db` (SQLCipher-format, WAL encrypted, temp store in
  memory). No caches, temp files, logs or exports of chat content outside it. Only settings.json, the installed model
  list, model files and `vault.recovery` (public keys and wraps) are plain. The one exception is a reply the owner
  saves as audio (`speech:save`, under Speech below).
- The locked guard in `src/shared/contract.ts` (`CHANNEL_STATES`) decides what runs while locked. Everything not listed
  there requires an unlocked vault, and events are dropped while locked. Adding a channel to that list is a security
  decision.
- Lock must reset the renderer (`resetRenderer`); do not keep vault content in main-process caches that outlive a lock.
- Dev and tests never use `~/Library/Application Support/Locret`. Tests use temp directories and the software key
  provider; never trigger the real Secure Enclave prompt from automated tests.
- The software key provider stays dev-only: gated on `import.meta.env.DEV`, checked by `scripts/verify-main-bundle.mjs`.
  So does `LOCRET_DEV_VAULT_FILE` (stands in for the export/import dialogs), and `LOCRET_DEV_SHARE_DIR`.
- Export/import (`vault/transfer.ts`) is the only place the master key is wrapped by anything but this Mac's key:
  scrypt (recorded, bounded before any work) + AES-256-GCM with the header as associated data, and the snapshot's
  SHA-256 in that header. The snapshot is `VACUUM INTO` (ciphertext under the same key, WAL included, never decrypted);
  never a raw copy of `vault.db` (misses the WAL) or the backup API. Paths come only from main's dialogs; passphrases
  are never logged or kept. Import checks the whole file, re-encrypts the staged copy under a
  new master key (so the export and its passphrase, or shares of the vault it came from, open nothing written later)
  and wraps that to this Mac before touching the vault, replaces
  it only through the lock path and `replacementSteps` (renaming `vault.key.new` is the commit; startup's
  `finishInterruptedImport` settles a crash), and keeps no copy of the old vault.
- Key file (`vault/wrap.ts`): version 2 needs both enclave keys, P-256 (ECDH with an ephemeral key) and ML-KEM-1024
  (encapsulated in main with `@noble/post-quantum`, main only: Vitest's Node has no ML-KEM); the wrapping key is
  HKDF-SHA256 over both secrets, salted with every public value, labelled with version and provider, which is also the
  GCM associated data. New vaults, imports and rotations write version 2, falling back to version 1 only when the
  helper reports ML-KEM unavailable. Version 1 files keep opening; never change how either version derives.
- Another way into the vault needs the owner there and then: an export and new recovery shares each ask Touch ID once,
  through the seal secret's unwrap when there is one, else `Vault.confirmOwner` (unwraps vault.key again and compares
  it with the open vault's master key). An unlocked vault is never enough on its own.
- Accepted, not fixable from here: a backup of the whole data folder opens with the shares, or on this Mac with the key
  file, as it was when it was made; whoever can write the data folder can put an older copy of it back, or a vault of
  their own; and software running as the owner can ask the enclave for the key with a prompt that looks like Locret's
  (tying the key to Locret needs a Developer ID team).
- A vault.db without a vault.key (`Vault.keyMissing`) is never deleted: its shares, or a restored key file, may still
  open it. Creating or importing moves it and vault.recovery into `vault-without-key-<time>` (`setAsideWithoutKey`).
- Rotation (`Vault.rotate`): new master key and enclave keys first (the Touch ID round trip), then with no await
  until the swap: lock hooks, `VACUUM INTO` `importScratch`, `rekeyDatabase` (journal in memory, every page rewritten,
  checked not to open with the old key), close, `replacementSteps`. Writes made before the hooks run are in the copy.
- Verify (`vault/verify.ts`) checkpoints the WAL, checks every page's HMAC itself (this build has no `sqlite_dbpage`
  or `cipher_integrity_check`, and `integrity_check` never reads free pages), then `integrity_check` and
  `foreign_key_check`. The page layout it assumes is SQLCipher 4's; tests fail if the library's changes.
- Network: only huggingface.co, only from main, only for downloads the user asked for and a sign-in the user
  started; and `https://mcp.exa.ai/mcp`, only as the Web search rule below allows. No telemetry, update checks,
  remote fonts or assets. The renderer session cancels every request that is not `app://locret` (or Vite in dev), and
  every download. WebRTC and DNS prefetch pass that check by, so production also resolves no names in Chromium
  (`refuseNameLookups`; main's requests use Node, never Electron's `net`, for the network) and the window's WebRTC
  policy is `disable_non_proxied_udp`: each stops what the other lets through. Keep it that way. Every request and every redirect hop goes through `openUrl` with `HUGGING_FACE_ONLY` (HTTPS, default port,
  `huggingface.co`/`hf.co` and their subdomains); never `fetch` or `https` directly. Downloads are pinned to the commit
  hash and must match Hugging Face's published SHA-256 before they are installed.
- Hugging Face sign-in (`models/hf-auth.ts`, opt-in): OAuth device flow (RFC 8628) as a public client Locret
  registers for itself (RFC 7591) on the first sign-in; scope `openid profile gated-repos` and nothing broader.
  Client id, tokens and username live only in vault.db (`hf_client_id`, `hf_account` meta rows), are read from
  there per request and never cached, logged, put in an error message or sent over IPC: the renderer sees only
  signed in or not, the username, and the device flow's user code and page. A lock cancels a sign-in in progress
  and nothing written after it lands. The token goes only on requests for a gated repo, and only to the origin
  the request started at: `openUrl` drops it on any redirect hop to another origin (subdomains included) and
  never sends it again in that chain. Ungated repos, and the call that finds out whether a repo is gated, go
  without it. A POST is never replayed on a redirect. Main opens pages in the browser (`shell.openExternal`)
  only after the `HUGGING_FACE_ONLY` check, and only ones it builds from a fixed target or a repo id; the
  renderer has no channel that takes a URL. Gated downloads already streaming carry on through a lock; any new
  request for one fails until unlock, its partial file kept. Sign-out forgets the tokens (Hugging Face has no
  revocation endpoint; its connected-applications page revokes) and keeps the client id.
- Web search (`src/main/web`, opt-in per chat): `ChatSettings.webSearch`, off for every chat unless its owner
  turns it on, and never on for an incognito or sealed chat (a store that is not the vault's reports and writes it
  off; main refuses it; sealing clears it). The reply loop is the authority: `web_search` is offered only to a vault
  chat with the setting on and a model that calls tools, and `exaSearch` has no other caller. Only the query the
  model wrote leaves (collapsed to one line, at most 400 characters, at most 3 a reply), as one keyless JSON-RPC
  POST through `openUrl` with `EXA_SEARCH_ONLY` (that exact URL: no other host, path, port or query string),
  forced to IPv4, with no key, session, cookie, chat id or model name. Before it is recorded or sent, `queryRefusal`
  refuses an address, an operator such as `site:`, encoded text, and any telling word or number found in the memories,
  instructions, recalled snippets or attached files unless the latest message says it or this chat has already sent it;
  once pages or files are in the prompt, words from earlier turns too. The model is told why; nothing is recorded or
  shown, since nothing left. It is a net, not a wall: a paraphrase gets through. A query's row in `web_searches` is
  written before it is sent and shown in the reply at once, whole (characters that would not show are taken out first),
  so every query that left is on record; a lock while it is out writes nothing more. Only titles and URLs of the
  results are stored; page text is in the prompt for that reply alone, inside the `<web_results>` fence built in
  `prompt.ts` (through `untrusted`, never the system text), cut to
  the room `buildPrompt` set aside. Never add a tool that fetches a URL, and never send a URL the model or a page
  wrote anywhere: it would let page text leak chat text to any server. Result URLs are shown and copied, never
  opened, and every link shows its real host apart from the whole address, neither cut short; the renderer still has no channel that takes a URL. With the setting off every prompt is byte-identical
  to what it was before web search.
- llama-server: listens only on a UNIX socket in `<data>/run` (0700), or when that path is too long for one, in a new
  0700 folder in the user's temp directory (`socketDirectory`), never on a port; per-process API key passed through fd 3, never argv, env or a file. Spawned with an empty env
  (it honours `LLAMA_ARG_*`, which could enable log files or slot saving) and `--no-webui --offline --no-slots
  --cache-ram 0`; never add `--chat-input-special`, `--slot-save-path`, `--log-file`, `--log-prompts-dir`, `--webui`, `--tools`, `--connect`,
  `--media-path` or http(s) image URLs (images go as data: URLs). Its output is kept only until the model is ready and
  then dropped, so nothing captured can hold conversation text.
- llama-server's process is `native/locret-server`: one process, not a supervisor and a child, so nothing is left to
  run on when either is killed. A kqueue `NOTE_EXIT` on the app ends it when the app dies, SIGKILL included;
  `cleanupStaleServers` is only the backstop. Its sandbox starts from `deny default`: it reads its model's folder
  and its own, writes only macOS's cache of compiled Metal shaders and its socket, and has no other network, process,
  signal, or service (LaunchServices, Apple events, logging and the keychain included). In that profile a deny takes
  back an imported allow only if it has a filter; `locret-server.test.ts` asks the real binary what it can do. A
  model's paths are given with symlinks resolved (`ModelRegistry.folderOf`), as the sandbox sees them.
- Lock hook: `ModelRuntime.wipeConversationState` (registered with `vault.onLock`) aborts requests, kills the embedding
  server and kills any chat server that has seen conversation text, then reloads the model. Slot erase is not enough:
  llama-server keeps the last prompt and reply for debugging after an erase. Shutdown runs before the lock on quit.
- Replies: `Generations.onLock` is registered before the runtime's hook; it stores the partial reply from memory and
  closes the generation. After a lock (vault session changed) a generation writes nothing and emits nothing.
- Search and memory: chunks, vectors, recall records and memories live only in vault.db, keyed to messages with
  ON DELETE CASCADE (memories outlive their chat by design). Vectors held in memory are dropped by
  `SearchIndex.onLock`; the indexer re-checks the vault session after every await and writes nothing after a lock.
  Indexing pauses while a reply is written. Attachment text is not indexed.
- Incognito (`chat/incognito.ts`): at most one chat, in a private `:memory:` database with the vault's schema
  (`openMemoryDatabase`: no file, journal and temp store in memory). Never written to vault.db, indexed, embedded,
  recalled from or into, given memories or offered `save_memory`; no `chats:changed` for it. Each id resolves to
  one store, incognito first; rows never link across. Leaving it (`chats:delete`), a new incognito chat, lock (a
  hook after `Generations.onLock`) and quit close that database. It reads only the instructions (and how the owner talks) from the vault.
  llama-server keeps its last prompt until the next reply or the lock wipe. The renderer drops its draft and queue.
- Projects: name and instructions live only in vault.db. settings.json keeps only the ids of the projects open in
  the sidebar (`expandedProjects`), like `sidebarCollapsed`, because a lock wipes the renderer. A chat in a project is
  listed under it and not in Recents (Starred still lists it). An incognito chat is never in one: main refuses it
  both ways. `systemText` layers global instructions, the project's, the chat's system prompt, then memories; without
  project instructions the system text is exactly what it was before projects, so keep that path byte-identical.
- Sealed chats (`chat/sealed.ts`, `vault/seal.ts`): one 32-byte seal secret per vault, wrapped by `wrap.ts` to
  key pairs of its own (never the vault's) under the `seal` label, kept as the `seal_key` meta row (no new file, so
  export, import and rotation carry it). A chat's key is HKDF-SHA256(seal secret, label ‖ chat id); the chat is its
  own SQLite database, serialized and sealed with AES-256-GCM (fresh nonce per write, AAD label ‖ chat id) in one
  `sealed_chats` row. Every open and seal is one Touch ID unwrap; the secret is zeroed at once, the chat key when
  the chat closes; neither crosses IPC or is kept anywhere else. At most one is open, in memory as incognito is,
  written back whole after each change, and closed (written, key zeroed, database freed, chat server wiped if it
  replied) on opening another chat or a new one, Seal now, lock (a hook after `Generations.onLock`) and quit.
  Sealing writes the blob and deletes the vault rows in one transaction, then `wal_checkpoint(TRUNCATE)`, then ends the
  voice helper and wipes the chat server, which may hold its text (so it is refused while any reply is written). Never
  indexed, embedded, recalled from or into, offered `save_memory`, starred, archived or in a project; it reads the
  instructions and memories (with no query vector). Listed by id and dates only; the title stays in the blob.
  Export carries the seal secret only in format 2 (with the master key, under the passphrase key, header as AAD);
  import re-wraps it to new seal keys before the swap. Blobs from older schemas are migrated in memory on open.
- Recovery shares (`vault/recovery.ts`, `vault/shares.ts`, opt-in): a random 32-byte R is split with Shamir over
  GF(2^8) (`shamir-secret-sharing`, pinned) into 2 of 3 or 3 of 5 shares of 33 BIP39 words, shown once; R is zeroed
  and never stored. R derives (HKDF-SHA256, `deriveRecoveryKeys`) a P-256 and an ML-KEM-1024 key pair; only the
  public halves are kept, in `vault.recovery` (0600, atomic), with the master key and, once there is one, the seal
  secret wrapped to them by `wrap.ts` under the `recovery-vault`/`recovery-seal` purposes and provider `recovery`,
  which `decodeKeyFile` never accepts. Changing the derivation or the word format orphans paper shares: the frozen
  vectors in the tests must keep passing. The `recovery_slot` meta row names the slot made for this vault; a slot
  that does not match is never wrapped to, since anyone can write a plain file. `heal` (every unlock) re-wraps the
  master key when the slot's check value is stale (rotation, a crash); `coverSeal` does the same for the seal secret
  whenever `SealedChats` unwraps it. Replacing or removing shares rotates the master key (`Vault.rotate` with a
  `SlotChange`: the slot and its record change in the same commit, `vault.recovery.new` settled like `vault.db.new`), or
  the old shares with an old vault.recovery would open newer copies of vault.db. Creating shares asks Touch ID once (`recovery-shares`). The slot
  is written only once the owner types one share back; a lock or a new create drops the draft. Import and create
  remove the slot. `recovery:recover` is the only recovery channel allowed while locked, or with no vault.key: share text in, the rebuilt
  public keys must equal the slot's, the master key must open vault.db, then `Vault.recover` makes keys on this Mac
  (one Touch ID), stores the re-wrapped seal key and swaps vault.key through `keySwapSteps` (vault.key.new + rename,
  settled by `finishInterruptedImport`); vault.db is otherwise untouched. Shares are the one key material allowed
  over IPC: the draft's words to show, and share text sent back (check, confirm, recover, save, which main writes
  through its own save dialog; `LOCRET_DEV_SHARE_DIR` stands in for it in dev, gated like `LOCRET_DEV_VAULT_FILE`).
  R, the recovery private keys, the master key and the seal secret never cross. The renderer drops the words when
  the dialog closes and never offers to copy or print them.
- Recalled text is data: only the user's own messages from other chats, inside the `<recalled_context>` fence in
  the user turn it was found for (never the system text), replayed unchanged.
- Everything the model reads from outside the conversation (web results, recalled snippets and chat titles, attached
  files' text and names) goes through `untrusted` (`chat/untrusted.ts`), which breaks chat-template control tokens and
  the prompt's fence tags, spaced or disguised. The chat server also runs with `--no-chat-input-special`; that alone is
  not enough, since vocabularies list `<think>` and `<tool_call>` as ordinary words. `countTokens` asks
  `/v1/chat/completions/input_tokens`, which counts as the request does; never tokenize the applied template.
- Model-saved memories go through `MemoryStore.saveFromTool`: credentials and long numbers are refused, and so is
  anything the user did not say in that message (nearly every distinct word of the fact, and every name and number, must
  be in it). A reply that has read web pages saves nothing. Search queries reach FTS5 only as quoted prefix terms.
- Attachments: kind is decided by sniffing the bytes, never the name or declared type. They live only in the
  `attachments` table; no temp files, so no shelling out to converters that need them (`sips`). Images go to the
  model only in formats sniffed and tested to decode (PNG, JPEG, GIF, WebP, BMP); llama-server drops large HEIC/AVIF
  without an error.
- Audio: only models whose projector has an audio encoder (`clip.has_audio_encoder` in the mmproj header, kept as
  `projectorInputs` in `models.json`) are sent audio; a chat with a recording refuses any other model, as images
  do. A recording is stored only as `AUDIO_FORMAT` WAV: a file already exactly that is kept as it is, anything
  else goes through `locret-audio` and only its output is stored, so tags, cover art and location in the source
  never are. Same rules as the image helper: stdin/stdout only, no argv, an empty env, a kill timer, the same
  sandbox before reading (its one service is AudioToolbox's registry of decoders), and the same limits as `ATTACHMENT_LIMITS` (32 MB, ten
  minutes; keep the two in step). It goes to llama-server as an `input_audio` part with base64 in the request,
  never a path or URL. Recordings are not transcribed, indexed or embedded. A draft head (`mtp-*.gguf`) is never
  listed or installed as a model.
- Microphone (`src/main/microphone.ts`, `chat/microphone.ts`, `chat/recorder.ts`): the renderer session refuses every permission except
  audio capture for the app's own page, in the main frame, while unlocked; camera, screen, and a request for
  audio with video stay refused. It is opened only by the composer's Record or Call button (shown when the chat's
  model hears audio) or Record in Settings › Voice, one at a time, is always visible while it is open, and is closed when the chat is left.
  A recording lives only in renderer memory until it is attached through `attachments:add` like any file, or saved through
  `voice:add`; a lock discards the page and the stream. CSP allows `media-src blob:` only so a stored recording can be played back.
- Call (`src/main/call`, `state/call.ts`): started only by the owner's click, always visible, and ended when its chat
  is left or closed, at lock (a hook beside the speaker's), at quit, by any error, and after ten seconds with no sound
  from the page. Microphone sound goes from the page to main (`call:feed`, at most two seconds a request), from there to
  `locret-listen` over stdin, and nowhere else; what comes back to the page is when turns begin and end, never sound.
  Main keeps at most the last 8 s of the turn in progress, and a third of a second between turns, in memory only. The page
  keeps the turn until its reply is heard, in case the owner carries on with it, out of the store and React. A finished turn is stored only as an
  ordinary audio attachment, through `attachments:add` and `messages:send` or `messages:edit`, so an incognito or sealed
  chat keeps its own rules; an unfinished one is dropped with the call. There is no speech-to-text. Auto-lock is held off
  only from the beginning of a turn to its end (and by the reply, as ever): a call nobody speaks into locks. The helper
  lives exactly as long as the call and is never restarted by itself: no argv, an empty env, stdin and stdout only.
- Listening (`locret-listen`): the sound of a call reaches it only over stdin, and only probabilities come back over
  stdout. It enters the image helper's sandbox before reading, which here also allows reading its own folder (its two
  models and MLX's shaders) and nothing else: not the voice model, no shader compiler or cache, no file written. It
  runs on the processor with MLX's compile step off, which would start a C++ compiler; keep it so. Nothing it hears is
  stored or logged; it holds the end of the last block and Silero's state until it is killed. Its models ship with the
  app, pinned by commit and SHA-256 in `scripts/fetch-listen-models.mjs`; the app never fetches them.
- Speech: the owner's recordings and the words said in them live only in vault.db (`voice_recordings`); they and the
  text being spoken reach `locret-voice` only over stdin, and sound comes back only over stdout. No argv, an empty
  env, and the image helper's sandbox before reading, which here also allows reading its own folder and the voice
  model's (`VOICE_MODEL`, by name in `main.swift`; keep the two in step), and macOS's own cache of compiled Metal
  shaders (`com.apple.metal*` in the user cache folder), the one thing written, without which each start takes 12 s longer.
  Nothing spoken is stored, with one exception: at the owner's ask, `speech:save` writes one finished reply as a WAV
  file. Its path comes only from main's own dialog (`LOCRET_DEV_SHARE_DIR` stands in for it in dev), asked before any
  sound is made; the file is written once, whole (`writePrivateFile`), and a save ended first, by a lock above all,
  writes nothing. The sound never crosses IPC for it. It takes the one slot reading aloud has, and holds auto-lock off
  only while sound is being made. The helper holds conversation text, so it is killed on lock (the first lock hook), quit,
  the end of an incognito or sealed chat it read from, any change to the recordings or the model, and after two idle
  minutes (it uses about 3 GB). The renderer pulls passages; a minute without a pull ends the speech, so a stuck
  renderer cannot hold auto-lock off. The voice model's files are named, sized and hashed in main
  (`VOICE_MODEL_FILES`), since Hugging Face publishes no SHA-256 for its small ones; the renderer cannot ask for others.
  How the owner talks (`spoken_manner` meta row, never settings.json) joins the system text, after the global
  instructions, only when there is a voice and replies are read aloud or the chat is on a call; otherwise the text is byte-identical.
- Image conversion: HEIC, AVIF, TIFF, and JPEGs carrying EXIF/XMP/IPTC, go through `locret-image` and only its
  output is stored: primary frame, upright, sRGB, at most 2048 px on the long edge, no source metadata (GPS
  included). Bytes travel only over stdin/stdout; no argv, an empty env, a 15 s kill timer. The helper puts itself
  in a sandbox (`native/shared/Sandbox.swift`) before reading input: no file writes, no network, no reading outside
  macOS's own folders, no starting or signalling processes, no LaunchServices or Apple events, and no system
  service but those the helper names. `src/main/test/helper-sandbox.test.ts` asks the kernel; a new allowance needs
  a line there. ImageIO is told the few types main sends, so camera RAW never reaches its decoders. The helper
  checks the same size and pixel limits as `ATTACHMENT_LIMITS` (keep the two in step) before decoding. Main
  re-sniffs what comes back.
- PDF text comes from pdf.js, given bytes only: no URLs, no WebAssembly, no rendering, no scripting. It runs in a
  utility process per PDF (`chat/pdf-process.ts`), never in main, where a 2 KB file could hold off auto-lock for
  minutes: one at a time, an empty env, no output, SIGKILL after 20 s or 1 GB resident, and on lock and quit. A
  worker thread would not do: its limits miss buffers outside V8's heap. It stops at the character limit mid-page.
- llama-server starts `ffmpeg`/`ffprobe` only for video, which the app never sends; its sandbox refuses it any program.
  Vision models load with `--image-max-tokens` so the runtime's per-image token estimate is an upper bound.
- `Settings.appearance` (absent = `'locret'`) is in settings.json; the macOS look applies only in the unlocked shell,
  and main keeps the window opaque black (no vibrancy) whenever the vault is not unlocked.
- `menu:popup` (`native-menu.ts`): a renderer-described system menu, validated and bounded in main; needs an unlocked
  vault, its open menu is closed on lock, and main keeps and logs nothing of it.
- Dynamic Island (`src/main/island`, `native/locret-island`): opt-in (`dynamicIsland` in settings.json, absent = off),
  because macOS keeps Live Activity state in its own databases and PowerLog and offers it to paired devices. Only
  fixed words reach the agent, after a random per-start nonce: `vault unlocked`, `vault until <seconds>`, `reply
  thinking`/`writing`/`ready`, their `end`s, `quit`. Never a chat id, title, text, model name or count; an incognito
  or sealed reply shows nothing. The agent is started by `open -n -g` with stdin and stdout on two 0600 FIFOs with
  random names in `<data>/run`, removed once it has them open; nothing else in argv, no environment. It puts itself
  in a sandbox (no file writes, no network). Click URLs (`locret-island://open|lock?n=<nonce>`) without
  this run's nonce are dropped; main acts on `open` (`bringForward`, no navigation) and `lock` only while unlocked
  with the setting on, and kills an agent that says anything outside the protocol. It runs only while unlocked with
  the setting on: its lock hook is the first, sends the ends, then stops it, and nothing more goes until the next
  unlock. The agent ends every activity on quit, end of input and SIGTERM, and any an earlier run left at start; one
  it stops refreshing goes stale within three minutes and shows the key alone. Nothing about the island is logged.
- Entitlements (`scripts/entitlements.mjs`): only Locret and its Electron helpers hold JIT and the microphone.
  llama-server and locret-voice hold `disable-library-validation` alone (their dylibs, while signing is ad hoc), the
  key, image, audio, listening and island helpers nothing. All keep the hardened runtime, and no binary may carry a build path.
- A packaged app exits at once if any argument starts with `-` (`launch.ts`), whatever it is: Chromium's switches can
  open a debugging port or run another program in place of its own. Only what macOS itself passes is let through
  (`-psn_…`, `-NS…`, `-Apple…`). Never add a command-line option.
- Typesetting a reply is bounded, because some Markdown and code takes time in the square of its length and the last
  chat opens again on unlock (`src/renderer/src/typeset`). A block whose estimated cost (`cost.ts`) is over the limit,
  or that comes after the text has used up its time, is shown as it was written; the estimate may only ever be too
  high. Code over 2,000 characters is highlighted in a worker that is ended after a second. `plainText` takes long
  lines in pieces for the same reason.
- Renderer stays `contextIsolation`, `sandbox`, no `nodeIntegration`, strict CSP in `src/renderer/index.html`,
  navigation and `window.open` denied.
