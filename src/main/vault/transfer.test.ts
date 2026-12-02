import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { tempDirs } from '../test/helpers';
import { openVaultDatabase, SCHEMA_VERSION, snapshotDatabase, type VaultDatabase } from './database';
import type { KeyAgreementProvider } from './key-provider';
import { softwareKeyProvider } from './software-key';
import { exportVault, readVaultExport } from './transfer';
import { replacementSteps, Vault, vaultFiles } from './vault';
import { encodeKeyFile, generateMasterKey, wrapMasterKey } from './wrap';

const PASSPHRASE = 'correct horse battery';
const AUTH_FAILED = 'That passphrase doesn’t open this file, or the file has been changed.';
const OLD = 'LOCRET-OLD-VAULT-MARKER-3c1f05';
const NEW = 'LOCRET-NEW-VAULT-MARKER-9a7e42';
const PREFIX_BYTES = 146;
const tempDir = tempDirs();

const fixtureDir = mkdtempSync(join(tmpdir(), 'locret-test-'));
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));
let shared: Promise<string> | null = null;

/** One export of a vault holding NEW, made once: tampering tests copy its bytes. */
function sharedExport(): Promise<string> {
  shared ??= (async () => {
    const source = await vaultWith(NEW, join(fixtureDir, 'source'));
    const file = join(fixtureDir, 'shared.locretvault');
    await exportVault(source, file, PASSPHRASE);
    source.lock();
    return file;
  })();
  return shared;
}

function writeChat(db: VaultDatabase, marker: string, content = `Hello ${marker}`): void {
  const now = Date.now();
  const chatId = `chat-${marker}`;
  db.prepare('INSERT OR IGNORE INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
    chatId,
    `Chat ${marker}`,
    now,
    now,
  );
  db.prepare(
    "INSERT INTO messages (id, chat_id, role, content, status, created_at) VALUES (?, ?, 'user', ?, 'complete', ?)",
  ).run(`message-${content}`, chatId, content, now);
  db.prepare(
    `INSERT OR IGNORE INTO attachments (id, chat_id, kind, name, mime_type, size_bytes, created_at, text, bytes)
     VALUES (?, ?, 'text', 'notes.txt', 'text/plain', 64, ?, ?, ?)`,
  ).run(`attachment-${marker}`, chatId, now, `Notes ${marker}`, Buffer.from(`Bytes ${marker}`));
}

async function vaultWith(marker: string, dir = tempDir()): Promise<Vault> {
  const vault = new Vault(vaultFiles(dir), softwareKeyProvider);
  await vault.create();
  writeChat(vault.database, marker);
  return vault;
}

function contents(vault: Vault): string[] {
  const rows = vault.database.prepare('SELECT content FROM messages ORDER BY seq').all() as { content: string }[];
  return rows.map((row) => row.content);
}

function attachmentBytes(vault: Vault): string[] {
  const rows = vault.database.prepare('SELECT bytes FROM attachments').all() as { bytes: Buffer }[];
  return rows.map((row) => row.bytes.toString());
}

function importFrom(vault: Vault, file: string, passphrase = PASSPHRASE): Promise<void> {
  return vault.import((staged, signal) => readVaultExport(file, passphrase, staged, signal, softwareKeyProvider));
}

async function exported(vault: Vault, dir = tempDir()): Promise<string> {
  const file = join(dir, 'vault.locretvault');
  await exportVault(vault, file, PASSPHRASE);
  return file;
}

function listing(dir: string): string[] {
  return readdirSync(dir).sort();
}

function heldKeyCopy(vault: Vault): Buffer {
  return vault.withMasterKey((key) => Buffer.from(key));
}

/** Still unlocked on its own data, nothing staged left behind, and it still unlocks from disk. */
async function expectIntact(vault: Vault, marker = OLD): Promise<void> {
  expect(vault.state).toBe('unlocked');
  expect(contents(vault)).toEqual([`Hello ${marker}`]);
  vault.lock();
  expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.key']);
  const reopened = new Vault(vault.files, softwareKeyProvider);
  await reopened.unlock();
  expect(contents(reopened)).toEqual([`Hello ${marker}`]);
  reopened.lock();
}

async function refusal(vault: Vault, file: string, passphrase = PASSPHRASE) {
  const error = await importFrom(vault, file, passphrase).then(
    () => null,
    (caught: unknown) => caught as { code: string; message: string },
  );
  if (!error) throw new Error('import succeeded');
  return error;
}

