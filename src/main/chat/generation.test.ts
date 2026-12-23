import { describe, expect, it } from 'vitest';
import type { GenerationDelta, Message } from '../../shared/types';
import { AppError } from '../errors';
import { chatHarness, countTokens, MODELS } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { replyReserve } from './generation';

const tempDir = tempDirs();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function deltas(events: [string, unknown][], messageId: string): GenerationDelta[] {
  return events
    .filter(([name, payload]) => name === 'generation:delta' && (payload as GenerationDelta).messageId === messageId)
    .map(([, payload]) => payload as GenerationDelta);
}

function stored(h: Awaited<ReturnType<typeof chatHarness>>, messageId: string) {
  return h.vault.database
    .prepare('SELECT content, reasoning, status, error FROM messages WHERE id = ?')
    .get(messageId) as { content: string; reasoning: string | null; status: string; error: string | null };
}

describe('replies', () => {
  it('loads the chosen model, streams, and stores the reply with stats', async () => {
    const h = await chatHarness(tempDir());
    await h.settings.update({ defaultModelId: 'plain' });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer', contextLength: 8192 } });
    h.runtime.next().reasoning('Let me think. ').content('Hello').content(' there').done('end');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] });
    expect(started.assistantMessage).toMatchObject({ role: 'assistant', status: 'streaming', content: '' });
    expect(started.userMessage).toMatchObject({ role: 'user', content: 'Hi', status: 'complete' });
    expect(await h.call('generation:active')).toEqual([
      { generationId: started.generationId, chatId: chat.id, messageId: started.assistantMessage.id },
    ]);
    expect(h.holds()).toBe(1);

    const message = await h.finished(started.generationId);
    expect(h.runtime.loads).toEqual([{ modelId: 'seer', contextLength: 8192 }]);
    expect(message).toMatchObject({
      id: started.assistantMessage.id,
      content: 'Hello there',
      reasoning: 'Let me think. ',
      status: 'complete',
      error: null,
      stats: {
        modelId: 'seer',
        modelName: 'Seer',
        promptTokens: 100,
        completionTokens: 10,
        reasoningTokens: 8,
        tokensPerSecond: 50,
        timeToFirstTokenMs: 5,
        durationMs: 200,
        stopReason: 'end',
        omittedMessages: 0,
      },
    });
    const streamed = deltas(h.emitted, message.id);
    expect(streamed.map((delta) => delta.content).join('')).toBe('Hello there');
    expect(streamed.map((delta) => delta.reasoning).join('')).toBe('Let me think. ');
    expect(await h.call('generation:active')).toEqual([]);
    expect(h.holds()).toBe(0);
    // Finishing is activity the sidebar shows.
    const changes = h.emitted.filter(([name]) => name === 'chats:changed');
    expect(changes.at(-1)?.[1]).toMatchObject({ chatId: chat.id, change: 'updated' });
    expect(h.emitted.at(-1)?.[0]).toBe('generation:finished');

    // The model already loaded is reused.
    const next = await h.call('messages:send', { chatId: chat.id, content: 'Again', attachmentIds: [] });
    await h.finished(next.generationId);
    expect(h.runtime.loads).toHaveLength(1);
  });

  it('falls back to the default model, then to whatever is loaded, and refuses with none', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', {});
    const error = await h.refused('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] });
    expect(error.code).toBe('unavailable');
    expect(error.message).toMatch(/No model to reply with/);
    expect((await h.call('messages:path', { chatId: chat.id })).messages).toEqual([]);
    expect((await h.call('chats:get', { chatId: chat.id })).title).toBe('New chat');

    await h.runtime.load('plain');
    const fromLoaded = await h.call('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] });
    expect((await h.finished(fromLoaded.generationId)).stats?.modelId).toBe('plain');

    await h.settings.update({ defaultModelId: 'seer' });
    const fromDefault = await h.call('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] });
    expect((await h.finished(fromDefault.generationId)).stats?.modelId).toBe('seer');
  });

  it('ends as an error, keeping the partial text, when the runtime fails mid-reply', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next().content('Half an ans');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, started.assistantMessage.id).length > 0);
    reply.fail(
      new AppError('unavailable', 'The model stopped unexpectedly (signal SIGSEGV). Load it again to continue.'),
    );
    const message = await h.finished(started.generationId);
    expect(message).toMatchObject({
      content: 'Half an ans',
      status: 'error',
      error: 'The model stopped unexpectedly (signal SIGSEGV). Load it again to continue.',
      stats: { stopReason: 'error', modelId: 'seer' },
    });
    expect(h.holds()).toBe(0);
  });

  it('says so when the model fails to load, and when something else aborted the reply', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    h.runtime.failLoad = 'Not enough memory to load this model with this context length.';
    const failed = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    expect(await h.finished(failed.generationId)).toMatchObject({
      status: 'error',
      error: 'Not enough memory to load this model with this context length.',
      content: '',
    });

    h.runtime.failLoad = null;
    h.runtime.next().content('partial');
    const cut = await h.call('messages:send', { chatId: chat.id, content: 'Q2', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, cut.assistantMessage.id).length > 0);
    h.runtime.wipeConversationState();
    expect(await h.finished(cut.generationId)).toMatchObject({
      status: 'error',
      content: 'partial',
      error: expect.stringMatching(/unloaded or restarted/),
    });
  });

  it('marks a reply that hit the token limit', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer', maxTokens: 5 } });
    h.runtime.next().content('one two three four five').done('max-tokens');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Count', attachmentIds: [] });
    expect(await h.finished(started.generationId)).toMatchObject({
      status: 'complete',
      stats: { stopReason: 'max-tokens' },
    });
    expect(h.runtime.requests[0]).toMatchObject({ maxTokens: 5 });
  });
});

