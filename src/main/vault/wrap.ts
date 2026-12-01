import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomFillSync } from 'node:crypto';
import { AppError } from '../errors';
import type { KeyAgreementProvider, KeyProviderKind } from './key-provider';

export const MASTER_KEY_BYTES = 32;
const KEY_FILE_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const POINT_BYTES = 65;

/** What `vault.key` holds. Only the provider's private key can recover the master key from it. */
export interface KeyFile {
  version: typeof KEY_FILE_VERSION;
  provider: KeyProviderKind;
  keyBlob: Buffer;
  providerPublicKey: Buffer;
  ephemeralPublicKey: Buffer;
  nonce: Buffer;
  wrappedKey: Buffer;
  tag: Buffer;
}

/** Fresh key material in its own allocation, so zeroing it cannot be undone by a shared pool slab. */
export function generateMasterKey(): Buffer {
  return randomFillSync(Buffer.alloc(MASTER_KEY_BYTES));
}

// The label names the version and the provider, and the salt binds both public keys, so a key file
// whose fields were swapped, downgraded or relabelled derives a different key and fails to open.
function deriveWrappingKey(
  sharedSecret: Buffer,
  provider: KeyProviderKind,
  ephemeralPublicKey: Buffer,
  providerPublicKey: Buffer,
): { key: Buffer; label: Buffer } {
  const label = Buffer.from(`locret/vault-key-wrap/v${KEY_FILE_VERSION}/${provider}`);
  const salt = Buffer.concat([ephemeralPublicKey, providerPublicKey]);
  const key = Buffer.from(hkdfSync('sha256', sharedSecret, salt, label, 32));
  return { key, label };
}

export function wrapMasterKey(
  masterKey: Buffer,
  provider: KeyProviderKind,
  keyBlob: Buffer,
  providerPublicKey: Buffer,
): KeyFile {
  const ecdh = createECDH('prime256v1');
  const ephemeralPublicKey = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(providerPublicKey);
  const { key, label } = deriveWrappingKey(sharedSecret, provider, ephemeralPublicKey, providerPublicKey);
  sharedSecret.fill(0);
  try {
    const nonce = randomFillSync(Buffer.alloc(NONCE_BYTES));
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(label);
    const wrappedKey = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    return {
      version: KEY_FILE_VERSION,
      provider,
      keyBlob,
      providerPublicKey,
      ephemeralPublicKey,
      nonce,
      wrappedKey,
      tag: cipher.getAuthTag(),
    };
  } finally {
    key.fill(0);
  }
}

/** Fails closed: any change to the file, or the wrong private key, ends in an AppError and no key. */
export async function unwrapMasterKey(
  file: KeyFile,
  provider: KeyAgreementProvider,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (file.provider !== provider.kind) {
    throw new AppError('corrupt', `This vault was locked with a ${file.provider} key, not a ${provider.kind} key`);
  }
  const sharedSecret = await provider.agree(file.keyBlob, file.ephemeralPublicKey, signal);
  const { key, label } = deriveWrappingKey(
    sharedSecret,
    file.provider,
    file.ephemeralPublicKey,
    file.providerPublicKey,
  );
  sharedSecret.fill(0);
  const decipher = createDecipheriv('aes-256-gcm', key, file.nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(label);
  decipher.setAuthTag(file.tag);
  // GCM releases plaintext from update() before final() checks the tag, so it is wiped if the check fails.
  const plain = decipher.update(file.wrappedKey);
  try {
    decipher.final();
  } catch {
    plain.fill(0);
    throw new AppError('corrupt', 'The vault key could not be opened with this Mac’s key');
  } finally {
    key.fill(0);
  }
  const masterKey = Buffer.alloc(MASTER_KEY_BYTES);
  plain.copy(masterKey);
  plain.fill(0);
  return masterKey;
}

export function encodeKeyFile(file: KeyFile): string {
  const b64 = (buffer: Buffer) => buffer.toString('base64');
  return `${JSON.stringify(
    {
      version: file.version,
      provider: file.provider,
      keyBlob: b64(file.keyBlob),
      providerPublicKey: b64(file.providerPublicKey),
      ephemeralPublicKey: b64(file.ephemeralPublicKey),
      nonce: b64(file.nonce),
      wrappedKey: b64(file.wrappedKey),
      tag: b64(file.tag),
    },
    null,
    2,
  )}\n`;
}

export function decodeKeyFile(text: string): KeyFile {
  const corrupt = (why: string) => new AppError('corrupt', `The vault key file is damaged (${why})`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw corrupt('not JSON');
  }
  if (typeof raw !== 'object' || raw === null) throw corrupt('not an object');
  const record = raw as Record<string, unknown>;
  if (record.version !== KEY_FILE_VERSION) throw corrupt(`unsupported version ${String(record.version)}`);
  if (record.provider !== 'secure-enclave' && record.provider !== 'software') throw corrupt('unknown key provider');
  const bytes = (field: string, length?: number): Buffer => {
    const value = record[field];
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw corrupt(`${field} missing`);
    const buffer = Buffer.from(value, 'base64');
    if (length !== undefined && buffer.length !== length) throw corrupt(`${field} has the wrong length`);
    return buffer;
  };
  return {
    version: KEY_FILE_VERSION,
    provider: record.provider,
    keyBlob: bytes('keyBlob'),
    providerPublicKey: bytes('providerPublicKey', POINT_BYTES),
    ephemeralPublicKey: bytes('ephemeralPublicKey', POINT_BYTES),
    nonce: bytes('nonce', NONCE_BYTES),
    wrappedKey: bytes('wrappedKey', MASTER_KEY_BYTES),
    tag: bytes('tag', TAG_BYTES),
  };
}
