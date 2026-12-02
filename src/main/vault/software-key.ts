import { createECDH, randomFillSync } from 'node:crypto';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { AppError } from '../errors';
import type { KeyAgreementProvider } from './key-provider';

// The private keys sit in the blobs in the clear: this provider exists for tests and for
// LOCRET_DEV_SOFTWARE_KEY dev runs only. scripts/verify-main-bundle.mjs fails the build if this marker
// reaches the production main bundle.
const BLOB_PREFIX = Buffer.from('LOCRET-INSECURE-SOFTWARE-KEY:');
// Not a prefix of the other, so neither blob passes for the other kind.
const KEM_BLOB_PREFIX = Buffer.from('LOCRET-INSECURE-SOFTWARE-KEY/ML-KEM-1024:');
const KEM_SEED_BYTES = 64;

function blobKey(blob: Buffer, prefix: Buffer, length?: number): Buffer {
  const valid =
    blob.subarray(0, prefix.length).equals(prefix) && (length === undefined || blob.length === prefix.length + length);
  if (!valid) throw new AppError('corrupt', 'Not a software key');
  return blob.subarray(prefix.length);
}

function createP256() {
  const ecdh = createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  return { keyBlob: Buffer.concat([BLOB_PREFIX, ecdh.getPrivateKey()]), publicKey };
}

function agree(keyBlob: Buffer, peerPublicKey: Buffer): Buffer {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(blobKey(keyBlob, BLOB_PREFIX));
  return ecdh.computeSecret(peerPublicKey);
}

export const softwareKeyProvider: KeyAgreementProvider = {
  kind: 'software',

  async createKey() {
    return createP256();
  },

  async agree(keyBlob, peerPublicKey) {
    return agree(keyBlob, peerPublicKey);
  },

  async createHybridKey() {
    const { keyBlob, publicKey } = createP256();
    const seed = randomFillSync(Buffer.alloc(KEM_SEED_BYTES));
    const kem = ml_kem1024.keygen(seed);
    kem.secretKey.fill(0);
    const kemKeyBlob = Buffer.concat([KEM_BLOB_PREFIX, seed]);
    seed.fill(0);
    return { keyBlob, publicKey, kemKeyBlob, kemPublicKey: Buffer.from(kem.publicKey) };
  },

  async agreeHybrid(keys, peerPublicKey, kemCiphertext) {
    const sharedSecret = agree(keys.keyBlob, peerPublicKey);
    const { secretKey } = ml_kem1024.keygen(blobKey(keys.kemKeyBlob, KEM_BLOB_PREFIX, KEM_SEED_BYTES));
    try {
      const secret = ml_kem1024.decapsulate(kemCiphertext, secretKey);
      return { sharedSecret, kemSharedSecret: Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength) };
    } catch (error) {
      sharedSecret.fill(0);
      throw error;
    } finally {
      secretKey.fill(0);
    }
  },
};
