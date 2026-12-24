import { timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { VaultState } from '../../shared/types';
import { AppError } from '../errors';
import { ensurePrivateDir, writePrivateFile } from '../private-files';
import { openVaultDatabase, rekeyDatabase, snapshotDatabase, type VaultDatabase } from './database';
import { type AuthReason, type KeyAgreementProvider, newKeyPair } from './key-provider';
import { writeSealKey } from './seal';
import { decodeKeyFile, encodeKeyFile, generateMasterKey, type KeyFile, unwrapMasterKey, wrapMasterKey } from './wrap';

export interface VaultFiles {
  dir: string;
  keyFile: string;
  database: string;
  /** Encrypted snapshot an export copies from; exists only while an export runs. */
  exportScratch: string;
  /** An imported or re-keyed database while it is checked, before it is staged as `newDatabase`. */
  importScratch: string;
  newDatabase: string;
  newKeyFile: string;
  /** Recovery shares' slot (recovery.ts): public keys and wraps only. It belongs to this vault alone. */
  recovery: string;
  /** The slot a rotation puts in place of `recovery`; like `newDatabase`, only there once `newKeyFile` is. */
  newRecovery: string;
}

/**
 * For a rotation that retires the recovery shares: runs on the re-keyed copy before it is swapped in, with
 * its new master key, and returns the vault.recovery that goes with it, or null for none.
 */
export type SlotChange = (copy: VaultDatabase, masterKey: Buffer) => string | null;

export function vaultFiles(dir: string): VaultFiles {
  const keyFile = join(dir, 'vault.key');
  const database = join(dir, 'vault.db');
  return {
    dir,
    keyFile,
    database,
    exportScratch: `${database}.export`,
    importScratch: `${database}.import`,
    newDatabase: `${database}.new`,
    newKeyFile: `${keyFile}.new`,
    recovery: join(dir, 'vault.recovery'),
    newRecovery: join(dir, 'vault.recovery.new'),
  };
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
    finishInterruptedImport(files);
    removeDatabaseFiles(files.exportScratch);
    this.#state = existsSync(files.keyFile) ? 'locked' : 'no-vault';
  }

  get state(): VaultState {
    return this.#state;
  }

  /** There is no vault to unlock, but there is a database: its vault.key was lost, or not restored with it. */
  get keyMissing(): boolean {
    return this.#state === 'no-vault' && holdsData(this.files.database);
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
    return this.#exclusive(['no-vault'], (signal) => this.#create(signal));
  }

  unlock(): Promise<void> {
    return this.#exclusive(['locked'], (signal) => this.#unlock(signal));
  }

  /**
   * Replaces the vault, if there is one, with the database `stage` writes to `files.importScratch`,
   * and ends unlocked on it. `stage` returns the master key only once that database has opened with it.
   */
  import(stage: (database: string, signal: AbortSignal) => Promise<Buffer>): Promise<void> {
    // Joining a pending create or unlock would report its outcome as this import's.
    if (this.#pending) return Promise.reject(new AppError('busy', 'The vault is busy'));
    return this.#exclusive(['no-vault', 'unlocked'], (signal) => this.#import(stage, signal));
  }

  /**
   * Replaces the master key: the database is copied and re-encrypted under a new one, wrapped by new keys
   * on this Mac, and swapped in as an import is. Key files from before stop opening the database, and so,
   * with a `slotChange`, do recovery files from before; without one the slot is left for Recovery.heal.
   */
  rotate(slotChange?: SlotChange): Promise<void> {
    if (this.#pending) return Promise.reject(new AppError('busy', 'The vault is busy'));
    return this.#exclusive(['unlocked'], (signal) => this.#rotate(signal, slotChange));
  }

  /**
   * Asks for Touch ID again while the vault is open, by unwrapping vault.key. Anything that makes another
   * way into the vault (an export, recovery shares) needs it: an open vault says only that its owner was
   * here earlier. A lock while it is asked cancels it. `cancelled` is what the owner is told then.
   */
  confirmOwner(reason: AuthReason, cancelled: string): Promise<void> {
    if (this.#pending) return Promise.reject(new AppError('busy', 'The vault is busy'));
    return this.#exclusive(['unlocked'], (signal) => this.#confirmOwner(reason, cancelled, signal));
  }

  /**
   * Opens the vault with keys recovered from shares, for a vault this Mac's keys cannot open: `open`
   * returns the master key and, if the slot holds one, the seal secret. The master key must open
   * vault.db; then new keys on this Mac wrap both, and vault.key is replaced. vault.db is not rewritten,
   * bar the seal key row.
   */
  recover(open: () => Promise<{ masterKey: Buffer; sealSecret: Buffer | null }>): Promise<void> {
    if (this.#pending) return Promise.reject(new AppError('busy', 'The vault is busy'));
    // No vault.key at all is one more way for this Mac not to have the key.
    return this.#exclusive(['locked', 'no-vault'], (signal) => this.#recover(open, signal));
  }

  lock(): void {
    this.#abort?.abort();
    this.#close();
  }

  #close(): void {
    if (this.#state !== 'unlocked') return;
    this.#runLockHooks();
    this.#closeDatabase();
  }

  #runLockHooks(): void {
    for (const hook of this.#lockHooks) {
      try {
        hook();
      } catch (error) {
        console.error('Lock hook failed', error);
      }
    }
  }

  #closeDatabase(): void {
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
  #exclusive(from: readonly VaultState[], task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.#pending) return this.#pending;
    if (!from.includes(this.#state)) return Promise.reject(new AppError('busy', `The vault is ${this.#state}`));
    const abort = new AbortController();
    this.#abort = abort;
    this.#pending = task(abort.signal).finally(() => {
      this.#pending = null;
      this.#abort = null;
    });
    return this.#pending;
  }

  // A new key on this Mac, proven to unwrap (the one Touch ID prompt) before anything is written.
  async #keyFileFor(masterKey: Buffer, signal: AbortSignal): Promise<KeyFile> {
    const keyFile = wrapMasterKey(masterKey, this.provider.kind, await newKeyPair(this.provider));
    const check = await unwrapMasterKey(keyFile, this.provider, signal);
    const matches = timingSafeEqual(check, masterKey);
    check.fill(0);
    if (!matches) throw new AppError('internal', 'The new vault key did not round-trip');
    if (signal.aborted) throw new AppError('cancelled', 'The vault was locked before the new key was saved');
    return keyFile;
  }

  async #confirmOwner(reason: AuthReason, cancelled: string, signal: AbortSignal): Promise<void> {
    const keyFile = decodeKeyFile(this.#readKeyFile());
    let check: Buffer;
    try {
      check = await unwrapMasterKey(keyFile, this.provider, signal, 'vault', reason);
    } catch (error) {
      if (error instanceof AppError && error.code === 'cancelled') throw new AppError('cancelled', cancelled);
      throw error;
    }
    try {
      if (signal.aborted) throw new AppError('cancelled', cancelled);
      // vault.key is a plain file: one swapped for another vault's, made with its own Touch ID, proves nothing.
      if (!this.withMasterKey((masterKey) => timingSafeEqual(check, masterKey))) {
        throw new AppError('corrupt', 'The vault key file isn’t this vault’s');
      }
    } finally {
      check.fill(0);
    }
  }

  #readKeyFile(): string {
    try {
      return readFileSync(this.files.keyFile, 'utf8');
    } catch {
      throw new AppError('corrupt', 'The vault key file could not be read');
    }
  }

  async #create(signal: AbortSignal): Promise<void> {
    // Whatever the state says, a key file on disk is a vault, and creating would destroy it.
    if (existsSync(this.files.keyFile)) {
      this.#settleFromDisk();
      throw new AppError('busy', 'A vault already exists. Unlock it instead.');
    }
    const masterKey = generateMasterKey();
    let db: VaultDatabase | null = null;
    let made = false;
    try {
      const keyFile = await this.#keyFileFor(masterKey, signal);
      ensurePrivateDir(this.files.dir);
      setAsideWithoutKey(this.files);
      made = true;
      // SQLite creates files 0644 and gives -wal/-shm the main file's mode, so the file is made 0600 first.
      writeFileSync(this.files.database, '', { mode: 0o600 });
      db = openVaultDatabase(this.files.database, masterKey, { create: true });
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('created_at', String(Date.now()));
      // Written last: until the key file exists the vault does not, so an interrupted create leaves no-vault.
      writePrivateFile(this.files.keyFile, encodeKeyFile(keyFile));
    } catch (error) {
      db?.close();
      masterKey.fill(0);
      // Only ever the empty one made above: without its key it would pass for a vault that lost its own.
      if (made && !existsSync(this.files.keyFile)) removeDatabaseFiles(this.files.database);
      throw error;
    }
    this.#opened(db, masterKey);
  }

  async #unlock(signal: AbortSignal): Promise<void> {
    const masterKey = await unwrapMasterKey(decodeKeyFile(this.#readKeyFile()), this.provider, signal);
    try {
      if (signal.aborted) throw new AppError('cancelled', 'Unlock was interrupted');
      if (!existsSync(this.files.database)) throw new AppError('corrupt', 'The vault database is missing');
      this.#opened(openVaultDatabase(this.files.database, masterKey, { create: false }), masterKey);
    } catch (error) {
      masterKey.fill(0);
      throw error;
    }
  }

  async #import(stage: (database: string, signal: AbortSignal) => Promise<Buffer>, signal: AbortSignal): Promise<void> {
    ensurePrivateDir(this.files.dir);
    const replacing = this.#state === 'unlocked';
    let masterKey: Buffer | null = null;
    let db: VaultDatabase;
    try {
      masterKey = await stage(this.files.importScratch, signal);
      const keyText = encodeKeyFile(await this.#keyFileFor(masterKey, signal));
      this.#close();
      if (!replacing) setAsideWithoutKey(this.files);
      for (const step of replacementSteps(this.files, keyText)) step();
      // The shares were for the vault just replaced. Removed after the commit, so a failed import keeps them.
      rmSync(this.files.recovery, { force: true });
      db = openVaultDatabase(this.files.database, masterKey, { create: false });
    } catch (error) {
      masterKey?.fill(0);
      try {
        finishInterruptedImport(this.files);
      } finally {
        // Past the commit the imported vault is on disk while the state may still say no-vault, and
        // create would then overwrite it.
        this.#settleFromDisk();
      }
      throw error;
    }
    this.#opened(db, masterKey);
  }

  async #rotate(signal: AbortSignal, slotChange?: SlotChange): Promise<void> {
    const masterKey = generateMasterKey();
    let db: VaultDatabase;
    let slotText: string | null = null;
    try {
      const keyText = encodeKeyFile(await this.#keyFileFor(masterKey, signal));
      // Nothing awaits from here to the swap, so nothing reaches the old vault after the copy is taken,
      // and what the lock hooks store (a reply being written) is in it.
      this.#runLockHooks();
      try {
        slotText = this.#rekeyedCopy(masterKey, slotChange);
      } finally {
        this.#closeDatabase();
      }
      for (const step of replacementSteps(this.files, keyText, slotText)) step();
      // After the commit. Left behind by a crash it is harmless: what it wraps no longer opens anything here.
      if (slotChange && slotText === null) rmSync(this.files.recovery, { force: true });
      db = openVaultDatabase(this.files.database, masterKey, { create: false });
    } catch (error) {
      masterKey.fill(0);
      try {
        finishInterruptedImport(this.files);
      } finally {
        this.#settleFromDisk();
      }
      throw error;
    }
    this.#opened(db, masterKey);
  }

  async #recover(
    open: () => Promise<{ masterKey: Buffer; sealSecret: Buffer | null }>,
    signal: AbortSignal,
  ): Promise<void> {
    let masterKey: Buffer | null = null;
    let sealSecret: Buffer | null = null;
    let db: VaultDatabase | null = null;
    try {
      ({ masterKey, sealSecret } = await open());
      if (!existsSync(this.files.database)) throw new AppError('corrupt', 'The vault database is missing');
      try {
        db = openVaultDatabase(this.files.database, masterKey, { create: false });
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'corrupt')) throw error;
        throw new AppError(
          'corrupt',
          'These shares are right, but the key they hold doesn’t open this vault’s database. The recovery file may be from an older copy of the vault.',
        );
      }
      const keyText = encodeKeyFile(await this.#keyFileFor(masterKey, signal));
      // Before the commit: until vault.key is replaced, a crash leaves the vault for the shares to recover
      // again, and this row is then only rewritten.
      if (sealSecret) {
        const sealKeys = await newKeyPair(this.provider);
        if (signal.aborted) throw new AppError('cancelled', 'The vault was locked before the new key was saved');
        writeSealKey(db, wrapMasterKey(sealSecret, this.provider.kind, sealKeys, 'seal'));
      }
      for (const step of keySwapSteps(this.files, keyText)) step();
    } catch (error) {
      db?.close();
      masterKey?.fill(0);
      finishInterruptedImport(this.files);
      throw error;
    } finally {
      sealSecret?.fill(0);
    }
    this.#opened(db, masterKey);
  }

  // Leaves at importScratch a copy that opens with the new key and not the old.
  #rekeyedCopy(masterKey: Buffer, slotChange?: SlotChange): string | null {
    const staged = this.files.importScratch;
    snapshotDatabase(this.database, staged);
    this.withMasterKey((oldKey) => rekeyDatabase(staged, oldKey, masterKey));
    const db = openVaultDatabase(staged, masterKey, { create: false });
    try {
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('key_rotated_at', ?)").run(String(Date.now()));
      return slotChange?.(db, masterKey) ?? null;
    } finally {
      db.close();
    }
  }

  #settleFromDisk(): void {
    if (this.#state === 'unlocked') return;
    const state = existsSync(this.files.keyFile) ? 'locked' : 'no-vault';
    if (state !== this.#state) this.#transition(state);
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

/**
 * Moves an imported or re-keyed vault in, once its database is checked and closed at `importScratch` and
 * its key is wrapped to this Mac. vault.key and vault.db cannot be renamed together, so renaming vault.key.new is
 * the commit point and finishInterruptedImport (at startup, and after a failure) settles a crash:
 *
 *   after step                          on disk                          after a crash, startup
 *   (none)                              vault.db.import                  removes it: old vault
 *   1 write vault.key.new, fsync        + vault.key.new                  removes the new files: old vault
 *   2 vault.db.import → vault.db.new    vault.key.new, vault.db.new      removes the new files: old vault
 *   3 remove the old -wal and -shm      unchanged (closing the old vault checkpointed and removed them)
 *   4 sync the directory                makes 1-3 durable before the commit
 *   5 vault.key.new → vault.key         new key, old db, vault.db.new    no key.new means committed:
 *                                                                        moves vault.db.new in: new vault
 *   6 sync the directory                makes the commit durable before step 7
 *   7 vault.db.new → vault.db           new key, new db                  nothing to do: new vault
 *
 * vault.key.new exists only before the commit, and vault.db.new is only created once vault.key.new
 * exists, so vault.db.new without vault.key.new means exactly "committed, database not yet moved".
 * Step 3 matters because SQLite would replay a stale WAL from the old vault into the new database.
 *
 * With `slotText`, vault.recovery changes in the same commit: vault.recovery.new is written after step 1 and
 * renamed after step 7, and settled after a crash by the same rule as vault.db.new.
 */
export function replacementSteps(files: VaultFiles, keyText: string, slotText: string | null = null): (() => void)[] {
  return [
    () => writeSynced(files.newKeyFile, keyText),
    ...(slotText === null ? [] : [() => writeSynced(files.newRecovery, slotText)]),
    () => renameSync(files.importScratch, files.newDatabase),
    () => removeDatabaseFiles(files.database, ['-wal', '-shm', '-journal']),
    () => syncDirectory(files.dir),
    () => renameSync(files.newKeyFile, files.keyFile),
    () => syncDirectory(files.dir),
    () => renameSync(files.newDatabase, files.database),
    ...(slotText === null ? [] : [() => renameSync(files.newRecovery, files.recovery)]),
  ];
}

/**
 * Replaces vault.key alone, after a recovery, through the same commit point, so finishInterruptedImport
 * settles a crash here too: before step 3 vault.key.new is removed and the old key file stays (the
 * shares can recover again); after it the new one is in place.
 *
 *   1 write vault.key.new, fsync   2 sync the directory   3 vault.key.new → vault.key   4 sync the directory
 */
export function keySwapSteps(files: VaultFiles, keyText: string): (() => void)[] {
  return [
    () => writeSynced(files.newKeyFile, keyText),
    () => syncDirectory(files.dir),
    () => renameSync(files.newKeyFile, files.keyFile),
    () => syncDirectory(files.dir),
  ];
}

function writeSynced(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function finishInterruptedImport(files: VaultFiles): void {
  if (existsSync(files.newKeyFile)) {
    // vault.key.new goes last: removed first, a crash would leave the other new files looking committed.
    removeDatabaseFiles(files.newDatabase);
    rmSync(files.newRecovery, { force: true });
    rmSync(files.newKeyFile, { force: true });
  } else {
    if (existsSync(files.newDatabase)) {
      removeDatabaseFiles(files.database);
      renameSync(files.newDatabase, files.database);
    }
    if (existsSync(files.newRecovery)) renameSync(files.newRecovery, files.recovery);
  }
  removeDatabaseFiles(files.importScratch);
}

/**
 * A database with no vault.key may still be opened, by recovery shares or a vault.key put back from a
 * backup, so making way for a new vault moves it into a folder of its own and never deletes it.
 */
function setAsideWithoutKey(files: VaultFiles): void {
  if (holdsData(files.database)) {
    const aside = join(files.dir, `vault-without-key-${Date.now()}`);
    ensurePrivateDir(aside);
    for (const suffix of ['-wal', '-shm', '-journal', '']) {
      if (existsSync(`${files.database}${suffix}`))
        renameSync(`${files.database}${suffix}`, `${join(aside, 'vault.db')}${suffix}`);
    }
    if (existsSync(files.recovery)) renameSync(files.recovery, join(aside, 'vault.recovery'));
  }
  removeDatabaseFiles(files.database);
  rmSync(files.recovery, { force: true });
}

function holdsData(path: string): boolean {
  return (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function removeDatabaseFiles(database: string, suffixes = ['', '-wal', '-shm', '-journal']): void {
  for (const suffix of suffixes) rmSync(`${database}${suffix}`, { force: true });
}
