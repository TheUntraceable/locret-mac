import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors';
import { cancellingEnclave } from '../test/helpers';
import type { KeyAgreementProvider } from './key-provider';
import { softwareKeyProvider } from './software-key';
import {
  decodeKeyFile,
  describeKeyFile,
  encodeKeyFile,
  generateMasterKey,
  type KeyFile,
  type KeyFileV2,
  MASTER_KEY_BYTES,
  unwrapMasterKey,
  wrapMasterKey,
} from './wrap';

// Written by the version 1 code before version 2 existed, with the software provider; never regenerate.
const V1_FIXTURE = {
  masterKey: '5a4867cbf3c05e240ef6040655e5086335f02be5c75b54135c3863cbb229ddb3',
  keyFile: JSON.stringify({
    version: 1,
    provider: 'software',
    keyBlob: 'TE9DUkVULUlOU0VDVVJFLVNPRlRXQVJFLUtFWTqXixHI8xvTek+oRi4QYwZoGNlVeGcCv0qX7ZIOrRgM5Q==',
    providerPublicKey: 'BOsa610G2iXr+dmHj5844t1+jXNQop5pGRf7G4UPgY3o4qib3QDoBY+Cg4yUELOTQsiIXfHKytCai9L9g6txVN8=',
    ephemeralPublicKey: 'BF4lOlFiJE6ZW7jDiLfEQDwiilkXmEzzXOQZ6n1xs6Xz8RyTzJzNGmILHCFupIhItZt7F1zelnHOejxy6flYj4U=',
    nonce: 'PCrvbqj6XgSmky9z',
    wrappedKey: 'fSd7uei8P+6B4IeDuzRfMWP7ChL3Oa4NIe+cy8JRrNQ=',
    tag: 'CQhA4YAo2UmiIz32KvYKHw==',
  }),
};

async function wrapped(): Promise<{ masterKey: Buffer; file: KeyFileV2 }> {
  const keys = await softwareKeyProvider.createHybridKey();
  const masterKey = generateMasterKey();
  const file = wrapMasterKey(masterKey, 'software', keys);
  if (file.version !== 2) throw new Error('expected a version 2 key file');
  return { masterKey, file };
}

async function wrappedV1(): Promise<{ masterKey: Buffer; file: KeyFile }> {
  const masterKey = generateMasterKey();
  return { masterKey, file: wrapMasterKey(masterKey, 'software', await softwareKeyProvider.createKey()) };
}

