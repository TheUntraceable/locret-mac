import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import { type ChatChanged, type Id, PROJECT_LIMITS, type ProjectChanged } from '../../shared/types';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { MIGRATIONS } from '../vault/database';
import { systemText } from './prompt';

const tempDir = tempDirs();
type Harness = Awaited<ReturnType<typeof chatHarness>>;
const GLOBAL = 'The user has set these instructions for all of their conversations:';
const MARKER = 'LOCRET-PROJECT-MARKER-5e2a91';

function count(h: Harness, sql: string, ...params: unknown[]): number {
  return (h.vault.database.prepare(sql).get(...params) as { n: number }).n;
}

const events = (h: Harness, name: string) =>
  h.delivered.filter(([event]) => event === name).map(([, payload]) => payload);
/** What reached the window about chats and projects, in order. */
const changes = (h: Harness) =>
  h.delivered.filter(([event]) => event === 'chats:changed' || event === 'projects:changed');

async function ask(h: Harness, chatId: Id, content: string) {
  h.runtime.next().content(`re: ${content}`).done();
  const started = await h.call('messages:send', { chatId, content, attachmentIds: [] });
  return h.finished(started.generationId);
}

/** A chat with one exchange in it, created in `projectId` when given. */
async function chatIn(h: Harness, projectId: Id | undefined, content: string) {
  const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, ...(projectId ? { projectId } : {}) });
  await ask(h, chat.id, content);
  return chat;
}

const listed = async (h: Harness, filter: 'recents' | 'starred' | 'archived') =>
  (await h.call('chats:list', { filter })).items.map((chat) => chat.id);
const inProject = async (h: Harness, projectId: Id) =>
  (await h.call('projects:chats', { projectId })).items.map((chat) => chat.id);

