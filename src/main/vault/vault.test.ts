import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AppError } from '../errors';
import { cancellingEnclave, tempDirs } from '../test/helpers';
import { softwareKeyProvider } from './software-key';
import { Vault, vaultFiles } from './vault';

const MARKER = 'LOCRET-VAULT-MARKER-51d0e2';
const tempDir = tempDirs();

async function createdVault() {
  const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
  await vault.create();
  return vault;
}

describe('vault lifecycle', () => {
  it('starts with no vault, creates one unlocked, with owner-only files', async () => {
    const files = vaultFiles(tempDir());
    const vault = new Vault(files, softwareKeyProvider);
    expect(vault.state).toBe('no-vault');
    await vault.create();
    expect(vault.state).toBe('unlocked');
    expect(statSync(files.dir).mode & 0o777).toBe(0o700);
    expect(statSync(files.keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(files.database).mode & 0o777).toBe(0o600);
    expect(statSync(`${files.database}-wal`).mode & 0o777).toBe(0o600);
    const createdAt = vault.database.prepare("SELECT value FROM meta WHERE key = 'created_at'").get();
    expect(createdAt).toEqual({ value: expect.stringMatching(/^\d+$/) });
  });

  it('opens as locked when a key file exists', async () => {
    const vault = await createdVault();
    vault.lock();
    expect(new Vault(vault.files, softwareKeyProvider).state).toBe('locked');
  });

  it('lock runs hooks first, then closes the database and zeroes the held key', async () => {
    const vault = await createdVault();
    const db = vault.database;
    const heldKey = vault.withMasterKey((key) => key);
    const snapshot = Buffer.from(heldKey);
    expect(snapshot.some((byte) => byte !== 0)).toBe(true);

    let hookSawOpenDatabase = false;
    vault.onLock(() => {
      hookSawOpenDatabase = db.open;
    });
    const states: string[] = [];
    vault.onStateChange((state) => states.push(state));

    vault.lock();

    expect(hookSawOpenDatabase).toBe(true);
    expect(db.open).toBe(false);
    expect(heldKey.every((byte) => byte === 0)).toBe(true);
    expect(vault.state).toBe('locked');
    expect(states).toEqual(['locked']);
    expect(() => vault.database).toThrow(AppError);
    expect(() => vault.withMasterKey(() => 0)).toThrow(AppError);
  });

  it('unlocks to the same data after a lock', async () => {
    const vault = await createdVault();
    vault.database.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('note', MARKER);
    vault.lock();

    const reopened = new Vault(vault.files, softwareKeyProvider);
    await reopened.unlock();
    expect(reopened.database.prepare("SELECT value FROM meta WHERE key = 'note'").get()).toEqual({ value: MARKER });
    reopened.lock();

    const raw = Buffer.concat([readFileSync(vault.files.database), readFileSync(vault.files.keyFile)]);
    expect(raw.includes(MARKER)).toBe(false);
    expect(existsSync(`${vault.files.database}-wal`)).toBe(false);
  });

  it('stays locked when the key file has been tampered with', async () => {
    const vault = await createdVault();
    vault.lock();
    const record = JSON.parse(readFileSync(vault.files.keyFile, 'utf8')) as Record<string, string>;
    const wrapped = Buffer.from(record.wrappedKey ?? '', 'base64');
    wrapped[0] = (wrapped[0] ?? 0) ^ 0xff;
    record.wrappedKey = wrapped.toString('base64');
    writeFileSync(vault.files.keyFile, JSON.stringify(record));

    await expect(vault.unlock()).rejects.toMatchObject({ code: 'corrupt' });
    expect(vault.state).toBe('locked');
    expect(() => vault.database).toThrow(AppError);
  });

  it('refuses to open a software-key vault with the Secure Enclave provider', async () => {
    const vault = await createdVault();
    vault.lock();
    const enclave = new Vault(vault.files, cancellingEnclave);
    await expect(enclave.unlock()).rejects.toMatchObject({ code: 'corrupt' });
    expect(enclave.state).toBe('locked');
  });

  it('refuses to create over a key file it did not know about, and shows the vault as locked', async () => {
    const existing = await createdVault();
    existing.lock();
    const keyText = readFileSync(existing.files.keyFile, 'utf8');
    const files = vaultFiles(tempDir());
    const vault = new Vault(files, softwareKeyProvider);
    expect(vault.state).toBe('no-vault');
    copyFileSync(existing.files.keyFile, files.keyFile);
    copyFileSync(existing.files.database, files.database);

    await expect(vault.create()).rejects.toMatchObject({ code: 'busy' });
    expect(vault.state).toBe('locked');
    expect(readFileSync(files.keyFile, 'utf8')).toBe(keyText);
    await vault.unlock();
    expect(vault.state).toBe('unlocked');
    vault.lock();
  });

  it('writes nothing when creation is cancelled', async () => {
    const files = vaultFiles(tempDir());
    const vault = new Vault(files, cancellingEnclave);
    await expect(vault.create()).rejects.toMatchObject({ code: 'cancelled' });
    expect(vault.state).toBe('no-vault');
    expect(existsSync(files.keyFile)).toBe(false);
    expect(existsSync(files.database)).toBe(false);
  });

  it('joins concurrent unlocks into one key agreement', async () => {
    const vault = await createdVault();
    vault.lock();
    let agreements = 0;
    const counting = new Vault(vault.files, {
      ...softwareKeyProvider,
      agree: (...args) => {
        agreements++;
        return softwareKeyProvider.agree(...args);
      },
    });
    await Promise.all([counting.unlock(), counting.unlock()]);
    expect(agreements).toBe(1);
    expect(counting.state).toBe('unlocked');
    counting.lock();
  });
});
