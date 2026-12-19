import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it, vi } from 'vitest';
import type { SearchIndexStatus } from '../../shared/types';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { MIGRATIONS } from '../vault/database';
import { CHUNK_MAX_BYTES } from './text';

const tempDir = tempDirs();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Harness = Awaited<ReturnType<typeof chatHarness>>;

function count(h: Harness, sql: string, ...params: unknown[]): number {
  return (h.vault.database.prepare(sql).get(...params) as { n: number }).n;
}

function openRaw(path: string, key: Buffer) {
  const db = new Database(path);
  db.pragma("cipher = 'sqlcipher'");
  db.pragma('legacy = 4');
  db.key(Buffer.concat([Buffer.from('raw:bin:'), key]));
  return db;
}

describe('migration', () => {
  it('upgrades a version-2 vault that already has chats, then indexes them on unlock', async () => {
    const dir = tempDir();
    const h = await chatHarness(dir);
    h.runtime.embeddingState = 'missing';
    h.embedder.model = null;
    const chat = await h.converse([['Planning the Lisbon trip for May', 'Book Sintra early.']], { thinking: false });
    const key = h.vault.withMasterKey((masterKey) => Buffer.from(masterKey));
    h.vault.lock();

    // Rewind the file to exactly what version 2 shipped: same tables, same chats columns, no search data.
    const raw = openRaw(h.vault.files.database, key);
    raw.exec(`
      DROP TABLE web_searches; ALTER TABLE chats DROP COLUMN web_search;
      DROP TABLE chunks_fts; DROP TABLE chunk_vectors; DROP TABLE recalls; DROP TABLE memories; DROP TABLE chunks;
      ALTER TABLE chats DROP COLUMN thinking;
      DROP INDEX chats_project; ALTER TABLE chats DROP COLUMN project_id; DROP TABLE projects;
      DROP TABLE sealed_chats; DROP TABLE voice_recordings;
    `);
    raw.pragma('user_version = 2');
    const shipped = new Database(':memory:');
    for (const step of MIGRATIONS.slice(0, 2)) step(shipped);
    const shape = (db: Database.Database) => ({
      tables: db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(),
      chats: db.pragma('table_info(chats)'),
      messages: db.pragma('table_info(messages)'),
    });
    expect(shape(raw)).toEqual(shape(shipped));
    raw.close();

    h.runtime.embeddingState = 'stopped';
    h.embedder.model = 'test/embedder@1';
    await h.vault.unlock();
    expect(h.vault.database.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect((await h.call('chats:get', { chatId: chat.id })).settings.thinking).toBeNull();
    const path = await h.call('messages:path', { chatId: chat.id });
    expect(path.messages.map((message) => message.content)).toEqual([
      'Planning the Lisbon trip for May',
      'Book Sintra early.',
    ]);
    const status = await h.indexed();
    expect(status).toMatchObject({ embeddingModel: 'ready', indexedChunks: 2, pendingChunks: 0 });
    const results = await h.call('search:query', { query: 'sintra' });
    expect(results.messages.map((hit) => hit.messageId)).toEqual([path.messages[1]?.id]);
    expect(h.vault.database.pragma('foreign_key_check')).toEqual([]);
  });
});

describe('indexing', () => {
  it('chunks each finished message, in every branch, and indexes it by keyword and by vector', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['Original question about tapas', 'Try the patatas bravas.']]);
    const [question] = (await h.call('messages:path', { chatId: chat.id })).messages;
    h.runtime.next().content('Go for pintxos.').done();
    const edited = await h.call('messages:edit', {
      messageId: question?.id ?? '',
      content: 'Edited question about pintxos',
      attachmentIds: [],
    });
    await h.finished(edited.generationId);

    await h.indexed();
    expect(count(h, 'SELECT count(*) AS n FROM chunks')).toBe(4);
    expect(count(h, 'SELECT count(*) AS n FROM chunk_vectors')).toBe(4);
    expect(h.search.vectorsInMemory).toBe(4);
    // The edit made a new branch; the old one is still found.
    const old = await h.call('search:query', { query: 'tapas' });
    expect(old.messages.map((hit) => hit.messageId)).toEqual([question?.id]);
    const current = await h.call('search:query', { query: 'pintxos' });
    expect(current.messages.map((hit) => hit.role).sort()).toEqual(['assistant', 'user']);
  });

  it('splits a long reply into chunks the embedder can take', async () => {
    const h = await chatHarness(tempDir());
    const long = Array.from({ length: 80 }, (_, index) => `Paragraph ${index} explains a detail of the plan.`).join(
      '\n\n',
    );
    await h.converse([['Explain the plan', long]]);
    await h.indexed();
    const chunks = h.vault.database
      .prepare("SELECT c.text FROM chunks c JOIN messages m ON m.seq = c.message_seq WHERE m.role = 'assistant'")
      .all() as { text: string }[];
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
    expect(h.runtime.embeds.flatMap((call) => call.texts)).toEqual(
      expect.arrayContaining(chunks.map((chunk) => chunk.text)),
    );
  });

  it('removes everything derived from a deleted chat: chunks, keyword entries, vectors in the vault and in memory', async () => {
    const h = await chatHarness(tempDir());
    const keep = await h.converse([['Keep this note about kayaks', 'Kayaks noted.']]);
    const gone = await h.converse([['Forget this note about canoes', 'Canoes noted.']]);
    await h.indexed();
    expect(h.search.vectorsInMemory).toBe(4);
    await h.call('chats:delete', { chatId: gone.id });
    expect(h.search.vectorsInMemory).toBe(2);
    expect(count(h, 'SELECT count(*) AS n FROM chunks')).toBe(2);
    expect(count(h, 'SELECT count(*) AS n FROM chunk_vectors')).toBe(2);
    expect(count(h, "SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'canoes'")).toBe(0);
    h.vault.database.exec("INSERT INTO chunks_fts (chunks_fts) VALUES ('integrity-check')");
    expect((await h.call('search:query', { query: 'canoes' })).messages).toEqual([]);
    expect((await h.call('search:query', { query: 'kayaks' })).messages.every((hit) => hit.chatId === keep.id)).toBe(
      true,
    );
  });

  it('backfills on unlock: chunks a message left without any, and embeds what the lock interrupted', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['Notes on the garden shed roof', 'Use felt shingles.']]);
    await h.indexed();
    // As if the app died between storing a message and chunking it.
    h.vault.database.prepare('DELETE FROM chunks').run();
    const release = h.runtime.holdEmbeds();
    h.vault.lock();
    release();
    await h.vault.unlock();
    const status = await h.indexed();
    expect(status).toMatchObject({ indexedChunks: 2, pendingChunks: 0 });
    const hits = await h.call('search:query', { query: 'felt shingles' });
    expect(hits.messages).toMatchObject([{ chatId: chat.id, match: 'both' }]);
  });

  it('indexes everything once the embedding model is installed, keyword search working meanwhile', async () => {
    const h = await chatHarness(tempDir());
    h.runtime.embeddingState = 'missing';
    h.embedder.model = null;
    await h.converse([['Recipe for lemon drizzle cake', 'Here it is.']]);
    await sleep(30);
    expect(h.search.status()).toEqual({ embeddingModel: 'missing', indexedChunks: 0, pendingChunks: 2 });
    const keyword = await h.call('search:query', { query: 'drizzle' });
    expect(keyword.messages).toMatchObject([{ match: 'keyword', role: 'user' }]);
    expect(h.runtime.embeds).toEqual([]);

    h.runtime.embeddingState = 'stopped';
    h.embedder.model = 'test/embedder@1';
    h.search.wake();
    expect(await h.indexed()).toMatchObject({ embeddingModel: 'ready', indexedChunks: 2, pendingChunks: 0 });
  });

  it('indexes again from scratch when the embedding model changes', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Bicycle chain keeps slipping', 'Check the derailleur.']]);
    await h.indexed();
    const models = () =>
      (h.vault.database.prepare('SELECT DISTINCT model FROM chunk_vectors').all() as { model: string }[]).map(
        (row) => row.model,
      );
    expect(models()).toEqual(['test/embedder@1#256']);
    const before = h.runtime.embeds.length;
    h.embedder.model = 'test/embedder@2';
    h.search.wake();
    await h.until(() => models().join() === 'test/embedder@2#256' && h.search.status().pendingChunks === 0);
    expect(h.runtime.embeds.slice(before).flatMap((call) => call.texts)).toHaveLength(2);
    expect(h.search.vectorsInMemory).toBe(2);
  });

  it('starts no indexing batch while a reply is being written', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['First chat about pottery glazes', 'Celadon is lovely.']]);
    await h.indexed();
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next().content('Thinking about kilns');
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: 'Tell me about kiln temperatures',
      attachmentIds: [],
    });
    const before = h.runtime.embeds.length;
    await sleep(80);
    // The new user message is pending, but only the recall query was embedded.
    expect(h.search.status().pendingChunks).toBe(1);
    expect(h.runtime.embeds.slice(before).every((call) => call.kind === 'query')).toBe(true);
    reply.done();
    await h.finished(started.generationId);
    expect(await h.indexed()).toMatchObject({ pendingChunks: 0, indexedChunks: 4 });
  });

  it('writes nothing, holds no vectors and emits nothing after a lock, even when a batch finishes later', async () => {
    const errors = vi.spyOn(console, 'error');
    const h = await chatHarness(tempDir());
    await h.converse([['Something to index about owls', 'Owls are nocturnal.']]);
    await h.indexed();
    const release = h.runtime.holdEmbeds();
    await h.converse([['Another note about badgers', 'Badgers dig setts.']]);
    await h.until(() => h.runtime.embeds.some((call) => call.texts.some((text) => text.includes('badgers'))));
    expect(h.search.vectorsInMemory).toBe(2);

    h.vault.lock();
    const emittedAtLock = h.emitted.length;
    const deliveredAtLock = h.delivered.length;
    expect(h.search.vectorsInMemory).toBe(0);
    release();
    await sleep(100);
    expect(h.emitted.length).toBe(emittedAtLock);
    expect(h.delivered.length).toBe(deliveredAtLock);
    expect(errors).not.toHaveBeenCalled();

    await h.vault.unlock();
    // The interrupted batch was not written; the backfill redoes it.
    expect(await h.indexed()).toMatchObject({ indexedChunks: 4, pendingChunks: 0 });
    expect(h.search.vectorsInMemory).toBe(4);
    errors.mockRestore();
  });

  it('reports every change of the embedding model state, not only index progress', async () => {
    const h = await chatHarness(tempDir());
    const states = () =>
      h.emitted
        .filter(([name]) => name === 'search:status')
        .map(([, payload]) => (payload as SearchIndexStatus).embeddingModel);
    await h.until(() => states().at(-1) === 'ready');
    for (const state of ['missing', 'loading', 'ready', 'error'] as const) {
      h.runtime.embeddingState = state;
      await h.until(() => states().at(-1) === state);
    }
    expect(states().filter((state, index, all) => state !== all[index - 1])).toEqual([
      'ready',
      'missing',
      'loading',
      'ready',
      'error',
    ]);
  });

  it('reports progress through search:status, throttled', async () => {
    const h = await chatHarness(tempDir());
    for (let index = 0; index < 10; index++) await h.converse([[`Topic number ${index} about mushrooms`, 'Noted.']]);
    await h.indexed();
    await sleep(60);
    const statuses = h.emitted
      .filter(([name]) => name === 'search:status')
      .map(([, payload]) => payload as SearchIndexStatus);
    expect(statuses.at(-1)).toEqual({ embeddingModel: 'ready', indexedChunks: 20, pendingChunks: 0 });
    // 20 messages and 20 vectors written, far fewer reports.
    expect(statuses.length).toBeLessThan(20);
  });
});