describe('vault export', { timeout: 30_000 }, () => {
  it('writes the documented format, owner-only, with no plaintext and no file left behind', async () => {
    const source = await vaultWith(NEW);
    const dir = tempDir();
    const file = await exported(source, dir);
    const bytes = readFileSync(file);

    expect(listing(dir)).toEqual(['vault.locretvault']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(listing(source.files.dir)).toEqual(['vault.db', 'vault.db-shm', 'vault.db-wal', 'vault.key']);
    expect(bytes.includes(NEW)).toBe(false);
    expect(bytes.includes('CREATE TABLE')).toBe(false);

    expect(bytes.subarray(0, 8).toString('latin1')).toBe('LOCRETVX');
    expect(bytes.readUInt16BE(8)).toBe(1);
    expect([bytes[10], bytes[11], bytes[12], bytes[13]]).toEqual([1, 18, 8, 1]);
    const snapshot = bytes.subarray(PREFIX_BYTES);
    expect(bytes.readBigUInt64BE(58)).toBe(BigInt(snapshot.length));
    expect(bytes.subarray(66, 98).equals(createHash('sha256').update(snapshot).digest())).toBe(true);
    expect(bytes.subarray(98, 130).equals(heldKeyCopy(source))).toBe(false);

    // The snapshot is the database under the vault's own master key, and nothing else opens it.
    const copy = join(tempDir(), 'snapshot.db');
    writeFileSync(copy, snapshot);
    const db = openVaultDatabase(copy, heldKeyCopy(source), { create: false });
    expect(db.prepare('SELECT content FROM messages').all()).toEqual([{ content: `Hello ${NEW}` }]);
    db.close();
    const plain = new Database(copy, { fileMustExist: true });
    expect(() => plain.prepare('SELECT * FROM messages').all()).toThrow(/not a database/);
    plain.close();
  });

  it('snapshots to an encrypted, owner-only scratch file', async () => {
    const source = await vaultWith(NEW);
    const scratch = join(tempDir(), 'scratch.db');
    snapshotDatabase(source.database, scratch);
    const bytes = readFileSync(scratch);
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes.includes(NEW)).toBe(false);
    expect(statSync(scratch).mode & 0o777).toBe(0o600);
    expect(() => openVaultDatabase(scratch, generateMasterKey(), { create: false })).toThrow(/decrypted/);
    const db = openVaultDatabase(scratch, heldKeyCopy(source), { create: false });
    expect(db.prepare('SELECT count(*) AS n FROM attachments').get()).toEqual({ n: 1 });
    db.close();
  });

  it('snapshots only committed data, including what is still in the WAL, while another connection writes', async () => {
    const source = await vaultWith(NEW);
    writeChat(source.database, NEW, 'committed, only in the WAL');
    expect(statSync(`${source.files.database}-wal`).size).toBeGreaterThan(0);

    const writer = openVaultDatabase(source.files.database, heldKeyCopy(source), { create: false });
    writer.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 200; i++) writeChat(writer, NEW, `uncommitted ${i}`);
    const file = await exported(source);
    writer.exec('COMMIT');
    writer.close();
    expect(contents(source)).toHaveLength(202);

    const target = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await importFrom(target, file);
    expect(contents(target)).toEqual([`Hello ${NEW}`, 'committed, only in the WAL']);
    target.lock();
  });

  it('fails cleanly when the destination is not writable, leaving nothing anywhere', async () => {
    const source = await vaultWith(NEW);
    const dir = tempDir();
    chmodSync(dir, 0o500);
    try {
      await expect(exportVault(source, join(dir, 'x.locretvault'), PASSPHRASE)).rejects.toMatchObject({
        code: 'unavailable',
        message: 'Locret can’t save to that folder.',
      });
      expect(listing(dir)).toEqual([]);
    } finally {
      chmodSync(dir, 0o700);
    }
    await expect(exportVault(source, join(dir, 'gone', 'x.locretvault'), PASSPHRASE)).rejects.toMatchObject({
      code: 'not-found',
    });
    expect(listing(source.files.dir)).toEqual(['vault.db', 'vault.db-shm', 'vault.db-wal', 'vault.key']);
  });

  it('refuses while locked', async () => {
    const source = await vaultWith(NEW);
    source.lock();
    const dir = tempDir();
    await expect(exportVault(source, join(dir, 'x.locretvault'), PASSPHRASE)).rejects.toMatchObject({
      code: 'locked',
    });
    expect(listing(dir)).toEqual([]);
  });
});

