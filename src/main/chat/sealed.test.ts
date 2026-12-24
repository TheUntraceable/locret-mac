import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it, vi } from 'vitest';
import type { GenerationDelta, Id } from '../../shared/types';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { MIGRATIONS } from '../vault/database';
import { readSealKey, SEALED_FORMAT, sealChat } from '../vault/seal';
import { softwareKeyProvider } from '../vault/software-key';
import { exportVault, readVaultExport } from '../vault/transfer';
import { Vault, vaultFiles } from '../vault/vault';
import { SealedChats } from './sealed';

// Every chat key and seal secret handed out, so the tests can see each one zeroed once it is done with.
const handed = vi.hoisted(() => ({ keys: [] as Buffer[], secrets: [] as Buffer[] }));
vi.mock('../vault/seal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../vault/seal')>();
  return {
    ...actual,
    chatKey: (...args: Parameters<typeof actual.chatKey>) => {
      const key = actual.chatKey(...args);
      handed.keys.push(key);
      return key;
    },
  };
});
vi.mock('../vault/wrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../vault/wrap')>();
  return {
    ...actual,
    unwrapMasterKey: async (...args: Parameters<typeof actual.unwrapMasterKey>) => {
      const secret = await actual.unwrapMasterKey(...args);
      if (args[3] === 'seal') handed.secrets.push(secret);
      return secret;
    },
  };
});

const tempDir = tempDirs();
type Harness = Awaited<ReturnType<typeof chatHarness>>;

const MARK = 'QUIETOCELOT';
const text = (value: string) => new TextEncoder().encode(value);
const zeroed = (buffer: Buffer) => buffer.every((byte) => byte === 0);
const PNG = Buffer.concat([
  Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
  Buffer.from([0, 0, 0, 13]),
  Buffer.from('IHDR'),
  Buffer.from([0, 0, 0, 4, 0, 0, 0, 4, 8, 2, 0, 0, 0, 0, 0, 0, 0]),
]);

/** Every row of every vault table, blobs as text, so a marker anywhere in the vault shows up. */
function vaultRows(h: Harness): string {
  const db = h.vault.database;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
    name: string;
  }[];
  return JSON.stringify(
    tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
    (_key, value) =>
      value && typeof value === 'object' && value.type === 'Buffer'
        ? Buffer.from(value.data).toString('latin1')
        : value,
  );
}

/**
 * vault.db as plaintext pages: a copy (with its WAL) re-keyed to no key, which rewrites every page, free
 * ones included. What is deleted but still on a page shows up here, where a query would not see it.
 */
function plainPages(h: Harness): Buffer {
  const dir = tempDir();
  const copy = join(dir, 'plain.db');
  copyFileSync(h.vault.files.database, copy);
  if (existsSync(`${h.vault.files.database}-wal`)) copyFileSync(`${h.vault.files.database}-wal`, `${copy}-wal`);
  const key = h.vault.withMasterKey((masterKey) => Buffer.concat([Buffer.from('raw:bin:'), masterKey]));
  const db = new Database(copy);
  db.pragma("cipher = 'sqlcipher'");
  db.pragma('legacy = 4');
  db.key(key);
  key.fill(0);
  db.pragma('journal_mode = DELETE');
  db.pragma('journal_mode = MEMORY');
  db.rekey(Buffer.alloc(0));
  db.close();
  const bytes = readFileSync(copy);
  expect(bytes.subarray(0, 15).toString()).toBe('SQLite format 3');
  return bytes;
}

/** Every query lands on one axis; a document containing `key` scores `score` against it, anything else 0. */
function steer(h: Harness, key: string, score: number) {
  h.runtime.embedding = (value, kind) => {
    const vector = new Float32Array(768);
    if (kind === 'query') {
      vector[0] = 1;
      return vector;
    }
    const hit = value.includes(key);
    vector[0] = hit ? score : 0;
    vector[hit ? 1 : 200] = Math.sqrt(1 - (hit ? score * score : 0));
    return vector;
  };
}

function deltas(h: Harness, messageId: Id) {
  return h.emitted.filter(
    ([name, payload]) => name === 'generation:delta' && (payload as GenerationDelta).messageId === messageId,
  );
}

async function contents(h: Harness, chatId: Id): Promise<string[]> {
  return (await h.call('messages:path', { chatId })).messages.map((message) => message.content);
}

/** A sealed chat with two turns, closed. */
async function sealedChat(h: Harness, mark = MARK): Promise<Id> {
  const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, sealed: true });
  for (const turn of ['one', 'two']) {
    h.runtime.next().content(`${mark} reply ${turn}`).done();
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: `${mark} question ${turn}`,
      attachmentIds: [],
    });
    await h.finished(started.generationId);
  }
  await h.call('sealed:close');
  return chat.id;
}

