import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDirs } from '../test/helpers';
import { AUTH_REASONS, SecureEnclaveKeyProvider } from './key-provider';

const tempDir = tempDirs();
const bytes = Buffer.alloc(1);
const hybrid = { keyBlob: bytes, kemKeyBlob: bytes };

/** A stand-in for the helper: it takes the request, then does what `script` says. Nothing asks for Touch ID. */
function provider(script: string): SecureEnclaveKeyProvider {
  const path = join(tempDir(), 'helper');
  writeFileSync(path, `#!/bin/sh\n/bin/cat > /dev/null\n${script}\n`);
  chmodSync(path, 0o755);
  return new SecureEnclaveKeyProvider(path);
}

// Every byte value a text protocol would mangle: NUL, newline, a quote, invalid UTF-8.
const FIRST = Buffer.from([0x00, 0x0a, 0x22, 0xff, ...Array(28).fill(0x41)]);
const SECOND = Buffer.from([...Array(28).fill(0x42), 0xc3, 0x28, 0x0a, 0x00]);
const emit = (...secrets: Buffer[]) =>
  `printf '${[...Buffer.concat(secrets)].map((byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('')}'`;

describe('the key helper', () => {
  it('returns its secrets as raw bytes, in order', async () => {
    expect(await provider(emit(FIRST)).agree(bytes, bytes)).toEqual(FIRST);
    expect(await provider(emit(FIRST, SECOND)).agreeHybrid(hybrid, bytes, bytes)).toEqual({
      sharedSecret: FIRST,
      kemSharedSecret: SECOND,
    });
  });

  it('is refused when it returns any other length', async () => {
    const internal = { code: 'internal', message: 'Key helper returned no shared secret' };
    for (const script of ['true', emit(FIRST.subarray(1)), emit(FIRST, SECOND), `printf '{"ok":true}'`]) {
      await expect(provider(script).agree(bytes, bytes)).rejects.toMatchObject(internal);
    }
    await expect(provider(emit(FIRST)).agreeHybrid(hybrid, bytes, bytes)).rejects.toMatchObject(internal);
  });

  it('says why it failed from its exit code and message', async () => {
    const failing = (code: number) => provider(`printf '{"ok":false,"message":"why"}'; exit ${code}`);
    await expect(failing(1).agree(bytes, bytes)).rejects.toMatchObject({ code: 'auth-failed', message: /why/ });
    await expect(failing(2).agree(bytes, bytes)).rejects.toMatchObject({ code: 'cancelled' });
    await expect(failing(3).createHybridKey()).rejects.toMatchObject({ code: 'unavailable', message: /why/ });
    await expect(failing(4).agree(bytes, bytes)).rejects.toMatchObject({ code: 'internal' });
  });

  it('has a sentence for every reason the app asks with, and no others', () => {
    const source = readFileSync(join(import.meta.dirname, '../../../native/locret-key/main.swift'), 'utf8');
    const table = source.slice(
      source.indexOf('let reasons = ['),
      source.indexOf(']', source.indexOf('let reasons = [')),
    );
    expect([...table.matchAll(/^ {4}"([a-z-]+)":/gm)].map((match) => match[1])).toEqual([...AUTH_REASONS]);
  });
});
