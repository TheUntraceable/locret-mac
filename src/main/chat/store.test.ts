import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import type { Chat, Id } from '../../shared/types';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { MIGRATIONS, openVaultDatabase, SCHEMA_VERSION } from '../vault/database';
import { generateMasterKey } from '../vault/wrap';
import { ChatStore, titleFrom } from './store';

const tempDir = tempDirs();
const MARKER = 'LOCRET-CHAT-MARKER-c41d7e';

describe('schema migration', () => {
  it('upgrades a version-1 vault with data in it, keeping the data', () => {
    const path = join(tempDir(), 'vault.db');
    const key = generateMasterKey();
    // A vault as version 1 wrote it: same cipher settings, only the first migration.
    const v1 = new Database(path);
    v1.pragma("cipher = 'sqlcipher'");
    v1.pragma('legacy = 4');
    v1.key(Buffer.concat([Buffer.from('raw:bin:'), key]));
    v1.pragma('journal_mode = WAL');
    MIGRATIONS[0]?.(v1);
    v1.pragma('user_version = 1');
    v1.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('created_at', '1796000000000');
    v1.close();

    const db = openVaultDatabase(path, key, { create: false });
    expect(SCHEMA_VERSION).toBe(8);
    expect(db.pragma('user_version', { simple: true })).toBe(8);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'created_at'").get()).toEqual({ value: '1796000000000' });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    expect(tables.map((table) => (table as { name: string }).name)).toEqual([
      'attachments',
      'chats',
      'chunk_vectors',
      'chunks',
      'chunks_fts',
      'chunks_fts_config',
      'chunks_fts_data',
      'chunks_fts_docsize',
      'chunks_fts_idx',
      'memories',
      'messages',
      'meta',
      'projects',
      'recalls',
      'sealed_chats',
      'voice_recordings',
      'web_searches',
    ]);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const store = new ChatStore(() => db);
    const chat = store.createChat({
      modelId: null,
      systemPrompt: null,
      temperature: null,
      maxTokens: null,
      contextLength: null,
      recallEnabled: true,
    });
    const user = store.insertMessage({
      chatId: chat.id,
      parentId: null,
      role: 'user',
      content: 'hi',
      status: 'complete',
    });
    store.setActiveLeaf(chat.id, user);
    expect(store.path(chat.id, null, 10).messages.map((message) => message.content)).toEqual(['hi']);
    db.close();

    const again = openVaultDatabase(path, key, { create: false });
    expect(again.pragma('user_version', { simple: true })).toBe(8);
    expect(again.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 1 });
    again.close();
  });
});

describe('migration to web search', () => {
  it('adds the switch off to every chat in a version-7 vault, and the record of searches, losing nothing', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['Hello there']);
    const key = h.vault.withMasterKey((masterKey) => Buffer.from(masterKey));
    h.vault.lock();
    const raw = new Database(h.vault.files.database);
    raw.pragma("cipher = 'sqlcipher'");
    raw.pragma('legacy = 4');
    raw.key(Buffer.concat([Buffer.from('raw:bin:'), key]));
    raw.exec('DROP TABLE web_searches; ALTER TABLE chats DROP COLUMN web_search;');
    raw.pragma('user_version = 7');
    const shipped = new Database(':memory:');
    for (const step of MIGRATIONS.slice(0, 7)) step(shipped);
    const shape = (db: Database.Database) => ({
      tables: db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(),
      chats: db.pragma('table_info(chats)'),
    });
    expect(shape(raw)).toEqual(shape(shipped));
    const before = raw.prepare('SELECT * FROM chats').all();
    const messages = raw.prepare('SELECT * FROM messages ORDER BY seq').all();
    raw.close();

    await h.vault.unlock();
    const db = h.vault.database;
    expect(db.pragma('user_version', { simple: true })).toBe(8);
    expect(db.prepare('SELECT * FROM chats').all()).toEqual(
      (before as object[]).map((row) => ({ ...row, web_search: 0 })),
    );
    expect(db.prepare('SELECT * FROM messages ORDER BY seq').all()).toEqual(messages);
    expect(db.prepare('SELECT count(*) AS n FROM web_searches').get()).toEqual({ n: 0 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect((await h.call('chats:get', { chatId: chat.id })).settings.webSearch).toBe(false);
    const path = await h.call('messages:path', { chatId: chat.id });
    expect(path.messages.map((message) => message.webSearches)).toEqual([[], []]);
  });
});