function blobOf(h: Harness, chatId: Id) {
  return h.vault.database.prepare('SELECT nonce, ciphertext FROM sealed_chats WHERE id = ?').get(chatId) as {
    nonce: Buffer;
    ciphertext: Buffer;
  };
}

describe('sealed chats', () => {
  it('seal a chat out of every vault table, the index, its free pages and the WAL', async () => {
    const h = await chatHarness(tempDir());
    steer(h, 'Lisbon', 0.9);
    const other = await h.converse([['Planning the garden for spring', 'Start with the beds.']]);
    const chat = await h.converse([
      [`${MARK} we are planning a trip to Lisbon in May`, `${MARK} lovely, book Sintra early`],
      [`${MARK} and the budget?`, 'About two thousand.'],
    ]);
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'budget.txt',
      mimeType: 'text/plain',
      bytes: text(`${MARK} hotel 900`),
    });
    h.runtime.next().content('Noted.').done();
    const withFile = await h.call('messages:send', { chatId: chat.id, content: 'see file', attachmentIds: [file.id] });
    await h.finished(withFile.generationId);
    await h.call('chats:update', { chatId: chat.id, patch: { starred: true } });
    await h.indexed();
    const vectorsBefore = h.search.vectorsInMemory;
    // The same checks find it beforehand, so their silence afterwards means something.
    expect(vaultRows(h)).toContain(MARK);
    expect(plainPages(h).includes(MARK)).toBe(true);
    expect((await h.call('search:query', { query: MARK })).messages.length).toBeGreaterThan(0);

    await h.call('sealed:seal', { chatId: chat.id });

    expect(vaultRows(h)).not.toContain(MARK);
    expect(vaultRows(h)).not.toContain('budget.txt');
    expect(plainPages(h).includes(MARK)).toBe(false);
    expect(statSync(`${h.vault.files.database}-wal`).size).toBe(0);
    const db = h.vault.database;
    db.exec('CREATE VIRTUAL TABLE temp.terms USING fts5vocab(main, chunks_fts, row)');
    const terms = (db.prepare('SELECT term FROM temp.terms').all() as { term: string }[]).map((row) => row.term);
    expect(terms.some((term) => term.includes(MARK.toLowerCase()))).toBe(false);
    expect(terms).toContain('garden');
    db.exec("INSERT INTO chunks_fts (chunks_fts) VALUES ('integrity-check')");
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(h.search.vectorsInMemory).toBeLessThan(vectorsBefore);
    expect(await h.call('search:query', { query: MARK })).toMatchObject({ chats: [], messages: [] });
    expect((await h.call('search:query', { query: 'Lisbon trip' })).messages).toEqual([]);
    for (const filter of ['recents', 'starred', 'archived'] as const) {
      expect((await h.call('chats:list', { filter })).items.map((item) => item.id)).toEqual(
        filter === 'recents' ? [other.id] : [],
      );
    }
    expect((await h.refused('chats:get', { chatId: chat.id })).code).toBe('not-found');
    expect((await h.refused('attachments:get', { attachmentId: file.id })).code).toBe('not-found');
    expect(await h.call('sealed:list')).toEqual([
      { id: chat.id, createdAt: expect.any(Number), updatedAt: expect.any(Number) },
    ]);
    expect(h.delivered.filter(([name]) => name === 'sealed:changed')).toEqual([
      ['sealed:changed', { chatId: chat.id, change: 'created', chat: expect.objectContaining({ id: chat.id }) }],
    ]);
    expect(JSON.stringify(h.delivered.filter(([name]) => name === 'sealed:changed'))).not.toContain(MARK);

    // A later chat recalls nothing from it.
    h.runtime.next().content('Pack light.').done();
    const later = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const asked = await h.call('messages:send', {
      chatId: later.id,
      content: 'What should I pack for the Lisbon trip in May?',
      attachmentIds: [],
    });
    expect((await h.finished(asked.generationId)).recall).toEqual([]);
    expect(JSON.stringify(h.runtime.requests.at(-1)?.messages)).not.toContain(MARK);

    // Opened, it is all there: messages, file, settings; unstarred, as a sealed chat is never starred.
    const opened = await h.call('sealed:open', { chatId: chat.id });
    expect(opened).toMatchObject({ id: chat.id, sealed: true, starred: false, projectId: null });
    expect(await contents(h, chat.id)).toEqual([
      `${MARK} we are planning a trip to Lisbon in May`,
      `${MARK} lovely, book Sintra early`,
      `${MARK} and the budget?`,
      'About two thousand.',
      'see file',
      'Noted.',
    ]);
    expect(Buffer.from((await h.call('attachments:get', { attachmentId: file.id })).bytes).toString()).toBe(
      `${MARK} hotel 900`,
    );
  });

  it('unseal back into the vault with the same ids, where search and recall find it again', async () => {
    const h = await chatHarness(tempDir());
    steer(h, 'Lisbon', 0.9);
    const chat = await h.converse([
      [`${MARK} we are planning a trip to Lisbon`, 'Lovely.'],
      ['How long?', 'A week.'],
    ]);
    const before = await h.call('messages:path', { chatId: chat.id });
    await h.call('sealed:seal', { chatId: chat.id });
    expect(await h.call('search:query', { query: MARK })).toMatchObject({ messages: [] });

    expect((await h.refused('sealed:unseal', { chatId: chat.id })).code).toBe('invalid-request');
    await h.call('sealed:open', { chatId: chat.id });
    const unsealed = await h.call('sealed:unseal', { chatId: chat.id });
    expect(unsealed.sealed).toBeUndefined();
    expect(h.sealed.openChatId).toBeNull();
    expect(await h.call('sealed:list')).toEqual([]);
    expect(h.vault.database.prepare('SELECT count(*) AS n FROM sealed_chats').get()).toEqual({ n: 0 });
    const after = await h.call('messages:path', { chatId: chat.id });
    expect(after).toEqual(before);
    expect((await h.call('chats:list', { filter: 'recents' })).items.map((item) => item.id)).toEqual([chat.id]);
    expect(h.delivered).toContainEqual([
      'chats:changed',
      expect.objectContaining({ chatId: chat.id, change: 'created' }),
    ]);

    await h.indexed();
    expect((await h.call('search:query', { query: MARK })).messages[0]?.chatId).toBe(chat.id);
    h.runtime.next().content('Pack light.').done();
    const later = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const asked = await h.call('messages:send', {
      chatId: later.id,
      content: 'What should I pack for the Lisbon trip?',
      attachmentIds: [],
    });
    expect((await h.finished(asked.generationId)).recall.map((source) => source.chatId)).toContain(chat.id);
  });

  it('a new sealed chat replies with instructions and memories, but no recall, tool or embedding', async () => {
    const h = await chatHarness(tempDir());
    h.runtime.tools = true;
    await h.call('instructions:set', { text: 'Always answer in French.' });
    await h.call('memory:add', { text: 'The user is vegetarian.' });
    await h.converse([['We are planning a trip to Lisbon in May.', 'Lovely.']]);
    await h.indexed();
    const embeds = h.runtime.embeds.length;
    const rows = vaultRows(h);

    const chat = await h.call('chats:create', {
      settings: { modelId: 'seer', systemPrompt: 'Be terse.' },
      sealed: true,
    });
    expect(chat).toMatchObject({ sealed: true, activeLeafId: null });
    // Nothing is stored until something is sent.
    expect(await h.call('sealed:list')).toEqual([]);
    h.runtime.next().content(`${MARK} answer`).done();
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: `${MARK} what should I pack for the Lisbon trip?`,
      attachmentIds: [],
    });
    const message = await h.finished(started.generationId);
    const request = h.runtime.requests.at(-1);
    expect(request?.messages[0]?.content).toContain('Always answer in French.');
    expect(request?.messages[0]?.content).toContain('The user is vegetarian.');
    expect(request?.messages[0]?.content).toContain('Be terse.');
    expect(JSON.stringify(request?.messages)).not.toContain('recalled_context');
    expect(request?.tools).toBeUndefined();
    expect(message).toMatchObject({ recall: [], savedMemories: [] });
    expect(h.runtime.embeds).toHaveLength(embeds);
    expect(await h.call('sealed:list')).toEqual([expect.objectContaining({ id: chat.id })]);
    // Its own view hears of its title; the lists never do (the renderer keeps `sealed` out of them).
    const announced = h.delivered.filter(
      ([name, payload]) => name === 'chats:changed' && (payload as { chatId: Id }).chatId === chat.id,
    );
    expect(announced.every(([, payload]) => (payload as { chat: { sealed?: boolean } }).chat.sealed)).toBe(true);
    expect(vaultRows(h)).not.toContain(MARK);
    expect(vaultRows(h).length).toBeGreaterThan(rows.length);
    expect(await h.call('search:query', { query: MARK })).toMatchObject({ messages: [] });

    expect((await h.refused('chats:update', { chatId: chat.id, patch: { starred: true } })).code).toBe(
      'invalid-request',
    );
    const project = await h.call('projects:create', { name: 'Trips' });
    expect((await h.refused('chats:update', { chatId: chat.id, patch: { projectId: project.id } })).code).toBe(
      'invalid-request',
    );
    expect((await h.refused('chats:create', { settings: {}, sealed: true, projectId: project.id })).message).toMatch(
      /project/,
    );
    expect((await h.refused('chats:create', { settings: {}, sealed: true, incognito: true })).code).toBe(
      'invalid-request',
    );
  });

  it('keeps images, files, edits, titles and settings across close and reopen', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, sealed: true });
    const image = await h.call('attachments:add', { chatId: chat.id, name: 'tiny.png', mimeType: '', bytes: PNG });
    const notes = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'notes.txt',
      mimeType: '',
      bytes: text(`${MARK} notes`),
    });
    h.runtime.next().content('first').done();
    const first = await h.call('messages:send', {
      chatId: chat.id,
      content: 'Look at these',
      attachmentIds: [image.id, notes.id],
    });
    await h.finished(first.generationId);
    h.runtime.next().content('second').done();
    const edited = await h.call('messages:edit', {
      messageId: first.userMessage?.id ?? '',
      content: 'Look again',
      attachmentIds: [notes.id],
    });
    await h.finished(edited.generationId);
    await h.call('chats:update', { chatId: chat.id, patch: { title: 'Private', settings: { temperature: 0.4 } } });
    await h.call('messages:select-branch', { chatId: chat.id, messageId: first.userMessage?.id ?? '' });
    const before = await h.call('messages:path', { chatId: chat.id });

    await h.call('sealed:close');
    expect((await h.refused('chats:get', { chatId: chat.id })).code).toBe('not-found');
    expect((await h.refused('attachments:get', { attachmentId: image.id })).code).toBe('not-found');

    await h.call('sealed:open', { chatId: chat.id });
    expect(await h.call('chats:get', { chatId: chat.id })).toMatchObject({
      title: 'Private',
      settings: { temperature: 0.4 },
    });
    expect(await h.call('messages:path', { chatId: chat.id })).toEqual(before);
    expect(Buffer.from((await h.call('attachments:get', { attachmentId: image.id })).bytes).equals(PNG)).toBe(true);
  });

  it('is written on every change worth keeping, under a fresh nonce, and not when nothing changed', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    const first = blobOf(h, chatId);
    await h.call('sealed:open', { chatId });
    await h.call('sealed:close');
    expect(blobOf(h, chatId)).toEqual(first);

    await h.call('sealed:open', { chatId });
    await h.call('chats:update', { chatId, patch: { title: 'Renamed' } });
    const renamed = blobOf(h, chatId);
    expect(renamed.nonce.equals(first.nonce)).toBe(false);
    await h.call('sealed:close');
    expect(blobOf(h, chatId)).toEqual(renamed);
  });

  it('only the seal secret opens a blob: not the master key, not another chat, not a changed byte or nonce', async () => {
    const h = await chatHarness(tempDir());
    const a = await sealedChat(h, 'ALPHA');
    const b = await sealedChat(h, 'BRAVO');
    const blobA = blobOf(h, a);
    const blobB = blobOf(h, b);
    const { chatKey, openChat } = await vi.importActual<typeof import('../vault/seal')>('../vault/seal');
    const file = readSealKey(h.vault.database);
    if (!file) throw new Error('no seal key');
    const actualWrap = await vi.importActual<typeof import('../vault/wrap')>('../vault/wrap');
    const secret = await actualWrap.unwrapMasterKey(file, softwareKeyProvider, undefined, 'seal');
    const masterKey = h.vault.withMasterKey((key) => Buffer.from(key));
    const open = (key: Buffer, id: Id, blob: { nonce: Buffer; ciphertext: Buffer }) =>
      openChat(key, id, SEALED_FORMAT, blob.nonce, blob.ciphertext);

    expect(open(chatKey(secret, a), a, blobA).subarray(0, 15).toString()).toBe('SQLite format 3');
    expect(() => open(chatKey(masterKey, a), a, blobA)).toThrow(/changed or damaged/);
    expect(() => open(masterKey, a, blobA)).toThrow(/changed or damaged/);
    expect(() => open(chatKey(secret, b), b, blobA)).toThrow(/changed or damaged/);
    expect(() => open(chatKey(secret, a), b, blobA)).toThrow(/changed or damaged/);
    expect(() => open(chatKey(secret, a), a, { ...blobA, nonce: blobB.nonce })).toThrow(/changed or damaged/);
    expect(() => openChat(chatKey(secret, a), a, 2, blobA.nonce, blobA.ciphertext)).toThrow(/newer version/);

    const update = h.vault.database.prepare('UPDATE sealed_chats SET nonce = ?, ciphertext = ? WHERE id = ?');
    const refusedWith = async (id: Id, nonce: Buffer, ciphertext: Buffer) => {
      update.run(nonce, ciphertext, id);
      const error = await h.refused('sealed:open', { chatId: id });
      expect(h.sealed.openChatId).toBeNull();
      return error;
    };
    const flipped = Buffer.from(blobA.ciphertext);
    flipped[100] = (flipped[100] ?? 0) ^ 1;
    expect(await refusedWith(a, blobA.nonce, flipped)).toMatchObject({ code: 'corrupt' });
    const tag = Buffer.from(blobA.ciphertext);
    tag[tag.length - 1] = (tag[tag.length - 1] ?? 0) ^ 1;
    expect(await refusedWith(a, blobA.nonce, tag)).toMatchObject({ code: 'corrupt' });
    expect(await refusedWith(a, blobA.ciphertext.subarray(0, 12), blobA.ciphertext)).toMatchObject({ code: 'corrupt' });
    expect(await refusedWith(a, blobB.nonce, blobA.ciphertext)).toMatchObject({ code: 'corrupt' });
    // Swapped whole, each row holds a sound blob for the other chat's id.
    update.run(blobB.nonce, blobB.ciphertext, a);
    update.run(blobA.nonce, blobA.ciphertext, b);
    expect((await h.refused('sealed:open', { chatId: a })).code).toBe('corrupt');
    expect((await h.refused('sealed:open', { chatId: b })).code).toBe('corrupt');
    update.run(blobA.nonce, blobA.ciphertext, a);
    update.run(blobB.nonce, blobB.ciphertext, b);
    await h.call('sealed:open', { chatId: a });
    expect((await contents(h, a))[0]).toBe('ALPHA question one');
    secret.fill(0);
    masterKey.fill(0);
  });

  it('zeroes every chat key and seal secret once done with, and never sends one out', async () => {
    const h = await chatHarness(tempDir());
    handed.keys.length = 0;
    handed.secrets.length = 0;
    const chatId = await sealedChat(h);
    await h.call('sealed:open', { chatId });
    expect(handed.secrets.length).toBeGreaterThan(0);
    expect(handed.secrets.every(zeroed)).toBe(true);
    const held = handed.keys.at(-1);
    if (!held) throw new Error('no key');
    expect(zeroed(held)).toBe(false);
    const visible = [held.toString('hex'), held.toString('base64')];
    const sent = JSON.stringify([h.delivered, await h.call('chats:get', { chatId }), await h.call('sealed:list')]);
    for (const form of visible) expect(sent).not.toContain(form);
    await h.call('sealed:close');
    expect(handed.keys.every(zeroed)).toBe(true);
  });

  it('closes when another chat is opened, a new one started, by hand, on lock and on the way out', async () => {
    const h = await chatHarness(tempDir());
    const a = await sealedChat(h, 'ALPHA');
    const b = await sealedChat(h, 'BRAVO');
    const closes: (() => Promise<unknown>)[] = [
      () => h.call('sealed:open', { chatId: b }),
      () => h.call('chats:create', { settings: {} }),
      () => h.call('chats:create', { settings: {}, incognito: true }),
      () => h.call('sealed:close'),
      async () => h.vault.lock(),
      async () => {
        // As before-quit does: the servers stop, then the vault locks.
        h.runtime.shutdown();
        h.vault.lock();
      },
      () => h.vault.rotate(),
    ];
    for (const close of closes) {
      if (h.vault.state !== 'unlocked') await h.vault.unlock();
      await h.call('sealed:open', { chatId: a });
      handed.keys.length = 0;
      expect(h.sealed.openChatId).toBe(a);
      const held = h.vault.session;
      await close();
      expect(h.sealed.hasChat(a)).toBe(false);
      if (h.vault.session === held) expect((await h.refused('chats:get', { chatId: a })).code).toBe('not-found');
      expect(() => h.sealed.store.getChat(a)).toThrow(/no longer exists/);
    }
    expect(h.vault.state).toBe('unlocked');
    await h.call('sealed:open', { chatId: a });
    expect((await contents(h, a))[0]).toBe('ALPHA question one');
  });

  it('a lock mid-reply stores the reply so far in the sealed chat, and the model server is wiped', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, sealed: true });
    h.runtime.next().content(`${MARK} half a rep`);
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Tell me', attachmentIds: [] });
    await h.until(() => deltas(h, started.assistantMessage.id).length > 0);
    const wipes = h.runtime.wipes;
    h.vault.lock();
    expect(h.runtime.wipes).toBeGreaterThan(wipes);
    expect(h.holds()).toBe(0);
    await h.vault.unlock();
    expect(await h.call('generation:active')).toEqual([]);
    await h.call('sealed:open', { chatId: chat.id });
    const path = await h.call('messages:path', { chatId: chat.id });
    expect(path.messages.map((message) => [message.content, message.status])).toEqual([
      ['Tell me', 'complete'],
      [`${MARK} half a rep`, 'stopped'],
    ]);
  });

  it('leaving mid-reply stores the reply so far, and wipes the server only if the chat used it', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    await h.call('sealed:open', { chatId });
    let wipes = h.runtime.wipes;
    await h.call('sealed:close');
    expect(h.runtime.wipes).toBe(wipes);

    await h.call('sealed:open', { chatId });
    h.runtime.next().content('cut short');
    const started = await h.call('messages:send', { chatId, content: 'Go on', attachmentIds: [] });
    await h.until(() => deltas(h, started.assistantMessage.id).length > 0);
    wipes = h.runtime.wipes;
    await h.call('chats:create', { settings: {} });
    expect(h.runtime.wipes).toBe(wipes + 1);
    expect(await h.call('generation:active')).toEqual([]);
    expect(h.holds()).toBe(0);
    await h.call('sealed:open', { chatId });
    expect((await h.call('messages:path', { chatId })).messages.slice(-2).map((m) => [m.content, m.status])).toEqual([
      ['Go on', 'complete'],
      ['cut short', 'stopped'],
    ]);
  });

  it('a seal that fails before its rows are deleted leaves the chat in the vault only', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([[`${MARK} keep me`, 'Kept.']]);
    const before = await h.call('messages:path', { chatId: chat.id });
    h.vault.database.exec(
      "CREATE TEMP TRIGGER crash BEFORE DELETE ON chats BEGIN SELECT RAISE(ABORT, 'crash between the two writes'); END",
    );
    expect((await h.refused('sealed:seal', { chatId: chat.id })).code).toBe('internal');
    expect(h.vault.database.prepare('SELECT count(*) AS n FROM sealed_chats').get()).toEqual({ n: 0 });
    expect(await h.call('sealed:list')).toEqual([]);
    expect(await h.call('messages:path', { chatId: chat.id })).toEqual(before);
    // The seal key made on the way is not kept without the chat it was for.
    expect(readSealKey(h.vault.database)).toBeNull();

    h.vault.database.exec('DROP TRIGGER temp.crash');
    await h.call('sealed:seal', { chatId: chat.id });
    expect(await h.call('sealed:list')).toHaveLength(1);
    expect(h.vault.database.prepare('SELECT count(*) AS n FROM chats').get()).toEqual({ n: 0 });
  });

  it('refuses to seal a chat being replied to, or one already sealed, and seals one sent to meanwhile not at all', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['Hello', 'Hi.']]);
    h.runtime.next().content('going');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'More', attachmentIds: [] });
    await h.until(() => deltas(h, started.assistantMessage.id).length > 0);
    expect((await h.refused('sealed:seal', { chatId: chat.id })).code).toBe('busy');
    await h.call('generation:stop', { generationId: started.generationId });
    await h.finished(started.generationId);

    // A reply that starts while Touch ID is up stops the seal before anything is written.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agree = softwareKeyProvider.agreeHybrid;
    const spy = vi.spyOn(softwareKeyProvider, 'agreeHybrid').mockImplementation(async (...args) => {
      await gate;
      return agree(...args);
    });
    try {
      const sealing = h.refused('sealed:seal', { chatId: chat.id });
      await h.until(() => spy.mock.calls.length > 0);
      h.runtime.next().content('again');
      const meanwhile = await h.call('messages:send', { chatId: chat.id, content: 'Quick', attachmentIds: [] });
      await h.until(() => deltas(h, meanwhile.assistantMessage.id).length > 0);
      release();
      expect((await sealing).code).toBe('busy');
      await h.call('generation:stop', { generationId: meanwhile.generationId });
      await h.finished(meanwhile.generationId);
    } finally {
      spy.mockRestore();
    }
    expect(await h.call('sealed:list')).toEqual([]);
    expect((await contents(h, chat.id)).at(-1)).toBe('again');

    await h.call('sealed:seal', { chatId: chat.id });
    expect((await h.refused('sealed:seal', { chatId: chat.id })).code).toBe('invalid-request');
    const ghost = await h.call('chats:create', { settings: {}, incognito: true });
    expect((await h.refused('sealed:seal', { chatId: ghost.id })).code).toBe('invalid-request');
  });

  it('sealing wipes the model server and ends speech once the chat is sealed, and waits for any other reply', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['Hello', 'Hi.']]);
    const other = await h.call('chats:create', { settings: { modelId: 'seer' } });
    h.runtime.next().content('going');
    const started = await h.call('messages:send', { chatId: other.id, content: 'Elsewhere', attachmentIds: [] });
    await h.until(() => deltas(h, started.assistantMessage.id).length > 0);
    const wipes = h.runtime.wipes;
    expect((await h.refused('sealed:seal', { chatId: chat.id })).code).toBe('busy');
    expect(h.runtime.wipes).toBe(wipes);
    expect(h.speechEnds()).toBe(0);
    await h.call('generation:stop', { generationId: started.generationId });
    await h.finished(started.generationId);

    await h.call('sealed:seal', { chatId: chat.id });
    expect(h.runtime.wipes).toBe(wipes + 1);
    expect(h.speechEnds()).toBe(1);
  });

  it('is deleted without opening it, and only a new chat moves in or out, files and all', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    const agreements = vi.spyOn(softwareKeyProvider, 'agreeHybrid');
    try {
      await h.call('chats:delete', { chatId });
      expect(agreements).not.toHaveBeenCalled();
    } finally {
      agreements.mockRestore();
    }
    expect(await h.call('sealed:list')).toEqual([]);
    expect(h.delivered).toContainEqual(['sealed:changed', { chatId, change: 'deleted', chat: null }]);
    expect((await h.refused('sealed:open', { chatId })).code).toBe('not-found');

    const draft = await h.call('chats:create', { settings: { modelId: 'seer', temperature: 0.5 } });
    const file = await h.call('attachments:add', {
      chatId: draft.id,
      name: 'early.txt',
      mimeType: '',
      bytes: text(`${MARK} added first`),
    });
    const moved = await h.call('chats:update', { chatId: draft.id, patch: { sealed: true } });
    expect(moved).toMatchObject({ id: draft.id, sealed: true, settings: { temperature: 0.5 } });
    expect(h.store.findChat(draft.id)).toBeNull();
    expect(vaultRows(h)).not.toContain(MARK);
    const back = await h.call('chats:update', { chatId: draft.id, patch: { sealed: false } });
    expect(back.sealed).toBeUndefined();
    expect(h.sealed.openChatId).toBeNull();
    const resealed = await h.call('chats:update', { chatId: draft.id, patch: { sealed: true } });
    expect(resealed.sealed).toBe(true);
    const toIncognito = await h.call('chats:update', { chatId: draft.id, patch: { incognito: true } });
    expect(toIncognito).toMatchObject({ incognito: true });
    expect(h.sealed.openChatId).toBeNull();
    await h.call('chats:update', { chatId: draft.id, patch: { sealed: true } });
    expect(h.incognito.held).toBe(false);
    const started = await h.call('messages:send', { chatId: draft.id, content: 'Hi', attachmentIds: [file.id] });
    await h.finished(started.generationId);
    expect((await h.refused('chats:update', { chatId: draft.id, patch: { sealed: false } })).code).toBe(
      'invalid-request',
    );
    await h.call('sealed:close');
    await h.call('sealed:open', { chatId: draft.id });
    expect((await h.call('messages:path', { chatId: draft.id })).messages[0]?.attachments[0]?.id).toBe(file.id);
  });

  it('carries over a key rotation untouched', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    const wrapped = h.vault.database.prepare("SELECT value FROM meta WHERE key = 'seal_key'").get();
    const blob = blobOf(h, chatId);
    const oldKey = h.vault.withMasterKey((key) => Buffer.from(key));
    await h.vault.rotate();
    expect(h.vault.withMasterKey((key) => key.equals(oldKey))).toBe(false);
    expect(h.vault.database.prepare("SELECT value FROM meta WHERE key = 'seal_key'").get()).toEqual(wrapped);
    expect(blobOf(h, chatId)).toEqual(blob);
    await h.call('sealed:open', { chatId });
    expect(await contents(h, chatId)).toEqual([
      `${MARK} question one`,
      `${MARK} reply one`,
      `${MARK} question two`,
      `${MARK} reply two`,
    ]);
  });

  it('travels in an export, re-wrapped to new seal keys where it is imported', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    const oldWrap = readSealKey(h.vault.database);
    const file = join(tempDir(), 'vault.locretvault');
    const secret = await h.sealed.exportSecret();
    expect(secret).not.toBeNull();
    await exportVault(h.vault, file, 'correct horse battery', secret);
    expect(secret && zeroed(secret)).toBe(false);
    secret?.fill(0);
    expect(readFileSync(file).readUInt16BE(8)).toBe(2);

    const elsewhere = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await elsewhere.import((staged, signal) =>
      readVaultExport(file, 'correct horse battery', staged, signal, softwareKeyProvider),
    );
    const newWrap = readSealKey(elsewhere.database);
    expect(newWrap?.providerPublicKey.equals(oldWrap?.providerPublicKey ?? Buffer.alloc(0))).toBe(false);
    const sealed = new SealedChats({
      vault: elsewhere,
      runtime: { wipeConversationState: () => {} },
      endReply: () => {},
      endSpeech: () => {},
      emit: () => {},
    });
    expect(sealed.list().map((chat) => chat.id)).toEqual([chatId]);
    await sealed.open(chatId);
    expect(sealed.store.path(chatId, null, 10).messages.map((message) => message.content)).toEqual([
      `${MARK} question one`,
      `${MARK} reply one`,
      `${MARK} question two`,
      `${MARK} reply two`,
    ]);
    sealed.close();
    elsewhere.lock();

    // As version 1, which carries no seal secret, the same file no longer opens.
    const downgraded = readFileSync(file);
    downgraded.writeUInt16BE(1, 8);
    writeFileSync(file, downgraded);
    const again = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await expect(
      again.import((staged, signal) =>
        readVaultExport(file, 'correct horse battery', staged, signal, softwareKeyProvider),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/corrupt|auth-failed/) });
  });

  it('a vault that never sealed a chat exports as version 1, which imports as before', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Hello', 'Hi.']]);
    expect(await h.sealed.exportSecret()).toBeNull();
    const file = join(tempDir(), 'vault.locretvault');
    await exportVault(h.vault, file, 'correct horse battery');
    expect(readFileSync(file).readUInt16BE(8)).toBe(1);
    const elsewhere = new Vault(vaultFiles(tempDir()), softwareKeyProvider);
    await elsewhere.import((staged, signal) =>
      readVaultExport(file, 'correct horse battery', staged, signal, softwareKeyProvider),
    );
    expect(readSealKey(elsewhere.database)).toBeNull();
    expect(elsewhere.database.prepare('SELECT content FROM messages ORDER BY seq').all()).toEqual([
      { content: 'Hello' },
      { content: 'Hi.' },
    ]);
  });

  it('opens a blob written by an older schema, migrating its copy in memory', async () => {
    const h = await chatHarness(tempDir());
    await sealedChat(h);
    // Version 4's schema, as a chat sealed before the next migration would have written it.
    const old = new Database(':memory:');
    for (const step of MIGRATIONS.slice(0, 4)) step(old);
    old.pragma('user_version = 4');
    old.exec(`
      INSERT INTO chats (id, title, created_at, updated_at, active_leaf_id) VALUES ('old-chat', 'Old', 1, 2, NULL);
      INSERT INTO messages (id, chat_id, role, content, status, created_at) VALUES ('m1', 'old-chat', 'user', 'from before', 'complete', 1);
      UPDATE chats SET active_leaf_id = 'm1';
    `);
    const plain = old.serialize();
    const file = readSealKey(h.vault.database);
    if (!file) throw new Error('no seal key');
    const actualWrap = await vi.importActual<typeof import('../vault/wrap')>('../vault/wrap');
    const { chatKey } = await vi.importActual<typeof import('../vault/seal')>('../vault/seal');
    const secret = await actualWrap.unwrapMasterKey(file, softwareKeyProvider, undefined, 'seal');
    const key = chatKey(secret, 'old-chat');
    const blob = sealChat(key, 'old-chat', plain);
    h.vault.database
      .prepare(
        'INSERT INTO sealed_chats (id, format, created_at, updated_at, nonce, ciphertext) VALUES (?, 1, 1, 2, ?, ?)',
      )
      .run('old-chat', blob.nonce, blob.ciphertext);

    await h.call('sealed:open', { chatId: 'old-chat' });
    expect(await contents(h, 'old-chat')).toEqual(['from before']);
    await h.call('chats:update', { chatId: 'old-chat', patch: { title: 'Still old' } });
    await h.call('sealed:close');
    const rewritten = blobOf(h, 'old-chat');
    const { openChat } = await vi.importActual<typeof import('../vault/seal')>('../vault/seal');
    const migrated = new Database(openChat(key, 'old-chat', 1, rewritten.nonce, rewritten.ciphertext));
    expect(migrated.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    secret.fill(0);
    key.fill(0);
  });

  it('serves nothing while locked', async () => {
    const h = await chatHarness(tempDir());
    const chatId = await sealedChat(h);
    h.vault.lock();
    for (const [channel, request] of [
      ['sealed:list', undefined],
      ['sealed:open', { chatId }],
      ['sealed:close', undefined],
      ['sealed:seal', { chatId }],
      ['sealed:unseal', { chatId }],
    ] as const) {
      expect((await h.refused(channel, request as never)).code).toBe('locked');
    }
  });
});
