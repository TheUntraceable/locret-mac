import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors';
import { cancellingEnclave, noKemProvider, tempDirs } from '../test/helpers';
import { softwareKeyProvider } from './software-key';
import { Vault, vaultFiles } from './vault';
import { decodeKeyFile } from './wrap';

const MARKER = 'LOCRET-VAULT-MARKER-51d0e2';
const tempDir = tempDirs();

const keyVersion = (vault: Vault) => decodeKeyFile(readFileSync(vault.files.keyFile, 'utf8')).version;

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

  it('writes a version 2 (P-256 + ML-KEM-1024) key file', async () => {
    const vault = await createdVault();
    expect(keyVersion(vault)).toBe(2);
    vault.lock();
    await vault.unlock();
    expect(vault.state).toBe('unlocked');
  });

  it('falls back to a version 1 key file where the enclave has no ML-KEM, and that vault unlocks', async () => {
    const vault = new Vault(vaultFiles(tempDir()), noKemProvider);
    await vault.create();
    expect(keyVersion(vault)).toBe(1);
    vault.database.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('note', MARKER);
    vault.lock();
    const reopened = new Vault(vault.files, softwareKeyProvider);
    await reopened.unlock();
    expect(reopened.database.prepare("SELECT value FROM meta WHERE key = 'note'").get()).toEqual({ value: MARKER });
    reopened.lock();
  });

  it('does not fall back to version 1 when making the key fails any other way', async () => {
    const files = vaultFiles(tempDir());
    const createKey = vi.fn(softwareKeyProvider.createKey);
    const vault = new Vault(files, {
      ...softwareKeyProvider,
      createKey,
      createHybridKey: () => Promise.reject(new AppError('auth-failed', 'refused')),
    });
    await expect(vault.create()).rejects.toMatchObject({ code: 'auth-failed' });
    expect(createKey).not.toHaveBeenCalled();
    expect(existsSync(files.keyFile)).toBe(false);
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

  it('creating where a vault lost its key file moves that vault aside, whole, and it opens once the key is back', async () => {
    const lost = await createdVault();
    lost.database.prepare("INSERT INTO meta (key, value) VALUES ('note', 'kept')").run();
    lost.lock();
    const { files } = lost;
    const keyText = readFileSync(files.keyFile, 'utf8');
    rmSync(files.keyFile);
    writeFileSync(files.recovery, 'slot');

    const vault = new Vault(files, softwareKeyProvider);
    expect(vault.state).toBe('no-vault');
    expect(vault.keyMissing).toBe(true);
    await vault.create();
    expect(vault.keyMissing).toBe(false);
    expect(existsSync(files.recovery)).toBe(false);
    vault.lock();

    const [aside, ...more] = readdirSync(files.dir).filter((name) => name.startsWith('vault-without-key-'));
    expect(more).toEqual([]);
    const old = vaultFiles(join(files.dir, aside ?? ''));
    expect(statSync(old.dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(old.recovery, 'utf8')).toBe('slot');
    writeFileSync(old.keyFile, keyText);
    const restored = new Vault(old, softwareKeyProvider);
    await restored.unlock();
    expect(restored.database.prepare("SELECT value FROM meta WHERE key = 'note'").get()).toEqual({ value: 'kept' });
    restored.lock();
  });

  it('a create that is cancelled leaves a vault that lost its key file where it was', async () => {
    const lost = await createdVault();
    lost.lock();
    rmSync(lost.files.keyFile);
    const before = readFileSync(lost.files.database);
    const vault = new Vault(lost.files, cancellingEnclave);
    await expect(vault.create()).rejects.toMatchObject({ code: 'cancelled' });
    expect(readdirSync(lost.files.dir)).toEqual(['vault.db']);
    expect(readFileSync(lost.files.database).equals(before)).toBe(true);
  });

  it('confirms the owner only with this vault’s own key file, while it is open', async () => {
    const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    const other = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await vault.create();
    await other.create();
    await vault.confirmOwner('export', 'No.');
    const own = readFileSync(vault.files.keyFile);
    // Another vault's key file unwraps happily, but to another master key.
    writeFileSync(vault.files.keyFile, readFileSync(other.files.keyFile));
    await expect(vault.confirmOwner('export', 'No.')).rejects.toMatchObject({ code: 'corrupt' });
    writeFileSync(vault.files.keyFile, own);
    vault.lock();
    await expect(vault.confirmOwner('export', 'No.')).rejects.toMatchObject({ code: 'busy' });
  });

  it('a lock while the owner is being confirmed cancels it', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const vault = new Vault(vaultFiles(tempDir()), {
      ...softwareKeyProvider,
      agreeHybrid: async (keys, peer, ciphertext, signal, reason) => {
        if (reason === 'export') await held;
        return softwareKeyProvider.agreeHybrid(keys, peer, ciphertext, signal, reason);
      },
    });
    await vault.create();
    const confirming = vault.confirmOwner('export', 'No.');
    vault.lock();
    release();
    await expect(confirming).rejects.toMatchObject({ code: 'cancelled', message: 'No.' });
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
      agreeHybrid: (...args) => {
        agreements++;
        return softwareKeyProvider.agreeHybrid(...args);
      },
    });
    await Promise.all([counting.unlock(), counting.unlock()]);
    expect(agreements).toBe(1);
    expect(counting.state).toBe('unlocked');
    counting.lock();
  });
});
