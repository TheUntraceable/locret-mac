import { createHmac, pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import type { VaultDatabaseInfo, VaultVerifyResult } from '../../shared/types';
import { AppError } from '../errors';
import type { VaultDatabase } from './database';

const SALT_BYTES = 16;
const KEY_BYTES = 32;
// SQLCipher's numbering, as SQLite3 Multiple Ciphers reports it in its pragmas.
const HASHES: Record<number, { name: string; bytes: number }> = {
  0: { name: 'sha1', bytes: 20 },
  1: { name: 'sha256', bytes: 32 },
  2: { name: 'sha512', bytes: 64 },
};
const MAX_PAGE_PROBLEMS = 5;

function number(db: VaultDatabase, pragma: string): number {
  return Number(db.pragma(pragma, { simple: true }));
}

function cipherSettings(db: VaultDatabase) {
  const hash = HASHES[number(db, 'hmac_algorithm')];
  if (!hash) throw new AppError('internal', 'Unknown page authentication algorithm');
  return {
    scheme: String(db.pragma('cipher', { simple: true })),
    legacy: number(db, 'legacy'),
    hash,
    saltMask: number(db, 'hmac_salt_mask'),
    macKeyIterations: number(db, 'fast_kdf_iter'),
    pageSize: number(db, 'page_size'),
  };
}

export function databaseInfo(db: VaultDatabase): VaultDatabaseInfo {
  const settings = cipherSettings(db);
  const hash = settings.hash.name.toUpperCase().replace('SHA', 'SHA-');
  return {
    format: settings.scheme === 'sqlcipher' ? `SQLCipher ${settings.legacy}` : settings.scheme,
    // The only page cipher SQLite3 Multiple Ciphers' SQLCipher scheme has.
    pageCipher: 'AES-256-CBC',
    pageMac: `HMAC-${hash}`,
    // openVaultDatabase keys with "raw:bin:", which skips SQLCipher's passphrase KDF entirely.
    keyDerivation: 'None: the 256-bit master key is the page key',
    macKeyDerivation: `PBKDF2-HMAC-${hash}, ${settings.macKeyIterations} iterations`,
    pageSize: settings.pageSize,
    pageCount: number(db, 'page_count'),
    library: String(db.prepare('SELECT sqlite3mc_version() AS v').pluck().get()),
  };
}

/**
 * This SQLite build has neither sqlite_dbpage nor SQLCipher's cipher_integrity_check, and integrity_check
 * reads only the pages its b-trees reach, never the free ones. So every page of the file is checked here
 * against its HMAC directly, the way SQLCipher 4 lays a page out:
 *
 *   [16-byte salt, page 1 only][AES-256-CBC ciphertext][16-byte IV][HMAC of ciphertext ‖ IV ‖ page number, LE]
 *
 * with the HMAC key derived by PBKDF2 from the page key and the salt masked by hmac_salt_mask.
 */
function checkPageMacs(db: VaultDatabase, path: string, masterKey: Buffer, problems: string[]): number {
  const { hash, saltMask, macKeyIterations, pageSize } = cipherSettings(db);
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(pageSize * 256);
    const salt = Buffer.alloc(SALT_BYTES);
    readSync(fd, salt, 0, SALT_BYTES, 0);
    for (let i = 0; i < SALT_BYTES; i++) salt[i] = (salt[i] ?? 0) ^ saltMask;
    const macKey = pbkdf2Sync(masterKey, salt, macKeyIterations, KEY_BYTES, hash.name);
    const pageNumber = Buffer.alloc(4);
    let pages = 0;
    let bad = 0;
    try {
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, pages * pageSize);
        if (read === 0) break;
        if (read % pageSize !== 0) problems.push('The file ends partway through a page.');
        for (let offset = 0; offset + pageSize <= read; offset += pageSize) {
          pages++;
          const page = chunk.subarray(offset, offset + pageSize);
          const end = pageSize - hash.bytes;
          pageNumber.writeUInt32LE(pages);
          const expected = createHmac(hash.name, macKey)
            .update(page.subarray(pages === 1 ? SALT_BYTES : 0, end))
            .update(pageNumber)
            .digest();
          if (!timingSafeEqual(expected, page.subarray(end, end + hash.bytes)) && ++bad <= MAX_PAGE_PROBLEMS) {
            problems.push(`Page ${pages} failed its authentication check.`);
          }
        }
        if (read < chunk.length) break;
      }
    } finally {
      macKey.fill(0);
    }
    if (bad > MAX_PAGE_PROBLEMS) problems.push(`${bad - MAX_PAGE_PROBLEMS} more pages failed it too.`);
    return pages;
  } finally {
    closeSync(fd);
  }
}

/** The page check above, then SQLite's own structural and foreign-key checks. */
export function verifyDatabase(db: VaultDatabase, path: string, masterKey: Buffer): VaultVerifyResult {
  const started = performance.now();
  // Moves every committed page from the WAL into the file, so reading the file reads every page. The
  // connection is synchronous, so nothing writes between this and the end of the check.
  const [checkpoint] = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
  if (checkpoint?.busy) throw new AppError('busy', 'The vault is busy. Try again in a moment.');
  const problems: string[] = [];
  const pages = checkPageMacs(db, path, masterKey, problems);
  const expected = number(db, 'page_count');
  if (pages !== expected) problems.push(`The file holds ${pages} pages where SQLite expects ${expected}.`);
  try {
    const rows = db.pragma('integrity_check') as { integrity_check: string }[];
    problems.push(...rows.map((row) => row.integrity_check).filter((text) => text !== 'ok'));
    const orphans = db.pragma('foreign_key_check') as { table: string }[];
    if (orphans.length > 0) {
      const tables = [...new Set(orphans.map((row) => row.table))].join(', ');
      problems.push(`${orphans.length} rows refer to rows that no longer exist (${tables}).`);
    }
  } catch (error) {
    problems.push(`SQLite could not read the database: ${(error as Error).message}`);
  }
  return { ok: problems.length === 0, pages, elapsedMs: Math.round(performance.now() - started), problems };
}
