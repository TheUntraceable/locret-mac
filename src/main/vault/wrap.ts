import { createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync, randomFillSync } from 'node:crypto';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import type { VaultKeyInfo } from '../../shared/types';
import { AppError } from '../errors';
import type { AuthReason, HybridKeyPair, KeyAgreementProvider, KeyPair, KeyProviderKind } from './key-provider';

export const MASTER_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const POINT_BYTES = 65;
const SECRET_BYTES = 32;
const KEM_PUBLIC_KEY_BYTES = 1568;
const KEM_CIPHERTEXT_BYTES = 1568;

/** What `vault.key` holds in version 1: only the provider's P-256 private key can recover the master key. */
export interface KeyFileV1 {
  version: 1;
  provider: KeyProviderKind;
  keyBlob: Buffer;
  providerPublicKey: Buffer;
  ephemeralPublicKey: Buffer;
  nonce: Buffer;
  wrappedKey: Buffer;
  tag: Buffer;
}

/** Version 2 also needs the provider's ML-KEM-1024 private key: it holds if either P-256 or ML-KEM does. */
export interface KeyFileV2 extends Omit<KeyFileV1, 'version'> {
  version: 2;
  kemKeyBlob: Buffer;
  kemPublicKey: Buffer;
  kemCiphertext: Buffer;
}

export type KeyFile = KeyFileV1 | KeyFileV2;

/**
 * What a wrap holds: the vault's master key (vault.key), the seal secret behind sealed chats (a meta row
 * in vault.db, made with key pairs of its own), or either of those wrapped to the recovery key
 * (vault.recovery). Each derives its wrapping key under its own label, so a wrap of one never opens as
 * another.
 */
export type WrapPurpose = 'vault' | 'seal' | 'recovery-vault' | 'recovery-seal';

const WRAP_LABELS: Record<WrapPurpose, string> = {
  vault: 'locret/vault-key-wrap',
  seal: 'locret/seal-key-wrap',
  'recovery-vault': 'locret/recovery-vault-key-wrap',
  'recovery-seal': 'locret/recovery-seal-key-wrap',
};
const UNOPENABLE: Record<WrapPurpose, string> = {
  vault: 'The vault key could not be opened with this Mac’s key',
  seal: 'The key for sealed chats could not be opened with this Mac’s key',
  'recovery-vault': 'The recovery file’s vault key could not be opened with these shares',
  'recovery-seal': 'The recovery file’s key for sealed chats could not be opened with these shares',
};

/** Fresh key material in its own allocation, so zeroing it cannot be undone by a shared pool slab. */
export function generateMasterKey(): Buffer {
  return randomFillSync(Buffer.alloc(MASTER_KEY_BYTES));
}

/** A key file without its sealed part: everything the wrapping key is derived from, bar the secrets. */
type Exchange = Omit<KeyFileV1, 'nonce' | 'wrappedKey' | 'tag'> | Omit<KeyFileV2, 'nonce' | 'wrappedKey' | 'tag'>;

/**
 * The label names the purpose, the version and the provider (it is the HKDF info and the GCM associated
 * data), and the salt binds every public value of the exchange, so a key file whose fields were swapped,
 * downgraded or relabelled, or a seal wrap read as a vault key, derives a different key and fails to open.
 *   v1  ikm = ECDH secret                 salt = ephemeral point ‖ provider point
 *   v2  ikm = ECDH secret ‖ ML-KEM secret  salt = ephemeral point ‖ provider point ‖ ML-KEM key ‖ ciphertext
 * Every part has a fixed length, so the concatenations are unambiguous.
 */
function deriveWrappingKey(
  exchange: Exchange,
  secrets: Buffer[],
  purpose: WrapPurpose,
): { key: Buffer; label: Buffer } {
  const label = Buffer.from(`${WRAP_LABELS[purpose]}/v${exchange.version}/${exchange.provider}`);
  const transcript = [exchange.ephemeralPublicKey, exchange.providerPublicKey];
  if (exchange.version === 2) transcript.push(exchange.kemPublicKey, exchange.kemCiphertext);
  const ikm = Buffer.concat(secrets);
  try {
    return { key: Buffer.from(hkdfSync('sha256', ikm, Buffer.concat(transcript), label, 32)), label };
  } finally {
    ikm.fill(0);
  }
}

function seal(masterKey: Buffer, key: Buffer, label: Buffer) {
  try {
    const nonce = randomFillSync(Buffer.alloc(NONCE_BYTES));
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(label);
    const wrappedKey = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    return { nonce, wrappedKey, tag: cipher.getAuthTag() };
  } finally {
    key.fill(0);
  }
}

/** A version 2 file for a hybrid key pair, a version 1 file for a P-256-only one. */
export function wrapMasterKey(
  masterKey: Buffer,
  provider: KeyProviderKind,
  keys: KeyPair | HybridKeyPair,
  purpose: WrapPurpose = 'vault',
): KeyFile {
  const ecdh = createECDH('prime256v1');
  const ephemeralPublicKey = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(keys.publicKey);
  const common = { provider, keyBlob: keys.keyBlob, providerPublicKey: keys.publicKey, ephemeralPublicKey };
  if (!('kemPublicKey' in keys)) {
    const exchange = { ...common, version: 1 } as const;
    const { key, label } = deriveWrappingKey(exchange, [sharedSecret], purpose);
    sharedSecret.fill(0);
    return { ...exchange, ...seal(masterKey, key, label) };
  }
  const { cipherText, sharedSecret: kemSecret } = ml_kem1024.encapsulate(keys.kemPublicKey);
  const exchange = {
    ...common,
    version: 2,
    kemKeyBlob: keys.kemKeyBlob,
    kemPublicKey: keys.kemPublicKey,
    kemCiphertext: Buffer.from(cipherText),
  } as const;
  const { key, label } = deriveWrappingKey(
    exchange,
    [sharedSecret, Buffer.from(kemSecret.buffer, kemSecret.byteOffset, kemSecret.byteLength)],
    purpose,
  );
  sharedSecret.fill(0);
  kemSecret.fill(0);
  return { ...exchange, ...seal(masterKey, key, label) };
}

