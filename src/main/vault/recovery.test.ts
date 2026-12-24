import { createECDH, createHash } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { describe, expect, it } from 'vitest';
import type { RequestChannel, RequestOf } from '../../shared/contract';
import type { RecoveryDraft, VaultReplaced } from '../../shared/types';
import { AppError } from '../errors';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { openVaultDatabase } from './database';
import type { AuthReason, KeyAgreementProvider } from './key-provider';
import { decodeSlot, deriveRecoveryKeys, encodeSlot, Recovery, readSlot } from './recovery';
import { readSealKey } from './seal';
import { combineShares, readShares } from './shares';
import { softwareKeyProvider } from './software-key';
import { exportVault } from './transfer';
import { keySwapSteps, Vault, vaultFiles } from './vault';
import { decodeKeyFile, encodeKeyFile, unwrapMasterKey, wrapMasterKey } from './wrap';

const tempDir = tempDirs();
type Harness = Awaited<ReturnType<typeof chatHarness>>;
const MARK = 'QUIETHERON';
const listing = (dir: string) => readdirSync(dir).sort();

/** As the vault's key provider does, but with the keys a recovery secret derives. */
function providerFor(secret: Buffer): Pick<KeyAgreementProvider, 'kind' | 'agree' | 'agreeHybrid'> {
  const keys = deriveRecoveryKeys(secret);
  const agree = (peer: Buffer) => {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(keys.privateKey);
    return ecdh.computeSecret(peer);
  };
  return {
    kind: 'recovery',
    agree: async (_blob, peer) => agree(peer),
    agreeHybrid: async (_keys, peer, ciphertext) => ({
      sharedSecret: agree(peer),
      kemSharedSecret: Buffer.from(ml_kem1024.decapsulate(ciphertext, keys.kemSecretKey)),
    }),
  };
}

/** Makes shares through the handlers and types back the one asked for; returns them as words. */
async function makeShares(h: Harness, preset = { threshold: 2, shares: 3 }, replacing = false): Promise<RecoveryDraft> {
  const draft = await h.call('recovery:create', preset);
  const asked = draft.shares[draft.confirmNumber - 1];
  if (!asked) throw new Error('no share asked for');
  const request = { draftId: draft.draftId, share: asked.words.join(' ') };
  if (replacing) await locking(h, 'recovery:confirm', request, 'shares-replaced');
  else await h.call('recovery:confirm', request);
  return draft;
}

/** A call that rotates the key: the vault locks on the way, so the reply is withheld and the next status tells. */
async function locking<C extends RequestChannel>(h: Harness, channel: C, request: RequestOf<C>, told: VaultReplaced) {
  expect((await h.refused(channel, request)).code).toBe('locked');
  expect(h.vault.state).toBe('unlocked');
  expect(await h.call('vault:status')).toMatchObject({ replaced: told });
}

const texts = (draft: RecoveryDraft, numbers: number[]) =>
  numbers.map((number) => draft.shares[number - 1]?.words.join(' ') ?? '');

const one = (draft: RecoveryDraft, number: number) => draft.shares[number - 1]?.words.join(' ') ?? '';

async function rebuiltSecret(draft: RecoveryDraft): Promise<Buffer> {
  const kitId = Buffer.from(draft.kitId.replace('-', ''), 'hex');
  return combineShares(readShares(texts(draft, [1, 2]), { kitId, threshold: draft.threshold }));
}

/**
 * Another Mac: vault.key replaced by one a different software key made, for another vault, so it
 * unwraps a master key that does not open this vault.db, and unlock fails as it would on a new Mac.
 */
async function moveToNewMac(h: Harness): Promise<string> {
  h.vault.lock();
  copyFileSync(await foreignKeyFile(), h.vault.files.keyFile);
  await expect(h.vault.unlock()).rejects.toMatchObject({ code: 'corrupt' });
  return readFileSync(h.vault.files.keyFile, 'utf8');
}

async function foreignKeyFile(): Promise<string> {
  const other = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
  await other.create();
  other.lock();
  return other.files.keyFile;
}

async function sealedChat(h: Harness): Promise<string> {
  const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, sealed: true });
  h.runtime.next().content(`${MARK} sealed reply`).done();
  const started = await h.call('messages:send', { chatId: chat.id, content: `${MARK} sealed`, attachmentIds: [] });
  await h.finished(started.generationId);
  await h.call('sealed:close');
  return chat.id;
}

