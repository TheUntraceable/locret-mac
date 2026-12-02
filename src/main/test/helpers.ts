import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { AppError } from '../errors';
import type { KeyAgreementProvider } from '../vault/key-provider';
import { softwareKeyProvider } from '../vault/software-key';

/** A fresh private directory per test, removed afterwards; never the real or dev data directory. */
export function tempDirs(): () => string {
  const created: string[] = [];
  afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const dir = mkdtempSync(join(tmpdir(), 'locret-test-'));
    created.push(dir);
    return dir;
  };
}

/** Stands in for the Secure Enclave without ever reaching it: agreement always fails as if the user cancelled. */
export const cancellingEnclave: KeyAgreementProvider = {
  kind: 'secure-enclave',
  createKey: () => Promise.reject(new AppError('cancelled', 'cancelled')),
  agree: () => Promise.reject(new AppError('cancelled', 'cancelled')),
  createHybridKey: () => Promise.reject(new AppError('cancelled', 'cancelled')),
  agreeHybrid: () => Promise.reject(new AppError('cancelled', 'cancelled')),
};

/** The software key on a Mac before macOS 26, whose enclave has no ML-KEM: only version 1 key files. */
export const noKemProvider: KeyAgreementProvider = {
  ...softwareKeyProvider,
  createHybridKey: () => Promise.reject(new AppError('unavailable', 'ML-KEM in the Secure Enclave needs macOS 26')),
};
