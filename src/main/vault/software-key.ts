import { createECDH } from 'node:crypto';
import { AppError } from '../errors';
import type { KeyAgreementProvider } from './key-provider';

// The private key sits in the blob in the clear: this provider exists for tests and for
// LOCRET_DEV_SOFTWARE_KEY dev runs only. scripts/verify-main-bundle.mjs fails the build if this marker
// reaches the production main bundle.
const BLOB_PREFIX = Buffer.from('LOCRET-INSECURE-SOFTWARE-KEY:');

export const softwareKeyProvider: KeyAgreementProvider = {
  kind: 'software',

  async createKey() {
    const ecdh = createECDH('prime256v1');
    const publicKey = ecdh.generateKeys();
    return { keyBlob: Buffer.concat([BLOB_PREFIX, ecdh.getPrivateKey()]), publicKey };
  },

  async agree(keyBlob, peerPublicKey) {
    if (!keyBlob.subarray(0, BLOB_PREFIX.length).equals(BLOB_PREFIX)) {
      throw new AppError('corrupt', 'Not a software key');
    }
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(keyBlob.subarray(BLOB_PREFIX.length));
    return ecdh.computeSecret(peerPublicKey);
  },
};