/** Records every reason Touch ID was asked for; `refuse` makes that reason's check fail as a cancel. */
function askingProvider(refuse?: AuthReason) {
  const reasons: AuthReason[] = [];
  const provider: KeyAgreementProvider = {
    ...softwareKeyProvider,
    agreeHybrid: async (keys, peer, ciphertext, signal, reason = 'unlock') => {
      reasons.push(reason);
      if (reason === refuse) throw new AppError('cancelled', 'Touch ID was cancelled');
      return softwareKeyProvider.agreeHybrid(keys, peer, ciphertext, signal, reason);
    },
  };
  return { provider, reasons };
}

describe('the recovery key', () => {
  it('derives the same key pair from the same secret, now and in every later version', () => {
    const secret = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    const keys = deriveRecoveryKeys(secret);
    expect(keys.privateKey.toString('hex')).toBe('fe36d1b88a9645dacb1da84fa5bcbe0aba3df94b1d22fbb55be11721a3960a18');
    expect(keys.publicKey.toString('hex')).toBe(
      '04a814de5f891bc697c565ec9b826afd82e26b992fa8b3ca4062d610db6e1ebc442b529f34815c408708f6962921ee2fd5fe8ddf0ceaaa7b736f80be3c3811daa7',
    );
    expect(createHash('sha256').update(keys.kemPublicKey).digest('hex')).toBe(
      'de3bceb57d2a135cabe1c6310c9fd7ddc858bc9a69d17cf1d4fc9f6d4ea6c42f',
    );
    expect(deriveRecoveryKeys(secret).kemSecretKey).toEqual(keys.kemSecretKey);
  });

  it('wraps that never open as a vault or seal key, and vault and seal wraps that never open as recovery ones', async () => {
    const secret = Buffer.alloc(32, 7);
    const derived = deriveRecoveryKeys(secret);
    const recovery = providerFor(secret);
    const recoveryKeys = { keyBlob: Buffer.alloc(0), kemKeyBlob: Buffer.alloc(0), ...derived };
    const masterKey = Buffer.alloc(32, 9);
    const wrapped = wrapMasterKey(masterKey, 'recovery', recoveryKeys, 'recovery-vault');
    expect((await unwrapMasterKey(wrapped, recovery, undefined, 'recovery-vault')).equals(masterKey)).toBe(true);
    for (const purpose of ['vault', 'seal', 'recovery-seal'] as const) {
      await expect(unwrapMasterKey(wrapped, recovery, undefined, purpose)).rejects.toMatchObject({ code: 'corrupt' });
    }
    // Relabelled as a software key file, it names a provider that cannot open it, and derives another key.
    const relabelled = { ...wrapped, provider: 'software' } as const;
    await expect(unwrapMasterKey(relabelled, recovery, undefined, 'recovery-vault')).rejects.toMatchObject({
      code: 'corrupt',
    });
    // vault.key never decodes as a recovery wrap.
    const text = encodeKeyFile(wrapped);
    expect(() => decodeKeyFile(text)).toThrow(/unknown key provider/);

    // A vault or seal wrap made to the recovery public keys, under their own labels, opens as neither.
    for (const purpose of ['vault', 'seal'] as const) {
      const other = wrapMasterKey(masterKey, 'recovery', recoveryKeys, purpose);
      await expect(unwrapMasterKey(other, recovery, undefined, 'recovery-vault')).rejects.toMatchObject({
        code: 'corrupt',
      });
      await expect(unwrapMasterKey(other, recovery, undefined, 'recovery-seal')).rejects.toMatchObject({
        code: 'corrupt',
      });
    }
    // And a real vault.key is refused by the recovery provider before anything is derived.
    const keyFile = wrapMasterKey(masterKey, 'software', await softwareKeyProvider.createHybridKey());
    await expect(unwrapMasterKey(keyFile, recovery, undefined, 'recovery-vault')).rejects.toThrow(
      /locked with a software key, not a recovery key/,
    );
  });
});

