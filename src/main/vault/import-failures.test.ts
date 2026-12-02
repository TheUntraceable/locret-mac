import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDirs } from '../test/helpers';
import type { VaultDatabase } from './database';
import { softwareKeyProvider } from './software-key';
import { exportVault, readVaultExport } from './transfer';
import { Vault, type VaultFiles, vaultFiles } from './vault';

const injected = vi.hoisted(() => ({
  fail: null as null | ((operation: string, args: unknown[]) => boolean),
}));

// Only these calls are intercepted; everything else is the real module.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const wrap =
    <A extends unknown[], R>(operation: string, real: (...args: A) => R) =>
    (...args: A): R => {
      if (injected.fail?.(operation, args)) {
        injected.fail = null;
        throw Object.assign(new Error(`injected ${operation} failure`), { code: 'EIO' });
      }
      return real(...args);
    };
  return { ...fs, renameSync: wrap('renameSync', fs.renameSync), fsyncSync: wrap('fsyncSync', fs.fsyncSync) };
});
vi.mock('./database', async (importOriginal) => {
  const database = await importOriginal<typeof import('./database')>();
  return {
    ...database,
    openVaultDatabase: (...args: Parameters<typeof database.openVaultDatabase>) => {
      if (injected.fail?.('openVaultDatabase', args)) {
        injected.fail = null;
        throw new Error('injected open failure');
      }
      return database.openVaultDatabase(...args);
    },
  };
});

const PASSPHRASE = 'correct horse battery';
const OLD = 'old vault';
const NEW = 'new vault';
const tempDir = tempDirs();

function note(db: VaultDatabase, text: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES ('note', ?)").run(text);
}

function noteOf(vault: Vault): unknown {
  return vault.database.prepare("SELECT value FROM meta WHERE key = 'note'").get();
}

async function exportOf(text: string): Promise<string> {
  const source = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
  await source.create();
  note(source.database, text);
  const file = join(tempDir(), 'x.locretvault');
  await exportVault(source, file, PASSPHRASE);
  source.lock();
  return file;
}

// Each failure is armed when the import reaches that step, so earlier calls (the vault's own create,
// the stage's validation open) are untouched.
const failures: Record<string, (files: VaultFiles) => (operation: string, args: unknown[]) => boolean> = {
  'step 5, the commit rename': (files) => (op, args) => op === 'renameSync' && args[1] === files.keyFile,
  'step 6, the directory sync after the commit': (files) => (op) => op === 'fsyncSync' && !existsSync(files.newKeyFile),
  'step 7, the database rename': (files) => (op, args) => op === 'renameSync' && args[1] === files.database,
  'the final open': (files) => (op, args) => op === 'openVaultDatabase' && args[0] === files.database,
};

describe('an import that fails after the vault was closed', { timeout: 30_000 }, () => {
  const cases = Object.keys(failures).flatMap((failure) =>
    (['no-vault', 'unlocked'] as const).map((start) => [failure, start] as const),
  );

  it.each(cases)(
    'at %s, from %s, leaves a state that matches the disk and a vault that opens',
    async (failure, start) => {
      const file = await exportOf(NEW);
      const files = vaultFiles(tempDir());
      const vault = new Vault(files, softwareKeyProvider);
      if (start === 'unlocked') {
        await vault.create();
        note(vault.database, OLD);
      }
      const states: string[] = [];
      vault.onStateChange((state) => states.push(state));

      const arm = failures[failure]?.(files);
      await expect(
        vault.import(async (staged, signal) => {
          const masterKey = await readVaultExport(file, PASSPHRASE, staged, signal);
          injected.fail = arm ?? null;
          return masterKey;
        }),
      ).rejects.toThrow(/injected/);
      expect(injected.fail).toBeNull();

      const committed = failure !== 'step 5, the commit rename';
      const onDisk = existsSync(files.keyFile) ? 'locked' : 'no-vault';
      expect(vault.state).toBe(onDisk);
      expect(states.at(-1) ?? start).toBe(onDisk);
      expect(readdirSync(files.dir).sort()).toEqual(onDisk === 'locked' ? ['vault.db', 'vault.key'] : []);
      if (!committed && start === 'no-vault') {
        expect(vault.state).toBe('no-vault');
        return;
      }
      expect(vault.state).toBe('locked');
      await expect(vault.create()).rejects.toMatchObject({ code: 'busy' });
      await vault.unlock();
      expect(noteOf(vault)).toEqual({ value: committed ? NEW : OLD });
      vault.lock();
    },
  );
});
