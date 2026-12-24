import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  net,
  protocol,
  type Session,
  session,
  systemPreferences,
  type WebFrameMain,
} from 'electron';
import { SYSTEM_FONTS } from '../shared/system-fonts';
import { allowsMicrophone } from './microphone';

const APP_HOST = 'locret';
// No "persist:" prefix: the renderer's storage, cache and cookies live in memory and never reach disk.
const PARTITION = 'locret';
const RENDERER_ROOT = join(__dirname, '../renderer');

// Node's URL reports "null" as the origin of a custom scheme, so app URLs are matched on scheme and host.
function isAppUrl(url: URL): boolean {
  return url.protocol === 'app:' && url.host === APP_HOST;
}

function devServerUrl(): URL | null {
  return import.meta.env.DEV && process.env.ELECTRON_RENDERER_URL ? new URL(process.env.ELECTRON_RENDERER_URL) : null;
}

/** Must run before the app is ready. */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);
}

/**
 * WebRTC and `dns-prefetch` reach the network without going through `onBeforeRequest` or the CSP, and looking a
 * name up is enough to carry text out. The renderer needs no names; main's own requests use Node, which
 * Chromium's rules do not touch. Dev has to find Vite. Must run before the app is ready.
 */
export function refuseNameLookups(): void {
  if (!import.meta.env.DEV) app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
}

/** `unlocked` says whether the vault is open now: nothing is recorded behind the lock screen. */
export function prepareRendererSession(unlocked: () => boolean): Session {
  const ses = session.fromPartition(PARTITION);
  const dev = devServerUrl();
  const isAppPage = (url: URL) => isAppUrl(url) || (dev !== null && url.origin === dev.origin);
  // Everything is refused except the microphone for the app's own page; see allowsMicrophone.
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const media = details as { mediaTypes?: string[]; requestingUrl?: string; isMainFrame: boolean };
    const allowed = allowsMicrophone(
      { permission, mediaTypes: media.mediaTypes ?? [], url: media.requestingUrl, isMainFrame: media.isMainFrame },
      isAppPage,
      unlocked(),
    );
    if (!allowed) {
      callback(false);
      return;
    }
    // macOS asks the owner the first time; afterwards this only reports what they chose in System Settings.
    systemPreferences.askForMediaAccess('microphone').then(
      (granted) => callback(granted && unlocked()),
      () => callback(false),
    );
  });
  ses.setPermissionCheckHandler((_contents, permission, _origin, details) =>
    allowsMicrophone(
      {
        permission,
        mediaTypes: details.mediaType ? [details.mediaType] : [],
        url: details.requestingUrl,
        isMainFrame: details.isMainFrame,
      },
      isAppPage,
      unlocked(),
    ),
  );

  // The renderer may load only the app's own files (or the Vite server in dev); every other
  // request, including any remote font or image, is cancelled here.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    const allowed =
      isAppUrl(url) ||
      (dev !== null && url.host === dev.host && ['http:', 'ws:'].includes(url.protocol)) ||
      url.protocol === 'devtools:';
    callback({ cancel: !allowed });
  });

  // Nothing in the app is saved by a download; main writes files, through its own dialogs.
  ses.on('will-download', (event) => event.preventDefault());

  ses.protocol.handle('app', (request) => {
    const url = new URL(request.url);
    const systemFont = isAppUrl(url) ? SYSTEM_FONTS.get(url.pathname) : undefined;
    if (systemFont) return net.fetch(pathToFileURL(systemFont).toString());
    const path = join(RENDERER_ROOT, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    const inside = relative(RENDERER_ROOT, path);
    if (!isAppUrl(url) || inside.startsWith('..') || isAbsolute(inside)) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(path).toString());
  });
  return ses;
}

export function createMainWindow(ses: Session): BrowserWindow {
  const window = new BrowserWindow({
    title: 'Locret',
    width: 1120,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    show: false,
    backgroundColor: '#000000',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      session: ses,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
      spellcheck: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
    },
  });
  window.once('ready-to-show', () => window.show());

  const contents = window.webContents;
  // WebRTC's other half: the resolver rules stop names and TCP, but not UDP to a bare address, which this does.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const dev = devServerUrl();
  void window.loadURL(dev ? dev.toString() : `app://${APP_HOST}/index.html`);
  return window;
}

