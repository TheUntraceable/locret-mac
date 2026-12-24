import { createECDH, createHash, hkdfSync, randomBytes, randomFillSync, randomInt, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { type Id, RECOVERY_PRESETS, type RecoveryDraft, type RecoveryInfo } from '../../shared/types';
import { AppError } from '../errors';
import { writePrivateFile } from '../private-files';
import type { VaultDatabase } from './database';
import type { KeyAgreementProvider } from './key-provider';
import { readSealKey } from './seal';
import {
  combineShares,
  encodeShare,
  KIT_ID_BYTES,
  readShare,
  readShares,
  SECRET_BYTES,
  sameDigest,
  shareDigest,
  splitSecret,
} from './shares';
import type { Vault, VaultFiles } from './vault';
import { describeKeyFile, type KeyFileV2, MASTER_KEY_BYTES, unwrapMasterKey, wrapMasterKey } from './wrap';

const P256_ORDER = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex');
const P256_LABEL = Buffer.from('locret/recovery/v1/p256');
const KEM_LABEL = Buffer.from('locret/recovery/v1/ml-kem-1024');
const KEM_SEED_BYTES = 64;
const POINT_BYTES = 65;
const KEM_PUBLIC_KEY_BYTES = 1568;
const CHECK_BYTES = 16;
const SLOT_FORMAT = 'locret-recovery';
const SLOT_VERSION = 1;
/** vault.db's record of the slot made for it, so a vault.recovery put there by anyone else is never acted on. */
const SLOT_META = 'recovery_slot';

export interface RecoveryPublicKeys {
  publicKey: Buffer;
  kemPublicKey: Buffer;
}

interface RecoveryKeys extends RecoveryPublicKeys {
  privateKey: Buffer;
  kemSecretKey: Uint8Array;
}

type Wrap = Pick<KeyFileV2, 'ephemeralPublicKey' | 'kemCiphertext' | 'nonce' | 'wrappedKey' | 'tag'>;

/** A wrap to the recovery key, with a check value that says, without opening it, which key it holds. */
interface SlotWrap {
  check: Buffer;
  wrap: Wrap;
}

/** vault.recovery: nothing in it is secret. */
export interface RecoverySlot extends RecoveryPublicKeys {
  kitId: Buffer;
  threshold: number;
  shares: number;
  createdAt: number;
  vault: SlotWrap;
  seal: SlotWrap | null;
}

/**
 * The recovery key pair, a function of the recovery secret R alone, so the same shares give the same keys
 * on any Mac and in any later version. HKDF-SHA256 with R as the key (uniformly random, so no salt):
 *   P-256: the first 32-byte output, info "locret/recovery/v1/p256" ‖ counter byte 0, 1, …, that lies in
 *          [1, n-1] (rejection sampling as in FIPS 186-5 A.2.2; a second try happens with odds of 2^-32)
 *   ML-KEM-1024: KeyGen from the 64-byte seed d ‖ z, info "locret/recovery/v1/ml-kem-1024"
 * Changing any of this orphans every share already written down; recovery.test.ts pins a vector.
 */
export function deriveRecoveryKeys(secret: Buffer): RecoveryKeys {
  let privateKey: Buffer | null = null;
  for (let counter = 0; !privateKey; counter++) {
    const candidate = hkdf(secret, Buffer.concat([P256_LABEL, Buffer.from([counter])]), 32);
    if (candidate.some((byte) => byte !== 0) && Buffer.compare(candidate, P256_ORDER) < 0) privateKey = candidate;
    else candidate.fill(0);
  }
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  const seed = hkdf(secret, KEM_LABEL, KEM_SEED_BYTES);
  const kem = ml_kem1024.keygen(seed);
  seed.fill(0);
  return {
    privateKey,
    publicKey: ecdh.getPublicKey(),
    kemSecretKey: kem.secretKey,
    kemPublicKey: Buffer.from(kem.publicKey),
  };
}

/** Opens a slot's wraps with the private keys the shares rebuilt; no file or blob is involved. */
function recoveryProvider(keys: RecoveryKeys): Pick<KeyAgreementProvider, 'kind' | 'agree' | 'agreeHybrid'> {
  const agree = (peer: Buffer) => {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(keys.privateKey);
    return ecdh.computeSecret(peer);
  };
  return {
    kind: 'recovery',
    agree: async (_keyBlob, peer) => agree(peer),
    agreeHybrid: async (_keys, peer, kemCiphertext) => {
      const kem = ml_kem1024.decapsulate(kemCiphertext, keys.kemSecretKey);
      return { sharedSecret: agree(peer), kemSharedSecret: Buffer.from(kem.buffer, kem.byteOffset, kem.byteLength) };
    },
  };
}

function zero(keys: RecoveryKeys): void {
  keys.privateKey.fill(0);
  keys.kemSecretKey.fill(0);
}

function hkdf(key: Buffer, info: Buffer, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), info, length));
}