describe('streaming', () => {
  it('coalesces deltas so the renderer gets a few dozen events a second at most', async () => {
    const h = await chatHarness(tempDir(), { deltaIntervalMs: 50 });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next();
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Go', attachmentIds: [] });
    const begin = Date.now();
    let expected = '';
    for (let index = 0; index < 300; index++) {
      reply.content(`t${index} `);
      expected += `t${index} `;
      if (index % 10 === 0) await sleep(2);
    }
    await h.until(
      () =>
        deltas(h.emitted, started.assistantMessage.id)
          .map((d) => d.content)
          .join('') === expected,
    );
    const elapsed = Date.now() - begin;
    reply.done();
    const message = await h.finished(started.generationId);
    const events = deltas(h.emitted, message.id);
    expect(message.content).toBe(expected);
    expect(events.map((delta) => delta.content).join('')).toBe(expected);
    // 300 tokens arrive as a handful of events: one per 50 ms window, plus the first.
    expect(events.length).toBeLessThanOrEqual(Math.ceil(elapsed / 50) + 2);
    expect(events.length).toBeLessThan(30);
  });

  it('writes the partial reply to the database about once per save interval', async () => {
    const h = await chatHarness(tempDir(), { deltaIntervalMs: 10, saveIntervalMs: 150 });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next();
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Go', attachmentIds: [] });
    const id = started.assistantMessage.id;

    reply.reasoning('hmm ').content('first ');
    await h.until(() => deltas(h.emitted, id).length > 0);
    // Streamed, but not yet stored: the save interval has not passed.
    expect(stored(h, id)).toMatchObject({ content: '', status: 'streaming' });

    await sleep(200);
    reply.content('second ');
    await h.until(() => stored(h, id).content === 'first second ');
    expect(stored(h, id)).toMatchObject({ reasoning: 'hmm ', status: 'streaming' });

    reply.content('third');
    await sleep(30);
    expect(stored(h, id).content).toBe('first second ');
    reply.done();
    expect((await h.finished(started.generationId)).content).toBe('first second third');
  });

  it('stops on request, storing what arrived as stopped', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    h.runtime.next().reasoning('thinking').content('The story begins');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Story', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, started.assistantMessage.id).length > 0);
    await h.call('generation:stop', { generationId: started.generationId });
    const message = await h.finished(started.generationId);
    expect(message).toMatchObject({
      content: 'The story begins',
      reasoning: 'thinking',
      status: 'stopped',
      error: null,
      stats: { stopReason: 'stopped' },
    });
    // A late or repeated stop is harmless.
    await h.call('generation:stop', { generationId: started.generationId });
    expect(h.holds()).toBe(0);
  });

  it('stops while the model is still loading', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    expect(h.runtime.state().status).toBe('loading');
    await h.call('generation:stop', { generationId: started.generationId });
    expect(await h.finished(started.generationId)).toMatchObject({ status: 'stopped', content: '' });
    expect(h.runtime.requests).toEqual([]);
  });

  it('refuses a second reply while one is being written, writing nothing', async () => {
    const h = await chatHarness(tempDir());
    const first = await h.chatWith(['first']);
    const other = await h.chatWith(['other']);
    const reply = h.runtime.next().content('slow');
    const started = await h.call('messages:send', { chatId: first.id, content: 'go', attachmentIds: [] });

    const before = await h.call('messages:path', { chatId: other.id });
    for (const [channel, request] of [
      ['messages:send', { chatId: other.id, content: 'also', attachmentIds: [] }],
      ['messages:retry', { messageId: before.messages[1]?.id ?? '' }],
      ['messages:edit', { messageId: before.messages[0]?.id ?? '', content: 'x', attachmentIds: [] }],
    ] as const) {
      const error = await h.refused(channel, request as never);
      expect(error.code).toBe('busy');
    }
    expect(await h.call('messages:path', { chatId: other.id })).toEqual(before);

    reply.done();
    await h.finished(started.generationId);
    const after = await h.call('messages:send', { chatId: other.id, content: 'now', attachmentIds: [] });
    await h.finished(after.generationId);
  });
});

