import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { createReadStream, writeFileSync } from 'node:fs';
import { type FileHandle, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { AppError } from '../errors';
import { openVaultDatabase, type VaultDatabase } from './database';
import { removeDatabaseFiles, type Vault } from './vault';
import { MASTER_KEY_BYTES } from './wrap';

/*
 * An export file, all integers big-endian:
 *
 *   offset  bytes  field
 *   0       8      magic "LOCRETVX"
 *   8       2      format version (1)
 *   10      1      KDF (1 = scrypt)
 *   11      1      log2 of scrypt N
 *   12      1      scrypt r
 *   13      1      scrypt p
 *   14      32     salt
 *   46      12     AES-GCM nonce
 *   58      8      snapshot length in bytes
 *   66      32     SHA-256 of the snapshot
 *   98      32     master key, AES-256-GCM under the scrypt key, bytes 0-97 as associated data
 *   130     16     GCM tag
 *   146     n      snapshot: the vault database as SQLCipher pages under the master key
 *
 * The digest is in the authenticated header because SQLCipher authenticates pages one by one: pages
 * dropped from the end, or taken from another export of the same vault (same key), would still verify.
 */
const MAGIC = Buffer.from('LOCRETVX', 'latin1');
const FORMAT_VERSION = 1;
const KDF_SCRYPT = 1;
const SALT_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DIGEST_BYTES = 32;
const HEADER_BYTES = 98;
const PREFIX_BYTES = HEADER_BYTES + MASTER_KEY_BYTES + TAG_BYTES;

// 256 MiB and about a third of a second per guess on an M5 Pro; an export is rare, guessing is not.
const SCRYPT_LOG2_N = 18;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
// A hostile file picks these, so it may cost at most 512 MiB for about a second, and nothing weaker than
// 2^15 is accepted. Only N may vary; r and p are recorded so the file alone describes its derivation.
const MIN_LOG2_N = 15;
const MAX_LOG2_N = 19;

export const MIN_PASSPHRASE_CHARS = 8;
const MAX_PASSPHRASE_CHARS = 1024;

export const EXPORT_EXTENSION = 'locretvault';

interface Header {
  log2N: number;
  r: number;
  p: number;
  salt: Buffer;
  nonce: Buffer;
  snapshotBytes: number;
  digest: Buffer;
}

/** The parts of the vault an export reads; never more access to the key than `withMasterKey`. */
export type ExportSource = Pick<Vault, 'files' | 'database' | 'session' | 'withMasterKey'>;

/** Characters, not UTF-16 units; the passphrase itself is never logged or kept. */
export function passphraseOf(request: unknown, minimum: number): string {
  const value =
    typeof request === 'object' && request !== null ? (request as { passphrase?: unknown }).passphrase : null;
  if (typeof value !== 'string' || value === '') throw new AppError('invalid-request', 'A passphrase is required.');
  const length = [...value].length;
  if (length < minimum) {
    throw new AppError('invalid-request', `The passphrase must be at least ${minimum} characters.`);
  }
  if (length > MAX_PASSPHRASE_CHARS) throw new AppError('invalid-request', 'The passphrase is too long.');
  return value;
}

export function exportFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `Locret vault ${date}.${EXPORT_EXTENSION}`;
}

/**
 * A consistent copy of the encrypted database: VACUUM INTO reads one snapshot, WAL included, in a single
 * read transaction, and SQLite3 Multiple Ciphers writes it with the source's cipher and key (tested).
 * The connection is synchronous, so no write on it can land mid-copy; another connection's uncommitted
 * transaction is simply not in the snapshot.
 */
export function snapshotDatabase(db: VaultDatabase, path: string): void {
  // VACUUM INTO accepts an empty file; creating it first keeps it owner-only.
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  db.prepare('VACUUM INTO ?').run(path);
}

