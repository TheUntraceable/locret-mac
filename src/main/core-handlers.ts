import type { VaultStatus } from '../shared/types';
import type { IpcRouter } from './ipc';
import type { SettingsStore } from './settings';
import type { Vault } from './vault/vault';

export function registerCoreHandlers(router: IpcRouter, vault: Vault, settings: SettingsStore): void {
  let launched = true;
  const status = (): VaultStatus => ({
    state: vault.state,
    autoPrompt: false,
    insecureDevKey: vault.provider.kind === 'software',
  });

  router.handle('vault:status', () => {
    const current = { ...status(), autoPrompt: launched && vault.state === 'locked' };
    launched = false;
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

  router.handle('settings:get', () => settings.get());
  router.handle('settings:update', (patch) => settings.update(patch));
}
