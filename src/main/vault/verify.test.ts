import { readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDirs } from '../test/helpers';
import { openVaultDatabase, type VaultDatabase } from './database';
import { databaseInfo, verifyDatabase } from './verify';
import { generateMasterKey } from './wrap';

const PAGE = 4096;
const tempDir = tempDirs();

/** A database with rows, a page or more of free space, and some of it still in the WAL. */
function database() {
  const path = join(tempDir(), 'vault.db');
  const key = generateMasterKey();
  writeFileSync(path, '');
  const db = openVaultDatabase(path, key, { create: true });
  const insert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  for (let i = 0; i < 400; i++) insert.run(`row ${i}`, 'x'.repeat(300));
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.prepare("DELETE FROM meta WHERE key LIKE 'row 1%'").run();
  insert.run('in the WAL', 'y');
  return { path, key, db };
}

function flip(path: string, offset: number): void {
  const bytes = readFileSync(path);
  bytes[offset] = (bytes[offset] ?? 0) ^ 0x01;
  writeFileSync(path, bytes);
}

function reopened(path: string, key: Buffer, db: VaultDatabase, damage: () => void): VaultDatabase {
  db.close();
  damage();
  return openVaultDatabase(path, key, { create: false });
}

describe('verifying the vault database', () => {
  it('passes a sound database, counting every page, WAL included', () => {
    const { path, key, db } = database();
    const result = verifyDatabase(db, path, key);
    expect(result).toEqual({
      ok: true,
      pages: db.pragma('page_count', { simple: true }),
      elapsedMs: expect.any(Number),
      problems: [],
    });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'in the WAL'").get()).toEqual({ value: 'y' });
    db.close();
  });

  it('catches a changed byte in a free page, which integrity_check never reads', () => {
    const { path, key, db } = database();
    db.pragma('wal_checkpoint(TRUNCATE)');
    const free = Number(db.pragma('freelist_count', { simple: true }));
    const last = Number(db.pragma('page_count', { simple: true }));
    const used = new Set((db.prepare('SELECT pageno FROM dbstat').all() as { pageno: number }[]).map((r) => r.pageno));
    expect(free).toBeGreaterThan(0);
    const page = [...Array(last).keys()].map((i) => i + 1).findLast((n) => !used.has(n)) ?? 0;
    const damaged = reopened(path, key, db, () => flip(path, (page - 1) * PAGE + 200));
    expect(damaged.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(verifyDatabase(damaged, path, key)).toMatchObject({
      ok: false,
      problems: [`Page ${page} failed its authentication check.`],
    });
    damaged.close();
  });

  it('catches a changed byte in a page that holds rows, and a page cut short', () => {
    const { path, key, db } = database();
    db.pragma('wal_checkpoint(TRUNCATE)');
    const damaged = reopened(path, key, db, () => flip(path, 6 * PAGE + 50));
    const result = verifyDatabase(damaged, path, key);
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toBe('Page 7 failed its authentication check.');
    damaged.close();

    const { path: other, key: otherKey, db: otherDb } = database();
    otherDb.pragma('wal_checkpoint(TRUNCATE)');
    const pages = Number(otherDb.pragma('page_count', { simple: true }));
    const short = reopened(other, otherKey, otherDb, () => truncateSync(other, pages * PAGE - 100));
    expect(verifyDatabase(short, other, otherKey).problems).toContain('The file ends partway through a page.');
    short.close();
  });

  it('reports rows that point at rows that are gone', () => {
    const { path, key, db } = database();
    db.pragma('foreign_keys = OFF');
    db.prepare(
      "INSERT INTO messages (id, chat_id, role, content, status, created_at) VALUES ('m', 'no such chat', 'user', '', 'complete', 0)",
    ).run();
    expect(verifyDatabase(db, path, key)).toMatchObject({
      ok: false,
      problems: ['1 rows refer to rows that no longer exist (messages).'],
    });
    db.close();
  });

  it('fails every page under any other key', () => {
    const { path, db } = database();
    const result = verifyDatabase(db, path, generateMasterKey());
    expect(result.ok).toBe(false);
    expect(result.problems[0]).toBe('Page 1 failed its authentication check.');
    db.close();
  });

  it('describes the cipher as SQLite3 Multiple Ciphers has it configured', () => {
    const { db } = database();
    expect(databaseInfo(db)).toEqual({
      format: 'SQLCipher 4',
      pageCipher: 'AES-256-CBC',
      pageMac: 'HMAC-SHA-512',
      keyDerivation: 'None: the 256-bit master key is the page key',
      macKeyDerivation: 'PBKDF2-HMAC-SHA-512, 2 iterations',
      pageSize: 4096,
      pageCount: db.pragma('page_count', { simple: true }),
      library: expect.stringMatching(/^SQLite3 Multiple Ciphers \d/),
    });
    db.close();
  });
});
