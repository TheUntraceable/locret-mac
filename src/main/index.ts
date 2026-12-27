import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  type BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  type OpenDialogOptions,
  powerMonitor,
  shell,
} from 'electron';
import { Calls } from './call/calls';
import { registerCallHandlers } from './call/handlers';
import { ListenHelper } from './call/listen-helper';
import { Generations } from './chat/generation';
import { IncognitoChats } from './chat/incognito';
import { PdfReader } from './chat/pdf';
import { launchPdfProcess } from './chat/pdf-process';
import { SealedChats } from './chat/sealed';
import { ChatStore } from './chat/store';
import { registerChatHandlers } from './chat-handlers';
import { registerCoreHandlers } from './core-handlers';
import { IpcRouter } from './ipc';
import { launchIslandAgent } from './island/agent';
import { Island } from './island/coordinator';
import { refusesArguments } from './launch';
import { installMenu, popupOn } from './menu';
import { embeddingModelStatus, freeDiskBytes, registerModelHandlers } from './model-handlers';
import { DownloadManager } from './models/downloads';
import { HfAccount } from './models/hf-auth';
import { HUGGING_FACE_ONLY } from './models/net';
import { hearsAudio, ModelRegistry } from './models/registry';
import { NativeMenus } from './native-menu';
import { bundledBinary, dataDirectory, INSECURE_DEV_KEY } from './paths';
import { ensurePrivateDir } from './private-files';
import { LlamaRuntime } from './runtime/llama-runtime';
import { cleanupStaleServers } from './runtime/server-process';
import { registerSearchHandlers } from './search/handlers';
import { MemoryStore } from './search/memories';
import { SearchIndex } from './search/search-index';
import { SettingsStore } from './settings';
import { registerSpeechHandlers } from './speech/handlers';
import { Speaker } from './speech/speaker';
import { VoiceHelper } from './speech/voice-helper';
import { VoiceStore } from './speech/voices';
import { AutoLock } from './vault/auto-lock';
import { type KeyAgreementProvider, SecureEnclaveKeyProvider } from './vault/key-provider';
import { Recovery } from './vault/recovery';
import { transferDialogs } from './vault/transfer-dialogs';
import { Vault, vaultFiles } from './vault/vault';
import { exaSearch } from './web/exa';
import {
  bringForward,
  createMainWindow,
  isMainFrameOf,
  prepareRendererSession,
  refuseNameLookups,
  registerAppScheme,
  resetRenderer,
  setTranslucent,
  shareAccentColour,
} from './window';

const dataDir = dataDirectory();
// Chromium's own files (and the single-instance lock) go under the data directory, never the real one in dev.
app.setPath('userData', dataDir);
app.setPath('sessionData', join(dataDir, 'Session'));
registerAppScheme();
refuseNameLookups();
app.enableSandbox();

async function keyProvider(): Promise<KeyAgreementProvider> {
  // Spelled out as import.meta.env.DEV so the bundler drops this branch and its import from production.
  if (import.meta.env.DEV && INSECURE_DEV_KEY) {
    const { softwareKeyProvider } = await import('./vault/software-key');
    console.warn(`Using the INSECURE software vault key in ${dataDir}`);
    return softwareKeyProvider;
  }
  return new SecureEnclaveKeyProvider(bundledBinary('locret-key', 'Locret'));
}

