import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron';
import { EVENT_CHANNELS, type LocretApi, REQUEST_CHANNELS } from '../shared/contract';

const requests = new Set<string>(REQUEST_CHANNELS);
const events = new Set<string>(EVENT_CHANNELS);

const api: LocretApi = {
  invoke(channel, ...args) {
    if (!requests.has(channel)) {
      return Promise.resolve({ ok: false, error: { code: 'invalid-request', message: `Unknown channel ${channel}` } });
    }
    return ipcRenderer.invoke(channel, args[0]);
  },
  on(event, listener) {
    if (!events.has(event)) throw new Error(`Unknown event ${event}`);
    const forward = (_event: IpcRendererEvent, payload: unknown) => listener(payload as never);
    ipcRenderer.on(event, forward);
    return () => {
      ipcRenderer.removeListener(event, forward);
    };
  },
};

contextBridge.exposeInMainWorld('locret', api);