/**
 * One-way, and keyed to the set: HKDF-SHA256(key, info "locret/recovery-check/v1/<purpose>\0" ‖ kit id),
 * 16 bytes. Says whether a wrap holds the key the vault has now without anything being unwrapped.
 */
function checkValue(key: Buffer, kitId: Buffer, purpose: 'vault' | 'seal'): Buffer {
  return hkdf(key, Buffer.concat([Buffer.from(`locret/recovery-check/v1/${purpose}\0`), kitId]), CHECK_BYTES);
}

/** The hybrid wrap of wrap.ts, to the recovery key, under its own purpose label and provider name. */
function slotWrap(keys: RecoveryPublicKeys, kitId: Buffer, key: Buffer, purpose: 'vault' | 'seal'): SlotWrap {
  const file = wrapMasterKey(
    key,
    'recovery',
    { keyBlob: Buffer.alloc(0), kemKeyBlob: Buffer.alloc(0), ...keys },
    `recovery-${purpose}`,
  ) as KeyFileV2;
  const { ephemeralPublicKey, kemCiphertext, nonce, wrappedKey, tag } = file;
  return {
    check: checkValue(key, kitId, purpose),
    wrap: { ephemeralPublicKey, kemCiphertext, nonce, wrappedKey, tag },
  };
}

function keyFileOf(slot: RecoverySlot, wrap: Wrap): KeyFileV2 {
  return {
    version: 2,
    provider: 'recovery',
    keyBlob: Buffer.alloc(0),
    kemKeyBlob: Buffer.alloc(0),
    providerPublicKey: slot.publicKey,
    kemPublicKey: slot.kemPublicKey,
    ...wrap,
  };
}

/** Drops that record, so no vault.recovery is trusted. */
export function forgetSlot(db: VaultDatabase): void {
  db.prepare('DELETE FROM meta WHERE key = ?').run(SLOT_META);
}

/** Records in the vault the slot made for it; a slot that does not match the record is never wrapped to. */
function recordSlot(db: VaultDatabase, slot: RecoverySlot): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
    SLOT_META,
    slotIdentity(slot),
  );
}

/** SHA-256 over every field that says which set this is; vault.db keeps it under SLOT_META. */
function slotIdentity(slot: RecoverySlot): string {
  const header = Buffer.alloc(10);
  header.writeUInt8(slot.threshold, 0);
  header.writeUInt8(slot.shares, 1);
  header.writeBigUInt64BE(BigInt(slot.createdAt), 2);
  return createHash('sha256')
    .update('locret/recovery-slot/v1\0')
    .update(slot.kitId)
    .update(header)
    .update(slot.publicKey)
    .update(slot.kemPublicKey)
    .digest('hex');
}

const formatKit = (kitId: Buffer) =>
  kitId
    .toString('hex')
    .toUpperCase()
    .replace(/^(.{4})/, '$1-');