describe('prompt', () => {
  it('puts instructions, then the system prompt, then the path, with files fenced and no old reasoning', async () => {
    const h = await chatHarness(tempDir());
    await h.call('instructions:set', { text: '  I live in Lisbon.  ' });
    expect(await h.call('instructions:get')).toEqual({ text: 'I live in Lisbon.' });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer', systemPrompt: 'Answer like a pirate.' } });
    h.runtime.next().reasoning('secret thoughts').content('Arr.').done();
    const first = await h.call('messages:send', { chatId: chat.id, content: 'Hello', attachmentIds: [] });
    await h.finished(first.generationId);

    const text = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'code.ts',
      mimeType: 'text/typescript',
      bytes: new TextEncoder().encode('const fence = "```";'),
    });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    const image = await h.call('attachments:add', { chatId: chat.id, name: 'dot.png', mimeType: '', bytes: png });
    const second = await h.call('messages:send', {
      chatId: chat.id,
      content: 'What is this?',
      attachmentIds: [text.id, image.id],
    });
    await h.finished(second.generationId);

    const request = h.runtime.requests[1];
    expect(request?.messages[0]).toEqual({
      role: 'system',
      content:
        'The user has set these instructions for all of their conversations:\n\nI live in Lisbon.\n\nAnswer like a pirate.',
    });
    expect(request?.messages[1]).toEqual({ role: 'user', content: 'Hello' });
    expect(request?.messages[2]).toEqual({ role: 'assistant', content: 'Arr.' });
    expect(request?.messages[3]).toEqual({
      role: 'user',
      content: [
        { type: 'image', mimeType: 'image/png', bytes: new Uint8Array(png) },
        {
          type: 'text',
          text: 'Attached file "code.ts":\n````\nconst fence = "```";\n````\n\nWhat is this?',
        },
      ],
    });
    expect(request?.messages).toHaveLength(4);
  });

  it('sends no system message when there is nothing to say', async () => {
    const h = await chatHarness(tempDir());
    await h.chatWith(['Hi']);
    expect(h.runtime.requests[0]?.messages).toEqual([{ role: 'user', content: 'Hi' }]);
  });

  it('leaves out the oldest turns to fit, records how many, and keeps the chat whole', async () => {
    const h = await chatHarness(tempDir());
    await h.call('instructions:set', { text: 'Be brief.' });
    const turns = Array.from({ length: 8 }, (_, index) => `${index}: ${'x'.repeat(400)}`);
    const chat = await h.chatWith(turns, { modelId: 'seer', maxTokens: 256, contextLength: 1024 });
    expect(replyReserve(1024, 256)).toBe(256);

    const last = h.runtime.requests.at(-1)?.messages ?? [];
    expect(countTokens(last)).toBeLessThanOrEqual(1024 - 256);
    expect(last[0]).toMatchObject({ role: 'system' });
    expect(last[1]).toMatchObject({ role: 'user' });
    expect(last.at(-1)).toEqual({ role: 'user', content: turns.at(-1) });
    // Every message the model got is the newest part of the path, in order.
    const path = (await h.call('messages:path', { chatId: chat.id, limit: 200 })).messages;
    expect(path).toHaveLength(16);
    const omitted = path.length - 1 - (last.length - 1);
    expect(omitted).toBeGreaterThan(0);
    expect(omitted % 2).toBe(0);
    expect(last.slice(1).map((message) => message.content)).toEqual(
      path.slice(omitted, 15).map((message) => message.content),
    );
    // As many as could be kept: one more turn would not have fitted.
    const withOneMore = [last[0], ...path.slice(omitted - 2, 15).map((m) => ({ role: m.role, content: m.content }))];
    expect(countTokens(withOneMore as never)).toBeGreaterThan(1024 - 256);
    expect(path.at(-1)?.stats?.omittedMessages).toBe(omitted);
    expect(path[1]?.stats?.omittedMessages).toBe(0);
  });

  it('counts the tools it offers, so their definitions never come out of the reply’s room', async () => {
    const h = await chatHarness(tempDir());
    h.runtime.tools = true;
    const turns = Array.from({ length: 12 }, (_, index) => `${index}: ${'x'.repeat(400)}`);
    await h.chatWith(turns, { modelId: 'seer', maxTokens: 256, contextLength: 2048 });

    const last = h.runtime.requests.at(-1);
    expect(last?.tools?.map((tool) => tool.name)).toEqual(['save_memory']);
    const size = countTokens(last?.messages ?? [], last?.tools);
    expect(size).toBeLessThanOrEqual(2048 - 256);
    // And no more history was given up for them than they take: one more turn would not have fitted.
    const newest = turns.at(-1) ?? '';
    const turn = countTokens([
      { role: 'user', content: newest },
      { role: 'assistant', content: `re: ${newest}` },
    ]);
    expect(size).toBeGreaterThan(2048 - 256 - turn);
    expect(last?.messages.at(-1)).toEqual({ role: 'user', content: newest });
  });

  it('fails clearly when the newest message alone cannot fit', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['short'], { modelId: 'seer', contextLength: 1024 });
    const big = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'novel.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('word '.repeat(2000)),
    });
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Summarise', attachmentIds: [big.id] });
    const message = await h.finished(started.generationId);
    expect(message.status).toBe('error');
    expect(message.error).toMatch(/This message with "novel.txt" is too long for the model: it takes [\d,]+ tokens/);
    expect(message.error).toMatch(/1,024-token context has room for 768 after keeping 256 for the reply/);
    expect(h.runtime.requests).toHaveLength(1);
  });

  it('refuses images before writing anything when the model cannot see them', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'plain' } });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    const image = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'cat.png',
      mimeType: 'image/png',
      bytes: png,
    });
    const error = await h.refused('messages:send', {
      chatId: chat.id,
      content: 'What is it?',
      attachmentIds: [image.id],
    });
    expect(error).toEqual({
      code: 'invalid-request',
      message: expect.stringMatching(/^Plain cannot see images, and this conversation has one \(“cat.png”\)/),
    });
    expect((await h.call('messages:path', { chatId: chat.id })).messages).toEqual([]);
    expect(h.runtime.loads).toEqual([]);

    // With a vision model it goes; switching back to the blind model is refused for the whole conversation.
    await h.call('chats:update', { chatId: chat.id, patch: { settings: { modelId: 'seer' } } });
    const seen = await h.call('messages:send', { chatId: chat.id, content: 'What is it?', attachmentIds: [image.id] });
    await h.finished(seen.generationId);
    await h.call('chats:update', { chatId: chat.id, patch: { settings: { modelId: 'plain' } } });
    expect(
      (await h.refused('messages:send', { chatId: chat.id, content: 'And now?', attachmentIds: [] })).message,
    ).toMatch(/cannot see images/);
    expect(
      (await h.refused('messages:retry', { messageId: seen.assistantMessage.id, modelId: 'plain' })).message,
    ).toMatch(/cannot see images/);
    expect(MODELS.plain.projector).toBeNull();
  });
});