describe('message tree', () => {
  it('appends to the active leaf and returns the path with siblings, attachments and stats', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['one', 'two']);
    const page = await h.call('messages:path', { chatId: chat.id });
    expect(page.messages.map((message) => [message.role, message.content])).toEqual([
      ['user', 'one'],
      ['assistant', 're: one'],
      ['user', 'two'],
      ['assistant', 're: two'],
    ]);
    expect(page.messages.map((message) => message.parentId)).toEqual([
      null,
      page.messages[0]?.id,
      page.messages[1]?.id,
      page.messages[2]?.id,
    ]);
    expect(page.activeLeafId).toBe(page.messages[3]?.id);
    expect(page.olderCursor).toBeNull();
    for (const message of page.messages) {
      expect(message.siblings).toEqual({ ids: [message.id], index: 0 });
      expect(message.recall).toEqual([]);
      expect(message.savedMemories).toEqual([]);
    }
    expect(page.messages[3]?.stats).toMatchObject({ modelId: 'seer', modelName: 'Seer', stopReason: 'end' });
    expect(page.messages[0]?.stats).toBeNull();
  });

  it('edits a user message into a sibling with its own reply, in creation order', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['one', 'two']);
    const [, , two] = (await h.call('messages:path', { chatId: chat.id })).messages;
    if (!two) throw new Error('missing');

    h.runtime.next().content('re: two, edited').done();
    const edited = await h.call('messages:edit', { messageId: two.id, content: 'two, edited', attachmentIds: [] });
    expect(edited.userMessage?.parentId).toBe(two.parentId);
    expect(edited.userMessage?.siblings).toEqual({ ids: [two.id, edited.userMessage?.id], index: 1 });
    expect(edited.assistantMessage).toMatchObject({ status: 'streaming', parentId: edited.userMessage?.id });
    await h.finished(edited.generationId);

    h.runtime.next().content('third').done();
    const third = await h.call('messages:edit', { messageId: two.id, content: 'two, again', attachmentIds: [] });
    await h.finished(third.generationId);
    const page = await h.call('messages:path', { chatId: chat.id });
    expect(page.messages.map((message) => message.content)).toEqual(['one', 're: one', 'two, again', 'third']);
    expect(page.messages[2]?.siblings).toEqual({
      ids: [two.id, edited.userMessage?.id, third.userMessage?.id],
      index: 2,
    });
  });

  it('retries a reply as a sibling, optionally with another model that becomes the chat model', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['hello']);
    const [user, reply] = (await h.call('messages:path', { chatId: chat.id })).messages;
    if (!user || !reply) throw new Error('missing');

    h.runtime.next().content('again').done();
    const retried = await h.call('messages:retry', { messageId: reply.id, modelId: 'plain' });
    expect(retried.userMessage).toBeNull();
    expect(retried.assistantMessage.parentId).toBe(user.id);
    expect(retried.assistantMessage.siblings).toEqual({ ids: [reply.id, retried.assistantMessage.id], index: 1 });
    const message = await h.finished(retried.generationId);
    expect(message.stats).toMatchObject({ modelId: 'plain', modelName: 'Plain' });
    expect((await h.call('chats:get', { chatId: chat.id })).settings.modelId).toBe('plain');
    expect(h.runtime.loads.at(-1)).toEqual({ modelId: 'plain', contextLength: 16_384 });

    expect((await h.refused('messages:retry', { messageId: user.id })).code).toBe('invalid-request');
    expect((await h.refused('messages:edit', { messageId: reply.id, content: 'x', attachmentIds: [] })).code).toBe(
      'invalid-request',
    );
  });

  it('selecting a branch descends to the leaf last shown in it', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['a', 'b', 'c']);
    const original = (await h.call('messages:path', { chatId: chat.id })).messages;
    const b = original[2];
    if (!b) throw new Error('missing');

    // A second version of b, continued for two more turns.
    h.runtime.next().content('re: b2').done();
    const edit = await h.call('messages:edit', { messageId: b.id, content: 'b2', attachmentIds: [] });
    await h.finished(edit.generationId);
    for (const content of ['c2', 'd2']) {
      const started = await h.call('messages:send', { chatId: chat.id, content, attachmentIds: [] });
      await h.finished(started.generationId);
    }
    const second = (await h.call('messages:path', { chatId: chat.id })).messages;
    expect(second.map((message) => message.content)).toEqual(['a', 're: a', 'b2', 're: b2', 'c2', 'OK', 'd2', 'OK']);

    // Back to the first version of b: its branch's last leaf, three turns deep.
    const back = await h.call('messages:select-branch', { chatId: chat.id, messageId: b.id });
    expect(back.messages.map((message) => message.content)).toEqual(original.map((message) => message.content));
    expect(back.activeLeafId).toBe(original.at(-1)?.id);
    expect((await h.call('chats:get', { chatId: chat.id })).activeLeafId).toBe(original.at(-1)?.id);

    // And forward again: not to b2's first reply, but to where that branch was left.
    const forward = await h.call('messages:select-branch', { chatId: chat.id, messageId: edit.userMessage?.id ?? '' });
    expect(forward.activeLeafId).toBe(second.at(-1)?.id);

    // Inside a branch, a retried reply is remembered the same way.
    const lastReply = second.at(-1);
    if (!lastReply) throw new Error('missing');
    h.runtime.next().content('retried').done();
    const retry = await h.call('messages:retry', { messageId: lastReply.id });
    await h.finished(retry.generationId);
    await h.call('messages:select-branch', { chatId: chat.id, messageId: b.id });
    const again = await h.call('messages:select-branch', { chatId: chat.id, messageId: edit.userMessage?.id ?? '' });
    expect(again.activeLeafId).toBe(retry.assistantMessage.id);

    expect((await h.refused('messages:select-branch', { chatId: chat.id, messageId: 'nope' })).code).toBe('not-found');
  });

  it('pages a long path from the newest end towards the root', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(Array.from({ length: 12 }, (_, index) => `m${index}`));
    const all = (await h.call('messages:path', { chatId: chat.id, limit: 200 })).messages;
    expect(all).toHaveLength(24);

    const seen: Id[] = [];
    let page = await h.call('messages:path', { chatId: chat.id, limit: 10 });
    seen.unshift(...page.messages.map((message) => message.id));
    expect(page.messages.map((message) => message.content)).toEqual(all.slice(14).map((message) => message.content));
    while (page.olderCursor) {
      expect(page.olderCursor).toBe(page.messages[0]?.id);
      page = await h.call('messages:path', { chatId: chat.id, before: page.olderCursor, limit: 10 });
      seen.unshift(...page.messages.map((message) => message.id));
    }
    expect(seen).toEqual(all.map((message) => message.id));
    expect(page.messages).toHaveLength(4);
    expect(page.messages[0]?.parentId).toBeNull();
  });
});