export function encodeSlot(slot: RecoverySlot): string {
  const b64 = (buffer: Buffer) => buffer.toString('base64');
  const wrap = ({ check, wrap: w }: SlotWrap) => ({
    check: b64(check),
    ephemeralPublicKey: b64(w.ephemeralPublicKey),
    kemCiphertext: b64(w.kemCiphertext),
    nonce: b64(w.nonce),
    wrappedKey: b64(w.wrappedKey),
    tag: b64(w.tag),
  });
  return `${JSON.stringify(
    {
      format: SLOT_FORMAT,
      version: SLOT_VERSION,
      kitId: slot.kitId.toString('hex'),
      threshold: slot.threshold,
      shares: slot.shares,
      createdAt: slot.createdAt,
      publicKey: b64(slot.publicKey),
      kemPublicKey: b64(slot.kemPublicKey),
      vaultKey: wrap(slot.vault),
      sealKey: slot.seal ? wrap(slot.seal) : null,
    },
    null,
    2,
  )}\n`;
}

export function decodeSlot(text: string): RecoverySlot {
  const damaged = () => new AppError('corrupt', 'The recovery file is damaged.');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw damaged();
  }
  if (typeof raw !== 'object' || raw === null) throw damaged();
  const record = raw as Record<string, unknown>;
  if (record.format !== SLOT_FORMAT) throw damaged();
  if (record.version !== SLOT_VERSION) {
    throw new AppError('corrupt', 'The recovery file was made by a newer version of Locret.');
  }
  const bytes = (from: Record<string, unknown>, field: string, length: number): Buffer => {
    const value = from[field];
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw damaged();
    const buffer = Buffer.from(value, 'base64');
    if (buffer.length !== length) throw damaged();
    return buffer;
  };
  const wrap = (value: unknown): SlotWrap => {
    if (typeof value !== 'object' || value === null) throw damaged();
    const from = value as Record<string, unknown>;
    return {
      check: bytes(from, 'check', CHECK_BYTES),
      wrap: {
        ephemeralPublicKey: bytes(from, 'ephemeralPublicKey', POINT_BYTES),
        kemCiphertext: bytes(from, 'kemCiphertext', KEM_PUBLIC_KEY_BYTES),
        nonce: bytes(from, 'nonce', 12),
        wrappedKey: bytes(from, 'wrappedKey', MASTER_KEY_BYTES),
        tag: bytes(from, 'tag', 16),
      },
    };
  };
  const { kitId, threshold, shares, createdAt } = record;
  const counts =
    Number.isInteger(threshold) &&
    Number.isInteger(shares) &&
    (threshold as number) >= 2 &&
    (shares as number) >= (threshold as number) &&
    (shares as number) <= 15;
  if (typeof kitId !== 'string' || !/^[0-9a-f]{8}$/.test(kitId) || !counts) throw damaged();
  if (!Number.isSafeInteger(createdAt) || (createdAt as number) < 0) throw damaged();
  return {
    kitId: Buffer.from(kitId, 'hex'),
    threshold: threshold as number,
    shares: shares as number,
    createdAt: createdAt as number,
    publicKey: bytes(record, 'publicKey', POINT_BYTES),
    kemPublicKey: bytes(record, 'kemPublicKey', KEM_PUBLIC_KEY_BYTES),
    vault: wrap(record.vaultKey),
    seal: record.sealKey === null ? null : wrap(record.sealKey),
  };
}