describe('recovery shares', { timeout: 60_000 }, () => {
  it('are written only once a share is typed back, owner-only, and check out against the slot', async () => {
    const h = await chatHarness(tempDir());
    expect((await h.call('vault:info')).recovery).toBeNull();
    const draft = await h.call('recovery:create', { threshold: 2, shares: 3 });
    expect(draft.shares.map((share) => share.words.length)).toEqual([33, 33, 33]);
    expect(draft.confirmNumber).toBeGreaterThanOrEqual(1);
    expect(existsSync(h.vault.files.recovery)).toBe(false);

    const asked = draft.confirmNumber;
    const another = asked === 1 ? 2 : 1;
    expect((await h.refused('recovery:confirm', { draftId: draft.draftId, share: one(draft, another) })).message).toBe(
      `That’s share ${another}. Type share ${asked}.`,
    );
    const typo = one(draft, asked)?.split(' ') ?? [];
    typo[4] = typo[4] === 'zoo' ? 'zone' : 'zoo';
    expect((await h.refused('recovery:confirm', { draftId: draft.draftId, share: typo.join(' ') })).message).toBe(
      'That share: word 5 doesn’t fit with the others. Check it against your copy.',
    );
    expect(existsSync(h.vault.files.recovery)).toBe(false);

    const info = await h.call('recovery:confirm', { draftId: draft.draftId, share: one(draft, asked) });
    expect(info).toMatchObject({ state: 'ready', threshold: 2, shares: 3, kitId: draft.kitId, sealed: 'none' });
    expect(statSync(h.vault.files.recovery).mode & 0o777).toBe(0o600);
    expect((await h.call('vault:status')).recovery).toEqual({ threshold: 2 });
    expect((await h.call('vault:info')).recovery).toEqual(info);
    // Used once.
    expect((await h.refused('recovery:confirm', { draftId: draft.draftId, share: one(draft, asked) })).code).toBe(
      'not-found',
    );

    for (const pair of [
      [1, 2],
      [3, 1],
      [2, 3],
    ]) {
      expect(await h.call('recovery:check', { shares: texts(draft, pair) })).toEqual(info);
    }
    expect((await h.refused('recovery:check', { shares: texts(draft, [2]) })).message).toBe(
      'This vault needs 2 shares to open; one was entered.',
    );
    expect((await h.refused('recovery:check', { shares: texts(draft, [2, 2]) })).message).toBe(
      'The second share is the same share as the first (share 2). Use another one.',
    );
  });

  it('save a share as a text file where the dialog says, and only one of the shares being made', async () => {
    const h = await chatHarness(tempDir());
    const draft = await h.call('recovery:create', { threshold: 3, shares: 5 });
    h.paths.share = tempDir();
    const saved = await h.call('recovery:save-share', { draftId: draft.draftId, share: one(draft, 4) });
    expect(saved).toEqual({ status: 'saved', fileName: `Locret recovery share 4 of 5 (${draft.kitId}).txt` });
    const file = join(h.paths.share, saved.status === 'saved' ? saved.fileName : '');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const cells = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => /^ ?\d+ [a-z]/.test(line))
      .flatMap((line) => [...line.matchAll(/(\d+) ([a-z]+)/g)].map((match) => [Number(match[1]), match[2]] as const));
    expect(cells.sort((a, b) => a[0] - b[0]).map((cell) => cell[1])).toEqual(draft.shares[3]?.words);

    const other = await chatHarness(tempDir());
    const foreign = await other.call('recovery:create', { threshold: 2, shares: 3 });
    expect((await h.refused('recovery:save-share', { draftId: draft.draftId, share: one(foreign, 1) })).message).toBe(
      'That share isn’t one of these.',
    );
    h.paths.share = null;
    expect(await h.call('recovery:save-share', { draftId: draft.draftId, share: one(draft, 1) })).toEqual({
      status: 'cancelled',
    });

    // The file's grid, pasted as it reads, row by row, is put back in order by its numbers.
    const grid = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => /^ ?\d+ [a-z]/.test(line))
      .join('\n');
    await h.call('recovery:confirm', { draftId: draft.draftId, share: one(draft, draft.confirmNumber) });
    expect(await h.call('recovery:check', { shares: [one(draft, 1), grid, one(draft, 2)] })).toMatchObject({
      state: 'ready',
    });
  });

  it('leaving early, a new draft or a lock writes nothing, and the draft is gone', async () => {
    const h = await chatHarness(tempDir());
    const first = await h.call('recovery:create', { threshold: 2, shares: 3 });
    const second = await h.call('recovery:create', { threshold: 2, shares: 3 });
    expect(second.kitId).not.toBe(first.kitId);
    const share = (draft: RecoveryDraft) => one(draft, draft.confirmNumber);
    expect((await h.refused('recovery:confirm', { draftId: first.draftId, share: share(first) })).code).toBe(
      'not-found',
    );
    h.vault.lock();
    await h.vault.unlock();
    expect((await h.refused('recovery:confirm', { draftId: second.draftId, share: share(second) })).code).toBe(
      'not-found',
    );
    expect(existsSync(h.vault.files.recovery)).toBe(false);
    expect((await h.refused('recovery:create', { threshold: 4, shares: 4 })).code).toBe('invalid-request');
  });

  it('send nothing over IPC but the shares: not R, the master key, the seal secret or a private key', async () => {
    const h = await chatHarness(tempDir());
    await sealedChat(h);
    const results: unknown[] = [];
    const draft = await h.call('recovery:create', { threshold: 2, shares: 3 });
    results.push(draft);
    h.paths.share = tempDir();
    results.push(await h.call('recovery:save-share', { draftId: draft.draftId, share: one(draft, 1) }));
    results.push(await h.call('recovery:confirm', { draftId: draft.draftId, share: one(draft, draft.confirmNumber) }));
    results.push(await h.call('recovery:check', { shares: texts(draft, [1, 3]) }));
    results.push(await h.call('vault:info'), await h.call('vault:status'));
    const secret = await rebuiltSecret(draft);
    const keys = deriveRecoveryKeys(secret);
    const masterKey = h.vault.withMasterKey((key) => Buffer.from(key));
    const sealSecret = await h.sealed.exportSecret();
    if (!sealSecret) throw new Error('no seal secret');
    const sent = JSON.stringify([results, h.delivered, h.emitted]);
    for (const key of [
      secret,
      masterKey,
      sealSecret,
      keys.privateKey,
      Buffer.from(keys.kemSecretKey.subarray(0, 32)),
    ]) {
      for (const form of [key.toString('hex'), key.toString('base64'), key.toString('base64url')]) {
        expect(sent).not.toContain(form);
      }
    }
    // The words cross once, in the draft, and nowhere else.
    const word = JSON.stringify(draft.shares[0]?.words.slice(4, 10)).slice(1, -1);
    expect(JSON.stringify(draft)).toContain(word);
    expect(JSON.stringify([results.slice(1), h.delivered, h.emitted])).not.toContain(word);
  });

  it('cover sealed chats from the start, with one Touch ID check, and creating nothing if it is cancelled', async () => {
    const asking = askingProvider('recovery-shares');
    const h = await chatHarness(tempDir(), { provider: asking.provider });
    await sealedChat(h);
    expect(await h.refused('recovery:create', { threshold: 2, shares: 3 })).toEqual({
      code: 'cancelled',
      message: 'No shares were made: Touch ID is needed so they can open your sealed chats too.',
    });
    expect(existsSync(h.vault.files.recovery)).toBe(false);

    const allowing = askingProvider();
    const g = await chatHarness(tempDir(), { provider: allowing.provider });
    const sealedId = await sealedChat(g);
    allowing.reasons.length = 0;
    const draft = await makeShares(g);
    expect(allowing.reasons).toEqual(['recovery-shares']);
    expect(draft.coversSealed).toBe(true);
    expect((await g.call('vault:info')).recovery).toMatchObject({ sealed: 'covered' });

    await moveToNewMac(g);
    await g.call('recovery:recover', { shares: texts(draft, [3, 2]) });
    await g.call('sealed:open', { chatId: sealedId });
    expect((await g.call('messages:path', { chatId: sealedId })).messages.map((m) => m.content)).toEqual([
      `${MARK} sealed`,
      `${MARK} sealed reply`,
    ]);
  });

  it('ask for Touch ID with nothing ever sealed, making nothing if it is cancelled', async () => {
    const refusing = askingProvider('recovery-shares');
    const h = await chatHarness(tempDir(), { provider: refusing.provider });
    expect(await h.refused('recovery:create', { threshold: 2, shares: 3 })).toEqual({
      code: 'cancelled',
      message: 'No shares were made: Touch ID is needed to make another way into the vault.',
    });
    expect(existsSync(h.vault.files.recovery)).toBe(false);

    const allowing = askingProvider();
    const g = await chatHarness(tempDir(), { provider: allowing.provider });
    allowing.reasons.length = 0;
    expect((await makeShares(g)).coversSealed).toBe(false);
    expect(allowing.reasons).toEqual(['recovery-shares']);
  });

  it('gain the seal secret the first time a chat is sealed after they were made', async () => {
    const h = await chatHarness(tempDir());
    const draft = await makeShares(h);
    expect((await h.call('vault:info')).recovery).toMatchObject({ sealed: 'none' });
    expect(readSlot(h.vault.files)?.seal).toBeNull();
    const chatId = await sealedChat(h);
    expect((await h.call('vault:info')).recovery).toMatchObject({ sealed: 'covered' });
    const covered = readFileSync(h.vault.files.recovery, 'utf8');
    // Opening it again finds the wrap current and writes nothing.
    await h.call('sealed:open', { chatId });
    await h.call('sealed:close');
    expect(readFileSync(h.vault.files.recovery, 'utf8')).toBe(covered);

    await moveToNewMac(h);
    await h.call('recovery:recover', { shares: texts(draft, [1, 3]) });
    await h.call('sealed:open', { chatId });
    expect((await h.call('messages:path', { chatId })).messages[1]?.content).toBe(`${MARK} sealed reply`);
  });

  it('a vault whose sealed chats predate the shares is covered the next time Touch ID opens one', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    // As a slot written before this version covered sealed chats at creation would be.
    await makeShares(h);
    const slot = readSlot(h.vault.files);
    if (!slot) throw new Error('no slot');
    writeFileSync(h.vault.files.recovery, encodeSlot({ ...slot, seal: null }));
    expect((await h.call('vault:info')).recovery).toMatchObject({ sealed: 'pending' });
    await h.call('sealed:open', { chatId });
    expect((await h.call('vault:info')).recovery).toMatchObject({ sealed: 'covered' });
  });
});