describe('lock', () => {
  it('stores the partial reply as stopped at lock, then neither writes nor emits anything', async () => {
    const h = await chatHarness(tempDir(), { saveIntervalMs: 10_000 });
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next().reasoning('pondering').content('Before the lock');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Tell me', attachmentIds: [] });
    const id = started.assistantMessage.id;
    await h.until(
      () =>
        deltas(h.emitted, id)
          .map((delta) => delta.content)
          .join('') === 'Before the lock',
    );
    // Not saved yet by the periodic write: what the lock stores comes from memory.
    expect(stored(h, id).content).toBe('');

    const emittedBefore = h.emitted.length;
    const deliveredBefore = h.delivered.length;
    const db = h.vault.database;
    h.vault.lock();
    expect(db.open).toBe(false);
    expect(h.holds()).toBe(0);
    expect(h.runtime.wipes).toBe(1);

    // The stream keeps going after the lock; none of it may land anywhere.
    reply.content(' and after it').done();
    await sleep(50);
    expect(h.emitted.length).toBe(emittedBefore);
    expect(h.delivered.length).toBe(deliveredBefore);

    await h.vault.unlock();
    await sleep(50);
    // After the unlock only the search index reports in.
    expect(h.emitted.slice(emittedBefore).filter(([name]) => name !== 'search:status')).toEqual([]);
    const [, message] = (await h.call('messages:path', { chatId: chat.id })).messages;
    expect(message).toMatchObject({
      id,
      content: 'Before the lock',
      reasoning: 'pondering',
      status: 'stopped',
      stats: { stopReason: 'stopped', modelId: 'seer' },
    });
    expect(await h.call('generation:active')).toEqual([]);
    const next = await h.call('messages:send', { chatId: chat.id, content: 'Again', attachmentIds: [] });
    await h.finished(next.generationId);
  });

  it('turns a reply left streaming by a crash into a stopped one on unlock', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.chatWith(['hello']);
    const [, reply] = (await h.call('messages:path', { chatId: chat.id })).messages as Message[];
    h.vault.database.prepare("UPDATE messages SET status = 'streaming', content = 'half' WHERE id = ?").run(reply?.id);
    h.vault.lock();
    await h.vault.unlock();
    expect((await h.call('messages:path', { chatId: chat.id })).messages[1]).toMatchObject({
      content: 'half',
      status: 'stopped',
    });
  });

  it('deleting the chat of a running reply ends it without writing', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next().content('going');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, started.assistantMessage.id).length > 0);
    await h.call('chats:delete', { chatId: chat.id });
    reply.content(' on').done();
    await sleep(30);
    expect(h.emitted.some(([name]) => name === 'generation:finished')).toBe(false);
    expect(await h.call('generation:active')).toEqual([]);
    expect(h.holds()).toBe(0);
  });
});

