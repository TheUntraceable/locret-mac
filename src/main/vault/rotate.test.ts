import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chatHarness } from '../test/chat-harness';
import { noKemProvider, tempDirs } from '../test/helpers';
import { openVaultDatabase, rekeyDatabase, snapshotDatabase } from './database';
import type { KeyAgreementProvider } from './key-provider';
import { softwareKeyProvider } from './software-key';
import { replacementSteps, Vault, vaultFiles } from './vault';
import { verifyDatabase } from './verify';
import { decodeKeyFile, describeKeyFile, encodeKeyFile, generateMasterKey, wrapMasterKey } from './wrap';

const MARKER = 'LOCRET-ROTATION-MARKER-6b20d1';
const tempDir = tempDirs();

function note(vault: Vault, key: string, value: string): void {
  vault.database.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, value);
}

function notes(vault: Vault): Record<string, string> {
  const rows = vault.database.prepare("SELECT key, value FROM meta WHERE key LIKE 'note%'").all() as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

function keyText(vault: Vault): string {
  return readFileSync(vault.files.keyFile, 'utf8');
}

const heldKeyCopy = (vault: Vault) => vault.withMasterKey((key) => Buffer.from(key));
const listing = (dir: string) => readdirSync(dir).sort();

/** Asks for Touch ID (the round trip of the new key) only once `release` is called. */
function gatedProvider() {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atTouchId = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let armed = false;
  const provider: KeyAgreementProvider = {
    ...softwareKeyProvider,
    agreeHybrid: async (...args) => {
      if (armed) {
        reached();
        await gate;
      }
      return softwareKeyProvider.agreeHybrid(...args);
    },
  };
  return { provider, arm: () => (armed = true), atTouchId, release: () => release() };
}

describe('rotating the vault key', { timeout: 30_000 }, () => {
  it('replaces the master key and key file, keeps every row, and the old key file no longer opens it', async () => {
    const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await vault.create();
    note(vault, 'note', MARKER);
    const oldKey = heldKeyCopy(vault);
    const heldKey = vault.withMasterKey((key) => key);
    const oldKeyText = keyText(vault);
    const hooks: string[] = [];
    vault.onLock(() => hooks.push('lock'));
    const states: string[] = [];
    vault.onStateChange((state) => states.push(state));

    await vault.rotate();

    expect(vault.state).toBe('unlocked');
    expect(states).toEqual(['locked', 'unlocked']);
    expect(hooks).toEqual(['lock']);
    expect(heldKey.every((byte) => byte === 0)).toBe(true);
    expect(notes(vault)).toEqual({ note: MARKER });
    const rotatedAt = vault.database.prepare("SELECT value FROM meta WHERE key = 'key_rotated_at'").get() as {
      value: string;
    };
    expect(Number(rotatedAt.value)).toBeGreaterThan(Date.now() - 60_000);
    const newKey = heldKeyCopy(vault);
    expect(newKey.equals(oldKey)).toBe(false);
    expect(verifyDatabase(vault.database, vault.files.database, newKey).ok).toBe(true);

    const before = describeKeyFile(decodeKeyFile(oldKeyText));
    const after = describeKeyFile(decodeKeyFile(keyText(vault)));
    expect(after.version).toBe(2);
    expect(after.fingerprint).not.toBe(before.fingerprint);

    vault.lock();
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.key']);
    expect(readFileSync(vault.files.database).includes(MARKER)).toBe(false);
    expect(() => openVaultDatabase(vault.files.database, oldKey, { create: false })).toThrow(/could not be decrypted/);

    // A key file from a backup made before the rotation unwraps the old master key, which opens nothing.
    const newKeyText = keyText(vault);
    writeFileSync(vault.files.keyFile, oldKeyText);
    const fromBackup = new Vault(vault.files, softwareKeyProvider);
    await expect(fromBackup.unlock()).rejects.toMatchObject({ code: 'corrupt' });
    expect(fromBackup.state).toBe('locked');

    writeFileSync(vault.files.keyFile, newKeyText);
    const relaunched = new Vault(vault.files, softwareKeyProvider);
    await relaunched.unlock();
    expect(notes(relaunched)).toEqual({ note: MARKER });
    relaunched.lock();
  });

  it('moves a version 1 vault to the version 2 key', async () => {
    const files = vaultFiles(tempDir());
    const old = new Vault(files, noKemProvider);
    await old.create();
    note(old, 'note', MARKER);
    old.lock();
    expect(decodeKeyFile(readFileSync(files.keyFile, 'utf8')).version).toBe(1);

    const vault = new Vault(files, softwareKeyProvider);
    await vault.unlock();
    await vault.rotate();
    expect(decodeKeyFile(keyText(vault)).version).toBe(2);
    vault.lock();
    await vault.unlock();
    expect(notes(vault)).toEqual({ note: MARKER });
    vault.lock();
  });

  it('keeps what was written while Touch ID was asked, and what the lock hooks store', async () => {
    const gated = gatedProvider();
    const vault = new Vault(vaultFiles(tempDir()), gated.provider);
    await vault.create();
    note(vault, 'note 1', 'before');
    // As Generations.onLock does with a reply in progress.
    vault.onLock(() => {
      if (vault.state === 'unlocked') note(vault, 'note 3', 'stored by a lock hook');
    });
    gated.arm();
    const rotating = vault.rotate();
    await gated.atTouchId;
    note(vault, 'note 2', 'during Touch ID');
    gated.release();
    await rotating;
    expect(notes(vault)).toEqual({
      'note 1': 'before',
      'note 2': 'during Touch ID',
      'note 3': 'stored by a lock hook',
    });
    vault.lock();
  });

  it('is cancelled by a lock while Touch ID is asked, leaving the old vault', async () => {
    const gated = gatedProvider();
    const vault = new Vault(vaultFiles(tempDir()), gated.provider);
    await vault.create();
    note(vault, 'note', MARKER);
    const oldKeyText = keyText(vault);
    gated.arm();
    const rotating = vault.rotate();
    await gated.atTouchId;
    vault.lock();
    gated.release();
    await expect(rotating).rejects.toMatchObject({ code: 'cancelled' });
    expect(vault.state).toBe('locked');
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.key']);
    expect(keyText(vault)).toBe(oldKeyText);
    const reopened = new Vault(vault.files, softwareKeyProvider);
    await reopened.unlock();
    expect(notes(reopened)).toEqual({ note: MARKER });
    reopened.lock();
  });

  it('leaves the vault open and unchanged when Touch ID is cancelled', async () => {
    let refuse = false;
    const vault = new Vault(vaultFiles(tempDir()), {
      ...softwareKeyProvider,
      agreeHybrid: (...args) =>
        refuse
          ? Promise.reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
          : softwareKeyProvider.agreeHybrid(...args),
    });
    await vault.create();
    note(vault, 'note', MARKER);
    const oldKeyText = keyText(vault);
    const states: string[] = [];
    vault.onStateChange((state) => states.push(state));
    refuse = true;
    await expect(vault.rotate()).rejects.toMatchObject({ code: 'cancelled' });
    expect(vault.state).toBe('unlocked');
    expect(states).toEqual([]);
    expect(notes(vault)).toEqual({ note: MARKER });
    expect(keyText(vault)).toBe(oldKeyText);
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.db-shm', 'vault.db-wal', 'vault.key']);
    vault.lock();
  });

  it('refuses unless the vault is open, and while it is busy', async () => {
    const files = vaultFiles(tempDir());
    const vault = new Vault(files, softwareKeyProvider);
    await expect(vault.rotate()).rejects.toMatchObject({ code: 'busy' });
    await vault.create();
    const first = vault.rotate();
    await expect(vault.rotate()).rejects.toMatchObject({ code: 'busy' });
    await first;
    vault.lock();
    await expect(vault.rotate()).rejects.toMatchObject({ code: 'busy' });
  });
});

describe('rotating with a reply being written', { timeout: 30_000 }, () => {
  it('stores the partial reply in the new vault, as a lock does, and search and attachments carry over', async () => {
    const h = await chatHarness(tempDir(), { saveIntervalMs: 10_000 });
    const earlier = await h.converse([['Planning the Lisbon trip for May', 'Book Sintra early.']]);
    await h.indexed();
    const incognito = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const attachment = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'notes.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode(`Notes ${MARKER}`),
    });
    h.runtime.next().content('Halfway through');
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: 'Tell me',
      attachmentIds: [attachment.id],
    });
    await h.until(() =>
      h.emitted.some(
        ([name, payload]) =>
          name === 'generation:delta' && (payload as { generationId: string }).generationId === started.generationId,
      ),
    );
    const wipes = h.runtime.wipes;

    await h.vault.rotate();

    expect(h.runtime.wipes).toBe(wipes + 1);
    expect(await h.refused('chats:get', { chatId: incognito.id })).toMatchObject({ code: 'not-found' });
    expect(await h.call('generation:active')).toEqual([]);
    const [question, reply] = (await h.call('messages:path', { chatId: chat.id })).messages;
    expect(reply).toMatchObject({ id: started.assistantMessage.id, content: 'Halfway through', status: 'stopped' });
    expect(question?.attachments.map((a) => a.name)).toEqual(['notes.txt']);
    const data = await h.call('attachments:get', { attachmentId: attachment.id });
    expect(new TextDecoder().decode(data.bytes)).toBe(`Notes ${MARKER}`);
    const results = await h.call('search:query', { query: 'sintra' });
    expect(results.messages.map((hit) => hit.chatId)).toContain(earlier.id);
  });
});