function flipByte(buffer: Buffer, index = 0): Buffer {
  const copy = Buffer.from(buffer);
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

async function expectCorrupt(file: KeyFile, provider: KeyAgreementProvider = softwareKeyProvider) {
  const error = await unwrapMasterKey(file, provider).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe('corrupt');
}

describe('master key wrapping, version 2 (P-256 + ML-KEM-1024)', () => {
  it('round-trips the master key through the key file format', async () => {
    const { masterKey, file } = await wrapped();
    expect(file.kemPublicKey).toHaveLength(1568);
    expect(file.kemCiphertext).toHaveLength(1568);
    const text = encodeKeyFile(file);
    expect(JSON.parse(text)).toMatchObject({ version: 2, provider: 'software' });
    const unwrapped = await unwrapMasterKey(decodeKeyFile(text), softwareKeyProvider);
    expect(unwrapped.length).toBe(MASTER_KEY_BYTES);
    expect(unwrapped.equals(masterKey)).toBe(true);
    expect(file.wrappedKey.equals(masterKey)).toBe(false);
  });

  it('uses a fresh ephemeral key, encapsulation and nonce each time', async () => {
    const keys = await softwareKeyProvider.createHybridKey();
    const masterKey = generateMasterKey();
    const [a, b] = [wrapMasterKey(masterKey, 'software', keys), wrapMasterKey(masterKey, 'software', keys)];
    if (a.version !== 2 || b.version !== 2) throw new Error('expected version 2');
    expect(a.ephemeralPublicKey.equals(b.ephemeralPublicKey)).toBe(false);
    expect(a.kemCiphertext.equals(b.kemCiphertext)).toBe(false);
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.wrappedKey.equals(b.wrappedKey)).toBe(false);
  });

  it.each(['wrappedKey', 'tag', 'nonce', 'kemCiphertext'] as const)(
    'fails closed when %s is tampered with',
    async (field) => {
      const { file } = await wrapped();
      await expectCorrupt({ ...file, [field]: flipByte(file[field], 100 % file[field].length) });
    },
  );

  it.each(['providerPublicKey', 'ephemeralPublicKey', 'kemPublicKey', 'keyBlob', 'kemKeyBlob'] as const)(
    'fails closed when %s is replaced with another valid one',
    async (field) => {
      const { file } = await wrapped();
      const other = await softwareKeyProvider.createHybridKey();
      const replacement = {
        providerPublicKey: other.publicKey,
        ephemeralPublicKey: other.publicKey,
        kemPublicKey: other.kemPublicKey,
        keyBlob: other.keyBlob,
        kemKeyBlob: other.kemKeyBlob,
      }[field];
      await expectCorrupt({ ...file, [field]: replacement });
    },
  );

  it('fails closed when the ML-KEM ciphertext comes from another encapsulation to the same key', async () => {
    const keys = await softwareKeyProvider.createHybridKey();
    const masterKey = generateMasterKey();
    const a = wrapMasterKey(masterKey, 'software', keys);
    const b = wrapMasterKey(masterKey, 'software', keys);
    if (a.version !== 2 || b.version !== 2) throw new Error('expected version 2');
    await expectCorrupt({ ...a, kemCiphertext: b.kemCiphertext });
  });

  it('refuses version 2 material relabelled as version 1, in memory and on disk', async () => {
    const { file } = await wrapped();
    const { kemKeyBlob: _b, kemPublicKey: _p, kemCiphertext: _c, ...v1Fields } = file;
    const agree = vi.spyOn(softwareKeyProvider, 'agree');
    await expectCorrupt({ ...v1Fields, version: 1 });
    expect(agree).toHaveBeenCalledTimes(1);
    agree.mockRestore();

    const record = JSON.parse(encodeKeyFile(file)) as Record<string, unknown>;
    record.version = 1;
    await expectCorrupt(decodeKeyFile(JSON.stringify(record)));
  });

  it('refuses version 1 material relabelled as version 2 with a real ML-KEM key added', async () => {
    const { file } = await wrappedV1();
    const other = await wrapped();
    await expectCorrupt({
      ...file,
      version: 2,
      kemKeyBlob: other.file.kemKeyBlob,
      kemPublicKey: other.file.kemPublicKey,
      kemCiphertext: other.file.kemCiphertext,
    });
  });

  it.each([
    ['an empty ML-KEM secret', { kemSharedSecret: Buffer.alloc(0) }],
    ['an empty P-256 secret', { sharedSecret: Buffer.alloc(0) }],
    ['a short ML-KEM secret', { kemSharedSecret: Buffer.alloc(16, 1) }],
  ])('fails closed when the provider returns %s, without a key', async (_name, override) => {
    const { file } = await wrapped();
    const halfProvider: KeyAgreementProvider = {
      ...softwareKeyProvider,
      agreeHybrid: async (...args) => ({ ...(await softwareKeyProvider.agreeHybrid(...args)), ...override }),
    };
    await expectCorrupt(file, halfProvider);
  });

  it('refuses a file relabelled as Secure Enclave-wrapped', async () => {
    const { file } = await wrapped();
    const pretendEnclave: KeyAgreementProvider = { ...softwareKeyProvider, kind: 'secure-enclave' };
    await expectCorrupt({ ...file, provider: 'secure-enclave' }, pretendEnclave);
  });

  it('refuses a software-wrapped file with the Secure Enclave provider, without asking it', async () => {
    const { file } = await wrapped();
    const agree = vi.spyOn(cancellingEnclave, 'agreeHybrid');
    await expectCorrupt(file, cancellingEnclave);
    expect(agree).not.toHaveBeenCalled();
  });

  it('passes on the provider refusing, without a key', async () => {
    const { file } = await wrapped();
    const error = await unwrapMasterKey({ ...file, provider: 'secure-enclave' }, cancellingEnclave).catch(
      (caught: unknown) => caught,
    );
    expect((error as AppError).code).toBe('cancelled');
  });

  it('keeps a seal wrap and a vault wrap apart, at both versions, and passes the reason to the provider', async () => {
    for (const keys of [await softwareKeyProvider.createHybridKey(), await softwareKeyProvider.createKey()]) {
      const secret = generateMasterKey();
      const seal = wrapMasterKey(secret, 'software', keys, 'seal');
      const vault = wrapMasterKey(secret, 'software', keys);
      await expect(unwrapMasterKey(seal, softwareKeyProvider)).rejects.toMatchObject({ code: 'corrupt' });
      await expect(unwrapMasterKey(vault, softwareKeyProvider, undefined, 'seal')).rejects.toMatchObject({
        code: 'corrupt',
      });
      const agree = vi.spyOn(softwareKeyProvider, 'kemPublicKey' in keys ? 'agreeHybrid' : 'agree');
      expect((await unwrapMasterKey(seal, softwareKeyProvider, undefined, 'seal', 'open-sealed')).equals(secret)).toBe(
        true,
      );
      expect(agree.mock.calls[0]?.at(-1)).toBe('open-sealed');
      agree.mockRestore();
      expect((await unwrapMasterKey(vault, softwareKeyProvider)).equals(secret)).toBe(true);
      expect(describeKeyFile(seal, 'seal').fingerprint).not.toBe(describeKeyFile(vault).fingerprint);
    }
  });
});