describe('chat list', () => {
  async function listAll(h: Awaited<ReturnType<typeof chatHarness>>, filter: 'recents' | 'starred' | 'archived') {
    return (await h.call('chats:list', { filter, limit: 200 })).items.map((chat) => chat.id);
  }

  it('filters starred, recents and archived, newest activity first, without empty chats', async () => {
    const h = await chatHarness(tempDir());
    const a = await h.chatWith(['a']);
    const b = await h.chatWith(['b']);
    const c = await h.chatWith(['c']);
    const d = await h.chatWith(['d']);
    const empty = await h.call('chats:create', {});
    await h.call('chats:update', { chatId: b.id, patch: { starred: true } });
    await h.call('chats:update', { chatId: c.id, patch: { archived: true } });
    await h.call('chats:update', { chatId: d.id, patch: { starred: true, archived: true } });
    await h.call('chats:update', { chatId: empty.id, patch: { starred: true } });

    expect(await listAll(h, 'starred')).toEqual([b.id]);
    expect(await listAll(h, 'recents')).toEqual([a.id]);
    expect(await listAll(h, 'archived')).toEqual([d.id, c.id]);

    // A reply finishing is activity: the chat moves to the top.
    const started = await h.call('messages:send', { chatId: a.id, content: 'more', attachmentIds: [] });
    await h.finished(started.generationId);
    await h.call('chats:update', { chatId: b.id, patch: { starred: false } });
    expect(await listAll(h, 'recents')).toEqual([a.id, b.id]);
    expect(await h.call('chats:get', { chatId: empty.id })).toMatchObject({ starred: true, activeLeafId: null });
  });

  it('pages with a cursor that neither repeats nor skips rows that did not change', async () => {
    const h = await chatHarness(tempDir());
    const chats: Chat[] = [];
    for (let index = 0; index < 7; index++) chats.push(await h.chatWith([`chat ${index}`]));
    const newestFirst = chats.map((chat) => chat.id).reverse();

    const first = await h.call('chats:list', { filter: 'recents', limit: 3 });
    expect(first.items.map((chat) => chat.id)).toEqual(newestFirst.slice(0, 3));
    // Between pages, a chat from the next page gets new activity and one from this page is deleted.
    const moved = newestFirst[4] ?? '';
    const started = await h.call('messages:send', { chatId: moved, content: 'bump', attachmentIds: [] });
    await h.finished(started.generationId);
    await h.call('chats:delete', { chatId: newestFirst[1] ?? '' });

    const second = await h.call('chats:list', { filter: 'recents', cursor: first.nextCursor ?? '', limit: 3 });
    expect(second.items.map((chat) => chat.id)).toEqual([newestFirst[3], newestFirst[5], newestFirst[6]]);
    expect(second.nextCursor).toBeNull();
    expect((await h.refused('chats:list', { filter: 'recents', cursor: 'garbage' })).code).toBe('invalid-request');
  });

  it('removes never-sent chats and unsent attachments when the vault unlocks', async () => {
    const h = await chatHarness(tempDir());
    const kept = await h.chatWith(['kept']);
    const empty = await h.call('chats:create', {});
    const draft = await h.call('attachments:add', {
      chatId: kept.id,
      name: 'draft.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('draft text'),
    });
    const inEmpty = await h.call('attachments:add', {
      chatId: empty.id,
      name: 'x.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('x'),
    });
    h.runtime.next().content('seen').done();
    const sent = await h.call('attachments:add', {
      chatId: kept.id,
      name: 'sent.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('sent text'),
    });
    const started = await h.call('messages:send', { chatId: kept.id, content: 'with file', attachmentIds: [sent.id] });
    await h.finished(started.generationId);

    h.vault.lock();
    await h.vault.unlock();
    expect((await h.refused('chats:get', { chatId: empty.id })).code).toBe('not-found');
    expect((await h.refused('attachments:get', { attachmentId: draft.id })).code).toBe('not-found');
    expect((await h.refused('attachments:get', { attachmentId: inEmpty.id })).code).toBe('not-found');
    expect((await h.call('attachments:get', { attachmentId: sent.id })).meta.name).toBe('sent.txt');
    expect(await h.call('chats:get', { chatId: kept.id })).toMatchObject({ id: kept.id });
  });
});