describe('thinking', () => {
  it('passes the chat thinking switch to the runtime, on unless turned off', async () => {
    const h = await chatHarness(tempDir());
    const off = await h.call('chats:create', { settings: { modelId: 'seer', thinking: false } });
    expect(off.settings.thinking).toBe(false);
    h.runtime.next().content('Quick answer.').done();
    await h.finished((await h.call('messages:send', { chatId: off.id, content: 'Q', attachmentIds: [] })).generationId);
    expect(h.runtime.requests.at(-1)?.reasoning).toBe(false);

    await h.call('chats:update', { chatId: off.id, patch: { settings: { thinking: null } } });
    expect((await h.call('chats:get', { chatId: off.id })).settings.thinking).toBeNull();
    await h.finished(
      (await h.call('messages:send', { chatId: off.id, content: 'Q2', attachmentIds: [] })).generationId,
    );
    expect(h.runtime.requests.at(-1)?.reasoning).toBe(true);
    expect(
      (await h.refused('chats:update', { chatId: off.id, patch: { settings: { thinking: 'no' as never } } })).code,
    ).toBe('invalid-request');
  });

  it('records how long the model reasoned before answering', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next().reasoning('Hmm');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, started.assistantMessage.id).length > 0);
    await sleep(60);
    reply.content('Answer.');
    await sleep(60);
    reply.done();
    const reasoningMs = (await h.finished(started.generationId)).stats?.reasoningMs ?? 0;
    expect(reasoningMs).toBeGreaterThanOrEqual(55);
    expect(reasoningMs).toBeLessThan(110);

    h.runtime.next().content('No thinking.').done();
    const plain = await h.call('messages:send', { chatId: chat.id, content: 'Q2', attachmentIds: [] });
    expect((await h.finished(plain.generationId)).stats?.reasoningMs).toBeNull();

    // Stopped while still thinking: it reasoned until the end.
    const thinking = h.runtime.next().reasoning('Still going');
    const stopped = await h.call('messages:send', { chatId: chat.id, content: 'Q3', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, stopped.assistantMessage.id).length > 0);
    await sleep(60);
    await h.call('generation:stop', { generationId: stopped.generationId });
    thinking.done();
    expect((await h.finished(stopped.generationId)).stats?.reasoningMs).toBeGreaterThanOrEqual(55);
  });

  it('leaves out an empty think block opening the answer, holding back only the characters that decide it', async () => {
    const h = await chatHarness(tempDir());
    h.runtime.tools = true;
    const chat = await h.call('chats:create', { settings: { modelId: 'seer', thinking: false } });
    h.runtime.next().done('tool-calls', { toolCalls: [{ id: 'a', name: 'save_memory', arguments: '{"fact": 1}' }] });
    const answer = h.runtime.next().content('<think>').content('\n\n');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Remember: tea', attachmentIds: [] });
    const id = started.assistantMessage.id;
    await h.until(() => h.runtime.requests.length === 2);
    await sleep(80);
    expect(deltas(h.emitted, id)).toEqual([]);
    answer.content('</think>').content('\n\n').content('Noted');
    await h.until(() => deltas(h.emitted, id).length > 0);
    answer.content(', tea it is.').done();
    expect((await h.finished(started.generationId)).content).toBe('Noted, tea it is.');
    expect(stored(h, id).content).toBe('Noted, tea it is.');
    expect(
      deltas(h.emitted, id)
        .map((delta) => delta.content)
        .join(''),
    ).toBe('Noted, tea it is.');

    // The tag anywhere else, or with something in it, is the reply's own; text that cannot open the block is not held.
    const kept = [
      ['The empty block ', '<think></think>', ' marks no thinking.'],
      ['```html\n', '<think>\n\n</think>\n```'],
      ['<think>', 'Plan: be brief.', '</think> Brief.'],
      ['<thi', 'ng>'],
      ['  <thi'],
    ];
    for (const pieces of kept) {
      const reply = h.runtime.next();
      for (const piece of pieces) reply.content(piece);
      reply.done();
      const next = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
      expect((await h.finished(next.generationId)).content).toBe(pieces.join(''));
    }
    const prompt = h.runtime.next().content('<b>Bold</b>');
    const plain = await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, plain.assistantMessage.id).length > 0);
    prompt.done();
    await h.finished(plain.generationId);
  });
});

