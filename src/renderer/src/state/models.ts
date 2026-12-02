import { useMemo } from 'react';
import type {
  Download,
  DownloadProgress,
  Id,
  InstalledModel,
  ModelRuntimeState,
  SearchIndexStatus,
  SystemInfo,
} from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore, useStore } from '../lib/store';

export type Loadable<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; error: string };

interface ModelsState {
  installed: Loadable<InstalledModel[]>;
  runtime: ModelRuntimeState | null;
  downloads: Loadable<Download[]>;
  system: SystemInfo | null;
  search: Loadable<SearchIndexStatus>;
}

export const models = createStore<ModelsState>({
  installed: { status: 'loading' },
  runtime: null,
  downloads: { status: 'loading' },
  system: null,
  search: { status: 'loading' },
});

async function load<K extends 'installed' | 'downloads' | 'search'>(
  key: K,
  fetch: () => Promise<Extract<ModelsState[K], { status: 'ready' }>['value']>,
) {
  try {
    const value = await fetch();
    models.set((state) => ({ ...state, [key]: { status: 'ready', value } }));
  } catch (error) {
    models.set((state) => ({ ...state, [key]: { status: 'error', error: errorMessage(error) } }));
  }
}

export const loadInstalled = () => load('installed', () => call('models:list'));
export const loadDownloads = () => load('downloads', () => call('downloads:list'));
export const loadSearchStatus = () => load('search', () => call('search:status'));

export async function loadRuntime() {
  try {
    const runtime = await call('models:runtime');
    models.set((state) => ({ ...state, runtime }));
  } catch {
    // Without a runtime state the model list just shows nothing as loaded.
  }
}

export async function loadSystem() {
  try {
    const system = await call('system:info');
    models.set((state) => ({ ...state, system }));
  } catch {
    // The memory and disk line is left out.
  }
}

export const setInstalled = (value: InstalledModel[]) =>
  models.set((state) => ({ ...state, installed: { status: 'ready', value } }));
export const setRuntime = (runtime: ModelRuntimeState) => models.set((state) => ({ ...state, runtime }));
export const setSearchStatus = (value: SearchIndexStatus) =>
  models.set((state) => ({ ...state, search: { status: 'ready', value } }));

export function upsertDownload(download: Download) {
  models.set((state) => {
    const list = state.downloads.status === 'ready' ? state.downloads.value : [];
    const exists = list.some((item) => item.id === download.id);
    const value = exists ? list.map((item) => (item.id === download.id ? download : item)) : [...list, download];
    return { ...state, downloads: { status: 'ready', value } };
  });
}

/** A download's outcome is told once, wherever the person is; the Models screen only shows what is in progress. */
export function applyDownloadChanged(download: Download) {
  const state = models.get().downloads;
  const before = state.status === 'ready' ? state.value.find((item) => item.id === download.id) : undefined;
  upsertDownload(download);
  if (!before || before.status === download.status) return;
  const name = download.filePath.split('/').at(-1) ?? download.filePath;
  if (download.status === 'completed') toast('Download finished.', { description: `${name} is ready to use.` });
  if (download.status === 'failed')
    toast(`Couldn’t download ${name}.`, { description: download.error ?? undefined, tone: 'danger' });
}

export function applyDownloadProgress(progress: DownloadProgress) {
  models.set((state) => {
    if (state.downloads.status !== 'ready') return state;
    const value = state.downloads.value.map((item) => (item.id === progress.id ? { ...item, ...progress } : item));
    return { ...state, downloads: { status: 'ready', value } };
  });
}

function removeDownload(downloadId: Id) {
  models.set((state) => {
    if (state.downloads.status !== 'ready') return state;
    return {
      ...state,
      downloads: { status: 'ready', value: state.downloads.value.filter((d) => d.id !== downloadId) },
    };
  });
}

export async function downloadAction(action: 'pause' | 'resume' | 'cancel', downloadId: Id) {
  try {
    if (action === 'cancel') {
      await call('downloads:cancel', { downloadId });
      removeDownload(downloadId);
    } else {
      upsertDownload(await call(action === 'pause' ? 'downloads:pause' : 'downloads:resume', { downloadId }));
    }
  } catch (error) {
    const verb = { pause: 'pause', resume: 'resume', cancel: 'cancel' }[action];
    toast(`Couldn’t ${verb} the download.`, { description: errorMessage(error), tone: 'danger' });
  }
}

export async function loadModel(modelId: Id, contextLength?: number) {
  try {
    setRuntime(await call('models:load', { modelId, contextLength }));
  } catch (error) {
    toast('Couldn’t load the model.', { description: errorMessage(error), tone: 'danger' });
  }
}

export async function unloadModel() {
  try {
    setRuntime(await call('models:unload'));
  } catch (error) {
    toast('Couldn’t unload the model.', { description: errorMessage(error), tone: 'danger' });
  }
}

export async function deleteModel(model: InstalledModel) {
  try {
    await call('models:delete', { modelId: model.id });
    models.set((state) =>
      state.installed.status === 'ready'
        ? { ...state, installed: { status: 'ready', value: state.installed.value.filter((m) => m.id !== model.id) } }
        : state,
    );
    toast(`${model.displayName} deleted.`);
  } catch (error) {
    toast('Couldn’t delete the model.', { description: errorMessage(error), tone: 'danger' });
    throw error;
  }
}

export function useChatModels(): InstalledModel[] {
  const installed = useStore(models, (state) => state.installed);
  return useMemo(
    () => (installed.status === 'ready' ? installed.value.filter((model) => model.kind === 'chat') : []),
    [installed],
  );
}
