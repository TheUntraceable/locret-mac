import Database from 'better-sqlite3-multiple-ciphers';
import { AppError } from '../errors';
import { MASTER_KEY_BYTES } from './wrap';

export type VaultDatabase = Database.Database;

/**
 * Append-only: entry i upgrades user_version i to i + 1 inside a transaction.
 * Never edit or reorder an entry that has shipped.
 */
export const MIGRATIONS: readonly ((db: VaultDatabase) => void)[] = [
  (db) => {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

// "raw:bin:" makes SQLite3 Multiple Ciphers use the bytes as the key directly and reject any other
// length; SQLCipher's x'..' form silently falls back to a passphrase when malformed.
const RAW_KEY_PREFIX = Buffer.from('raw:bin:');

export function openVaultDatabase(path: string, masterKey: Buffer, options: { create: boolean }): VaultDatabase {
  if (masterKey.length !== MASTER_KEY_BYTES) throw new AppError('internal', 'Master key has the wrong length');
  const db = new Database(path, { fileMustExist: !options.create });
  try {
    db.pragma("cipher = 'sqlcipher'");
    db.pragma('legacy = 4');
    const keyArgument = Buffer.alloc(RAW_KEY_PREFIX.length + MASTER_KEY_BYTES);
    RAW_KEY_PREFIX.copy(keyArgument);
    masterKey.copy(keyArgument, RAW_KEY_PREFIX.length);
    try {
      db.key(keyArgument);
    } finally {
      keyArgument.fill(0);
    }
    try {
      // The first statement that reads a page is where a wrong key or a damaged file shows up.
      db.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch {
      throw new AppError('corrupt', 'The vault database could not be decrypted');
    }
    // WAL pages are encrypted by the same codec (covered by tests); temp tables and sorts stay in
    // memory; deleted rows are overwritten rather than left in free pages.
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('temp_store = MEMORY');
    db.pragma('secure_delete = ON');
    db.pragma('foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: VaultDatabase): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    throw new AppError('corrupt', 'This vault was written by a newer version of Locret');
  }
  MIGRATIONS.slice(current).forEach((step, index) => {
    db.transaction(() => {
      step(db);
      db.pragma(`user_version = ${current + index + 1}`);
    })();
  });
}