describe('earlier replies with no text', () => {
  it('are left out, the user messages around them joined, so roles alternate and nothing is answered twice', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const reply = h.runtime.next().reasoning('Thinking in circles');
    const stopped = await h.call('messages:send', { chatId: chat.id, content: 'Tell me a story', attachmentIds: [] });
    await h.until(() => deltas(h.emitted, stopped.assistantMessage.id).length > 0);
    await h.call('generation:stop', { generationId: stopped.generationId });
    reply.done();
    await h.finished(stopped.generationId);

    h.runtime.next().fail(new AppError('unavailable', 'The model server failed: boom'));
    const failed = await h.call('messages:send', { chatId: chat.id, content: 'Shorter, please', attachmentIds: [] });
    await h.finished(failed.generationId);

    h.runtime.next().content('Once there was a fox.').done();
    const answered = await h.call('messages:send', { chatId: chat.id, content: 'Just one line', attachmentIds: [] });
    await h.finished(answered.generationId);
    h.runtime.next().content('Fine.').done();
    const next = await h.call('messages:send', { chatId: chat.id, content: 'Thanks', attachmentIds: [] });
    await h.finished(next.generationId);
    expect(h.runtime.requests.at(-1)?.messages).toEqual([
      { role: 'user', content: 'Tell me a story\n\nShorter, please\n\nJust one line' },
      { role: 'assistant', content: 'Once there was a fox.' },
      { role: 'user', content: 'Thanks' },
    ]);
  });
});

