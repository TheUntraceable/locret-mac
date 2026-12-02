import { basename } from 'node:path';
import type { VaultStatus } from '../shared/types';
import { AppError } from './errors';
import type { IpcRouter } from './ipc';
import type { SettingsStore } from './settings';
import { exportFileName, exportVault, MIN_PASSPHRASE_CHARS, passphraseOf, readVaultExport } from './vault/transfer';
import type { Vault } from './vault/vault';

/** Main picks the files; the renderer never sees or supplies a path. Null means the user cancelled. */
export interface TransferDialogs {
  exportPath(defaultName: string): Promise<string | null>;
  importPath(): Promise<string | null>;
}

export function registerCoreHandlers(
  router: IpcRouter,
  vault: Vault,
  settings: SettingsStore,
  dialogs: TransferDialogs,
): void {
  let launched = true;
  // Importing over an open vault locks it first, which reloads the page; the reloaded page learns from
  // its first status read that the import worked.
  let importedOverOpen = false;
  const status = (): VaultStatus => ({
    state: vault.state,
    autoPrompt: false,
    insecureDevKey: vault.provider.kind === 'software',
  });

  router.handle('vault:status', () => {
    const current = { ...status(), autoPrompt: launched && vault.state === 'locked', imported: importedOverOpen };
    launched = false;
    importedOverOpen = false;
    return current;
  });
  router.handle('vault:create', async () => {
    await vault.create();
    return status();
  });
  router.handle('vault:unlock', async () => {
    await vault.unlock();
    return status();
  });
  router.handle('vault:lock', () => {
    vault.lock();
    return undefined;
  });
  router.handle('vault:info', () => {
    const db = vault.database;
    const row = db.prepare("SELECT value FROM meta WHERE key = 'created_at'").get() as { value: string };
    return { createdAt: Number(row.value), schemaVersion: db.pragma('user_version', { simple: true }) as number };
  });

  // One at a time: two exports would share the scratch snapshot, and an import locks under an export.
  let transferring = false;
  async function transfer<T>(work: () => Promise<T>): Promise<T> {
    if (transferring) throw new AppError('busy', 'An export or import is already running');
    transferring = true;
    try {
      return await work();
    } finally {
      transferring = false;
    }
  }

  router.handle('vault:export', (request) =>
    transfer(async () => {
      const passphrase = passphraseOf(request, MIN_PASSPHRASE_CHARS);
      const path = await dialogs.exportPath(exportFileName(new Date()));
      if (!path) return { status: 'cancelled' };
      await exportVault(vault, path, passphrase);
      return { status: 'saved', fileName: basename(path) };
    }),
  );
  router.handle('vault:import', (request) =>
    transfer(async () => {
      const passphrase = passphraseOf(request, 1);
      const path = await dialogs.importPath();
      if (!path) return { status: 'cancelled' };
      const wasOpen = vault.state === 'unlocked';
      await vault.import((staged, signal) => readVaultExport(path, passphrase, staged, signal));
      importedOverOpen = wasOpen;
      return { status: 'imported' };
    }),
  );

  router.handle('settings:get', () => settings.get());
  router.handle('settings:update', (patch) => settings.update(patch));
}