describe('titles', () => {
  it('is the first message on one line, cut to 60 characters with an ellipsis', () => {
    expect(titleFrom('  Plan a\n\ttrip   to Lisbon  ')).toBe('Plan a trip to Lisbon');
    const long = 'word '.repeat(30);
    expect(titleFrom(long)).toHaveLength(60);
    expect(titleFrom(long).endsWith('word…')).toBe(true);
    expect(titleFrom('x'.repeat(60))).toBe('x'.repeat(60));
    expect(Array.from(titleFrom('😀'.repeat(80)))).toHaveLength(60);
  });

  it('follows the first message, announces it, and yields to a rename', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    expect(chat.title).toBe('New chat');
    expect(h.emitted).toEqual([]);

    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: 'How do I\nrepot a fiddle-leaf fig without killing it, and when is the best season?',
      attachmentIds: [],
    });
    const created = h.emitted.find(([name]) => name === 'chats:changed');
    expect(created?.[1]).toMatchObject({
      chatId: chat.id,
      change: 'created',
      chat: { title: 'How do I repot a fiddle-leaf fig without killing it, and wh…', titleIsCustom: false },
    });
    await h.finished(started.generationId);

    // Editing the first message retitles; going back to the first version restores it.
    const [first] = (await h.call('messages:path', { chatId: chat.id })).messages;
    if (!first) throw new Error('missing');
    const edited = await h.call('messages:edit', {
      messageId: first.id,
      content: 'Repotting a fig',
      attachmentIds: [],
    });
    await h.finished(edited.generationId);
    expect((await h.call('chats:get', { chatId: chat.id })).title).toBe('Repotting a fig');
    await h.call('messages:select-branch', { chatId: chat.id, messageId: first.id });
    expect((await h.call('chats:get', { chatId: chat.id })).title).toBe(
      'How do I repot a fiddle-leaf fig without killing it, and wh…',
    );
    expect(h.delivered.filter(([name]) => name === 'chats:changed').at(-1)?.[1]).toMatchObject({
      change: 'updated',
      chat: { title: 'How do I repot a fiddle-leaf fig without killing it, and wh…' },
    });

    const renamed = await h.call('chats:update', { chatId: chat.id, patch: { title: 'Fig' } });
    expect(renamed).toMatchObject({ title: 'Fig', titleIsCustom: true });
    const again = await h.call('messages:edit', { messageId: first.id, content: 'Something else', attachmentIds: [] });
    await h.finished(again.generationId);
    expect((await h.call('chats:get', { chatId: chat.id })).title).toBe('Fig');

    // A blank name gives the title back to the first message.
    const reset = await h.call('chats:update', { chatId: chat.id, patch: { title: '  ' } });
    expect(reset).toMatchObject({ title: 'Something else', titleIsCustom: false });
  });

  it('uses the first attachment name when the first message has no text', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'notes.md',
      mimeType: 'text/markdown',
      bytes: new TextEncoder().encode('# Notes'),
    });
    const started = await h.call('messages:send', { chatId: chat.id, content: '', attachmentIds: [file.id] });
    await h.finished(started.generationId);
    expect((await h.call('chats:get', { chatId: chat.id })).title).toBe('notes.md');
  });
});

