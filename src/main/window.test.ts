import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMainWindow, prepareRendererSession, refuseNameLookups } from './window';

const electron = vi.hoisted(() => ({
  appendSwitch: vi.fn(),
  contents: { on: vi.fn(), setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn() },
  session: {
    on: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    protocol: { handle: vi.fn() },
  },
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, commandLine: { appendSwitch: electron.appendSwitch } },
  BrowserWindow: class {
    webContents = electron.contents;
    once = vi.fn();
    loadURL = vi.fn(async () => {});
  },
  net: {},
  protocol: {},
  session: { fromPartition: () => electron.session },
  systemPreferences: {},
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('the renderer and the network', () => {
  it('looks no name up in production, and finds Vite in dev', () => {
    vi.stubEnv('DEV', true);
    refuseNameLookups();
    expect(electron.appendSwitch).not.toHaveBeenCalled();
    vi.stubEnv('DEV', false);
    refuseNameLookups();
    expect(electron.appendSwitch).toHaveBeenCalledExactlyOnceWith('host-resolver-rules', 'MAP * ~NOTFOUND');
  });

  it('sends no UDP over WebRTC', () => {
    createMainWindow(prepareRendererSession(() => true));
    expect(electron.contents.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith('disable_non_proxied_udp');
  });

  it('cancels every download', () => {
    prepareRendererSession(() => true);
    const cancel = electron.session.on.mock.calls.find(([event]) => event === 'will-download')?.[1];
    const event = { preventDefault: vi.fn() };
    cancel(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});