describe('migration to projects', () => {
  it('upgrades a version-3 vault with chats, messages, memories and index rows, losing nothing', async () => {
    const h = await chatHarness(tempDir());
    const first = await h.converse([['Planning the Lisbon trip for May', 'Book Sintra early.']]);
    const second = await h.converse([['Notes on the garden shed roof', 'Use felt shingles.']]);
    await h.call('chats:update', { chatId: second.id, patch: { starred: true } });
    await h.call('memory:add', { text: 'Lives in Leeds.' });
    await h.call('instructions:set', { text: 'Be brief.' });
    await h.indexed();
    const seq = (role: string, chatId: Id) =>
      (
        h.vault.database.prepare('SELECT seq FROM messages WHERE chat_id = ? AND role = ?').get(chatId, role) as {
          seq: number;
        }
      ).seq;
    h.vault.database
      .prepare(
        "INSERT INTO recalls (reply_seq, position, source_seq, chat_title, snippet, score) VALUES (?, 0, ?, 'x', 'y', 0.9)",
      )
      .run(seq('assistant', second.id), seq('user', first.id));
    const key = h.vault.withMasterKey((masterKey) => Buffer.from(masterKey));
    h.vault.lock();

    // Rewind the file to exactly what version 3 shipped, keeping every row.
    const raw = new Database(h.vault.files.database);
    raw.pragma("cipher = 'sqlcipher'");
    raw.pragma('legacy = 4');
    raw.key(Buffer.concat([Buffer.from('raw:bin:'), key]));
    raw.exec(
      'DROP TABLE web_searches; ALTER TABLE chats DROP COLUMN web_search; DROP TABLE voice_recordings; DROP TABLE sealed_chats; DROP INDEX chats_project; ALTER TABLE chats DROP COLUMN project_id; DROP TABLE projects;',
    );
    raw.pragma('user_version = 3');
    const shipped = new Database(':memory:');
    for (const step of MIGRATIONS.slice(0, 3)) step(shipped);
    const shape = (db: Database.Database) => ({
      tables: db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(),
      chats: db.pragma('table_info(chats)'),
    });
    expect(shape(raw)).toEqual(shape(shipped));
    const tables = ['chats', 'messages', 'attachments', 'chunks', 'chunk_vectors', 'recalls', 'memories', 'meta'];
    const dump = (db: Database.Database) =>
      Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
    const before = dump(raw);
    expect(before.recalls).toHaveLength(1);
    expect(before.chunk_vectors).toHaveLength(4);
    raw.close();

    await h.vault.unlock();
    const db = h.vault.database;
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    const after = dump(db);
    expect(after.chats).toEqual(
      (before.chats as object[]).map((chat) => ({ ...chat, project_id: null, web_search: 0 })),
    );
    for (const table of tables.filter((name) => name !== 'chats')) expect(after[table]).toEqual(before[table]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.exec("INSERT INTO chunks_fts (chunks_fts) VALUES ('integrity-check')");

    expect(await h.call('projects:list')).toEqual([]);
    expect(await listed(h, 'recents')).toEqual([first.id]);
    expect(await listed(h, 'starred')).toEqual([second.id]);
    expect((await h.call('chats:get', { chatId: first.id })).projectId).toBeNull();
    expect((await h.call('search:query', { query: 'sintra' })).messages).toHaveLength(1);
  });
});

describe('projects', () => {
  it('creates, renames and edits projects, listed by name, each change announced', async () => {
    const h = await chatHarness(tempDir());
    const trip = await h.call('projects:create', { name: '  Lisbon\n trip ', instructions: '  Metric units.  ' });
    expect(trip).toMatchObject({ name: 'Lisbon trip', instructions: 'Metric units.', chatCount: 0 });
    const course = await h.call('projects:create', { name: 'course' });
    expect(course.instructions).toBe('');
    expect((await h.call('projects:list')).map((project) => project.name)).toEqual(['course', 'Lisbon trip']);

    const renamed = await h.call('projects:update', { projectId: course.id, patch: { name: 'Calculus course' } });
    expect(renamed).toMatchObject({ name: 'Calculus course', instructions: '' });
    const edited = await h.call('projects:update', {
      projectId: trip.id,
      patch: { instructions: 'Answer in French.' },
    });
    expect(edited).toMatchObject({ name: 'Lisbon trip', instructions: 'Answer in French.' });
    expect(edited.updatedAt).toBeGreaterThan(trip.updatedAt);
    // Its own name in another case is not someone else's.
    await h.call('projects:update', { projectId: trip.id, patch: { name: 'LISBON TRIP' } });

    expect(events(h, 'projects:changed')).toEqual([
      { projectId: trip.id, change: 'created', project: trip },
      { projectId: course.id, change: 'created', project: course },
      { projectId: course.id, change: 'updated', project: renamed },
      { projectId: trip.id, change: 'updated', project: edited },
      { projectId: trip.id, change: 'updated', project: expect.objectContaining({ name: 'LISBON TRIP' }) },
    ]);
  });

  it('refuses names that are empty, too long or taken, instructions that are too long, and too many projects', async () => {
    const h = await chatHarness(tempDir());
    const trip = await h.call('projects:create', { name: 'Lisbon trip' });
    const course = await h.call('projects:create', { name: 'Course' });
    expect((await h.refused('projects:create', { name: ' \n ' })).code).toBe('invalid-request');
    expect((await h.refused('projects:create', { name: 'x'.repeat(PROJECT_LIMITS.nameChars + 1) })).code).toBe(
      'invalid-request',
    );
    expect(await h.refused('projects:create', { name: 'lisbon TRIP' })).toEqual({
      code: 'invalid-request',
      message: 'You already have a project called “lisbon TRIP”',
    });
    expect((await h.refused('projects:update', { projectId: course.id, patch: { name: 'Lisbon Trip' } })).code).toBe(
      'invalid-request',
    );
    expect(
      (
        await h.refused('projects:create', {
          name: 'Long',
          instructions: 'x'.repeat(PROJECT_LIMITS.instructionsChars + 1),
        })
      ).code,
    ).toBe('invalid-request');
    expect((await h.refused('projects:update', { projectId: trip.id, patch: { colour: 'red' } as never })).code).toBe(
      'invalid-request',
    );
    expect((await h.refused('projects:update', { projectId: 'nope', patch: { name: 'X' } })).code).toBe('not-found');
    expect((await h.refused('projects:delete', { projectId: 'nope' })).code).toBe('not-found');
    expect((await h.refused('projects:chats', { projectId: 'nope' })).code).toBe('not-found');
    expect(await h.call('projects:update', { projectId: trip.id, patch: {} })).toMatchObject({ name: 'Lisbon trip' });

    for (let index = 2; index < PROJECT_LIMITS.count; index++) {
      await h.call('projects:create', { name: `Project ${index}` });
    }
    expect(await h.refused('projects:create', { name: 'One more' })).toEqual({
      code: 'invalid-request',
      message: `You can have at most ${PROJECT_LIMITS.count} projects`,
    });
    expect(await h.call('projects:list')).toHaveLength(PROJECT_LIMITS.count);
  });

  it('creates a chat in a project, listed under it and not in Recents once it has a message', async () => {
    const h = await chatHarness(tempDir());
    const project = await h.call('projects:create', { name: 'Trip' });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, projectId: project.id });
    expect(chat.projectId).toBe(project.id);
    expect(await inProject(h, project.id)).toEqual([]);
    await ask(h, chat.id, 'Where should we stay?');
    expect(await inProject(h, project.id)).toEqual([chat.id]);
    expect(await listed(h, 'recents')).toEqual([]);
    expect(events(h, 'chats:changed')[0]).toMatchObject({
      chatId: chat.id,
      change: 'created',
      chat: { projectId: project.id },
    });
    expect((await h.call('projects:list'))[0]?.chatCount).toBe(1);
    expect((await h.refused('chats:create', { settings: {}, projectId: 'nope' })).code).toBe('not-found');
  });

  it('moves chats in, between and out, announcing each move of a chat that is listed', async () => {
    const h = await chatHarness(tempDir());
    const trip = await h.call('projects:create', { name: 'Trip' });
    const course = await h.call('projects:create', { name: 'Course' });
    const chat = await chatIn(h, undefined, 'Where should we stay?');
    const draft = await h.call('chats:create', { settings: {} });
    h.delivered.length = 0;

    await h.call('chats:update', { chatId: chat.id, patch: { projectId: trip.id } });
    expect(await listed(h, 'recents')).toEqual([]);
    expect(await inProject(h, trip.id)).toEqual([chat.id]);
    await h.call('chats:update', { chatId: chat.id, patch: { projectId: course.id } });
    expect(await inProject(h, trip.id)).toEqual([]);
    expect(await inProject(h, course.id)).toEqual([chat.id]);
    await h.call('chats:update', { chatId: chat.id, patch: { projectId: null } });
    expect(await inProject(h, course.id)).toEqual([]);
    expect(await listed(h, 'recents')).toEqual([chat.id]);
    expect(
      (events(h, 'chats:changed') as ChatChanged[]).map((event) => [event.chatId, event.change, event.chat?.projectId]),
    ).toEqual([
      [chat.id, 'updated', trip.id],
      [chat.id, 'updated', course.id],
      [chat.id, 'updated', null],
    ]);

    // A chat nothing was sent in is not listed anywhere yet, so moving it is not announced.
    expect((await h.call('chats:update', { chatId: draft.id, patch: { projectId: trip.id } })).projectId).toBe(trip.id);
    expect(events(h, 'chats:changed')).toHaveLength(3);
    expect((await h.refused('chats:update', { chatId: chat.id, patch: { projectId: 'nope' } })).code).toBe('not-found');
    expect((await h.call('chats:get', { chatId: chat.id })).projectId).toBeNull();
  });

  it('keeps incognito chats out of projects', async () => {
    const h = await chatHarness(tempDir());
    const project = await h.call('projects:create', { name: 'Trip' });
    expect(await h.refused('chats:create', { settings: {}, incognito: true, projectId: project.id })).toEqual({
      code: 'invalid-request',
      message: 'An incognito chat can’t be in a project',
    });
    expect(h.incognito.held).toBe(false);

    const ghost = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    expect((await h.refused('chats:update', { chatId: ghost.id, patch: { projectId: project.id } })).code).toBe(
      'invalid-request',
    );
    const filed = await h.call('chats:create', { settings: { modelId: 'seer' }, projectId: project.id });
    expect((await h.refused('chats:update', { chatId: filed.id, patch: { incognito: true } })).code).toBe(
      'invalid-request',
    );
    // Taken out of the project in the same change, it may go.
    const moved = await h.call('chats:update', { chatId: filed.id, patch: { incognito: true, projectId: null } });
    expect(moved).toMatchObject({ incognito: true, projectId: null });
    await ask(h, moved.id, 'secret');
    expect(await inProject(h, project.id)).toEqual([]);
    expect(count(h, 'SELECT count(*) AS n FROM chats WHERE project_id IS NOT NULL')).toBe(0);
  });

  it('lists a project’s chats newest first, a page at a time, starred ones also in Starred, archived ones not', async () => {
    const h = await chatHarness(tempDir());
    const project = await h.call('projects:create', { name: 'Course' });
    const [a, b, c, d] = [
      await chatIn(h, project.id, 'one'),
      await chatIn(h, project.id, 'two'),
      await chatIn(h, project.id, 'three'),
      await chatIn(h, project.id, 'four'),
    ];
    const loose = await chatIn(h, undefined, 'loose');
    if (!a || !b || !c || !d) throw new Error('missing');
    await h.call('chats:update', { chatId: b.id, patch: { starred: true } });
    await h.call('chats:update', { chatId: c.id, patch: { archived: true } });
    await ask(h, a.id, 'one again');

    const first = await h.call('projects:chats', { projectId: project.id, limit: 2 });
    expect(first.items.map((chat) => chat.id)).toEqual([a.id, d.id]);
    const second = await h.call('projects:chats', {
      projectId: project.id,
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map((chat) => chat.id)).toEqual([b.id]);
    expect(second.nextCursor).toBeNull();

    expect(await listed(h, 'recents')).toEqual([loose.id]);
    expect(await listed(h, 'starred')).toEqual([b.id]);
    expect(await listed(h, 'archived')).toEqual([c.id]);
    expect((await h.call('projects:list'))[0]?.chatCount).toBe(4);
  });

  it('deletes a project keeping its chats, which go back to Recents', async () => {
    const h = await chatHarness(tempDir());
    const project = await h.call('projects:create', { name: 'Trip', instructions: 'Answer in French.' });
    const one = await chatIn(h, project.id, 'one');
    const two = await chatIn(h, project.id, 'two');
    const draft = await h.call('chats:create', { settings: {}, projectId: project.id });
    h.delivered.length = 0;

    await h.call('projects:delete', { projectId: project.id });
    expect(await h.call('projects:list')).toEqual([]);
    expect(await listed(h, 'recents')).toEqual([two.id, one.id]);
    expect((await h.call('chats:get', { chatId: draft.id })).projectId).toBeNull();
    expect(count(h, 'SELECT count(*) AS n FROM messages')).toBe(4);
    const changed = changes(h).map(([name, payload]) => [
      name,
      (payload as ChatChanged).chatId ?? (payload as ProjectChanged).projectId,
      (payload as ChatChanged | ProjectChanged).change,
    ]);
    expect(changed).toEqual(
      expect.arrayContaining([
        ['chats:changed', one.id, 'updated'],
        ['chats:changed', two.id, 'updated'],
      ]),
    );
    expect(changed).toHaveLength(3);
    expect(changed.at(-1)).toEqual(['projects:changed', project.id, 'deleted']);
    expect((events(h, 'chats:changed') as ChatChanged[]).every((event) => event.chat?.projectId === null)).toBe(true);
  });

  it('deletes a project with its chats and everything derived from them, and nothing else', async () => {
    const h = await chatHarness(tempDir());
    const project = await h.call('projects:create', { name: 'Trip' });
    const gone = await h.call('chats:create', { settings: { modelId: 'seer' }, projectId: project.id });
    const file = await h.call('attachments:add', {
      chatId: gone.id,
      name: 'notes.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('ferry times'),
    });
    h.runtime.next().content('Canoes noted.').done();
    const started = await h.call('messages:send', {
      chatId: gone.id,
      content: 'Remember the canoes for the trip',
      attachmentIds: [file.id],
    });
    await h.finished(started.generationId);
    const archived = await chatIn(h, project.id, 'archived canoes');
    await h.call('chats:update', { chatId: archived.id, patch: { archived: true } });
    const keep = await chatIn(h, undefined, 'Keep this note about kayaks');
    await h.indexed();
    const seqOf = (chatId: Id, role: string) =>
      (
        h.vault.database.prepare('SELECT seq FROM messages WHERE chat_id = ? AND role = ?').get(chatId, role) as {
          seq: number;
        }
      ).seq;
    // A reply outside the project that quoted it, and one inside that quoted outside.
    const recall = h.vault.database.prepare(
      "INSERT INTO recalls (reply_seq, position, source_seq, chat_title, snippet, score) VALUES (?, 0, ?, 't', 's', 0.9)",
    );
    recall.run(seqOf(keep.id, 'assistant'), seqOf(gone.id, 'user'));
    recall.run(seqOf(gone.id, 'assistant'), seqOf(keep.id, 'user'));
    const memory = await h.call('memory:add', { text: 'Likes canoes.' });
    h.vault.database.prepare('UPDATE memories SET chat_id = ? WHERE id = ?').run(gone.id, memory.id);
    expect(h.search.vectorsInMemory).toBe(6);
    h.delivered.length = 0;

    await h.call('projects:delete', { projectId: project.id, deleteChats: true });
    expect(count(h, 'SELECT count(*) AS n FROM chats')).toBe(1);
    expect(count(h, 'SELECT count(*) AS n FROM messages WHERE chat_id != ?', keep.id)).toBe(0);
    expect(count(h, 'SELECT count(*) AS n FROM attachments')).toBe(0);
    expect(count(h, 'SELECT count(*) AS n FROM recalls')).toBe(0);
    expect(count(h, 'SELECT count(*) AS n FROM chunks')).toBe(2);
    expect(count(h, 'SELECT count(*) AS n FROM chunk_vectors')).toBe(2);
    expect(count(h, "SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'canoes'")).toBe(0);
    h.vault.database.exec("INSERT INTO chunks_fts (chunks_fts) VALUES ('integrity-check')");
    expect(h.search.vectorsInMemory).toBe(2);
    expect((await h.call('search:query', { query: 'canoes' })).messages).toEqual([]);
    expect(await h.call('memory:list')).toEqual([expect.objectContaining({ id: memory.id, chatId: null })]);
    expect(h.vault.database.pragma('secure_delete', { simple: true })).toBe(1);
    expect(h.vault.database.pragma('foreign_key_check')).toEqual([]);
    expect(await listed(h, 'recents')).toEqual([keep.id]);
    expect(changes(h).map(([name, payload]) => [name, (payload as ChatChanged).change])).toEqual([
      ['chats:changed', 'deleted'],
      ['chats:changed', 'deleted'],
      ['projects:changed', 'deleted'],
    ]);
  });

  it('ends a reply being written in a chat deleted with its project, storing nothing more', async () => {
    const h = await chatHarness(tempDir());
    const project = await h.call('projects:create', { name: 'Trip' });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, projectId: project.id });
    const reply = h.runtime.next().content('Half a');
    await h.call('messages:send', { chatId: chat.id, content: 'Tell me a story', attachmentIds: [] });
    await h.until(() => h.generations.active().length > 0 && h.runtime.requests.length > 0);
    await h.call('projects:delete', { projectId: project.id, deleteChats: true });
    reply.content(' story.').done();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.generations.active()).toEqual([]);
    expect(count(h, 'SELECT count(*) AS n FROM messages')).toBe(0);
    expect(h.emitted.some(([name]) => name === 'generation:finished')).toBe(false);
  });
});

