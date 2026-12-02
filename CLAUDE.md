# Locret

Private, local-only AI chat for macOS. Electron + Vite + React + TypeScript + Tailwind v4. Package manager: bun.

## Commands

- `bun run dev` — app with the Secure Enclave key, data in `~/Library/Application Support/Locret-dev`
- `bun run dev:insecure` — same, with a software key (no Touch ID), data in `Locret-dev-insecure`
- `bun run typecheck` / `lint` (Biome, warnings fail) / `test` (Vitest) / `build`
- `bun run package` — `dist/mac-arm64/Locret.app`, arm64, ad-hoc signed, fuses flipped
- `bun run check` — typecheck + lint + test + build; must pass before handing work back

## Layout

- `src/main` — main process. `vault/` (key wrap, encrypted DB, lock, auto-lock), `ipc.ts` (router + locked guard),
  `core-handlers.ts` (vault and settings handlers), `window.ts` (window, `app://` protocol, renderer session), `paths.ts`
- `src/main/models` — Hugging Face resolution (`hf.ts`), network allowlist (`net.ts`), downloads, installed-model
  registry (`models.json`), GGUF header reader; `model-handlers.ts` registers their IPC
- `src/main/runtime` — `ModelRuntime` (`types.ts`) and its llama-server implementation: one chat server, one embedding
  server started on first use. Generation code programs against `ModelRuntime`, never against llama-server directly
- `src/preload` — exposes `window.locret` (`invoke`, `on`) with a channel allowlist; nothing else
- `src/renderer` — React UI; talks to main only through `call()` in `src/ipc.ts`
- `src/shared` — `contract.ts` is the single source of truth for every IPC channel and event; `types.ts` its payloads
- `native/locret-key` — Swift Secure Enclave helper, built to `resources/bin/locret-key/Locret`
- `scripts/fetch-llama-server.mjs` — places a pinned llama.cpp release (tag + SHA-256) in `resources/bin/llama-server/`;
  part of `build:native`. Bump both constants together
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
  list and model files are plain.
- The locked guard in `src/shared/contract.ts` (`CHANNEL_STATES`) decides what runs while locked. Everything not listed
  there requires an unlocked vault, and events are dropped while locked. Adding a channel to that list is a security
  decision.
- Lock must reset the renderer (`resetRenderer`); do not keep vault content in main-process caches that outlive a lock.
- Dev and tests never use `~/Library/Application Support/Locret`. Tests use temp directories and the software key
  provider; never trigger the real Secure Enclave prompt from automated tests.
- The software key provider stays dev-only: gated on `import.meta.env.DEV`, checked by `scripts/verify-main-bundle.mjs`.
- Network: only huggingface.co, only from main, only for downloads the user asked for. No telemetry, update checks,
  remote fonts or assets. The renderer session cancels every request that is not `app://locret` (or Vite in dev); keep it
  that way. Every request and every redirect hop goes through `openUrl` with `HUGGING_FACE_ONLY` (HTTPS, default port,
  `huggingface.co`/`hf.co` and their subdomains); never `fetch` or `https` directly. Downloads are pinned to the commit
  hash and must match Hugging Face's published SHA-256 before they are installed.
- llama-server: listens only on a UNIX socket in `<data>/run` (0700), falling back to 127.0.0.1 only when the socket
  path is too long; per-process API key passed through fd 3, never argv, env or a file. Spawned with a scrubbed env
  (it honours `LLAMA_ARG_*`, which could enable log files or slot saving) and `--no-webui --offline --no-slots
  --cache-ram 0`; never add `--slot-save-path`, `--log-file`, `--log-prompts-dir`, `--webui`, `--tools`, `--connect`,
  `--media-path` or http(s) image URLs (images go as data: URLs). Its output is kept only until the model is ready and
  then dropped, so nothing captured can hold conversation text.
- Lock hook: `ModelRuntime.wipeConversationState` (registered with `vault.onLock`) aborts requests, kills the embedding
  server and kills any chat server that has seen conversation text, then reloads the model. Slot erase is not enough:
  llama-server keeps the last prompt and reply for debugging after an erase. Shutdown runs before the lock on quit.
- Renderer stays `contextIsolation`, `sandbox`, no `nodeIntegration`, strict CSP in `src/renderer/index.html`,
  navigation and `window.open` denied.