async function start(): Promise<void> {
  await app.whenReady();
  nativeTheme.themeSource = 'dark';
  ensurePrivateDir(dataDir);

  const vault = new Vault(vaultFiles(dataDir), await keyProvider());
  const settings = new SettingsStore(join(dataDir, 'settings.json'));
  const rendererSession = prepareRendererSession(() => vault.state === 'unlocked');
  let window: BrowserWindow | null = null;
  let quitting = false;

  const router = new IpcRouter(
    vault,
    (frame) => isMainFrameOf(window, frame),
    () => (window && !window.isDestroyed() ? [window.webContents] : []),
  );
  const runDir = join(dataDir, 'run');
  cleanupStaleServers(runDir);
  const registry = new ModelRegistry(join(dataDir, 'models.json'), join(dataDir, 'models'));
  const account = new HfAccount({
    vault,
    policy: HUGGING_FACE_ONLY,
    openExternal: (url) => shell.openExternal(url),
    emit: (state) => router.emit('hf:sign-in', state),
  });
  const downloads = new DownloadManager({
    stateFile: join(dataDir, 'downloads.json'),
    partialRoot: join(dataDir, 'downloads'),
    registry,
    policy: HUGGING_FACE_ONLY,
    credentials: account,
    freeDiskBytes: () => freeDiskBytes(dataDir),
    onChanged: (download) => router.emit('downloads:changed', download),
    onProgress: (progress) => router.emit('downloads:progress', progress),
  });
  const runtime = new LlamaRuntime({ binary: bundledBinary('locret-server', 'locret-server'), runDir, registry });
  registerModelHandlers(router, { registry, downloads, runtime, policy: HUGGING_FACE_ONLY, account, dataDir });
  registry.onChange((models) => router.emit('models:changed', models));
  runtime.onState((state) => router.emit('models:runtime', state));

  const autoLock = new AutoLock({
    minutes: () => settings.get().autoLockMinutes,
    systemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    isUnlocked: () => vault.state === 'unlocked',
    lock: () => vault.lock(),
  });

  const chats = new ChatStore(() => vault.database);
  const incognito = new IncognitoChats();
  const sealed = new SealedChats({
    vault,
    runtime,
    endReply: (chatId) => generations.endChat(chatId),
    endSpeech: () => {
      speaker.reset();
      calls.reset();
    },
    emit: (event, payload) => router.emit(event, payload),
    onSecret: (secret) => recovery.coverSeal(secret),
  });
  const recovery = new Recovery({ vault, sealSecret: () => sealed.recoverySecret() });
  const dialogs = transferDialogs(() => window);
  registerCoreHandlers(router, vault, settings, dialogs, sealed, recovery);
  const search = new SearchIndex({
    db: () => vault.database,
    embed: (texts, kind) => runtime.embed(texts, kind),
    session: () => vault.session,
    unlocked: () => vault.state === 'unlocked',
    embeddingModel: () => {
      const record = registry.records().find((candidate) => candidate.kind === 'embedding');
      return record ? `${record.repoId}@${record.revision}/${record.files[0]}` : null;
    },
    modelState: () =>
      embeddingModelStatus({ registry, downloads, runtime, policy: HUGGING_FACE_ONLY, account, dataDir }),
    emit: (status) => router.emit('search:status', status),
  });
  const memories = new MemoryStore(
    () => vault.database,
    () => chats.stamp(),
  );
  registry.onChange(() => search.wake());
  const generations = new Generations({
    store: chats,
    incognito,
    sealed,
    runtime,
    models: registry,
    settings,
    autoLock,
    session: () => vault.session,
    emit: (event, payload) => router.emit(event, payload),
    search,
    memories,
    searchWeb: exaSearch(),
    manner: (chatId) =>
      (settings.get().speakReplies || calls.active(chatId)) && speaker.canSpeak() ? voices.manner() : '',
    onChatEnd: (chatId) => {
      speaker.chatEnded(chatId);
      calls.chatEnded(chatId);
    },
    onPhase: (progress) => island.replyPhase(progress),
  });
  const voices = new VoiceStore(() => vault.database);
  const speaker = new Speaker({
    voices,
    models: registry,
    replies: generations,
    autoLock,
    speed: () => settings.get().speechSpeed ?? 1,
    open: (setup) => new VoiceHelper(bundledBinary('locret-voice', 'locret-voice'), setup),
  });
  registry.onChange(() => speaker.modelsChanged());
  registerSpeechHandlers(router, { voices, speaker, dialogs });
  const calls = new Calls({
    hears: (chatId) => {
      const model = generations.replyModel(chatId);
      return model !== null && hearsAudio(model);
    },
    canSpeak: () => speaker.canSpeak(),
    interrupts: () => settings.get().voiceInterrupts ?? true,
    autoLock,
    open: () => new ListenHelper(bundledBinary('locret-voice', 'locret-listen')),
  });
  registerCallHandlers(router, calls);
  registerSearchHandlers(router, { search, memories });
  const menus = new NativeMenus(popupOn(() => window));
  router.handle('menu:popup', (request) => menus.popup(request));
  const islandApp = bundledBinary('locret-island', 'Locret Island.app');
  const island = new Island({
    systemVersion: process.getSystemVersion(),
    installed: existsSync(join(islandApp, 'Contents', 'MacOS', 'Locret Island')),
    start: (listener) => launchIslandAgent(islandApp, runDir, listener),
    enabled: () => settings.get().dynamicIsland === true,
    unlocked: () => vault.state === 'unlocked',
    focused: () => window?.isFocused() === true,
    autoLock,
    bringForward: () => {
      if (window) bringForward(window);
    },
    lock: () => vault.lock(),
  });
  router.handle('island:status', () => island.status());
  const pdf = new PdfReader(launchPdfProcess);
  registerChatHandlers(router, {
    store: chats,
    incognito,
    sealed,
    generations,
    registry,
    search,
    chooseFiles: async () => {
      const options: OpenDialogOptions = { properties: ['openFile', 'multiSelections'] };
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return result.canceled ? [] : result.filePaths;
    },
    helpers: {
      image: bundledBinary('locret-image', 'locret-image'),
      audio: bundledBinary('locret-audio', 'locret-audio'),
      pdf,
    },
  });
  // Lock hooks run in order: the island goes dark first, before any hook that takes time; the reply in progress
  // is stored before the open sealed chat is written and closed, and both before the runtime kills the server
  // under them.
  vault.onLock(() => island.onLock());
  vault.onLock(() => speaker.reset());
  vault.onLock(() => calls.reset());
  vault.onLock(() => pdf.reset());
  vault.onLock(() => generations.onLock());
  vault.onLock(() => incognito.discard());
  vault.onLock(() => sealed.onLock());
  vault.onLock(() => search.onLock());
  vault.onLock(() => runtime.wipeConversationState());
  vault.onLock(() => recovery.onLock());
  vault.onLock(() => menus.onLock());
  vault.onLock(() => account.onLock());
  // Children outlive their parent on macOS; whatever way the main process ends, the servers end with it.
  process.once('exit', () => {
    speaker.reset();
    calls.reset();
    pdf.reset();
    runtime.shutdown();
  });

  // Untouched until the macOS appearance first asks for it, so the Locret appearance's window stays as it was.
  let translucent = false;
  const applyAppearance = () => {
    const next = vault.state === 'unlocked' && settings.get().appearance === 'macos';
    if (!window || next === translucent) return;
    translucent = next;
    setTranslucent(window, next);
  };

  router.attach(ipcMain);
  settings.onChange((next) => {
    applyAppearance();
    island.update();
    router.emit('settings:changed', next);
  });
  autoLock.start();

  vault.onStateChange((state) => {
    applyAppearance();
    if (state === 'unlocked') {
      recovery.heal();
      autoLock.restart();
      island.unlocked();
      chats.recoverInterrupted();
      chats.pruneDrafts();
      search.start();
    }
    if (state === 'locked' && window && !quitting) resetRenderer(window);
  });

  powerMonitor.on('lock-screen', () => vault.lock());
  powerMonitor.on('suspend', () => vault.lock());
  app.on('before-quit', () => {
    quitting = true;
    // Before the lock, so the lock hook does not start the chat model again on the way out.
    runtime.shutdown();
    void downloads.shutdown();
    vault.lock();
  });
  installMenu(
    () => vault.lock(),
    (command) => router.emit('app:command', command),
  );

  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  // With no window-all-closed listener, closing the window quits, and quitting locks.
  window = createMainWindow(rendererSession);
  shareAccentColour(window);
  applyAppearance();
  window.on('focus', () => island.focusChanged());
  window.on('blur', () => island.focusChanged());
  window.on('closed', () => {
    window = null;
  });
}

// The fuses already refuse Node's own switches; Chromium's are refused here.
if (app.isPackaged && refusesArguments(process.argv.slice(1))) {
  app.exit(1);
} else if (app.requestSingleInstanceLock()) {
  start().catch((error: unknown) => {
    console.error('Locret failed to start', error);
    app.exit(1);
  });
} else {
  app.quit();
}