/** Fails closed: any change to the file, or a wrong private key, ends in an AppError and no key. */
export async function unwrapMasterKey(
  file: KeyFile,
  provider: Pick<KeyAgreementProvider, 'kind' | 'agree' | 'agreeHybrid'>,
  signal?: AbortSignal,
  purpose: WrapPurpose = 'vault',
  reason: AuthReason = 'unlock',
): Promise<Buffer> {
  if (file.provider !== provider.kind) {
    throw new AppError('corrupt', `This vault was locked with a ${file.provider} key, not a ${provider.kind} key`);
  }
  const secrets: Buffer[] = [];
  if (file.version === 1) {
    secrets.push(await provider.agree(file.keyBlob, file.ephemeralPublicKey, signal, reason));
  } else {
    const hybrid = await provider.agreeHybrid(file, file.ephemeralPublicKey, file.kemCiphertext, signal, reason);
    secrets.push(hybrid.sharedSecret, hybrid.kemSharedSecret);
  }
  if (secrets.some((secret) => secret.length !== SECRET_BYTES)) {
    for (const secret of secrets) secret.fill(0);
    throw new AppError('corrupt', UNOPENABLE[purpose]);
  }
  const { key, label } = deriveWrappingKey(file, secrets, purpose);
  for (const secret of secrets) secret.fill(0);
  const decipher = createDecipheriv('aes-256-gcm', key, file.nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(label);
  decipher.setAuthTag(file.tag);
  // GCM releases plaintext from update() before final() checks the tag, so it is wiped if the check fails.
  const plain = decipher.update(file.wrappedKey);
  try {
    decipher.final();
  } catch {
    plain.fill(0);
    throw new AppError('corrupt', UNOPENABLE[purpose]);
  } finally {
    key.fill(0);
  }
  const masterKey = Buffer.alloc(MASTER_KEY_BYTES);
  plain.copy(masterKey);
  plain.fill(0);
  return masterKey;
}

/** What the Security page shows of a key file; nothing here is secret. */
export function describeKeyFile(file: KeyFile, purpose: WrapPurpose = 'vault'): VaultKeyInfo {
  const hash = createHash('sha256').update(`locret/${purpose}-key-fingerprint\n`).update(file.providerPublicKey);
  if (file.version === 2) hash.update(file.kemPublicKey);
  const hex = hash.digest('hex').slice(0, 16).toUpperCase();
  return {
    version: file.version,
    provider: file.provider,
    agreement: file.version === 2 ? ['ECDH P-256', 'ML-KEM-1024'] : ['ECDH P-256'],
    derivation: 'HKDF-SHA256',
    wrap: 'AES-256-GCM',
    fingerprint: hex.match(/.{4}/g)?.join(' ') ?? hex,
  };
}

export function encodeKeyFile(file: KeyFile): string {
  const b64 = (buffer: Buffer) => buffer.toString('base64');
  const kem =
    file.version === 2
      ? {
          kemKeyBlob: b64(file.kemKeyBlob),
          kemPublicKey: b64(file.kemPublicKey),
          kemCiphertext: b64(file.kemCiphertext),
        }
      : {};
  return `${JSON.stringify(
    {
      version: file.version,
      provider: file.provider,
      keyBlob: b64(file.keyBlob),
      providerPublicKey: b64(file.providerPublicKey),
      ...kem,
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
  if (record.version !== 1 && record.version !== 2) throw corrupt(`unsupported version ${String(record.version)}`);
  if (record.provider !== 'secure-enclave' && record.provider !== 'software') throw corrupt('unknown key provider');
  const provider: KeyProviderKind = record.provider;
  const bytes = (field: string, length?: number): Buffer => {
    const value = record[field];
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw corrupt(`${field} missing`);
    const buffer = Buffer.from(value, 'base64');
    if (length !== undefined && buffer.length !== length) throw corrupt(`${field} has the wrong length`);
    return buffer;
  };
  const common = {
    provider,
    keyBlob: bytes('keyBlob'),
    providerPublicKey: bytes('providerPublicKey', POINT_BYTES),
    ephemeralPublicKey: bytes('ephemeralPublicKey', POINT_BYTES),
    nonce: bytes('nonce', NONCE_BYTES),
    wrappedKey: bytes('wrappedKey', MASTER_KEY_BYTES),
    tag: bytes('tag', TAG_BYTES),
  };
  if (record.version === 1) return { ...common, version: 1 };
  return {
    ...common,
    version: 2,
    kemKeyBlob: bytes('kemKeyBlob'),
    kemPublicKey: bytes('kemPublicKey', KEM_PUBLIC_KEY_BYTES),
    kemCiphertext: bytes('kemCiphertext', KEM_CIPHERTEXT_BYTES),
  };
}
