import { spawn } from 'node:child_process';
import { AppError } from '../errors';

/** 'recovery' is the key pair rebuilt from recovery shares (recovery.ts); decodeKeyFile never accepts it. */
export type KeyProviderKind = 'secure-enclave' | 'software' | 'recovery';

/**
 * Which sentence the Touch ID sheet finishes "Locret is trying to …" with. The helper maps each name to
 * fixed text of its own, so nothing the app writes ever reaches the sheet.
 */
export type AuthReason = 'unlock' | 'open-sealed' | 'seal' | 'export' | 'export-sealed' | 'recovery-shares';

export interface KeyPair {
  /** Opaque handle to the private key. For the Secure Enclave, only this Mac's enclave can use it. */
  keyBlob: Buffer;
  /** Uncompressed P-256 point (65 bytes). */
  publicKey: Buffer;
}

/** A P-256 key and an ML-KEM-1024 key, made together with the same access control. */
export interface HybridKeyPair extends KeyPair {
  kemKeyBlob: Buffer;
  /** FIPS 203 encapsulation key (1568 bytes). */
  kemPublicKey: Buffer;
}

export interface HybridSecrets {
  sharedSecret: Buffer;
  kemSharedSecret: Buffer;
}

export interface KeyAgreementProvider {
  readonly kind: KeyProviderKind;
  createKey(): Promise<KeyPair>;
  /** ECDH between the private key in `keyBlob` and `peerPublicKey`; returns the 32-byte shared secret. */
  agree(keyBlob: Buffer, peerPublicKey: Buffer, signal?: AbortSignal, reason?: AuthReason): Promise<Buffer>;
  /** Rejects with 'unavailable' where the enclave has no ML-KEM (before macOS 26). */
  createHybridKey(): Promise<HybridKeyPair>;
  /** `agree`, plus ML-KEM decapsulation of `kemCiphertext`, behind one authentication where the system allows. */
  agreeHybrid(
    keys: Pick<HybridKeyPair, 'keyBlob' | 'kemKeyBlob'>,
    peerPublicKey: Buffer,
    kemCiphertext: Buffer,
    signal?: AbortSignal,
    reason?: AuthReason,
  ): Promise<HybridSecrets>;
}

/** A hybrid pair where the enclave has ML-KEM, else P-256 alone (before macOS 26). Creating one asks nothing. */
export async function newKeyPair(provider: KeyAgreementProvider): Promise<KeyPair | HybridKeyPair> {
  try {
    return await provider.createHybridKey();
  } catch (error) {
    if (error instanceof AppError && error.code === 'unavailable') return provider.createKey();
    throw error;
  }
}

const EXIT_CANCELLED = 2;
const EXIT_UNAVAILABLE = 3;
const EXIT_BAD_INPUT = 4;

interface HelperReply {
  ok: boolean;
  message?: string;
  keyBlob?: string;
  publicKey?: string;
  kemKeyBlob?: string;
  kemPublicKey?: string;
  sharedSecret?: string;
  kemSharedSecret?: string;
}

export class SecureEnclaveKeyProvider implements KeyAgreementProvider {
  readonly kind = 'secure-enclave';

  constructor(private readonly helperPath: string) {}

  async createKey(): Promise<KeyPair> {
    const reply = await this.run('create', null);
    if (!reply.keyBlob || !reply.publicKey) throw new AppError('internal', 'Key helper returned no key');
    return { keyBlob: Buffer.from(reply.keyBlob, 'base64'), publicKey: Buffer.from(reply.publicKey, 'base64') };
  }

  async agree(
    keyBlob: Buffer,
    peerPublicKey: Buffer,
    signal?: AbortSignal,
    reason: AuthReason = 'unlock',
  ): Promise<Buffer> {
    const request = Buffer.from(
      JSON.stringify({
        keyBlob: keyBlob.toString('base64'),
        peerPublicKey: peerPublicKey.toString('base64'),
        reason,
      }),
    );
    const reply = await this.run('agree', request, signal);
    if (!reply.sharedSecret) throw new AppError('internal', 'Key helper returned no shared secret');
    return Buffer.from(reply.sharedSecret, 'base64');
  }

  async createHybridKey(): Promise<HybridKeyPair> {
    const reply = await this.run('create-hybrid', null);
    if (!reply.keyBlob || !reply.publicKey || !reply.kemKeyBlob || !reply.kemPublicKey) {
      throw new AppError('internal', 'Key helper returned no key');
    }
    return {
      keyBlob: Buffer.from(reply.keyBlob, 'base64'),
      publicKey: Buffer.from(reply.publicKey, 'base64'),
      kemKeyBlob: Buffer.from(reply.kemKeyBlob, 'base64'),
      kemPublicKey: Buffer.from(reply.kemPublicKey, 'base64'),
    };
  }

  async agreeHybrid(
    keys: Pick<HybridKeyPair, 'keyBlob' | 'kemKeyBlob'>,
    peerPublicKey: Buffer,
    kemCiphertext: Buffer,
    signal?: AbortSignal,
    reason: AuthReason = 'unlock',
  ): Promise<HybridSecrets> {
    const request = Buffer.from(
      JSON.stringify({
        keyBlob: keys.keyBlob.toString('base64'),
        peerPublicKey: peerPublicKey.toString('base64'),
        kemKeyBlob: keys.kemKeyBlob.toString('base64'),
        kemCiphertext: kemCiphertext.toString('base64'),
        reason,
      }),
    );
    const reply = await this.run('agree-hybrid', request, signal);
    if (!reply.sharedSecret || !reply.kemSharedSecret) {
      throw new AppError('internal', 'Key helper returned no shared secret');
    }
    return {
      sharedSecret: Buffer.from(reply.sharedSecret, 'base64'),
      kemSharedSecret: Buffer.from(reply.kemSharedSecret, 'base64'),
    };
  }

  private run(
    command: 'create' | 'agree' | 'create-hybrid' | 'agree-hybrid',
    stdin: Buffer | null,
    signal?: AbortSignal,
  ): Promise<HelperReply> {
    return new Promise((resolve, reject) => {
      // An empty environment: the helper needs nothing from ours, and secrets never travel this way.
      const child = spawn(this.helperPath, [command], { env: {}, stdio: ['pipe', 'pipe', 'ignore'], signal });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', (error) => {
        if (error.name === 'AbortError') reject(new AppError('cancelled', 'Unlock was interrupted'));
        else reject(new AppError('unavailable', `Key helper could not start: ${error.message}`));
      });
      child.on('close', (code) => {
        const output = Buffer.concat(chunks);
        chunks.forEach((chunk) => {
          chunk.fill(0);
        });
        let reply: HelperReply;
        try {
          reply = JSON.parse(output.toString('utf8')) as HelperReply;
        } catch {
          reply = { ok: false };
        } finally {
          output.fill(0);
        }
        if (code === 0 && reply.ok) return resolve(reply);
        const detail = reply.message ?? `exit code ${code}`;
        if (code === EXIT_CANCELLED) reject(new AppError('cancelled', 'Touch ID was cancelled'));
        else if (code === EXIT_UNAVAILABLE)
          reject(new AppError('unavailable', `Secure Enclave unavailable: ${detail}`));
        else if (code === EXIT_BAD_INPUT) reject(new AppError('internal', `Key helper rejected its input: ${detail}`));
        else if (signal?.aborted) reject(new AppError('cancelled', 'Unlock was interrupted'));
        else reject(new AppError('auth-failed', `Secure Enclave refused: ${detail}`));
      });
      if (stdin) child.stdin.end(stdin);
      else child.stdin.end();
    });
  }
}