describe('recovering a vault on a new Mac', { timeout: 60_000 }, () => {
  it('opens it with any two shares, keeps it on this Mac, and leaves vault.db as it was but for the seal key', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['Planning the Lisbon trip for May', 'Book Sintra early.']]);
    await h.indexed();
    const sealedId = await sealedChat(h);
    const draft = await makeShares(h);
    const masterKey = h.vault.withMasterKey((key) => Buffer.from(key));
    const foreignKey = await moveToNewMac(h);
    expect((await h.call('vault:status')).recovery).toEqual({ threshold: 2 });

    expect((await h.refused('recovery:recover', { shares: texts(draft, [1]) })).message).toBe(
      'This vault needs 2 shares to open; one was entered.',
    );
    const status = await h.call('recovery:recover', { shares: texts(draft, [2, 3]) });
    expect(status).toMatchObject({ state: 'unlocked', recovery: { threshold: 2 } });
    expect(h.vault.withMasterKey((key) => key.equals(masterKey))).toBe(true);
    expect(readFileSync(h.vault.files.keyFile, 'utf8')).not.toBe(foreignKey);
    expect(listing(h.vault.files.dir).filter((name) => name.includes('.new'))).toEqual([]);
    expect((await h.call('messages:path', { chatId: chat.id })).messages.map((m) => m.content)).toEqual([
      'Planning the Lisbon trip for May',
      'Book Sintra early.',
    ]);
    expect((await h.call('search:query', { query: 'sintra' })).messages.map((hit) => hit.chatId)).toContain(chat.id);
    await h.call('sealed:open', { chatId: sealedId });
    await h.call('sealed:close');
    // The same shares still open it, and still check.
    expect(await h.call('recovery:check', { shares: texts(draft, [1, 2]) })).toMatchObject({ state: 'ready' });

    // After a relaunch, this Mac's new key opens it.
    h.vault.lock();
    const relaunched = new Vault(h.vault.files, softwareKeyProvider);
    await relaunched.unlock();
    const sealKey = readSealKey(relaunched.database);
    expect(sealKey).not.toBeNull();
    relaunched.lock();
  });

  it('refuses while unlocked, without a slot, and with shares that do not open it, changing nothing', async () => {
    const h = await chatHarness(tempDir());
    const draft = await makeShares(h);
    expect((await h.refused('recovery:recover', { shares: texts(draft, [1, 2]) })).code).toBe('locked');
    const other = await chatHarness(tempDir());
    const foreign = await makeShares(other);
    const keyText = await moveToNewMac(h);
    expect((await h.refused('recovery:recover', { shares: texts(foreign, [1, 2]) })).message).toMatch(
      /^The first share is from a different set/,
    );
    const mixed = [one(draft, 1), one(foreign, 2)];
    expect((await h.refused('recovery:recover', { shares: mixed })).message).toMatch(
      /^The second share is from a different set/,
    );
    expect(h.vault.state).toBe('locked');
    expect(readFileSync(h.vault.files.keyFile, 'utf8')).toBe(keyText);

    // Another vault's slot, shares and all, opens a master key that opens nothing here.
    copyFileSync(other.vault.files.recovery, h.vault.files.recovery);
    expect((await h.refused('recovery:recover', { shares: texts(foreign, [1, 2]) })).message).toMatch(
      /^These shares are right, but the key they hold doesn’t open this vault’s database/,
    );
    expect(readFileSync(h.vault.files.keyFile, 'utf8')).toBe(keyText);
    expect(listing(h.vault.files.dir).filter((name) => name.includes('.new') || name.includes('.tmp'))).toEqual([]);

    writeFileSync(h.vault.files.recovery, '{ "format": "locret-recovery"');
    expect((await h.call('vault:status')).recovery).toBeNull();
    expect((await h.refused('recovery:recover', { shares: texts(draft, [1, 2]) })).message).toBe(
      'The recovery file is damaged.',
    );
    const bare = await chatHarness(tempDir());
    bare.vault.lock();
    expect(await bare.refused('recovery:recover', { shares: [] })).toMatchObject({ code: 'not-found' });
  });

  it('opens a vault whose key file is gone altogether, and an import sets such a vault aside', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([[`${MARK} hello`, 'Hi.']]);
    const draft = await makeShares(h);
    const file = join(tempDir(), 'vault.locretvault');
    await exportVault(h.vault, file, 'correct horse battery');
    h.vault.lock();

    const copyWithoutKey = async () => {
      const g = await chatHarness(tempDir(), { create: false });
      copyFileSync(h.vault.files.database, g.vault.files.database);
      copyFileSync(h.vault.files.recovery, g.vault.files.recovery);
      expect(await g.call('vault:status')).toMatchObject({
        state: 'no-vault',
        keyMissing: true,
        recovery: { threshold: 2 },
      });
      return g;
    };
    const recovered = await copyWithoutKey();
    expect(await recovered.call('recovery:recover', { shares: texts(draft, [1, 3]) })).toMatchObject({
      state: 'unlocked',
      keyMissing: false,
    });
    expect((await recovered.call('chats:list', { filter: 'recents' })).items).toHaveLength(1);
    recovered.vault.lock();
    await recovered.vault.unlock();

    const imported = await copyWithoutKey();
    imported.paths.import = file;
    await imported.call('vault:import', { passphrase: 'correct horse battery' });
    const [aside] = listing(imported.vault.files.dir).filter((name) => name.startsWith('vault-without-key-'));
    expect(listing(join(imported.vault.files.dir, aside ?? ''))).toEqual(['vault.db', 'vault.recovery']);
  });

  it('is cancelled by Touch ID, leaving vault.key as it was', async () => {
    const asking = askingProvider();
    const h = await chatHarness(tempDir(), { provider: asking.provider });
    const draft = await makeShares(h);
    const keyText = await moveToNewMac(h);
    const refusing = askingProvider('unlock');
    const files = h.vault.files;
    const vault = new Vault(files, refusing.provider);
    const recovery = new Recovery({ vault, sealSecret: async () => null });
    await expect(recovery.recover({ shares: texts(draft, [1, 2]) })).rejects.toMatchObject({ code: 'cancelled' });
    expect(vault.state).toBe('locked');
    expect(readFileSync(files.keyFile, 'utf8')).toBe(keyText);
    expect(existsSync(files.newKeyFile)).toBe(false);
  });
});

