import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VaultState } from '../../shared/types';
import { AppError } from '../errors';
import { ensurePrivateDir, writePrivateFile } from '../private-files';
import { openVaultDatabase, type VaultDatabase } from './database';
import type { KeyAgreementProvider } from './key-provider';
import { decodeKeyFile, encodeKeyFile, generateMasterKey, unwrapMasterKey, wrapMasterKey } from './wrap';

export interface VaultFiles {
  dir: string;
  keyFile: string;
  database: string;
}

export function vaultFiles(dir: string): VaultFiles {
  return { dir, keyFile: join(dir, 'vault.key'), database: join(dir, 'vault.db') };
}

export class Vault {
  #state: VaultState;
  #session = 0;
  #db: VaultDatabase | null = null;
  #masterKey: Buffer | null = null;
  #pending: Promise<void> | null = null;
  #abort: AbortController | null = null;
  readonly #lockHooks = new Set<() => void>();
  readonly #listeners = new Set<(state: VaultState) => void>();

  constructor(
    readonly files: VaultFiles,
    readonly provider: KeyAgreementProvider,
  ) {
    this.#state = existsSync(files.keyFile) ? 'locked' : 'no-vault';
  }

  get state(): VaultState {
    return this.#state;
  }

  /** Changes on every unlock and lock, so work that spans an await can tell the vault changed under it. */
  get session(): number {
    return this.#session;
  }

  get database(): VaultDatabase {
    if (!this.#db) throw new AppError('locked', 'The vault is locked');
    return this.#db;
  }

  /** For export and rekey. The buffer is zeroed on lock: never keep a reference or a copy. */
  withMasterKey<T>(use: (masterKey: Buffer) => T): T {
    if (!this.#masterKey) throw new AppError('locked', 'The vault is locked');
    return use(this.#masterKey);
  }

  /**
   * Runs synchronously inside lock(), before the database closes. Anything holding decrypted
   * content (model contexts, caches, in-flight generations) must register here and drop it.
   */
  onLock(hook: () => void): () => void {
    this.#lockHooks.add(hook);
    return () => this.#lockHooks.delete(hook);
  }

  onStateChange(listener: (state: VaultState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  create(): Promise<void> {
    return this.#exclusive('no-vault', (signal) => this.#create(signal));
  }

  unlock(): Promise<void> {
    return this.#exclusive('locked', (signal) => this.#unlock(signal));
  }

  lock(): void {
    this.#abort?.abort();
    if (this.#state !== 'unlocked') return;
    for (const hook of this.#lockHooks) {
      try {
        hook();
      } catch (error) {
        console.error('Lock hook failed', error);
      }
    }
    try {
      this.#db?.close();
    } finally {
      this.#db = null;
      this.#masterKey?.fill(0);
      this.#masterKey = null;
      this.#transition('locked');
    }
  }

  // A second create/unlock while one is waiting on Touch ID joins it rather than raising another prompt.
  #exclusive(from: VaultState, task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.#pending) return this.#pending;
    if (this.#state !== from) return Promise.reject(new AppError('busy', `The vault is ${this.#state}`));
    const abort = new AbortController();
    this.#abort = abort;
    this.#pending = task(abort.signal).finally(() => {
      this.#pending = null;
      this.#abort = null;
    });
    return this.#pending;
  }

  async #create(signal: AbortSignal): Promise<void> {
    const { keyBlob, publicKey } = await this.provider.createKey();
    const masterKey = generateMasterKey();
    let db: VaultDatabase | null = null;
    try {
      const keyFile = wrapMasterKey(masterKey, this.provider.kind, keyBlob, publicKey);
      // Prove the new key unwraps (the one Touch ID prompt at creation) before anything is written.
      const check = await unwrapMasterKey(keyFile, this.provider, signal);
      const matches = timingSafeEqual(check, masterKey);
      check.fill(0);
      if (!matches) throw new AppError('internal', 'The new vault key did not round-trip');
      if (signal.aborted) throw new AppError('cancelled', 'Vault creation was interrupted');

      ensurePrivateDir(this.files.dir);
      removeDatabaseFiles(this.files.database);
      // SQLite creates files 0644 and gives -wal/-shm the main file's mode, so the file is made 0600 first.
      writeFileSync(this.files.database, '', { mode: 0o600 });
      db = openVaultDatabase(this.files.database, masterKey, { create: true });
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('created_at', String(Date.now()));
      // Written last: until the key file exists the vault does not, so an interrupted create leaves no-vault.
      writePrivateFile(this.files.keyFile, encodeKeyFile(keyFile));
    } catch (error) {
      db?.close();
      masterKey.fill(0);
      throw error;
    }
    this.#opened(db, masterKey);
  }

  async #unlock(signal: AbortSignal): Promise<void> {
    let text: string;
    try {
      text = readFileSync(this.files.keyFile, 'utf8');
    } catch {
      throw new AppError('corrupt', 'The vault key file could not be read');
    }
    const masterKey = await unwrapMasterKey(decodeKeyFile(text), this.provider, signal);
    try {
      if (signal.aborted) throw new AppError('cancelled', 'Unlock was interrupted');
      if (!existsSync(this.files.database)) throw new AppError('corrupt', 'The vault database is missing');
      this.#opened(openVaultDatabase(this.files.database, masterKey, { create: false }), masterKey);
    } catch (error) {
      masterKey.fill(0);
      throw error;
    }
  }

  #opened(db: VaultDatabase, masterKey: Buffer): void {
    this.#db = db;
    this.#masterKey = masterKey;
    this.#transition('unlocked');
  }

  #transition(state: VaultState): void {
    this.#state = state;
    this.#session++;
    for (const listener of this.#listeners) listener(state);
  }
}

function removeDatabaseFiles(database: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${database}${suffix}`, { force: true });
}