/** Writes the whole vault to `destination` atomically: a failure leaves neither it nor a temp file. */
export async function exportVault(vault: ExportSource, destination: string, passphrase: string): Promise<void> {
  const session = vault.session;
  const scratch = vault.files.exportScratch;
  const temp = join(dirname(destination), `.${basename(destination)}.${randomBytes(6).toString('hex')}.tmp`);
  const kdf = { log2N: SCRYPT_LOG2_N, r: SCRYPT_R, p: SCRYPT_P, salt: randomBytes(SALT_BYTES) };
  const nonce = randomBytes(NONCE_BYTES);
  let key: Buffer | null = null;
  try {
    key = await deriveKey(passphrase, kdf);
    snapshotDatabase(vault.database, scratch);
    const output = await open(temp, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      let snapshotBytes = 0;
      for await (const chunk of createReadStream(scratch) as AsyncIterable<Buffer>) {
        hash.update(chunk);
        await output.write(chunk, 0, chunk.length, PREFIX_BYTES + snapshotBytes);
        snapshotBytes += chunk.length;
      }
      const header = encodeHeader({ ...kdf, nonce, snapshotBytes, digest: hash.digest() });
      // The router would report a lock as a failure, so the file must not appear either.
      if (vault.session !== session) throw new AppError('locked', 'The vault was locked during the export');
      const wrappingKey = key;
      const sealed = vault.withMasterKey((masterKey) => seal(masterKey, wrappingKey, nonce, header));
      await output.write(Buffer.concat([header, sealed]), 0, PREFIX_BYTES, 0);
      await output.sync();
    } finally {
      await output.close();
    }
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true });
    throw fileError(error, 'write');
  } finally {
    key?.fill(0);
    removeDatabaseFiles(scratch);
  }
}

/**
 * Checks an export completely before returning: header and bounds, then the passphrase, then the
 * snapshot's digest, then that the snapshot opens with the recovered key at a schema this app knows
 * (migrating it forward, as any open does). Writes only `staged`; returns the master key.
 */
export async function readVaultExport(
  source: string,
  passphrase: string,
  staged: string,
  signal: AbortSignal,
): Promise<Buffer> {
  let input: FileHandle;
  try {
    input = await open(source, 'r');
  } catch (error) {
    throw fileError(error, 'read');
  }
  try {
    const { size } = await input.stat();
    const prefix = Buffer.alloc(PREFIX_BYTES);
    const { bytesRead } = await input.read(prefix, 0, PREFIX_BYTES, 0);
    const header = decodeHeader(prefix.subarray(0, bytesRead), size);
    const key = await deriveKey(passphrase, header);
    let masterKey: Buffer;
    try {
      masterKey = unseal(key, header.nonce, prefix.subarray(0, HEADER_BYTES), prefix.subarray(HEADER_BYTES));
    } finally {
      key.fill(0);
    }
    try {
      await copySnapshot(input, header.digest, staged);
      if (signal.aborted) throw new AppError('cancelled', 'The import was interrupted');
      openVaultDatabase(staged, masterKey, { create: false }).close();
      return masterKey;
    } catch (error) {
      masterKey.fill(0);
      throw error;
    }
  } catch (error) {
    throw fileError(error, 'read');
  } finally {
    await input.close();
  }
}

function encodeHeader(header: Header): Buffer {
  const bytes = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(bytes, 0);
  bytes.writeUInt16BE(FORMAT_VERSION, 8);
  bytes.writeUInt8(KDF_SCRYPT, 10);
  bytes.writeUInt8(header.log2N, 11);
  bytes.writeUInt8(header.r, 12);
  bytes.writeUInt8(header.p, 13);
  header.salt.copy(bytes, 14);
  header.nonce.copy(bytes, 46);
  bytes.writeBigUInt64BE(BigInt(header.snapshotBytes), 58);
  header.digest.copy(bytes, 66);
  return bytes;
}