describe('keeping the slot in step', { timeout: 60_000 }, () => {
  it('re-wraps the master key after a rotation, so the same shares check and recover', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['Hello', 'Hi.']]);
    const draft = await makeShares(h);
    const before = readSlot(h.vault.files);
    await h.vault.rotate();
    const after = readSlot(h.vault.files);
    expect(after?.vault.check.equals(before?.vault.check ?? Buffer.alloc(0))).toBe(false);
    expect(after?.publicKey.equals(before?.publicKey ?? Buffer.alloc(0))).toBe(true);
    expect(await h.call('recovery:check', { shares: texts(draft, [1, 2]) })).toMatchObject({ state: 'ready' });

    const masterKey = h.vault.withMasterKey((key) => Buffer.from(key));
    await moveToNewMac(h);
    await h.call('recovery:recover', { shares: texts(draft, [3, 1]) });
    expect(h.vault.withMasterKey((key) => key.equals(masterKey))).toBe(true);
    expect((await h.call('messages:path', { chatId: chat.id })).messages).toHaveLength(2);
  });

  it('after a crash left a stale wrap, makes it again on the next unlock; until then the shares are refused', async () => {
    const h = await chatHarness(tempDir());
    const draft = await makeShares(h);
    const stale = readFileSync(h.vault.files.recovery, 'utf8');
    await h.vault.rotate();
    // The rotation's swap done, the slot write not: the file is as it was before the rotation.
    h.vault.lock();
    writeFileSync(h.vault.files.recovery, stale);
    const ownKey = readFileSync(h.vault.files.keyFile);
    copyFileSync(await foreignKeyFile(), h.vault.files.keyFile);
    expect((await h.refused('recovery:recover', { shares: texts(draft, [1, 2]) })).message).toMatch(
      /The recovery file may be from an older copy of the vault/,
    );
    writeFileSync(h.vault.files.keyFile, ownKey);
    await h.vault.unlock();
    expect(readFileSync(h.vault.files.recovery, 'utf8')).not.toBe(stale);
    await moveToNewMac(h);
    await h.call('recovery:recover', { shares: texts(draft, [2, 3]) });
    expect(h.vault.state).toBe('unlocked');
  });

  it('never wraps to a slot this vault did not make, whatever vault.recovery says', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Hello', 'Hi.']]);
    const attacker = await chatHarness(tempDir());
    await makeShares(attacker);
    copyFileSync(attacker.vault.files.recovery, h.vault.files.recovery);
    const planted = readFileSync(h.vault.files.recovery, 'utf8');
    expect((await h.call('vault:info')).recovery).toEqual({ state: 'unrecognised' });
    h.vault.lock();
    await h.vault.unlock();
    await h.vault.rotate();
    await sealedChat(h);
    expect(readFileSync(h.vault.files.recovery, 'utf8')).toBe(planted);
    expect((await h.refused('recovery:check', { shares: ['x', 'y'] })).message).toBe(
      'The recovery file wasn’t made for this vault as it is now. Make new shares.',
    );

    // Nor one whose public keys were swapped for others in this vault's own slot.
    const g = await chatHarness(tempDir());
    await makeShares(g);
    const own = decodeSlot(readFileSync(g.vault.files.recovery, 'utf8'));
    const theirs = decodeSlot(planted);
    writeFileSync(
      g.vault.files.recovery,
      encodeSlot({ ...own, publicKey: theirs.publicKey, kemPublicKey: theirs.kemPublicKey }),
    );
    const swapped = readFileSync(g.vault.files.recovery, 'utf8');
    await g.vault.rotate();
    expect(readFileSync(g.vault.files.recovery, 'utf8')).toBe(swapped);
  });

  it('replacing the shares retires the old ones; removing them retires all', async () => {
    const h = await chatHarness(tempDir());
    const old = await makeShares(h);
    const fresh = await makeShares(h, { threshold: 3, shares: 5 }, true);
    expect((await h.call('vault:info')).recovery).toMatchObject({ threshold: 3, shares: 5, kitId: fresh.kitId });
    expect((await h.refused('recovery:check', { shares: texts(old, [1, 2]) })).message).toBe(
      'This vault needs 3 shares to open; 2 were entered.',
    );
    expect((await h.refused('recovery:check', { shares: texts(old, [1, 2, 3]) })).message).toMatch(
      /^The first share is from a different set/,
    );
    expect(await h.call('recovery:check', { shares: texts(fresh, [5, 2, 4]) })).toMatchObject({ state: 'ready' });

    await locking(h, 'recovery:remove', undefined, 'shares-removed');
    expect(existsSync(h.vault.files.recovery)).toBe(false);
    expect((await h.call('vault:info')).recovery).toBeNull();
    expect((await h.refused('recovery:check', { shares: texts(fresh, [1, 2, 3]) })).code).toBe('not-found');
    expect((await h.call('vault:status')).recovery).toBeNull();
  });

  it.each(['replaced', 'removed'] as const)(
    '%s, the old shares with an old vault.recovery open the backup it came from and nothing newer',
    async (how) => {
      const h = await chatHarness(tempDir());
      await h.converse([['Hello', 'Hi.']]);
      const old = await makeShares(h);
      const files = h.vault.files;
      const backup = vaultFiles(tempDir());
      h.vault.lock();
      for (const name of ['database', 'recovery'] as const) copyFileSync(files[name], backup[name]);
      await h.vault.unlock();

      if (how === 'replaced') await makeShares(h, undefined, true);
      else await locking(h, 'recovery:remove', undefined, 'shares-removed');
      h.vault.lock();

      const recoverWith = async (database: string) => {
        const copy = vaultFiles(tempDir());
        copyFileSync(database, copy.database);
        copyFileSync(backup.recovery, copy.recovery);
        copyFileSync(await foreignKeyFile(), copy.keyFile);
        const vault = new Vault(copy, softwareKeyProvider);
        await new Recovery({ vault, sealSecret: async () => null }).recover({ shares: texts(old, [1, 2]) });
        vault.lock();
      };
      await recoverWith(backup.database);
      await expect(recoverWith(files.database)).rejects.toMatchObject({ code: 'corrupt' });
    },
  );

  it('replacing or removing them changes nothing when Touch ID is cancelled, and the typed share can be sent again', async () => {
    let refuse = false;
    const h = await chatHarness(tempDir(), {
      provider: {
        ...softwareKeyProvider,
        agreeHybrid: async (keys, peer, ciphertext, signal, reason = 'unlock') => {
          if (refuse && reason === 'unlock') throw new AppError('cancelled', 'Touch ID was cancelled');
          return softwareKeyProvider.agreeHybrid(keys, peer, ciphertext, signal, reason);
        },
      },
    });
    const old = await makeShares(h);
    const before = readFileSync(h.vault.files.recovery, 'utf8');
    const draft = await h.call('recovery:create', { threshold: 3, shares: 5 });
    const confirm = { draftId: draft.draftId, share: one(draft, draft.confirmNumber) };
    refuse = true;
    expect((await h.refused('recovery:confirm', confirm)).code).toBe('cancelled');
    expect((await h.refused('recovery:remove')).code).toBe('cancelled');
    expect(readFileSync(h.vault.files.recovery, 'utf8')).toBe(before);
    expect(await h.call('recovery:check', { shares: texts(old, [1, 2]) })).toMatchObject({ state: 'ready' });
    refuse = false;
    await locking(h, 'recovery:confirm', confirm, 'shares-replaced');
    expect(await h.call('recovery:check', { shares: texts(draft, [1, 3, 5]) })).toMatchObject({ state: 'ready' });
  });

  it('removing a file this vault has no record of only deletes it', async () => {
    const h = await chatHarness(tempDir());
    const other = await chatHarness(tempDir());
    await makeShares(other);
    copyFileSync(other.vault.files.recovery, h.vault.files.recovery);
    const key = readFileSync(h.vault.files.keyFile, 'utf8');
    await h.call('recovery:remove');
    expect(existsSync(h.vault.files.recovery)).toBe(false);
    expect(readFileSync(h.vault.files.keyFile, 'utf8')).toBe(key);
  });

  it('an import replaces the vault and removes the slot, which belonged to the old one', async () => {
    const h = await chatHarness(tempDir());
    await makeShares(h);
    const file = join(tempDir(), 'vault.locretvault');
    await exportVault(h.vault, file, 'correct horse battery');
    h.paths.import = file;
    expect(await h.call('vault:import', { passphrase: 'correct horse battery' })).toEqual({ status: 'imported' });
    expect(existsSync(h.vault.files.recovery)).toBe(false);
    expect((await h.call('vault:info')).recovery).toBeNull();
  });

  it('an imported vault has a master key of its own: the export’s, and shares from before it, do not open it', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([[`${MARK} hello`, 'Hi.']]);
    const draft = await makeShares(h);
    const slotText = readFileSync(h.vault.files.recovery, 'utf8');
    const exportedKey = h.vault.withMasterKey((key) => Buffer.from(key));
    const file = join(tempDir(), 'vault.locretvault');
    await exportVault(h.vault, file, 'correct horse battery');
    h.paths.import = file;
    await h.call('vault:import', { passphrase: 'correct horse battery' });
    expect((await h.call('chats:list', { filter: 'recents' })).items).toHaveLength(1);
    expect(await h.call('vault:verify')).toMatchObject({ ok: true });
    h.vault.lock();
    expect(() => openVaultDatabase(h.vault.files.database, exportedKey, { create: false })).toThrow();

    writeFileSync(h.vault.files.recovery, slotText);
    copyFileSync(await foreignKeyFile(), h.vault.files.keyFile);
    expect((await h.refused('recovery:recover', { shares: texts(draft, [1, 2]) })).message).toMatch(
      /doesn’t open this vault’s database/,
    );
  });
});

