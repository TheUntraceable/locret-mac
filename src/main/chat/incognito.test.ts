import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GenerationDelta, Id } from '../../shared/types';
import type { ChatMessage } from '../runtime/types';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';

const tempDir = tempDirs();
type Harness = Awaited<ReturnType<typeof chatHarness>>;

const MARK = 'GHOSTLY-QUINCE';
const text = (value: string) => new TextEncoder().encode(value);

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

/** The database file and its WAL as they are on disk. The -shm index changes on every read, so it is left out. */
function vaultFiles(h: Harness): Buffer[] {
  return ['', '-wal']
    .map((suffix) => `${h.vault.files.database}${suffix}`)
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file));
}

function deltas(h: Harness, messageId: Id) {
  return h.emitted.filter(
    ([name, payload]) => name === 'generation:delta' && (payload as GenerationDelta).messageId === messageId,
  );
}

function everything(messages: ChatMessage[] | undefined): string {
  return JSON.stringify(messages ?? []);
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

describe('incognito chats', () => {
  it('runs a whole conversation without writing a byte of the vault, the index or the embedding model', async () => {
    const h = await chatHarness(tempDir());
    const saved = await h.converse([['We are planning a trip to Lisbon in May', 'Lovely.']]);
    await h.indexed();
    const rows = vaultRows(h);
    const files = vaultFiles(h);
    const embeds = h.runtime.embeds.length;
    const announced = h.emitted.filter(([name]) => name === 'chats:changed').length;

    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    expect(chat).toMatchObject({ incognito: true, activeLeafId: null });
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: `${MARK}-notes.txt`,
      mimeType: 'text/plain',
      bytes: text(`${MARK} file: the Lisbon trip budget`),
    });
    h.runtime.next().content(`${MARK} first reply`).done();
    const first = await h.call('messages:send', {
      chatId: chat.id,
      content: `${MARK} question about the Lisbon trip`,
      attachmentIds: [file.id],
    });
    await h.finished(first.generationId);
    h.runtime.next().content(`${MARK} reply to the edit`).done();
    const edited = await h.call('messages:edit', {
      messageId: first.userMessage?.id ?? '',
      content: `${MARK} edited question about the trip`,
      attachmentIds: [file.id],
    });
    await h.finished(edited.generationId);
    h.runtime.next().content(`${MARK} retried reply`).done();
    const retried = await h.call('messages:retry', { messageId: edited.assistantMessage.id });
    await h.finished(retried.generationId);
    await h.call('chats:update', { chatId: chat.id, patch: { settings: { temperature: 0.3 } } });
    const back = await h.call('messages:select-branch', { chatId: chat.id, messageId: first.userMessage?.id ?? '' });

    // It works as a chat: the file went to the model, versions are kept, the file reads back.
    expect(everything(h.runtime.requests[1]?.messages)).toContain(`${MARK} file: the Lisbon trip budget`);
    expect(back.messages.map((message) => message.content)).toEqual([
      `${MARK} question about the Lisbon trip`,
      `${MARK} first reply`,
    ]);
    expect(back.messages[0]?.siblings.ids).toHaveLength(2);
    expect((await h.call('chats:get', { chatId: chat.id })).settings.temperature).toBe(0.3);
    expect(Buffer.from((await h.call('attachments:get', { attachmentId: file.id })).bytes).toString()).toContain(MARK);

    // And none of it is anywhere else. (Searching for it below embeds the query, so this is checked first.)
    expect(h.runtime.embeds).toHaveLength(embeds);
    expect(vaultRows(h)).toBe(rows);
    expect(vaultFiles(h)).toEqual(files);
    expect(Buffer.concat(vaultFiles(h)).includes(MARK)).toBe(false);
    for (const filter of ['recents', 'starred', 'archived'] as const) {
      const listed = await h.call('chats:list', { filter });
      expect(listed.items.map((item) => item.id)).not.toContain(chat.id);
    }
    const byKeyword = await h.call('search:query', { query: MARK });
    expect(byKeyword).toMatchObject({ chats: [], messages: [] });
    const byMeaning = await h.call('search:query', { query: 'question about the Lisbon trip' });
    expect(byMeaning.messages.length).toBeGreaterThan(0);
    expect(byMeaning.messages.every((hit) => hit.chatId === saved.id)).toBe(true);
    expect(h.emitted.filter(([name]) => name === 'chats:changed')).toHaveLength(announced);
    expect(JSON.stringify(h.delivered.filter(([name]) => name === 'chats:changed'))).not.toContain(chat.id);

    // Leaving discards it, and the vault is still as it was.
    await h.call('chats:delete', { chatId: chat.id });
    expect(h.incognito.held).toBe(false);
    expect((await h.refused('chats:get', { chatId: chat.id })).code).toBe('not-found');
    expect((await h.refused('messages:path', { chatId: chat.id })).code).toBe('not-found');
    expect((await h.refused('attachments:get', { attachmentId: file.id })).code).toBe('not-found');
    expect(vaultRows(h)).toBe(rows);
    expect(vaultFiles(h)).toEqual(files);

    // A normal chat afterwards is saved, listed, indexed and recalls from the vault only.
    h.runtime.next().content('Pack light layers.').done();
    const later = await h.call('chats:create', { settings: { modelId: 'seer' } });
    expect(later.incognito).toBeUndefined();
    const asked = await h.call('messages:send', {
      chatId: later.id,
      content: `What should I pack for the ${MARK} Lisbon trip question`,
      attachmentIds: [],
    });
    const reply = await h.finished(asked.generationId);
    expect(reply.recall.every((source) => source.chatId === saved.id)).toBe(true);
    expect(JSON.stringify(reply.recall)).not.toContain(`${MARK} question`);
    expect((await h.call('chats:list', { filter: 'recents' })).items.map((item) => item.id)).toContain(later.id);
    await h.indexed();
    expect((await h.call('search:query', { query: 'pack light layers' })).messages[0]?.chatId).toBe(later.id);
  });

  it('gives the model the instructions and chat settings, but no recall, memories or tool', async () => {
    const h = await chatHarness(tempDir());
    steer(h, 'alpha', 0.9);
    h.runtime.tools = true;
    await h.call('instructions:set', { text: 'Always answer in French.' });
    await h.call('memory:add', { text: 'The user is vegetarian.' });
    await h.converse([['alpha: we are planning a trip to Lisbon in May, staying in Alfama.', 'Lovely.']]);
    await h.indexed();

    // The same message in a saved chat gets all three, so their absence below means something.
    const saved = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const control = await h.call('messages:send', {
      chatId: saved.id,
      content: 'alpha: what should I pack?',
      attachmentIds: [],
    });
    expect((await h.finished(control.generationId)).recall).toHaveLength(1);
    const controlRequest = h.runtime.requests.at(-1);
    expect(everything(controlRequest?.messages)).toContain('vegetarian');
    expect(everything(controlRequest?.messages)).toContain('recalled_context');
    expect(controlRequest?.tools?.map((tool) => tool.name)).toEqual(['save_memory']);

    const queries = h.runtime.embeds.length;
    const chat = await h.call('chats:create', {
      settings: { modelId: 'seer', systemPrompt: 'Be terse.', temperature: 0.2, maxTokens: 300, thinking: false },
      incognito: true,
    });
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: 'alpha: what should I pack?',
      attachmentIds: [],
    });
    const message = await h.finished(started.generationId);
    const request = h.runtime.requests.at(-1);
    expect(request?.messages[0]).toEqual({
      role: 'system',
      content:
        'The user has set these instructions for all of their conversations:\n\nAlways answer in French.\n\nBe terse.',
    });
    expect(request?.messages.slice(1)).toEqual([{ role: 'user', content: 'alpha: what should I pack?' }]);
    expect(request?.tools).toBeUndefined();
    expect(request).toMatchObject({ temperature: 0.2, maxTokens: 300, reasoning: false });
    expect(message).toMatchObject({ recall: [], savedMemories: [] });
    expect(h.runtime.embeds).toHaveLength(queries);
    expect(
      h.emitted.some(([name, payload]) => name === 'generation:recall' && JSON.stringify(payload).includes(chat.id)),
    ).toBe(false);
  });

  it('is gone after a lock, even mid-reply, and nothing of it can be read after unlocking', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['A saved chat', 'Saved.']]);
    await h.indexed();
    const rows = vaultRows(h);
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'n.txt',
      mimeType: '',
      bytes: text(`${MARK} locked file`),
    });
    h.runtime.next().content(`${MARK} half a rep`);
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: `${MARK} asked before the lock`,
      attachmentIds: [file.id],
    });
    await h.until(() => deltas(h, started.assistantMessage.id).length > 0);
    expect(h.holds()).toBe(1);

    h.vault.lock();
    expect(h.incognito.held).toBe(false);
    expect(() => h.incognito.store.findChat(chat.id)).toThrow(/no longer exists/);
    expect(h.holds()).toBe(0);
    await h.vault.unlock();
    expect(await h.call('generation:active')).toEqual([]);
    for (const [channel, request] of [
      ['chats:get', { chatId: chat.id }],
      ['messages:path', { chatId: chat.id }],
      ['attachments:get', { attachmentId: file.id }],
      ['messages:retry', { messageId: started.assistantMessage.id }],
    ] as const) {
      expect((await h.refused(channel, request as never)).code).toBe('not-found');
    }
    expect(vaultRows(h)).toBe(rows);
    expect(vaultRows(h)).not.toContain(MARK);
    expect(
      h.emitted.some(([name, payload]) => name === 'generation:finished' && JSON.stringify(payload).includes(MARK)),
    ).toBe(false);
  });

  it('ends its reply when left, and a new incognito chat replaces one still held', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    h.runtime.next().content('still going');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] });
    await h.until(() => deltas(h, started.assistantMessage.id).length > 0);
    await h.call('chats:delete', { chatId: chat.id });
    expect(await h.call('generation:active')).toEqual([]);
    expect(h.holds()).toBe(0);
    expect(h.incognito.held).toBe(false);

    const first = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    h.runtime.next().content('going');
    const running = await h.call('messages:send', { chatId: first.id, content: 'Hi', attachmentIds: [] });
    await h.until(() => deltas(h, running.assistantMessage.id).length > 0);
    const second = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    expect(await h.call('generation:active')).toEqual([]);
    expect((await h.refused('chats:get', { chatId: first.id })).code).toBe('not-found');
    expect((await h.call('chats:get', { chatId: second.id })).incognito).toBe(true);
  });

  it('can be switched on or off only before the first message, keeping the files already added', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer', temperature: 0.5 } });
    const file = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'early.txt',
      mimeType: '',
      bytes: text('added before going incognito'),
    });

    const ghost = await h.call('chats:update', { chatId: chat.id, patch: { incognito: true } });
    expect(ghost).toMatchObject({ id: chat.id, incognito: true, settings: { temperature: 0.5 } });
    expect(h.store.findChat(chat.id)).toBeNull();
    expect(vaultRows(h)).not.toContain('added before going incognito');
    expect((await h.call('attachments:get', { attachmentId: file.id })).meta).toEqual({
      ...file,
      createdAt: expect.any(Number),
    });

    const saved = await h.call('chats:update', { chatId: chat.id, patch: { incognito: false } });
    expect(saved.incognito).toBeUndefined();
    expect(h.incognito.held).toBe(false);
    expect((await h.call('attachments:get', { attachmentId: file.id })).meta).toMatchObject({ id: file.id });

    await h.call('chats:update', { chatId: chat.id, patch: { incognito: true } });
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [file.id] });
    await h.finished(started.generationId);
    const refused = await h.refused('chats:update', { chatId: chat.id, patch: { incognito: false } });
    expect(refused.code).toBe('invalid-request');
    expect((await h.call('chats:get', { chatId: chat.id })).incognito).toBe(true);
    expect(h.store.findChat(chat.id)).toBeNull();

    const normal = await h.chatWith(['Hello']);
    expect((await h.refused('chats:update', { chatId: normal.id, patch: { incognito: true } })).code).toBe(
      'invalid-request',
    );
    expect((await h.call('chats:get', { chatId: normal.id })).incognito).toBeUndefined();
  });

  it('shares the one reply at a time with saved chats, and never takes ids from the vault', async () => {
    const h = await chatHarness(tempDir());
    const saved = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const ghost = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });

    h.runtime.next().content('saved going');
    const normal = await h.call('messages:send', { chatId: saved.id, content: 'One', attachmentIds: [] });
    await h.until(() => deltas(h, normal.assistantMessage.id).length > 0);
    expect(await h.call('generation:active')).toEqual([
      { generationId: normal.generationId, chatId: saved.id, messageId: normal.assistantMessage.id },
    ]);
    expect((await h.refused('messages:send', { chatId: ghost.id, content: 'Two', attachmentIds: [] })).code).toBe(
      'busy',
    );
    await h.call('generation:stop', { generationId: normal.generationId });
    await h.finished(normal.generationId);

    h.runtime.next().content('ghost going');
    const secret = await h.call('messages:send', { chatId: ghost.id, content: 'Two', attachmentIds: [] });
    await h.until(() => deltas(h, secret.assistantMessage.id).length > 0);
    expect(await h.call('generation:active')).toEqual([
      { generationId: secret.generationId, chatId: ghost.id, messageId: secret.assistantMessage.id },
    ]);
    expect((await h.refused('messages:send', { chatId: saved.id, content: 'Three', attachmentIds: [] })).code).toBe(
      'busy',
    );
    await h.call('generation:stop', { generationId: secret.generationId });
    expect(await h.finished(secret.generationId)).toMatchObject({ status: 'stopped', chatId: ghost.id });

    const vaultFile = await h.call('attachments:add', {
      chatId: saved.id,
      name: 'v.txt',
      mimeType: '',
      bytes: text('v'),
    });
    const ghostFile = await h.call('attachments:add', {
      chatId: ghost.id,
      name: 'g.txt',
      mimeType: '',
      bytes: text('g'),
    });
    const crossed = [
      await h.refused('messages:send', { chatId: ghost.id, content: 'x', attachmentIds: [vaultFile.id] }),
      await h.refused('messages:send', { chatId: saved.id, content: 'x', attachmentIds: [ghostFile.id] }),
    ];
    expect(crossed.map((error) => error.code)).toEqual(['not-found', 'not-found']);
    expect((await h.call('messages:path', { chatId: saved.id })).messages.map((message) => message.content)).toEqual([
      'One',
      'saved going',
    ]);
  });
});
