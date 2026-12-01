import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, net, protocol, type Session, session, type WebFrameMain } from 'electron';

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

export function prepareRendererSession(): Session {
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);

  const dev = devServerUrl();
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

  ses.protocol.handle('app', (request) => {
    const url = new URL(request.url);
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
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const dev = devServerUrl();
  void window.loadURL(dev ? dev.toString() : `app://${APP_HOST}/index.html`);
  return window;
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