describe('crash during a recovery', { timeout: 60_000 }, () => {
  // What recover leaves after each of its writes: the seal key row (none here), then keySwapSteps.
  // [steps completed, key file after a restart]
  const cases: [number, 'foreign' | 'new'][] = [
    [0, 'foreign'],
    [1, 'foreign'],
    [2, 'foreign'],
    [3, 'new'],
    [4, 'new'],
  ];

  it.each(cases)('after %i steps the vault has the %s key file, and opens', async (done, expected) => {
    const h = await chatHarness(tempDir());
    await h.converse([['Hello', 'Hi.']]);
    const draft = await makeShares(h);
    const masterKey = h.vault.withMasterKey((key) => Buffer.from(key));
    const foreign = await moveToNewMac(h);
    const files = h.vault.files;
    const newKeyText = encodeKeyFile(wrapMasterKey(masterKey, 'software', await softwareKeyProvider.createHybridKey()));
    for (const step of keySwapSteps(files, newKeyText).slice(0, done)) step();

    const restarted = new Vault(files, softwareKeyProvider);
    expect(restarted.state).toBe('locked');
    expect(listing(files.dir).filter((name) => name.endsWith('.new'))).toEqual([]);
    expect(readFileSync(files.keyFile, 'utf8')).toBe(expected === 'new' ? newKeyText : foreign);
    if (expected === 'new') {
      await restarted.unlock();
    } else {
      await new Recovery({ vault: restarted, sealSecret: async () => null }).recover({ shares: texts(draft, [1, 2]) });
    }
    expect(restarted.withMasterKey((key) => key.equals(masterKey))).toBe(true);
    restarted.lock();
  });
});
