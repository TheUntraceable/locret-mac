import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors';
import { cancellingEnclave } from '../test/helpers';
import type { KeyAgreementProvider } from './key-provider';
import { softwareKeyProvider } from './software-key';
import {
  decodeKeyFile,
  encodeKeyFile,
  generateMasterKey,
  type KeyFile,
  MASTER_KEY_BYTES,
  unwrapMasterKey,
  wrapMasterKey,
} from './wrap';

async function wrapped(): Promise<{ masterKey: Buffer; file: KeyFile }> {
  const { keyBlob, publicKey } = await softwareKeyProvider.createKey();
  const masterKey = generateMasterKey();
  return { masterKey, file: wrapMasterKey(masterKey, 'software', keyBlob, publicKey) };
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

describe('master key wrapping', () => {
  it('round-trips the master key through the key file format', async () => {
    const { masterKey, file } = await wrapped();
    const decoded = decodeKeyFile(encodeKeyFile(file));
    const unwrapped = await unwrapMasterKey(decoded, softwareKeyProvider);
    expect(unwrapped.length).toBe(MASTER_KEY_BYTES);
    expect(unwrapped.equals(masterKey)).toBe(true);
    expect(file.wrappedKey.equals(masterKey)).toBe(false);
  });

  it('uses a fresh ephemeral key and nonce each time', async () => {
    const { keyBlob, publicKey } = await softwareKeyProvider.createKey();
    const masterKey = generateMasterKey();
    const a = wrapMasterKey(masterKey, 'software', keyBlob, publicKey);
    const b = wrapMasterKey(masterKey, 'software', keyBlob, publicKey);
    expect(a.ephemeralPublicKey.equals(b.ephemeralPublicKey)).toBe(false);
    expect(a.wrappedKey.equals(b.wrappedKey)).toBe(false);
  });

  it.each(['wrappedKey', 'tag', 'nonce'] as const)('fails closed when %s is tampered with', async (field) => {
    const { file } = await wrapped();
    await expectCorrupt({ ...file, [field]: flipByte(file[field]) });
  });

  it('fails closed when the recorded public key is swapped', async () => {
    const { file } = await wrapped();
    const other = await softwareKeyProvider.createKey();
    await expectCorrupt({ ...file, providerPublicKey: other.publicKey });
  });

  it('fails closed when the ephemeral public key is replaced', async () => {
    const { file } = await wrapped();
    const other = await softwareKeyProvider.createKey();
    await expectCorrupt({ ...file, ephemeralPublicKey: other.publicKey });
  });

  it('fails closed with the wrong private key', async () => {
    const { file } = await wrapped();
    const other = await softwareKeyProvider.createKey();
    await expectCorrupt({ ...file, keyBlob: other.keyBlob });
  });

  it('refuses a software-wrapped file with the Secure Enclave provider, without asking it', async () => {
    const { file } = await wrapped();
    const agree = vi.spyOn(cancellingEnclave, 'agree');
    await expectCorrupt(file, cancellingEnclave);
    expect(agree).not.toHaveBeenCalled();
  });

  it('refuses a file relabelled as Secure Enclave-wrapped', async () => {
    const { file } = await wrapped();
    const relabelled: KeyFile = { ...file, provider: 'secure-enclave' };
    const pretendEnclave: KeyAgreementProvider = { ...softwareKeyProvider, kind: 'secure-enclave' };
    await expectCorrupt(relabelled, pretendEnclave);
  });

  it('passes on the provider refusing, without a key', async () => {
    const { file } = await wrapped();
    const error = await unwrapMasterKey({ ...file, provider: 'secure-enclave' }, cancellingEnclave).catch(
      (caught: unknown) => caught,
    );
    expect((error as AppError).code).toBe('cancelled');
  });
});

describe('key file decoding', () => {
  it.each([
    ['not JSON', 'nope'],
    ['an unknown version', JSON.stringify({ version: 2 })],
    ['an unknown provider', JSON.stringify({ version: 1, provider: 'pin' })],
  ])('rejects %s', (_label, text) => {
    expect(() => decodeKeyFile(text)).toThrow(AppError);
  });

  it('rejects fields of the wrong length', async () => {
    const { file } = await wrapped();
    const record = JSON.parse(encodeKeyFile(file)) as Record<string, string>;
    record.nonce = Buffer.alloc(8).toString('base64');
    expect(() => decodeKeyFile(JSON.stringify(record))).toThrow(/nonce/);
  });
});