describe('search', () => {
  it('fuses keyword and meaning by reciprocal rank and says how each message matched', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Lisbon hotel', 'Noted.']]);
    await h.converse([['Portugal, all of Portugal', 'Noted.']]);
    await h.converse([['Lisbonite crystals in geology class', 'Noted.']]);
    await h.converse([['Unrelated pancakes', 'Noted.']]);
    await h.indexed();
    const results = await h.call('search:query', { query: 'Lisbon' });
    // "Lisbon hotel" is first by keyword and second by meaning; the Portugal message is first by meaning only.
    expect(results.messages.map((hit) => [hit.snippet, hit.match, hit.score])).toEqual([
      ['Lisbon hotel', 'both', 1 / 61 + 1 / 62],
      ['Portugal, all of Portugal', 'semantic', 1 / 61],
      ['Lisbonite crystals in geology class', 'keyword', 1 / 62],
    ]);
    expect(results.chats.map((hit) => hit.chat.title)).toEqual(['Lisbonite crystals in geology class', 'Lisbon hotel']);
  });

  it('finds a paraphrase that shares no words with it', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.converse([['My sourdough loaf came out flat', 'Feed it more often.']]);
    await h.indexed();
    const results = await h.call('search:query', { query: 'bread' });
    expect(results.messages[0]).toMatchObject({ chatId: chat.id, role: 'user', match: 'semantic', highlights: [] });
  });

  it('finds a message of a word or two only by keyword', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Portugal', 'Noted.']]);
    await h.converse([['Portugal, in Portugal.', 'Noted.']]);
    await h.indexed();
    expect((await h.call('search:query', { query: 'Lisbon' })).messages.map((hit) => hit.snippet)).toEqual([
      'Portugal, in Portugal.',
    ]);
    expect((await h.call('search:query', { query: 'Portugal' })).messages.map((hit) => hit.match)).toEqual([
      'both',
      'both',
    ]);
  });

  it('is keyword-only while the embedding model is missing', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Portugal holiday', 'Noted.']]);
    await h.converse([['Lisbon hotel', 'Noted.']]);
    await h.indexed();
    h.runtime.embeddingState = 'missing';
    h.embedder.model = null;
    const before = h.runtime.embeds.length;
    const results = await h.call('search:query', { query: 'lisbon' });
    expect(results.messages.map((hit) => [hit.snippet, hit.match])).toEqual([['Lisbon hotel', 'keyword']]);
    expect(h.runtime.embeds.length).toBe(before);
  });

  it('is keyword-only when the query embedding fails', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Lisbon hotel', 'Noted.']]);
    await h.indexed();
    h.runtime.failEmbed = new Error('server gone');
    const results = await h.call('search:query', { query: 'lisbon' });
    expect(results.messages.map((hit) => hit.match)).toEqual(['keyword']);
  });

  it('never lets what was typed reach FTS5 as syntax', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['Lisbon trams and "quoted" words (with brackets)', 'Noted.']]);
    await h.indexed();
    const hostile = [
      '"',
      '"unbalanced',
      'lisbon"',
      '*',
      'lis*',
      '**',
      'NEAR',
      'NEAR(lisbon trams)',
      'lisbon NEAR/2 trams',
      '-',
      '-lisbon',
      'lisbon -trams',
      '(',
      '))',
      '((lisbon',
      'AND',
      'OR NOT',
      'lisbon AND OR trams',
      'text:lisbon',
      '{text}: lisbon',
      '^lisbon',
      'lisbon + trams',
      "'; DROP TABLE chunks; --",
      '\u0000',
      '💥',
      '',
      '   ',
      'x'.repeat(10_000),
      `lisbon ${'(" '.repeat(3000)}`,
    ];
    for (const query of hostile) {
      const results = await h.call('search:query', { query });
      expect(results.query).toBe(query);
    }
    for (const query of ['"lisbon', 'NEAR(lisbon', '-lisbon', '((lisbon', 'text:lisbon', '^lisbon', 'lis*']) {
      expect((await h.call('search:query', { query })).messages.length, query).toBeGreaterThan(0);
    }
    expect(count(h, 'SELECT count(*) AS n FROM chunks')).toBe(2);
    expect((await h.refused('search:query', { query: 'x'.repeat(10_001) })).code).toBe('invalid-request');
  });

  it('falls back to any word only among the uncommon ones, and to nothing when none is left', async () => {
    const h = await chatHarness(tempDir());
    await h.converse([['We stayed at home the whole weekend', 'Noted.']]);
    await h.converse([['Lisbon trams at dawn', 'Noted.']]);
    await h.converse([['The attic needs clearing', 'Noted.']]);
    await h.indexed();
    h.runtime.embeddingState = 'missing';
    h.embedder.model = null;
    const snippets = async (query: string) =>
      (await h.call('search:query', { query })).messages.map((hit) => hit.snippet);
    expect(await snippets('lisbon at home')).toEqual(['Lisbon trams at dawn']);
    expect(await snippets('the time at home')).toEqual([]);
    expect(await snippets('at home')).toEqual(['We stayed at home the whole weekend']);
  });

  it('asks more of a meaning-only hit for a one-word query than for a longer one', async () => {
    const h = await chatHarness(tempDir());
    // Every query lands on one axis; "faint" scores 0.84 against it, "clear" 0.88 and every other text 0.70.
    // Over 12 chunks the mean is 0.727, so "faint" stands 0.113 above it and "clear" 0.153.
    const scores: Record<string, number> = { faint: 0.84, clear: 0.88 };
    h.runtime.embedding = (text, kind) => {
      const vector = new Float32Array(768);
      const key = Object.keys(scores).findIndex((name) => text.startsWith(name));
      const score = kind === 'query' ? 1 : (scores[Object.keys(scores)[key] ?? ''] ?? 0.7);
      vector[0] = score;
      vector[key === -1 ? 200 : 1 + key] = Math.sqrt(1 - score * score);
      return vector;
    };
    await h.converse([['faint: my phone screen cracked last week', 'Noted.']]);
    await h.converse([['clear: the laptop hinge snapped again', 'Noted.']]);
    for (let index = 0; index < 4; index++) await h.converse([[`Filler note number ${index} about nothing`, 'Noted.']]);
    await h.indexed();
    const found = async (query: string) =>
      (await h.call('search:query', { query })).messages.map((hit) => hit.snippet.split(':')[0]);
    expect(await found('gadget')).toEqual(['clear']);
    expect(await found('broken gadget repair')).toEqual(['clear', 'faint']);
  });

  it('returns plain-text snippets centred on the match, with highlight ranges', async () => {
    const h = await chatHarness(tempDir());
    const filler = 'Some unrelated opening words that go on for a while before anything relevant appears. '.repeat(3);
    await h.converse([
      ['Markdown question', `${filler}**Café** _culture_ in [Lisbon](https://x.test) means \`bica\`.`],
    ]);
    await h.indexed();
    const [hit] = (await h.call('search:query', { query: 'cafe lisbon' })).messages;
    expect(hit?.snippet).toMatch(/^….*Café culture in Lisbon means bica\.$/);
    expect(hit?.snippet).not.toMatch(/[*_`[\]()]/);
    expect(hit?.highlights.map(([start, end]) => hit.snippet.slice(start, end))).toEqual(['Café', 'Lisbon']);
  });

  it('keeps every derived marker out of the raw database and WAL bytes', async () => {
    const h = await chatHarness(tempDir());
    const marker = 'LOCRET-SEARCH-MARKER-5e2b91';
    await h.converse([[`Please index ${marker} for me`, `Indexed ${marker}.`]]);
    await h.call('memory:add', { text: `Remember ${marker}` });
    await h.indexed();
    await h.call('search:query', { query: marker });
    const raw = h.rawBytes();
    expect(raw.length).toBeGreaterThan(0);
    for (const needle of [marker, marker.toLowerCase(), '5e2b91']) expect(raw.includes(needle)).toBe(false);
  });
});