describe('model and context choice', () => {
  it('gives a chat without its own context length the default, not the one another chat loaded', async () => {
    const h = await chatHarness(tempDir());
    await h.chatWith(['small'], { modelId: 'seer', contextLength: 1024 });
    await h.chatWith(['default'], { modelId: 'seer' });
    await h.chatWith(['default again'], { modelId: 'seer' });
    expect(h.runtime.loads).toEqual([
      { modelId: 'seer', contextLength: 1024 },
      { modelId: 'seer', contextLength: 16_384 },
    ]);
  });

  it('replies with the only installed chat model when nothing else names one', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', {});
    expect((await h.refused('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] })).code).toBe(
      'unavailable',
    );
    h.installed.splice(h.installed.indexOf(MODELS.seer), 1);
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Hi', attachmentIds: [] });
    expect((await h.finished(started.generationId)).stats?.modelId).toBe('plain');
  });
});

describe('progress outside the window', () => {
  it('reports the start, thinking, the answer and how each reply ended, and nothing more', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    h.runtime.next().reasoning('Hmm').reasoning(' more').content('Answer').reasoning(' after').content('.').done();
    await h.finished(
      (await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] })).generationId,
    );
    expect(h.phases).toEqual([
      { phase: 'started', private: false },
      { phase: 'thinking', private: false },
      { phase: 'writing', private: false },
      { phase: 'ended', ending: 'complete', private: false },
    ]);

    h.phases.length = 0;
    const stopped = h.runtime.next().content('Going');
    const started = await h.call('messages:send', { chatId: chat.id, content: 'Q2', attachmentIds: [] });
    await h.until(() => h.phases.length === 2);
    await h.call('generation:stop', { generationId: started.generationId });
    stopped.done();
    await h.finished(started.generationId);
    expect(h.phases.at(-1)).toEqual({ phase: 'ended', ending: 'stopped', private: false });

    h.phases.length = 0;
    const failing = h.runtime.next().content('Half');
    const broken = await h.call('messages:send', { chatId: chat.id, content: 'Q3', attachmentIds: [] });
    await h.until(() => h.phases.length === 2);
    failing.fail(new AppError('unavailable', 'The model stopped unexpectedly.'));
    await h.finished(broken.generationId);
    expect(h.phases).toEqual([
      { phase: 'started', private: false },
      { phase: 'writing', private: false },
      { phase: 'ended', ending: 'failed', private: false },
    ]);
  });

  it('reports the silent endings once: lock, chat deleted, sealed chat closed', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const locked = h.runtime.next().content('Before');
    await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] });
    await h.until(() => h.phases.length === 2);
    h.vault.lock();
    locked.done();
    await sleep(30);
    expect(h.phases).toEqual([
      { phase: 'started', private: false },
      { phase: 'writing', private: false },
      { phase: 'ended', ending: 'interrupted', private: false },
    ]);
    await h.vault.unlock();

    h.phases.length = 0;
    const deleted = h.runtime.next().reasoning('Hmm');
    await h.call('messages:send', { chatId: chat.id, content: 'Q2', attachmentIds: [] });
    await h.until(() => h.phases.length === 2);
    await h.call('chats:delete', { chatId: chat.id });
    deleted.done();
    await sleep(30);
    expect(h.phases).toEqual([
      { phase: 'started', private: false },
      { phase: 'thinking', private: false },
      { phase: 'ended', ending: 'interrupted', private: false },
    ]);

    h.phases.length = 0;
    const sealed = await h.call('chats:create', { settings: { modelId: 'seer' }, sealed: true });
    const closed = h.runtime.next().content('Sealed');
    await h.call('messages:send', { chatId: sealed.id, content: 'Q3', attachmentIds: [] });
    await h.until(() => h.phases.length === 2);
    await h.call('sealed:close');
    closed.done();
    await sleep(30);
    expect(h.phases).toEqual([
      { phase: 'started', private: true },
      { phase: 'writing', private: true },
      { phase: 'ended', ending: 'interrupted', private: true },
    ]);
  });

  it('marks an incognito reply as private', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    h.runtime.next().content('Quietly').done();
    await h.finished(
      (await h.call('messages:send', { chatId: chat.id, content: 'Q', attachmentIds: [] })).generationId,
    );
    expect(h.phases).toEqual([
      { phase: 'started', private: true },
      { phase: 'writing', private: true },
      { phase: 'ended', ending: 'complete', private: true },
    ]);
  });
});