describe('deletion', () => {
  it('cascades from chats and messages to messages and attachments', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['one']);
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'f.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('file'),
    });
    const started = await h.call('messages:send', { chatId: chat.id, content: 'two', attachmentIds: [file.id] });
    await h.finished(started.generationId);
    const db = h.vault.database;
    const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect([count('messages'), count('attachments')]).toEqual([4, 1]);

    // A message takes its replies, everything below it and its attachments; the chat falls back to no leaf.
    const [, firstReply] = (await h.call('messages:path', { chatId: chat.id })).messages;
    db.prepare('DELETE FROM messages WHERE id = ?').run(firstReply?.id);
    expect([count('messages'), count('attachments')]).toEqual([1, 0]);
    expect((await h.call('chats:get', { chatId: chat.id })).activeLeafId).toBeNull();

    const other = await h.chatWith(['x', 'y']);
    await h.call('chats:delete', { chatId: other.id });
    expect(h.delivered.at(-1)).toEqual(['chats:changed', { chatId: other.id, change: 'deleted', chat: null }]);
    expect(count('messages')).toBe(1);
    expect((await h.refused('chats:delete', { chatId: other.id })).code).toBe('not-found');
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});

describe('encryption at rest', () => {
  it('never writes message or attachment text in the clear to the database or WAL', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: `${MARKER}-name.txt`,
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode(`attachment body ${MARKER}-file`),
    });
    h.runtime.next().reasoning(`thinking ${MARKER}-reasoning`).content(`reply ${MARKER}-reply`).done();
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: `message ${MARKER}-message`,
      attachmentIds: [file.id],
    });
    await h.finished(started.generationId);
    await h.call('instructions:set', { text: `instructions ${MARKER}-instructions` });

    const whileOpen = h.rawBytes();
    expect(whileOpen.length).toBeGreaterThan(0);
    expect(whileOpen.includes(MARKER)).toBe(false);
    h.vault.lock();
    expect(h.rawBytes().includes(MARKER)).toBe(false);
    await h.vault.unlock();
    expect((await h.call('messages:path', { chatId: chat.id })).messages[0]?.content).toContain(MARKER);
  });
});
