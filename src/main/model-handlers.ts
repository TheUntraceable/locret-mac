import { statfsSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import type { HfPage, SearchIndexStatus } from '../shared/types';
import { AppError } from './errors';
import type { IpcRouter } from './ipc';
import type { DownloadManager } from './models/downloads';
import { HF_ORIGIN, resolveListing } from './models/hf';
import type { HfAccount } from './models/hf-auth';
import type { NetworkPolicy } from './models/net';
import type { ModelRegistry } from './models/registry';
import type { LlamaRuntime } from './runtime/llama-runtime';

export interface ModelServices {
  registry: ModelRegistry;
  downloads: DownloadManager;
  runtime: LlamaRuntime;
  policy: NetworkPolicy;
  account: HfAccount;
  dataDir: string;
}

export function freeDiskBytes(path: string): number {
  const stats = statfsSync(path);
  return stats.bavail * stats.bsize;
}

/** For search:status: whether the embedding model can be used, is on its way, or is absent. */
export function embeddingModelStatus(services: ModelServices): SearchIndexStatus['embeddingModel'] {
  const runtime = services.runtime.embeddingStatus();
  if (runtime === 'ready' || runtime === 'stopped') return 'ready';
  if (runtime === 'loading' || runtime === 'error') return runtime;
  const downloading = services.downloads
    .list()
    .some((download) => download.kind === 'embedding' && download.status !== 'failed');
  return downloading ? 'downloading' : 'missing';
}

export function registerModelHandlers(router: IpcRouter, services: ModelServices): void {
  const { registry, downloads, runtime, policy, account, dataDir } = services;

  router.handle('system:info', () => ({
    chip: cpus()[0]?.model ?? 'Unknown',
    totalMemoryBytes: totalmem(),
    freeDiskBytes: freeDiskBytes(dataDir),
  }));

  router.handle('models:resolve', (request) =>
    resolveListing(text(request, 'input', 2048), policy, totalmem(), HF_ORIGIN, account),
  );
  router.handle('models:list', () => registry.list());
  router.handle('models:delete', async (request) => {
    const modelId = text(request, 'modelId', 100);
    if (!registry.get(modelId)) throw new AppError('not-found', 'That model is not installed');
    if (runtime.state().modelId === modelId) await runtime.unload();
    runtime.releaseModel(modelId);
    registry.remove(modelId);
    return undefined;
  });
  router.handle('models:load', (request) => {
    const modelId = text(request, 'modelId', 100);
    const contextLength = (request as { contextLength?: unknown }).contextLength;
    if (contextLength !== undefined && typeof contextLength !== 'number') {
      throw new AppError('invalid-request', 'contextLength must be a number');
    }
    return runtime.load(modelId, contextLength);
  });
  router.handle('models:unload', () => runtime.unload());
  router.handle('models:runtime', () => runtime.state());

  router.handle('hf:status', () => account.status());
  router.handle('hf:sign-in', () => account.startSignIn());
  router.handle('hf:cancel-sign-in', () => {
    account.cancelSignIn();
    return undefined;
  });
  router.handle('hf:sign-out', () => account.signOut());
  router.handle('hf:open', async (request) => {
    await account.open(hfPage(request));
    return undefined;
  });

  router.handle('downloads:list', () => downloads.list());
  router.handle('downloads:start', (request) => {
    const kind = (request as { kind?: unknown })?.kind;
    if (kind !== 'chat' && kind !== 'embedding' && kind !== 'voice')
      throw new AppError('invalid-request', 'kind must be chat, embedding or voice');
    if (kind === 'voice') return downloads.startVoice();
    const projector = (request as { projectorPath?: unknown }).projectorPath;
    return downloads.start({
      kind,
      repoId: text(request, 'repoId', 200),
      revision: text(request, 'revision', 200),
      filePath: text(request, 'filePath', 1000),
      projectorPath: projector === null || projector === undefined ? null : text(request, 'projectorPath', 1000),
    });
  });
  router.handle('downloads:pause', (request) => downloads.pause(text(request, 'downloadId', 100)));
  router.handle('downloads:resume', (request) => downloads.resume(text(request, 'downloadId', 100)));
  router.handle('downloads:cancel', async (request) => {
    await downloads.cancel(text(request, 'downloadId', 100));
    return undefined;
  });
}

function hfPage(request: unknown): HfPage {
  const page = (request as { page?: unknown } | undefined)?.page;
  if (page === 'sign-in' || page === 'connected-applications') return { page };
  if (page === 'repo') return { page, repoId: text(request, 'repoId', 200) };
  throw new AppError('invalid-request', 'page must be sign-in, connected-applications or repo');
}

function text(request: unknown, key: string, max: number): string {
  const value = (request as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new AppError('invalid-request', `${key} must be a non-empty string`);
  }
  return value;
}