describe('crash during a rotation', { timeout: 30_000 }, () => {
  // Rebuilds on disk exactly what a rotation leaves after each step: the copy re-keyed at importScratch,
  // then the replacement steps. [steps completed, key the vault must open with]
  const cases: [number, 'old' | 'new'][] = [
    [0, 'old'],
    [1, 'old'],
    [2, 'old'],
    [3, 'old'],
    [4, 'old'],
    [5, 'new'],
    [6, 'new'],
    [7, 'new'],
  ];

  it.each(cases)('after %i steps the vault opens with the %s key, its rows intact', async (done, expected) => {
    const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await vault.create();
    note(vault, 'note', MARKER);
    const files = vault.files;
    const oldKey = heldKeyCopy(vault);
    const oldKeyText = keyText(vault);
    const newKey = generateMasterKey();
    snapshotDatabase(vault.database, files.importScratch);
    vault.lock();
    rekeyDatabase(files.importScratch, oldKey, newKey);
    const newKeyText = encodeKeyFile(wrapMasterKey(newKey, 'software', await softwareKeyProvider.createHybridKey()));
    for (const step of replacementSteps(files, newKeyText).slice(0, done)) step();

    const restarted = new Vault(files, softwareKeyProvider);
    expect(restarted.state).toBe('locked');
    expect(keyText(restarted)).toBe(expected === 'new' ? newKeyText : oldKeyText);
    await restarted.unlock();
    expect(notes(restarted)).toEqual({ note: MARKER });
    expect(heldKeyCopy(restarted).equals(expected === 'new' ? newKey : oldKey)).toBe(true);
    restarted.lock();
    expect(listing(files.dir)).toEqual(['vault.db', 'vault.key']);
  });

  // The same with vault.recovery changing in the commit: two steps more, one each side of it.
  it.each([
    [0, 'old'],
    [1, 'old'],
    [2, 'old'],
    [5, 'old'],
    [6, 'new'],
    [7, 'new'],
    [8, 'new'],
    [9, 'new'],
  ] as const)('after %i steps that replace the recovery file too, both are the %s ones', async (done, expected) => {
    const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await vault.create();
    note(vault, 'note', MARKER);
    const files = vault.files;
    const oldKey = heldKeyCopy(vault);
    const newKey = generateMasterKey();
    snapshotDatabase(vault.database, files.importScratch);
    vault.lock();
    writeFileSync(files.recovery, 'old');
    rekeyDatabase(files.importScratch, oldKey, newKey);
    const newKeyText = encodeKeyFile(wrapMasterKey(newKey, 'software', await softwareKeyProvider.createHybridKey()));
    const steps = replacementSteps(files, newKeyText, 'new');
    expect(steps).toHaveLength(9);
    for (const step of steps.slice(0, done)) step();

    const restarted = new Vault(files, softwareKeyProvider);
    await restarted.unlock();
    expect(notes(restarted)).toEqual({ note: MARKER });
    expect(heldKeyCopy(restarted).equals(expected === 'new' ? newKey : oldKey)).toBe(true);
    expect(readFileSync(files.recovery, 'utf8')).toBe(expected);
    restarted.lock();
    expect(listing(files.dir)).toEqual(['vault.db', 'vault.key', 'vault.recovery']);
  });

  it('mid-rekey, leaves the old vault: the half re-keyed copy is only scratch', async () => {
    const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await vault.create();
    note(vault, 'note', MARKER);
    snapshotDatabase(vault.database, vault.files.importScratch);
    vault.lock();
    const copy = readFileSync(vault.files.importScratch);
    writeFileSync(vault.files.importScratch, copy.subarray(0, copy.length / 2));
    const restarted = new Vault(vault.files, softwareKeyProvider);
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.key']);
    await restarted.unlock();
    expect(notes(restarted)).toEqual({ note: MARKER });
    restarted.lock();
  });

  it('never writes a decrypted page: the copy at every point is ciphertext', async () => {
    const vault = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await vault.create();
    note(vault, 'note', MARKER);
    const oldKey = heldKeyCopy(vault);
    snapshotDatabase(vault.database, vault.files.importScratch);
    vault.lock();
    expect(readFileSync(vault.files.importScratch).includes(MARKER)).toBe(false);
    rekeyDatabase(vault.files.importScratch, oldKey, generateMasterKey());
    expect(readFileSync(vault.files.importScratch).includes(MARKER)).toBe(false);
    expect(readFileSync(vault.files.importScratch).subarray(0, 16).toString('latin1')).not.toBe('SQLite format 3\0');
    expect(listing(vault.files.dir)).toEqual(['vault.db', 'vault.db.import', 'vault.key']);
  });
});