describe('project instructions', () => {
  const none = { texts: [], partial: false };
  const project = { name: 'Lisbon trip', instructions: 'Answer in French.' };

  it('layer general to specific, each introduced, with memories last', () => {
    const text = systemText({
      instructions: 'Be brief.',
      project,
      systemPrompt: 'Be terse.',
      memories: { texts: ['Lives in Leeds.'], partial: false },
    });
    expect(text?.split('\n\n')).toEqual([
      GLOBAL,
      'Be brief.',
      'This conversation is in the user\'s project "Lisbon trip". The user has set these instructions for the ' +
        'conversations in it; where they differ from the instructions above, follow these:',
      'Answer in French.',
      'The user has set these instructions for this conversation alone; where they differ from the instructions ' +
        'above, follow these:',
      'Be terse.',
      expect.stringMatching(/^Saved memories: .*\n- Lives in Leeds\.$/s),
    ]);
  });

  it('leave out each layer that is absent', () => {
    const projectOnly = systemText({ instructions: '', project, systemPrompt: null, memories: none });
    expect(projectOnly).toBe(
      'This conversation is in the user\'s project "Lisbon trip". The user has set these instructions for the ' +
        'conversations in it:\n\nAnswer in French.',
    );
    expect(systemText({ instructions: 'Be brief.', project, systemPrompt: '  ', memories: none })).toBe(
      `${GLOBAL}\n\nBe brief.\n\nThis conversation is in the user's project "Lisbon trip". The user has set these ` +
        'instructions for the conversations in it; where they differ from the instructions above, follow these:' +
        '\n\nAnswer in French.',
    );
    expect(systemText({ instructions: '', project, systemPrompt: 'Be terse.', memories: none })).toMatch(
      /^This conversation is in .*\n\nAnswer in French\.\n\nThe user has set these instructions for this conversation alone; .*\n\nBe terse\.$/s,
    );
    expect(systemText({ instructions: '', project: null, systemPrompt: null, memories: none })).toBeNull();
    // Wording for replies read aloud sits under anything said about this project or chat; unset, it adds nothing.
    const spoken = { instructions: '', project: null, systemPrompt: 'Be terse.', memories: none };
    expect(systemText({ ...spoken, manner: '' })).toBe('Be terse.');
    expect(systemText({ ...spoken, manner: 'Say mate.' })).toMatch(
      /^Your replies in this conversation are read aloud[\s\S]*Say mate\.[\s\S]*where they differ[\s\S]*Be terse\.$/,
    );
  });

  it('change nothing for a chat in no project, or in one without instructions', () => {
    const before = `${GLOBAL}\n\nBe brief.\n\nBe terse.`;
    expect(systemText({ instructions: 'Be brief.', project: null, systemPrompt: 'Be terse.', memories: none })).toBe(
      before,
    );
    expect(
      systemText({
        instructions: 'Be brief.',
        project: { name: 'Empty', instructions: ' \n ' },
        systemPrompt: 'Be terse.',
        memories: none,
      }),
    ).toBe(before);
  });

  it('reach the next reply in each of the project’s chats as soon as they are edited, and no other chat', async () => {
    const h = await chatHarness(tempDir());
    await h.call('instructions:set', { text: 'Be brief.' });
    const trip = await h.call('projects:create', { name: 'Trip', instructions: 'Answer in French.' });
    const chat = await chatIn(h, trip.id, 'Where should we stay?');
    const system = () => h.runtime.requests.at(-1)?.messages[0]?.content as string;
    expect(system()).toContain('\n\nAnswer in French.');
    expect(system().startsWith(`${GLOBAL}\n\nBe brief.\n\nThis conversation is in the user's project "Trip"`)).toBe(
      true,
    );

    await h.call('projects:update', { projectId: trip.id, patch: { instructions: 'Answer in Spanish.' } });
    await ask(h, chat.id, 'And where should we eat?');
    expect(system()).toContain('\n\nAnswer in Spanish.');
    expect(system()).not.toContain('French');

    const loose = await chatIn(h, undefined, 'Unrelated');
    expect(system()).toBe(`${GLOBAL}\n\nBe brief.`);
    await h.call('chats:update', { chatId: loose.id, patch: { projectId: trip.id } });
    await ask(h, loose.id, 'Now in the project');
    expect(system()).toContain('Answer in Spanish.');
    await h.call('projects:delete', { projectId: trip.id });
    await ask(h, chat.id, 'After the project went');
    expect(system()).toBe(`${GLOBAL}\n\nBe brief.`);
  });
});

describe('projects at rest', () => {
  it('never writes a project’s name or instructions in the clear, in the vault or in settings', async () => {
    const dir = tempDir();
    const h = await chatHarness(dir);
    const project = await h.call('projects:create', {
      name: `${MARKER}-name`,
      instructions: `instructions ${MARKER}-instructions`,
    });
    await chatIn(h, project.id, 'hello');
    await h.call('projects:update', { projectId: project.id, patch: { name: `${MARKER}-renamed` } });
    h.settings.update({ expandedProjects: [project.id] });

    expect(h.rawBytes().includes(MARKER)).toBe(false);
    h.vault.lock();
    expect(h.rawBytes().includes(MARKER)).toBe(false);
    const settings = readFileSync(join(dir, 'settings.json'), 'utf8');
    expect(settings).toContain(project.id);
    expect(settings).not.toContain(MARKER);
    await h.vault.unlock();
    expect((await h.call('projects:list'))[0]?.name).toBe(`${MARKER}-renamed`);
  });
});