describe('master key wrapping, version 1 (P-256)', () => {
  it('opens a key file written by the version 1 code', async () => {
    const file = decodeKeyFile(V1_FIXTURE.keyFile);
    expect(file.version).toBe(1);
    const unwrapped = await unwrapMasterKey(file, softwareKeyProvider);
    expect(unwrapped.toString('hex')).toBe(V1_FIXTURE.masterKey);
  });

  it('still writes version 1 for a P-256-only key, and round-trips it', async () => {
    const { masterKey, file } = await wrappedV1();
    expect(file.version).toBe(1);
    expect(Object.keys(JSON.parse(encodeKeyFile(file)))).not.toContain('kemCiphertext');
    const unwrapped = await unwrapMasterKey(decodeKeyFile(encodeKeyFile(file)), softwareKeyProvider);
    expect(unwrapped.equals(masterKey)).toBe(true);
  });

  it.each(['wrappedKey', 'tag', 'nonce'] as const)('fails closed when %s is tampered with', async (field) => {
    const { file } = await wrappedV1();
    await expectCorrupt({ ...file, [field]: flipByte(file[field]) });
  });

  it('fails closed when either public key is replaced, or with the wrong private key', async () => {
    const { file } = await wrappedV1();
    const other = await softwareKeyProvider.createKey();
    await expectCorrupt({ ...file, providerPublicKey: other.publicKey });
    await expectCorrupt({ ...file, ephemeralPublicKey: other.publicKey });
    await expectCorrupt({ ...file, keyBlob: other.keyBlob });
  });
});

describe('key file decoding and description', () => {
  it.each([
    ['not JSON', 'nope'],
    ['an unknown version', JSON.stringify({ version: 3 })],
    ['an unknown provider', JSON.stringify({ version: 1, provider: 'pin' })],
  ])('rejects %s', (_label, text) => {
    expect(() => decodeKeyFile(text)).toThrow(AppError);
  });

  it('rejects fields of the wrong length', async () => {
    const { file } = await wrapped();
    const record = JSON.parse(encodeKeyFile(file)) as Record<string, string>;
    record.nonce = Buffer.alloc(8).toString('base64');
    expect(() => decodeKeyFile(JSON.stringify(record))).toThrow(/nonce/);
    record.nonce = Buffer.alloc(12).toString('base64');
    record.kemCiphertext = Buffer.alloc(1088).toString('base64');
    expect(() => decodeKeyFile(JSON.stringify(record))).toThrow(/kemCiphertext/);
  });

  it.each(['kemKeyBlob', 'kemPublicKey', 'kemCiphertext'])('rejects a version 2 file without %s', async (field) => {
    const { file } = await wrapped();
    const record = JSON.parse(encodeKeyFile(file)) as Record<string, string>;
    delete record[field];
    expect(() => decodeKeyFile(JSON.stringify(record))).toThrow(new RegExp(field));
  });

  it('describes a key by its public keys, the same for every wrapping', async () => {
    const keys = await softwareKeyProvider.createHybridKey();
    const a = describeKeyFile(wrapMasterKey(generateMasterKey(), 'software', keys));
    const b = describeKeyFile(wrapMasterKey(generateMasterKey(), 'software', keys));
    const other = describeKeyFile((await wrapped()).file);
    expect(a).toEqual({
      version: 2,
      provider: 'software',
      agreement: ['ECDH P-256', 'ML-KEM-1024'],
      derivation: 'HKDF-SHA256',
      wrap: 'AES-256-GCM',
      fingerprint: expect.stringMatching(/^[0-9A-F]{4}( [0-9A-F]{4}){3}$/),
    });
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(other.fingerprint).not.toBe(a.fingerprint);
    expect(describeKeyFile(decodeKeyFile(V1_FIXTURE.keyFile))).toMatchObject({ version: 1, agreement: ['ECDH P-256'] });
  });
});
