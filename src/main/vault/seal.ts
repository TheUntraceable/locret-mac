import { createCipheriv, createDecipheriv, hkdfSync, randomFillSync } from 'node:crypto';
import type { Id } from '../../shared/types';
import { AppError } from '../errors';
import type { VaultDatabase } from './database';
import { decodeKeyFile, encodeKeyFile, type KeyFile } from './wrap';

const SEAL_KEY_META = 'seal_key';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The `format` of every blob written now; older ones keep the labels they were written under. */
export const SEALED_FORMAT = 1;
const LABELS: Record<number, { key: Buffer; blob: Buffer }> = {
  1: { key: Buffer.from('locret/sealed-chat-key/v1\0'), blob: Buffer.from('locret/sealed-chat/v1\0') },
};

/** The seal secret as wrapped to this Mac's seal keys; null until the first chat is sealed. */
export function readSealKey(db: VaultDatabase): KeyFile | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(SEAL_KEY_META) as { value: string } | undefined;
  return row ? decodeKeyFile(row.value) : null;
}

export function writeSealKey(db: VaultDatabase, file: KeyFile): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
    SEAL_KEY_META,
    encodeKeyFile(file),
  );
}

function labels(format: number): { key: Buffer; blob: Buffer } {
  const found = LABELS[format];
  if (!found) throw new AppError('corrupt', 'This sealed chat was written by a newer version of Locret');
  return found;
}

/**
 * HKDF-SHA256 over the seal secret (uniformly random, so no salt), info = label ‖ chat id. The label ends
 * in a NUL and ids never contain one, so no two (format, id) pairs share an info string. The caller zeroes it.
 */
export function chatKey(secret: Buffer, chatId: Id, format = SEALED_FORMAT): Buffer {
  const info = Buffer.concat([labels(format).key, Buffer.from(chatId, 'utf8')]);
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, KEY_BYTES));
}

/**
 * AES-256-GCM under a fresh random nonce; the tag is appended. Associated data: label ‖ chat id. `format`
 * is the one `key` was derived for, and is stored with the blob.
 */
export function sealChat(
  key: Buffer,
  chatId: Id,
  plain: Buffer,
  format = SEALED_FORMAT,
): { nonce: Buffer; ciphertext: Buffer } {
  const nonce = randomFillSync(Buffer.alloc(NONCE_BYTES));
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(chatId, format));
  return { nonce, ciphertext: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]) };
}

/** Fails closed: a wrong key, chat id, format or nonce, or any changed byte, gives an AppError and no plaintext. */
export function openChat(key: Buffer, chatId: Id, format: number, nonce: Buffer, ciphertext: Buffer): Buffer {
  const damaged = () => new AppError('corrupt', 'This sealed chat can’t be opened: it has been changed or damaged.');
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) throw damaged();
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(associatedData(chatId, format));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES));
  // GCM releases plaintext from update() before final() checks the tag, so it is wiped if the check fails.
  const plain = decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_BYTES));
  try {
    decipher.final();
  } catch {
    plain.fill(0);
    throw damaged();
  }
  return plain;
}

function associatedData(chatId: Id, format: number): Buffer {
  return Buffer.concat([labels(format).blob, Buffer.from(chatId, 'utf8')]);
}