// Nothing here is authenticated yet; it is only bounded, so a hostile file fails before any real work.
function decodeHeader(prefix: Buffer, fileBytes: number): Header {
  if (prefix.length < MAGIC.length || !prefix.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new AppError('corrupt', 'This isn’t a Locret vault export.');
  }
  if (prefix.length < PREFIX_BYTES) throw damaged();
  const version = prefix.readUInt16BE(8);
  if (version > FORMAT_VERSION) {
    throw new AppError('corrupt', 'This export was made by a newer version of Locret. Update Locret to import it.');
  }
  const log2N = prefix.readUInt8(11);
  const r = prefix.readUInt8(12);
  const p = prefix.readUInt8(13);
  const kdfInBounds =
    prefix.readUInt8(10) === KDF_SCRYPT &&
    log2N >= MIN_LOG2_N &&
    log2N <= MAX_LOG2_N &&
    r === SCRYPT_R &&
    p === SCRYPT_P;
  if (version !== FORMAT_VERSION || !kdfInBounds) throw damaged();
  if (prefix.readBigUInt64BE(58) !== BigInt(fileBytes - PREFIX_BYTES)) throw damaged();
  return {
    log2N,
    r,
    p,
    salt: prefix.subarray(14, 14 + SALT_BYTES),
    nonce: prefix.subarray(46, 46 + NONCE_BYTES),
    snapshotBytes: fileBytes - PREFIX_BYTES,
    digest: prefix.subarray(66, 66 + DIGEST_BYTES),
  };
}

function deriveKey(passphrase: string, kdf: Pick<Header, 'log2N' | 'r' | 'p' | 'salt'>): Promise<Buffer> {
  // NFC, so the same passphrase typed on another Mac or keyboard layout derives the same key. Its own
  // allocation rather than the shared pool, so zeroing it is not undone. The string itself cannot be.
  const text = passphrase.normalize('NFC');
  const secret = Buffer.alloc(Buffer.byteLength(text));
  secret.write(text);
  const N = 2 ** kdf.log2N;
  // Node refuses anything over 32 MiB by default; this is a ceiling, twice what the parameters need.
  const options = { N, r: kdf.r, p: kdf.p, maxmem: 256 * N * kdf.r };
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(secret, kdf.salt, 32, options, (error, key) => {
      secret.fill(0);
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function seal(masterKey: Buffer, key: Buffer, nonce: Buffer, header: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(header);
  return Buffer.concat([cipher.update(masterKey), cipher.final(), cipher.getAuthTag()]);
}

// A wrong passphrase and a changed header, key or tag fail the same check and read the same.
function unseal(key: Buffer, nonce: Buffer, header: Buffer, sealed: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(header);
  decipher.setAuthTag(sealed.subarray(MASTER_KEY_BYTES, MASTER_KEY_BYTES + TAG_BYTES));
  // GCM releases plaintext from update() before final() checks the tag, so it is wiped if the check fails.
  const plain = decipher.update(sealed.subarray(0, MASTER_KEY_BYTES));
  try {
    decipher.final();
  } catch {
    plain.fill(0);
    throw new AppError('auth-failed', 'That passphrase doesn’t open this file, or the file has been changed.');
  }
  const masterKey = Buffer.alloc(MASTER_KEY_BYTES);
  plain.copy(masterKey);
  plain.fill(0);
  return masterKey;
}

async function copySnapshot(input: FileHandle, digest: Buffer, staged: string): Promise<void> {
  const output = await open(staged, 'wx', 0o600);
  try {
    const hash = createHash('sha256');
    for await (const chunk of input.createReadStream({
      start: PREFIX_BYTES,
      autoClose: false,
    }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      await output.write(chunk);
    }
    await output.sync();
    if (!hash.digest().equals(digest)) throw damaged();
  } finally {
    await output.close();
  }
}

function damaged(): AppError {
  return new AppError('corrupt', 'This export file is damaged or incomplete.');
}

function fileError(error: unknown, direction: 'read' | 'write'): unknown {
  if (error instanceof AppError) return error;
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'SQLITE_FULL') {
    return new AppError('unavailable', 'There isn’t enough free disk space.');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new AppError(
      'unavailable',
      direction === 'write' ? 'Locret can’t save to that folder.' : 'Locret can’t read that file.',
    );
  }
  if (code === 'ENOENT') {
    return new AppError(
      'not-found',
      direction === 'write' ? 'That folder no longer exists.' : 'That file no longer exists.',
    );
  }
  return error;
}
