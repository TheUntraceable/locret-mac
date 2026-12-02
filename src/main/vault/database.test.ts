import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import { AppError } from '../errors';
import { tempDirs } from '../test/helpers';
import { openMemoryDatabase, openVaultDatabase, SCHEMA_VERSION } from './database';
import { generateMasterKey } from './wrap';

const MARKER = 'LOCRET-PLAINTEXT-MARKER-7f3a9c';
const tempDir = tempDirs();

function rawBytes(path: string): Buffer {
  return Buffer.concat(
    ['', '-wal', '-shm', '-journal']
      .map((suffix) => `${path}${suffix}`)
      .filter((file) => existsSync(file))
      .map((file) => readFileSync(file)),
  );
}

function freshDatabase() {
  const path = join(tempDir(), 'vault.db');
  const key = generateMasterKey();
  const db = openVaultDatabase(path, key, { create: true });
  return { path, key, db };
}

describe('encrypted vault database', () => {
  it('runs on SQLite3 Multiple Ciphers with FTS5 available', () => {
    const { db } = freshDatabase();
    expect(db.prepare('SELECT sqlite3mc_version() AS v').get()).toMatchObject({
      v: expect.stringMatching(/Multiple Ciphers/),
    });
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
    db.close();
  });

  it('applies the pragmas that keep plaintext off disk', () => {
    const { db } = freshDatabase();
    expect(db.pragma('cipher', { simple: true })).toBe('sqlcipher');
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('temp_store', { simple: true })).toBe(2);
    expect(db.pragma('secure_delete', { simple: true })).toBe(1);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    db.close();
  });

  it('never writes the plaintext of a stored value to the database or WAL files', () => {
    const { path, db } = freshDatabase();
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(MARKER, MARKER.repeat(20));
    db.prepare('DELETE FROM meta WHERE key = ?').run(MARKER);
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('kept', MARKER);

    // Before checkpoint the new pages live only in the WAL.
    expect(existsSync(`${path}-wal`)).toBe(true);
    const whileOpen = rawBytes(path);
    expect(whileOpen.length).toBeGreaterThan(0);
    expect(whileOpen.includes(MARKER)).toBe(false);
    expect(whileOpen.includes('meta')).toBe(false);

    db.close();
    const afterClose = rawBytes(path);
    expect(afterClose.includes(MARKER)).toBe(false);
    expect(afterClose.subarray(0, 16).toString('latin1')).not.toBe('SQLite format 3\0');
  });

  it('is unreadable when opened without the key', () => {
    const { path, db } = freshDatabase();
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('kept', MARKER);
    db.close();

    const plain = new Database(path, { fileMustExist: true });
    expect(() => plain.prepare('SELECT * FROM meta').all()).toThrow(/not a database/);
    plain.close();
  });

  it('fails closed with the wrong key and reads back with the right one', () => {
    const { path, key, db } = freshDatabase();
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('kept', MARKER);
    db.close();

    const error = (() => {
      try {
        openVaultDatabase(path, generateMasterKey(), { create: false });
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('corrupt');

    const reopened = openVaultDatabase(path, key, { create: false });
    expect(reopened.prepare("SELECT value FROM meta WHERE key = 'kept'").get()).toEqual({ value: MARKER });
    reopened.close();
  });

  it('opens an in-memory database with the same schema and nothing behind it on disk', () => {
    const db = openMemoryDatabase();
    expect(db.pragma('database_list')).toEqual([{ seq: 0, name: 'main', file: '' }]);
    expect(db.pragma('journal_mode', { simple: true })).toBe('memory');
    expect(db.pragma('temp_store', { simple: true })).toBe(2);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    // The pragma could not move temp files to memory if the build forced them to disk (TEMP_STORE=0).
    const options = db.pragma('compile_options') as { compile_options: string }[];
    expect(options.map((row) => row.compile_options)).toContain('TEMP_STORE=2');
    db.close();
    expect(db.open).toBe(false);
  });

  it('rejects a malformed raw key instead of treating it as a passphrase', () => {
    const db = new Database(join(tempDir(), 'raw.db'));
    db.pragma("cipher = 'sqlcipher'");
    expect(() => db.key(Buffer.from('raw:bin:too-short'))).toThrow();
    db.close();
  });
});