/** For a click on the Dynamic Island, which comes while another app is in front. Shows the window as it was. */
export function bringForward(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  if (app.isHidden()) app.show();
  window.show();
  app.focus({ steal: true });
  window.focus();
}

export function isMainFrameOf(window: BrowserWindow | null, frame: WebFrameMain | null): boolean {
  if (!window || window.isDestroyed() || !frame) return false;
  const main = window.webContents.mainFrame;
  const url = new URL(frame.url);
  const dev = devServerUrl();
  return (
    frame.processId === main.processId &&
    frame.routingId === main.routingId &&
    (dev ? url.origin === dev.origin : isAppUrl(url))
  );
}

/**
 * The macOS appearance shows the system's sidebar material through the parts of the page left
 * transparent. Only while the vault is open: whatever the setting, the window is opaque black before
 * a lock replaces the renderer, so neither the gap until the lock screen paints nor the lock screen
 * itself shows any of it.
 */
export function setTranslucent(window: BrowserWindow, translucent: boolean): void {
  window.setVibrancy(translucent ? 'sidebar' : null);
  window.setBackgroundColor(translucent ? '#00000000' : '#000000');
}

/**
 * The system's accent and window colours as CSS variables, which styles.css uses only in the macOS
 * appearance. Chromium's `AccentColor` is its own fixed blue, not the owner's choice, and it has no
 * name for the window colour, so main puts them in every page it loads, and again whenever the accent
 * changes in System Settings.
 */
export function shareAccentColour(window: BrowserWindow): void {
  const contents = window.webContents;
  let sheet: string | null = null;
  const apply = async () => {
    const previous = sheet;
    sheet = await contents.insertCSS(
      systemColoursCss(
        systemPreferences.getAccentColor(),
        systemPreferences.getColor('selected-text-background'),
        systemPreferences.getColor('window-background'),
      ),
    );
    if (previous) await contents.removeInsertedCSS(previous);
  };
  // One at a time: a colour change arrives as both notifications at once, and two overlapping runs would
  // each leave a sheet behind. A page that is being replaced gets the colours when the next one is ready.
  let last = Promise.resolve();
  const update = () => {
    last = last.then(apply).catch(() => {});
  };
  contents.on('dom-ready', () => {
    sheet = null;
    update();
  });
  const subscriptions = ['AppleColorPreferencesChangedNotification', 'AppleAquaColorVariantChanged'].map((name) =>
    systemPreferences.subscribeNotification(name, update),
  );
  window.once('closed', () => {
    for (const id of subscriptions) systemPreferences.unsubscribeNotification(id);
  });
}

function systemColoursCss(accent: string, selection: string, window: string): string {
  const [r, g, b] = rgb(accent);
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  // White while it keeps 3:1 against the accent, as on the system's own buttons; dark text on the
  // lightest accents (yellow, orange, green), where white would not read.
  const fg = 1.05 / (luminance + 0.05) >= 3 ? '#ffffff' : '#18181b';
  return `:root { --system-accent: rgb(${r} ${g} ${b}); --system-accent-fg: ${fg}; --system-selection: rgb(${rgb(selection).join(' ')}); --system-window: rgb(${rgb(window).join(' ')}); }`;
}

/** Electron gives system colours as RRGGBBAA, with or without a leading #; all of these are opaque. */
function rgb(hex: string): [number, number, number] {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(hex);
  if (!match) throw new Error(`Unexpected system colour ${hex}`);
  return [
    Number.parseInt(match[1] ?? '', 16),
    Number.parseInt(match[2] ?? '', 16),
    Number.parseInt(match[3] ?? '', 16),
  ];
}

/**
 * Locking must leave nothing decrypted in the renderer, whatever its components do. Killing the
 * renderer process discards its whole heap; the reload then starts a fresh process on the lock screen.
 */
export function resetRenderer(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  const contents = window.webContents;
  contents.forcefullyCrashRenderer();
  void contents.session.clearStorageData().finally(() => {
    if (!window.isDestroyed()) contents.reload();
  });
}
