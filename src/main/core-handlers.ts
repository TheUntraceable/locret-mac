import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { SealedInfo, VaultReplaced, VaultStatus } from '../shared/types';
import { AppError } from './errors';
import type { IpcRouter } from './ipc';
import { writePrivateFile } from './private-files';
import type { SettingsStore } from './settings';
import type { Recovery } from './vault/recovery';
import { exportFileName, exportVault, MIN_PASSPHRASE_CHARS, passphraseOf, readVaultExport } from './vault/transfer';
import type { Vault } from './vault/vault';
import { databaseInfo, verifyDatabase } from './vault/verify';
import { decodeKeyFile, describeKeyFile } from './vault/wrap';

/** Main picks the files; the renderer never sees or supplies a path. Null means the user cancelled. */
export interface TransferDialogs {
  exportPath(defaultName: string): Promise<string | null>;
  importPath(): Promise<string | null>;
  sharePath(defaultName: string): Promise<string | null>;
}

/** What the vault handlers need of sealed chats (chat/sealed.ts). */
export interface SealedVault {
  info(): SealedInfo;
  /** Null when nothing was ever sealed; else asks for Touch ID. The caller zeroes it. */
  exportSecret(): Promise<Buffer | null>;
}

export function registerCoreHandlers(
  router: IpcRouter,
  vault: Vault,
  settings: SettingsStore,
  dialogs: TransferDialogs,
  sealed: SealedVault,
  recovery: Recovery,
): void {
  let launched = true;
  // Importing over an open vault, rotating its key, or retiring recovery shares (which rotates it) locks it
  // first, which reloads the page; the reloaded page learns from its first status read that it worked.
  let replaced: VaultReplaced | null = null;
  const status = (): VaultStatus => ({
    state: vault.state,
    autoPrompt: false,
    insecureDevKey: vault.provider.kind === 'software',
    keyMissing: vault.keyMissing,
    recovery: vault.state === 'no-vault' && !vault.keyMissing ? null : thresholdOf(recovery.threshold()),
  });

  router.handle('vault:status', () => {
    const current = {
      ...status(),
      autoPrompt: launched && vault.state === 'locked',
      replaced,
    };
    launched = false;
    replaced = null;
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
    const meta = (key: string) =>
      (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
    const rotatedAt = meta('key_rotated_at');
    return {
      createdAt: Number(meta('created_at')),
      schemaVersion: db.pragma('user_version', { simple: true }) as number,
      keyRotatedAt: rotatedAt === undefined ? null : Number(rotatedAt),
      key: describeKeyFile(decodeKeyFile(readFileSync(vault.files.keyFile, 'utf8'))),
      database: databaseInfo(db),
      sealed: sealed.info(),
      recovery: recovery.info(),
    };
  });
  router.handle('vault:verify', () =>
    vault.withMasterKey((masterKey) => verifyDatabase(vault.database, vault.files.database, masterKey)),
  );

  // One at a time: two exports would share the scratch snapshot, and an import or anything that rotates the
  // key locks under an export.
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
      // Touch ID either way, once: the seal secret's own check, or the vault key's when nothing was sealed.
      const sealSecret = await sealed.exportSecret();
      try {
        if (!sealSecret) {
          await vault.confirmOwner('export', 'Nothing was saved: Touch ID is needed to export the vault.');
        }
        await exportVault(vault, path, passphrase, sealSecret);
      } finally {
        sealSecret?.fill(0);
      }
      return { status: 'saved', fileName: basename(path) };
    }),
  );
  router.handle('vault:import', (request) =>
    transfer(async () => {
      const passphrase = passphraseOf(request, 1);
      const path = await dialogs.importPath();
      if (!path) return { status: 'cancelled' };
      const wasOpen = vault.state === 'unlocked';
      await vault.import((staged, signal) => readVaultExport(path, passphrase, staged, signal, vault.provider));
      if (wasOpen) replaced = 'imported';
      return { status: 'imported' };
    }),
  );
  router.handle('vault:rotate', () =>
    transfer(async () => {
      await vault.rotate();
      replaced = 'rotated';
      return undefined;
    }),
  );

  router.handle('recovery:create', (request) => recovery.create(request));
  router.handle('recovery:save-share', async (request) => {
    const file = recovery.shareFile(request);
    const path = await dialogs.sharePath(file.name);
    if (!path) return { status: 'cancelled' };
    writePrivateFile(path, file.text);
    return { status: 'saved', fileName: basename(path) };
  });
  router.handle('recovery:confirm', (request) =>
    transfer(async () => {
      const { info, rotated } = await recovery.confirm(request);
      if (rotated) replaced = 'shares-replaced';
      return info;
    }),
  );
  router.handle('recovery:check', (request) => recovery.check(request));
  router.handle('recovery:remove', () =>
    transfer(async () => {
      if (await recovery.remove()) replaced = 'shares-removed';
      return undefined;
    }),
  );
  router.handle('recovery:recover', async (request) => {
    await recovery.recover(request);
    return status();
  });

  router.handle('settings:get', () => settings.get());
  router.handle('settings:update', (patch) => settings.update(patch));
}

function thresholdOf(threshold: number | null): { threshold: number } | null {
  return threshold === null ? null : { threshold };
}