describe('vault import', { timeout: 30_000 }, () => {
  it('restores an export into an empty data directory, wrapped to this Mac', async () => {
    const source = await vaultWith(NEW);
    const file = await exported(source);
    const files = vaultFiles(tempDir());
    const target = new Vault(files, softwareKeyProvider);
    expect(target.state).toBe('no-vault');

    await importFrom(target, file);
    expect(target.state).toBe('unlocked');
    expect(contents(target)).toEqual([`Hello ${NEW}`]);
    expect(attachmentBytes(target)).toEqual([`Bytes ${NEW}`]);
    expect(readFileSync(files.keyFile, 'utf8')).not.toBe(readFileSync(source.files.keyFile, 'utf8'));
    target.lock();

    expect(listing(files.dir)).toEqual(['vault.db', 'vault.key']);
    expect(statSync(files.database).mode & 0o777).toBe(0o600);
    expect(statSync(files.keyFile).mode & 0o777).toBe(0o600);
    const reopened = new Vault(files, softwareKeyProvider);
    expect(reopened.state).toBe('locked');
    await reopened.unlock();
    expect(contents(reopened)).toEqual([`Hello ${NEW}`]);
    reopened.lock();
  });

  it('replaces an unlocked vault through the lock path, and the old vault is gone', async () => {
    const file = await sharedExport();
    const vault = await vaultWith(OLD);
    const oldKey = heldKeyCopy(vault);
    const heldKey = vault.withMasterKey((key) => key);
    const oldKeyFile = readFileSync(vault.files.keyFile, 'utf8');
    let hookSaw: string[] = [];
    vault.onLock(() => {
      hookSaw = contents(vault);
    });
    const states: string[] = [];
    vault.onStateChange((state) => states.push(state));

    await importFrom(vault, file);

    expect(hookSaw).toEqual([`Hello ${OLD}`]);
    expect(heldKey.every((byte) => byte === 0)).toBe(true);
    expect(states).toEqual(['locked', 'unlocked']);
    expect(contents(vault)).toEqual([`Hello ${NEW}`]);
    vault.lock();
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.key']);
    expect(readFileSync(vault.files.keyFile, 'utf8')).not.toBe(oldKeyFile);
    expect(() => openVaultDatabase(vault.files.database, oldKey, { create: false })).toThrow(/decrypted/);
  });

  it('refuses a wrong passphrase and leaves the vault as it was', async () => {
    const file = await sharedExport();
    const vault = await vaultWith(OLD);
    const hook = vi.fn();
    vault.onLock(hook);
    expect(await refusal(vault, file, 'correct horse battery!')).toEqual(
      expect.objectContaining({ code: 'auth-failed', message: AUTH_FAILED }),
    );
    expect(hook).not.toHaveBeenCalled();
    await expectIntact(vault);
  });

  const at = (offset: number) => (bytes: Buffer) => {
    const copy = Buffer.from(bytes);
    const index = offset < 0 ? copy.length + offset : offset;
    copy[index] = (copy[index] ?? 0) ^ 0x01;
    return copy;
  };
  const setByte = (offset: number, value: number) => (bytes: Buffer) => {
    const copy = Buffer.from(bytes);
    copy[offset] = value;
    return copy;
  };
  const NOT_EXPORT = /isn’t a Locret vault export/;
  const DAMAGED = /damaged or incomplete/;
  const AUTH = new RegExp(AUTH_FAILED);
  const tampering: [string, (bytes: Buffer) => Buffer, string, RegExp][] = [
    ['a byte of the magic', at(0), 'corrupt', NOT_EXPORT],
    ['the version, bumped', setByte(9, 3), 'corrupt', /newer version of Locret/],
    ['the version, zeroed', setByte(9, 0), 'corrupt', DAMAGED],
    ['the KDF identifier', setByte(10, 2), 'corrupt', DAMAGED],
    ['scrypt N, lowered within bounds', setByte(11, 17), 'auth-failed', AUTH],
    ['scrypt r', setByte(12, 4), 'corrupt', DAMAGED],
    ['scrypt p', setByte(13, 2), 'corrupt', DAMAGED],
    ['a byte of the salt', at(20), 'auth-failed', AUTH],
    ['a byte of the nonce', at(50), 'auth-failed', AUTH],
    ['the snapshot length', at(65), 'corrupt', DAMAGED],
    ['a byte of the digest', at(80), 'auth-failed', AUTH],
    ['a byte of the wrapped key', at(100), 'auth-failed', AUTH],
    ['a byte of the tag', at(140), 'auth-failed', AUTH],
    ['the first snapshot byte', at(PREFIX_BYTES), 'corrupt', DAMAGED],
    ['a snapshot byte in the middle', at(PREFIX_BYTES + 5000), 'corrupt', DAMAGED],
    ['the last snapshot byte', at(-1), 'corrupt', DAMAGED],
    ['the file truncated by a byte', (bytes) => bytes.subarray(0, -1), 'corrupt', DAMAGED],
    ['the file truncated by a page', (bytes) => bytes.subarray(0, -4096), 'corrupt', DAMAGED],
    ['the file truncated to its header', (bytes) => bytes.subarray(0, PREFIX_BYTES), 'corrupt', DAMAGED],
    ['the file truncated inside its header', (bytes) => bytes.subarray(0, 60), 'corrupt', DAMAGED],
    ['the file truncated inside its magic', (bytes) => bytes.subarray(0, 4), 'corrupt', NOT_EXPORT],
    ['an empty file', () => Buffer.alloc(0), 'corrupt', NOT_EXPORT],
    ['a byte appended', (bytes) => Buffer.concat([bytes, Buffer.from([0])]), 'corrupt', DAMAGED],
    ['a page appended', (bytes) => Buffer.concat([bytes, bytes.subarray(-4096)]), 'corrupt', DAMAGED],
    ['a plain text file', () => Buffer.from('hello, this is not a vault\n'), 'corrupt', NOT_EXPORT],
  ];

  it.each(tampering)(
    'fails closed with %s changed, leaving the vault as it was',
    async (_name, tamper, code, message) => {
      const tampered = join(tempDir(), 'tampered.locretvault');
      writeFileSync(tampered, tamper(readFileSync(await sharedExport())));
      const vault = await vaultWith(OLD);
      const error = await refusal(vault, tampered);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(message);
      await expectIntact(vault);
    },
  );

  it.each([
    ['N = 2^40', 11, 40],
    ['N = 2^255', 11, 255],
    ['N = 2^14, too weak', 11, 14],
    ['r = 255', 12, 255],
    ['p = 255', 13, 255],
  ])('refuses absurd KDF parameters (%s) before deriving anything', async (_name, offset, value) => {
    const tampered = join(tempDir(), 'absurd.locretvault');
    writeFileSync(tampered, setByte(offset, value)(readFileSync(await sharedExport())));
    const started = performance.now();
    const error = await readVaultExport(
      tampered,
      PASSPHRASE,
      join(tempDir(), 'staged.db'),
      new AbortController().signal,
      softwareKeyProvider,
    )
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(performance.now() - started).toBeLessThan(30);
    expect(error).toMatchObject({ code: 'corrupt', message: expect.stringMatching(DAMAGED) });
  });

  it('refuses a snapshot swapped in from another export, of the same vault or another', async () => {
    const source = await vaultWith(NEW);
    const first = readFileSync(await exported(source));
    source.database.prepare('UPDATE messages SET content = ?').run(`Hellp ${NEW}`);
    const later = readFileSync(await exported(source));
    const other = readFileSync(await sharedExport());
    // Same length, so only the digest can tell them apart.
    expect(later.length).toBe(first.length);
    expect(other.length).toBe(first.length);

    const vault = await vaultWith(OLD);
    for (const [head, tail] of [
      [first, later],
      [later, first],
      [first, other],
    ] as const) {
      const spliced = join(tempDir(), 'spliced.locretvault');
      writeFileSync(spliced, Buffer.concat([head.subarray(0, PREFIX_BYTES), tail.subarray(PREFIX_BYTES)]));
      expect(await refusal(vault, spliced)).toEqual(expect.objectContaining({ code: 'corrupt' }));
    }
    await expectIntact(vault);
  });

  it('refuses a vault from a newer schema', async () => {
    const source = await vaultWith(NEW);
    source.database.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    const file = await exported(source);
    const vault = await vaultWith(OLD);
    expect(await refusal(vault, file)).toEqual(
      expect.objectContaining({ code: 'corrupt', message: expect.stringMatching(/newer version of Locret/) }),
    );
    await expectIntact(vault);
  });

  it('migrates a vault from an older schema forward', async () => {
    const dir = tempDir();
    const masterKey = generateMasterKey();
    const db = new Database(join(dir, 'v1.db'));
    db.pragma("cipher = 'sqlcipher'");
    db.pragma('legacy = 4');
    db.key(Buffer.concat([Buffer.from('raw:bin:'), masterKey]));
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    db.prepare("INSERT INTO meta (key, value) VALUES ('created_at', '1234')").run();
    db.pragma('user_version = 1');
    const file = join(tempDir(), 'v1.locretvault');
    const source = {
      files: vaultFiles(dir),
      database: db,
      session: 0,
      withMasterKey: <T>(use: (key: Buffer) => T) => use(masterKey),
    };
    await exportVault(source, file, PASSPHRASE);
    db.close();

    const target = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await importFrom(target, file);
    expect(target.database.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(target.database.prepare("SELECT value FROM meta WHERE key = 'created_at'").get()).toEqual({ value: '1234' });
    expect(target.database.prepare('SELECT count(*) AS n FROM chats').get()).toEqual({ n: 0 });
    target.lock();
  });

  it('is cancelled by a lock before the swap, leaving the old vault', async () => {
    const file = await sharedExport();
    let gate: Promise<void> | null = null;
    let reached!: () => void;
    let release!: () => void;
    const gated: KeyAgreementProvider = {
      ...softwareKeyProvider,
      createHybridKey: async () => {
        if (gate) {
          reached();
          await gate;
        }
        return softwareKeyProvider.createHybridKey();
      },
    };
    const vault = new Vault(vaultFiles(tempDir()), gated);
    await vault.create();
    writeChat(vault.database, OLD);
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const atKey = new Promise<void>((resolve) => {
      reached = resolve;
    });

    const importing = importFrom(vault, file);
    await atKey;
    vault.lock();
    release();
    await expect(importing).rejects.toMatchObject({ code: 'cancelled' });
    expect(vault.state).toBe('locked');
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.key']);
    await vault.unlock();
    expect(contents(vault)).toEqual([`Hello ${OLD}`]);
    vault.lock();
  });
});

describe('crash during the swap', { timeout: 30_000 }, () => {
  // [steps completed, a file the startup recovery had removed when it too was interrupted, vault expected]
  const cases: [number, string, string][] = [
    [0, 'nothing', OLD],
    [1, 'nothing', OLD],
    [2, 'nothing', OLD],
    [3, 'nothing', OLD],
    [4, 'nothing', OLD],
    [5, 'nothing', NEW],
    [6, 'nothing', NEW],
    [7, 'nothing', NEW],
    [2, 'vault.db.new', OLD],
    [5, 'vault.db', NEW],
  ];

  it.each(cases)(
    'after %i steps, with %s removed by recovery, the vault opens old or new, never mixed',
    async (done, removed, expected) => {
      const file = await sharedExport();
      const vault = await vaultWith(OLD);
      const files = vault.files;
      vault.lock();
      const masterKey = await readVaultExport(
        file,
        PASSPHRASE,
        files.importScratch,
        new AbortController().signal,
        softwareKeyProvider,
      );
      const keys = await softwareKeyProvider.createHybridKey();
      const steps = replacementSteps(files, encodeKeyFile(wrapMasterKey(masterKey, 'software', keys)));
      expect(steps).toHaveLength(7);

      for (const step of steps.slice(0, done)) step();
      if (removed !== 'nothing') rmSync(join(files.dir, removed));

      const restarted = new Vault(files, softwareKeyProvider);
      expect(restarted.state).toBe('locked');
      await restarted.unlock();
      expect(contents(restarted)).toEqual([`Hello ${expected}`]);
      restarted.lock();
      expect(listing(files.dir)).toEqual(['vault.db', 'vault.key']);
    },
  );

  it('a crash while staging leaves no vault when there was none', async () => {
    const file = await sharedExport();
    const files = vaultFiles(tempDir());
    const masterKey = await readVaultExport(
      file,
      PASSPHRASE,
      files.importScratch,
      new AbortController().signal,
      softwareKeyProvider,
    );
    const keys = await softwareKeyProvider.createHybridKey();
    const steps = replacementSteps(files, encodeKeyFile(wrapMasterKey(masterKey, 'software', keys)));
    for (const step of steps.slice(0, 4)) step();
    expect(new Vault(files, softwareKeyProvider).state).toBe('no-vault');
    expect(listing(files.dir)).toEqual([]);
  });
});