/** Null when there is none; throws if it is damaged. */
export function readSlot(files: Pick<VaultFiles, 'recovery'>): RecoverySlot | null {
  let text: string;
  try {
    text = readFileSync(files.recovery, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw new AppError('corrupt', 'The recovery file could not be read.');
  }
  return decodeSlot(text);
}

interface Draft extends RecoveryPublicKeys {
  id: Id;
  session: number;
  kitId: Buffer;
  threshold: number;
  shares: number;
  createdAt: number;
  seal: SlotWrap | null;
  confirm: { number: number; digest: Buffer };
}

export interface RecoveryOptions {
  vault: Pick<Vault, 'files' | 'database' | 'session' | 'withMasterKey' | 'recover' | 'confirmOwner' | 'rotate'>;
  /** The seal secret behind its own Touch ID check, or null if nothing was ever sealed. The caller zeroes it. */
  sealSecret: () => Promise<Buffer | null>;
}

/**
 * Recovery shares: a LUKS-style key slot. A random recovery secret R is split into shares and zeroed;
 * only the public half of the key pair R derives is kept, in vault.recovery, with the master key (and
 * the seal secret, once there is one) wrapped to it. Being public-key wraps, they are made again without
 * R whenever the vault's keys change, so the shares keep opening the vault until they are replaced.
 */
export class Recovery {
  #draft: Draft | null = null;

  constructor(private readonly options: RecoveryOptions) {}

  /** For the lock screen: how many shares open the vault, or null without a usable slot. */
  threshold(): number | null {
    try {
      return readSlot(this.#files())?.threshold ?? null;
    } catch {
      return null;
    }
  }

  info(): RecoveryInfo | null {
    let slot: RecoverySlot | null;
    try {
      slot = readSlot(this.#files());
    } catch {
      return { state: 'unrecognised' };
    }
    if (!slot) return null;
    if (!this.#trusted(slot)) return { state: 'unrecognised' };
    const sealed = readSealKey(this.options.vault.database) ? (slot.seal ? 'covered' : 'pending') : 'none';
    return {
      state: 'ready',
      threshold: slot.threshold,
      shares: slot.shares,
      createdAt: slot.createdAt,
      kitId: formatKit(slot.kitId),
      key: describeKeyFile(keyFileOf(slot, slot.vault.wrap), 'recovery-vault'),
      sealed,
    };
  }

  /** Makes R and its shares, and zeroes R; nothing is stored until `confirm`. */
  async create(request: unknown): Promise<RecoveryDraft> {
    const preset = RECOVERY_PRESETS.find(
      (candidate) =>
        typeof request === 'object' &&
        request !== null &&
        (request as { threshold?: unknown }).threshold === candidate.threshold &&
        (request as { shares?: unknown }).shares === candidate.shares,
    );
    if (!preset) throw new AppError('invalid-request', 'Choose 2 of 3 or 3 of 5 shares.');
    const { vault } = this.options;
    const session = vault.session;
    this.#draft = null;
    // Touch ID either way, once: shares open the vault for good, so an open vault is not enough to make them.
    const sealSecret = await this.options.sealSecret();
    if (!sealSecret) {
      await vault.confirmOwner(
        'recovery-shares',
        'No shares were made: Touch ID is needed to make another way into the vault.',
      );
    }
    const secret = randomFillSync(Buffer.alloc(SECRET_BYTES));
    let keys: RecoveryKeys | null = null;
    try {
      keys = deriveRecoveryKeys(secret);
      const publicKeys = { publicKey: keys.publicKey, kemPublicKey: keys.kemPublicKey };
      const kitId = randomBytes(KIT_ID_BYTES);
      const shares = await splitSecret(secret, kitId, preset);
      const confirmNumber = randomInt(1, preset.shares + 1);
      const confirmShare = shares[confirmNumber - 1];
      if (!confirmShare) throw new AppError('internal', 'No share to confirm');
      const digest = shareDigest(confirmShare);
      const words = shares.map((share) => {
        const encoded = encodeShare(share);
        share.point.fill(0);
        return encoded;
      });
      if (vault.session !== session) throw new AppError('locked', 'The vault is locked');
      const id = randomUUID();
      this.#draft = {
        id,
        session,
        kitId,
        ...preset,
        ...publicKeys,
        createdAt: Date.now(),
        seal: sealSecret ? slotWrap(publicKeys, kitId, sealSecret, 'seal') : null,
        confirm: { number: confirmNumber, digest },
      };
      return {
        draftId: id,
        kitId: formatKit(kitId),
        threshold: preset.threshold,
        shares: words.map((list, index) => ({ number: index + 1, words: list })),
        confirmNumber,
        coversSealed: sealSecret !== null,
      };
    } finally {
      secret.fill(0);
      sealSecret?.fill(0);
      if (keys) zero(keys);
    }
  }

  /** A share of the draft as a text file: its name and contents. */
  shareFile(request: unknown): { name: string; text: string } {
    const { draft, text } = this.#draftRequest(request);
    const share = readShare(text, 'That share');
    try {
      if (!share.kitId.equals(draft.kitId)) throw new AppError('invalid-request', 'That share isn’t one of these.');
      const words = encodeShare(share);
      const kit = formatKit(draft.kitId);
      const rows = Array.from({ length: Math.ceil(words.length / 3) }, (_, row) =>
        [row, row + 11, row + 22]
          .filter((index) => index < words.length)
          .map((index) => `${String(index + 1).padStart(2)} ${(words[index] ?? '').padEnd(10)}`)
          .join('  ')
          .trimEnd(),
      );
      return {
        name: `Locret recovery share ${share.number} of ${draft.shares} (${kit}).txt`,
        text: [
          `Locret recovery share ${share.number} of ${draft.shares}`,
          `Set ${kit}, made ${new Date(draft.createdAt).toISOString().slice(0, 10)}`,
          '',
          `Any ${draft.threshold} of the ${draft.shares} shares in this set, with a copy of the Locret vault folder,`,
          'open the vault without Touch ID, sealed chats included. This share alone reveals',
          'nothing. Keep each share in a different place.',
          '',
          ...rows,
          '',
        ].join('\n'),
      };
    } finally {
      share.point.fill(0);
    }
  }

  /**
   * Writes the slot once the owner has typed back the share the draft asked for. Shares it replaces are
   * retired by rotating the master key (one Touch ID, and the vault locks on the way): the old shares with
   * an old copy of vault.recovery still give the old master key, which must open nothing written since.
   */
  async confirm(request: unknown): Promise<{ info: RecoveryInfo; rotated: boolean }> {
    const { draft, text } = this.#draftRequest(request);
    const share = readShare(text, 'That share');
    const digest = shareDigest(share);
    share.point.fill(0);
    const asked = draft.confirm.number;
    if (!share.kitId.equals(draft.kitId)) {
      throw new AppError(
        'invalid-request',
        `That share is from another set. Type share ${asked} of the ones just shown.`,
      );
    }
    if (share.number !== asked)
      throw new AppError('invalid-request', `That’s share ${share.number}. Type share ${asked}.`);
    if (!sameDigest(digest, draft.confirm.digest)) {
      throw new AppError('invalid-request', `That doesn’t match share ${asked}. Check it against your copy.`);
    }
    const { vault } = this.options;
    const slotFor = (masterKey: Buffer): RecoverySlot => ({
      kitId: draft.kitId,
      threshold: draft.threshold,
      shares: draft.shares,
      createdAt: draft.createdAt,
      publicKey: draft.publicKey,
      kemPublicKey: draft.kemPublicKey,
      vault: slotWrap(draft, draft.kitId, masterKey, 'vault'),
      seal: draft.seal,
    });
    const rotated = this.#recorded();
    if (rotated) {
      await vault.rotate((copy, masterKey) => {
        const slot = slotFor(masterKey);
        recordSlot(copy, slot);
        return encodeSlot(slot);
      });
    } else {
      const slot = vault.withMasterKey(slotFor);
      // The file before the record: a crash between them leaves a slot the new shares open, which the
      // Security page shows as unrecognised; the other order would leave shares that open nothing.
      writePrivateFile(this.#files().recovery, encodeSlot(slot));
      recordSlot(vault.database, slot);
    }
    this.#draft = null;
    const info = this.info();
    if (!info) throw new AppError('internal', 'The recovery file was not written');
    return { info, rotated };
  }

  /** Whether the shares rebuild the key in this vault's slot. Nothing is unwrapped. */
  async check(request: unknown): Promise<RecoveryInfo> {
    const slot = this.#trustedSlot();
    zero(await this.#rebuild(request, slot));
    const info = this.info();
    if (!info) throw new AppError('not-found', 'This vault has no recovery shares.');
    return info;
  }

  /**
   * Retires the shares, rotating the master key as `confirm` does when it replaces them. A file this vault
   * has no record of is only deleted: no shares of its own were ever made. Returns whether it rotated.
   */
  async remove(): Promise<boolean> {
    if (!this.#recorded()) {
      rmSync(this.#files().recovery, { force: true });
      return false;
    }
    await this.options.vault.rotate((copy) => {
      forgetSlot(copy);
      return null;
    });
    return true;
  }

  /** While locked: the vault opened with the shares, then kept on this Mac (Vault.recover). */
  async recover(request: unknown): Promise<void> {
    const slot = readSlot(this.#files());
    if (!slot) throw new AppError('not-found', 'This vault has no recovery shares.');
    const keys = await this.#rebuild(request, slot);
    try {
      await this.options.vault.recover(async () => {
        const provider = recoveryProvider(keys);
        const masterKey = await unwrapMasterKey(
          keyFileOf(slot, slot.vault.wrap),
          provider,
          undefined,
          'recovery-vault',
        );
        if (!slot.seal) return { masterKey, sealSecret: null };
        try {
          const file = keyFileOf(slot, slot.seal.wrap);
          return { masterKey, sealSecret: await unwrapMasterKey(file, provider, undefined, 'recovery-seal') };
        } catch (error) {
          masterKey.fill(0);
          throw error;
        }
      });
    } finally {
      zero(keys);
    }
  }

  /**
   * Run on every unlock: if the master key changed since the slot's wrap was made (a rotation, or a crash
   * between a swap and this write), the wrap is made again, so the same shares keep opening the vault.
   */
  heal(): void {
    this.#refresh('vault', (use) => this.options.vault.withMasterKey(use));
  }

  /** Run whenever SealedChats has the seal secret in hand: the slot gains, or catches up with, its wrap. */
  coverSeal(secret: Buffer): void {
    this.#refresh('seal', (use) => use(secret));
  }

  onLock(): void {
    this.#draft = null;
  }

  #refresh(purpose: 'vault' | 'seal', withKey: (use: (key: Buffer) => SlotWrap | null) => SlotWrap | null): void {
    try {
      const slot = readSlot(this.#files());
      if (!slot || !this.#trusted(slot)) return;
      const current = slot[purpose];
      const fresh = withKey((key) =>
        current && sameDigest(current.check, checkValue(key, slot.kitId, purpose))
          ? null
          : slotWrap(slot, slot.kitId, key, purpose),
      );
      if (fresh) writePrivateFile(this.#files().recovery, encodeSlot({ ...slot, [purpose]: fresh }));
    } catch (error) {
      // The vault is open and the chat sealed either way; the next unlock or seal tries again.
      console.error('Could not bring the recovery file up to date', error);
    }
  }

  async #rebuild(request: unknown, slot: RecoverySlot): Promise<RecoveryKeys> {
    const texts = typeof request === 'object' && request !== null ? (request as { shares?: unknown }).shares : null;
    const secret = await combineShares(readShares(texts, slot));
    let keys: RecoveryKeys;
    try {
      keys = deriveRecoveryKeys(secret);
    } finally {
      secret.fill(0);
    }
    if (!keys.publicKey.equals(slot.publicKey) || !keys.kemPublicKey.equals(slot.kemPublicKey)) {
      zero(keys);
      throw new AppError(
        'auth-failed',
        'These shares don’t open this vault’s recovery file. Check each against your copy.',
      );
    }
    return keys;
  }

  #trusted(slot: RecoverySlot): boolean {
    return this.#record() === slotIdentity(slot);
  }

  /** Whether shares were made for this vault, whatever has become of vault.recovery since. */
  #recorded(): boolean {
    return this.#record() !== null;
  }

  #record(): string | null {
    const row = this.options.vault.database.prepare('SELECT value FROM meta WHERE key = ?').get(SLOT_META) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  #trustedSlot(): RecoverySlot {
    const slot = readSlot(this.#files());
    if (!slot) throw new AppError('not-found', 'This vault has no recovery shares.');
    if (!this.#trusted(slot)) {
      throw new AppError('corrupt', 'The recovery file wasn’t made for this vault as it is now. Make new shares.');
    }
    return slot;
  }

  #draftRequest(request: unknown): { draft: Draft; text: string } {
    const { draftId, share } = (typeof request === 'object' && request !== null ? request : {}) as {
      draftId?: unknown;
      share?: unknown;
    };
    const draft = this.#draft;
    if (!draft || draft.id !== draftId || draft.session !== this.options.vault.session) {
      throw new AppError('not-found', 'These shares are no longer waiting to be saved. Start again.');
    }
    if (typeof share !== 'string' || share.length > 2000)
      throw new AppError('invalid-request', 'Type the share’s words.');
    return { draft, text: share };
  }

  #files(): VaultFiles {
    return this.options.vault.files;
  }
}
