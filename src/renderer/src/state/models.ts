import { useMemo } from 'react';
import type {
  Download,
  DownloadProgress,
  HfAccountStatus,
  HfPage,
  HfSignInState,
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
  hfAccount: HfAccountStatus | null;
  /** The sign-in under way, or how the last one ended; null once seen through. */
  hfSignIn: HfSignInState | null;
}

export const models = createStore<ModelsState>({
  installed: { status: 'loading' },
  runtime: null,
  downloads: { status: 'loading' },
  system: null,
  search: { status: 'loading' },
  hfAccount: null,
  hfSignIn: null,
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
  const name =
    download.kind === 'voice' ? 'The voice model' : (download.filePath.split('/').at(-1) ?? download.filePath);
  if (download.status === 'completed') toast('Download finished.', { description: `${name} is ready to use.` });
  if (download.status === 'failed')
    toast(`Couldn’t download ${download.kind === 'voice' ? 'the voice model' : name}.`, {
      description: download.error ?? undefined,
      tone: 'danger',
    });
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

export async function loadHfAccount() {
  try {
    const hfAccount = await call('hf:status');
    models.set((state) => ({ ...state, hfAccount }));
  } catch {
    // The account section stays hidden; gated repos still say why they can't be listed.
  }
}

export function applySignIn(hfSignIn: HfSignInState) {
  models.set((state) => ({
    ...state,
    hfSignIn,
    hfAccount: hfSignIn.status === 'signed-in' ? { signedIn: true, username: hfSignIn.username } : state.hfAccount,
  }));
}

export async function startSignIn() {
  try {
    applySignIn(await call('hf:sign-in'));
  } catch (error) {
    applySignIn({ status: 'error', message: errorMessage(error) });
  }
}

export async function cancelSignIn() {
  models.set((state) => ({ ...state, hfSignIn: null }));
  try {
    await call('hf:cancel-sign-in');
  } catch {
    // Main drops a sign-in that is never finished once its code expires.
  }
}

export async function signOut() {
  try {
    const hfAccount = await call('hf:sign-out');
    models.set((state) => ({ ...state, hfAccount, hfSignIn: null }));
    return true;
  } catch (error) {
    toast('Couldn’t sign out.', { description: errorMessage(error), tone: 'danger' });
    return false;
  }
}

export async function openHfPage(page: HfPage) {
  try {
    await call('hf:open', page);
  } catch (error) {
    toast('Couldn’t open Hugging Face.', { description: errorMessage(error), tone: 'danger' });
  }
}
