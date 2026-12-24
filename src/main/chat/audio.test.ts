import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_LIMITS, AUDIO_BYTES_PER_SECOND } from '../../shared/types';
import type { ChatMessage } from '../runtime/types';
import { AUDIO_HELPER, chatHarness, HELPERS, MODELS } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { MIGRATIONS, openSerializedDatabase } from '../vault/database';
import { prepareAttachment, sniff, storedAudioSeconds } from './attachments';
import { convertAudio } from './audio-helper';
import { buildPrompt } from './prompt';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const tempDir = tempDirs();
const prepare = (name: string, data: Uint8Array) => prepareAttachment(name, '', data, HELPERS);
const refusal = (name: string, data: Uint8Array) => prepare(name, data).catch((error: Error) => error);

/** A WAV file of a sine tone; `extra` is a chunk before the samples, as recorders add for their tags. */
function wav(seconds: number, options: { rate?: number; channels?: number; extra?: Buffer } = {}): Uint8Array {
  const { rate = 16_000, channels = 1, extra = Buffer.alloc(0) } = options;
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * frame) / rate) * 12_000);
    // The second channel is silent, so a mix of the two is half as loud and a dropped channel is not.
    for (let channel = 0; channel < channels; channel++) {
      data.writeInt16LE(channel === 0 ? sample : 0, (frame * channels + channel) * 2);
    }
  }
  const chunk = (id: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'latin1');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0);
  format.writeUInt16LE(channels, 2);
  format.writeUInt32LE(rate, 4);
  format.writeUInt32LE(rate * channels * 2, 8);
  format.writeUInt16LE(channels * 2, 12);
  format.writeUInt16LE(16, 14);
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), chunk('fmt ', format), extra, chunk('data', data)]);
  return new Uint8Array(chunk('RIFF', body));
}

/** A LIST/INFO chunk naming the recording, padded to an even length as RIFF requires. */
function listChunk(text: string): Buffer {
  const name = Buffer.from(text.length % 2 === 0 ? text : `${text}\0`, 'latin1');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(name.length);
  const info = Buffer.concat([Buffer.from('INFOINAM', 'latin1'), size, name]);
  const head = Buffer.alloc(8);
  head.write('LIST', 0, 'latin1');
  head.writeUInt32LE(info.length, 4);
  return Buffer.concat([head, info]);
}

// A quarter of a second of a tone, in the two formats macOS reads but has no encoder for.
const MP3 =
  '//MoxAAM8ALRv0EYAqkAZLh//+AD4Pg+D58EInB85dLg+D4P8EOD7//D/AjsoD+sHDmIAf1gQ5kAf4EOcP9Hv6F0mHf/+icy//MoxAcN6LKQAZ' +
  't4AB+C/jJgQ6bAkBYgNkOQqEHJhYD2HKTkJKl9APCq7ErldB////evbWhfBUJA1+JToNKAXbQD///1lTbv//MoxAoPIGpQH90IADWhCAQsCRgQ' +
  'DZiAZ5xYUR8ybxkiTRi0IJhkOo6E4cBLu0FrIn/+j//k//+3b/Tb/6v+uv///VK7y7S///MoxAgL+G4wAOe2gaFQIDAmYDFxhY3mWbcZNXlBqg' +
  'jzGCMC6Y6CHDWZlZqCkZEVp0Vnr1P///zlD9vawkRAQwCGzCg6Mcoc//MoxBMP8HIsAOf4gNKZ4w0FCUMb0CMjAzwLUzOaTU0AMckQDE9Axp78' +
  'S+kqH3/+n//p////////qfg4MU7WkgOIgyLEcFIg//MoxA4QcHokABc8KNEgk6IIjbpDWPrAFoxdwgzBjCzMB4i4GhcEAEJKAAwl6o/UsX+fX9' +
  'H+79K//t+//u/b/63///5K3bh5//MoxAcNwHJAAV4IAZUWwMAgAwKgcmDCEeYiI75kPwYmkYEYYTwLBgSAmGBAE8YBwFRgZAKFrHMf+N2xj///' +
  'UAU09/veuBAQ//MoxAsPiNqMAZuQAAAMFzoBoQGBpiWYMbHHggETHa4YhGGwEyDBZX/xzyDm5N/+T5uZl9P8Tjw//E7w//y7yaomZuS3b//Z//' +
  'MoxAcMWFLRucMYA5mZdmZjCgIEYKCgoMd4KCjfxBQZ/4gp39BQY78QUb/4m+/oKFDfxBgr/7VMQU1FNC4wVVVVVVVVVVVV';
const OGG_OPUS =
  'T2dnUwACAAAAAAAAAABd+umxAAAAAK7j4zcBE09wdXNIZWFkAQE4AYA+AAAAAABPZ2dTAAAAAAAAAAAAAF366bEBAAAASpl0xgEuT3B1c1RhZ3' +
  'MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABBgwAAAAAAAAXfrpsQIAAADA4cvDDRcWExAQEhAQExESExIIgxAl' +
  '0Bz9/IrkA3uH+CgdLFdr5VKbEAijQOf/L/yPKIjzHImKa2T2f4FQcfgInV+u/AZGPaP9a6wYFrGjkwjkCJ1fsHcyqlxLmTlcJ5O14QidX7B3Mq' +
  'pekAQ6UpvLFJkInV+wdyyx9iyspD/Ni2ZvUIAInV+wdzKqVptrzmE0rj9PCJ0ATPIJxZWQF2YzNqO6zQickCvjTlp4HKH09UhVLBSjlCAInJAr' +
  '405aevsJIKyfdNyAqAicl3jgh1Z9J061ZF4g5D/TdgickCvjTlp4EX7EQYS5VCl43MAIna/zOy1S005Da9xQHG9x5tg=';

function peak(stored: Uint8Array): number {
  const samples = Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength);
  let most = 0;
  for (let offset = 44; offset + 1 < samples.length; offset += 2) {
    most = Math.max(most, Math.abs(samples.readInt16LE(offset)));
  }
  return most;
}

describe('audio attachments', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockClear();
  });

  it('tells audio from its bytes, and the stored form from every other', () => {
    expect(sniff(wav(1))).toEqual({ kind: 'audio', stored: true });
    expect(sniff(wav(1, { rate: 44_100, channels: 2 }))).toEqual({ kind: 'audio', stored: false });
    expect(sniff(wav(1, { extra: listChunk('Kitchen') }))).toEqual({ kind: 'audio', stored: false });
    const starts = (head: string, rest = '\0'.repeat(32)) => sniff(new Uint8Array(Buffer.from(head + rest, 'latin1')));
    for (const head of [
      'fLaC',
      'caff',
      'OggS',
      'ID3\x04',
      'FORM\0\0\0\x20AIFF',
      '\0\0\0\x1cftypM4A ',
      '\xff\xfb\x90\x64',
    ]) {
      expect(starts(head)).toEqual({ kind: 'audio', stored: false });
    }
    // An image container or a JPEG is never taken for audio, nor is text that happens to start like a tag.
    expect(starts('\0\0\0\x1cftypheic')).toEqual({ kind: 'photo', format: 'HEIC' });
    expect(sniff(new TextEncoder().encode('RIFF raff, said the WAVE'))).toMatchObject({ kind: 'text' });

    expect(storedAudioSeconds(wav(2.5))).toBe(2.5);
    const cut = wav(1).subarray(0, 44 + 15_999);
    expect(storedAudioSeconds(cut)).toBeNull();
    expect(storedAudioSeconds(wav(1, { rate: 8000 }))).toBeNull();
  });

  it('keeps a recording already in the stored form as it is, without running the converter', async () => {
    const recording = wav(3);
    const attachment = await prepare('../Voice message.wav', recording);
    expect(attachment).toMatchObject({ kind: 'audio', name: 'Voice message.wav', mimeType: 'audio/wav', text: null });
    expect(Buffer.from(attachment.bytes).equals(Buffer.from(recording))).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('converts other audio in the helper: 16 kHz, channels mixed, tags dropped', async () => {
    const source = wav(2, { rate: 44_100, channels: 2, extra: listChunk('Recorded at 51.5072 N, 0.1276 W') });
    const attachment = await prepare('memo.wav', source);
    expect(attachment.kind).toBe('audio');
    expect(storedAudioSeconds(attachment.bytes)).toBeCloseTo(2, 1);
    expect(Buffer.from(attachment.bytes).includes('51.5072')).toBe(false);
    // Half of 12000: the tone on the left mixed with silence on the right, not the left channel alone.
    expect(peak(attachment.bytes)).toBeGreaterThan(5000);
    expect(peak(attachment.bytes)).toBeLessThan(7000);
    // The bytes travel over stdin and stdout only: no arguments, nothing in the environment.
    expect(vi.mocked(spawn).mock.calls).toEqual([[AUDIO_HELPER, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] }]]);
  });

  it('reads every format it is meant to from inside its sandbox', async () => {
    const dir = tempDir();
    const source = join(dir, 'tone.wav');
    writeFileSync(source, wav(1, { rate: 44_100 }));
    const encode = (name: string, container: string, codec: string) => {
      const path = join(dir, name);
      execFileSync('/usr/bin/afconvert', [source, path, '-f', container, '-d', codec]);
      return new Uint8Array(readFileSync(path));
    };
    const files: [string, Uint8Array, number][] = [
      ['aac.m4a', encode('aac.m4a', 'm4af', 'aac'), 1],
      ['lossless.m4a', encode('lossless.m4a', 'm4af', 'alac'), 1],
      ['stream.aac', encode('stream.aac', 'adts', 'aac'), 1],
      ['tone.aiff', encode('tone.aiff', 'AIFF', 'BEI16'), 1],
      ['tone.flac', encode('tone.flac', 'flac', 'flac'), 1],
      ['tone.caf', encode('tone.caf', 'caff', 'aac'), 1],
      ['float.wav', encode('float.wav', 'WAVE', 'LEF32'), 1],
      ['tone.mp3', new Uint8Array(Buffer.from(MP3, 'base64')), 0.25],
      ['tone.ogg', new Uint8Array(Buffer.from(OGG_OPUS, 'base64')), 0.25],
    ];
    for (const [name, bytes, seconds] of files) {
      const stored = (await prepare(name, bytes)).bytes;
      expect(Math.abs((storedAudioSeconds(stored) ?? 0) - seconds), name).toBeLessThan(0.15);
      expect(peak(stored), name).toBeGreaterThan(1000);
    }
  });

  it('refuses audio it cannot use, saying why', async () => {
    const noise = new Uint8Array(Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(4000, 0x5a)]));
    expect(await refusal('broken.flac', noise)).toMatchObject({
      code: 'invalid-request',
      message: expect.stringMatching(/^“broken.flac” looks like audio but could not be read/),
    });
    expect(await refusal('silence.wav', wav(0))).toMatchObject({ message: '“silence.wav” has no sound in it' });
    const long = wav(ATTACHMENT_LIMITS.audioSeconds + 5, { rate: 8000 });
    expect(await refusal('lecture.wav', long)).toMatchObject({
      code: 'invalid-request',
      message: '“lecture.wav” is 10:05 long; audio can be at most 10 minutes',
    });
    // A recording straight from Locret is held to the same length.
    const stored = wav(ATTACHMENT_LIMITS.audioSeconds + 1);
    expect(await refusal('long.wav', stored)).toMatchObject({ message: expect.stringMatching(/10:01 long/) });
    expect(await convertAudio(join(tempDir(), 'missing'), wav(1, { rate: 8000 }))).toMatchObject({
      ok: false,
      error: 'failed',
    });
  });

  it('stores a recording in the vault with its length, and plays it back byte for byte', async () => {
    const h = await chatHarness(tempDir());
    h.installed.push(MODELS.listener);
    const chat = await h.call('chats:create', { settings: { modelId: 'listener' } });
    const recording = wav(4);
    const meta = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'Voice message.wav',
      mimeType: 'audio/wav',
      bytes: recording,
    });
    expect(meta).toMatchObject({
      kind: 'audio',
      mimeType: 'audio/wav',
      sizeBytes: 44 + 4 * AUDIO_BYTES_PER_SECOND,
      durationMs: 4000,
      extractedChars: null,
    });
    const data = await h.call('attachments:get', { attachmentId: meta.id });
    expect(Buffer.from(data.bytes).equals(Buffer.from(recording))).toBe(true);
  });

  it('gives the model the recording as audio, before the words typed with it', async () => {
    const h = await chatHarness(tempDir());
    h.installed.push(MODELS.listener);
    const chat = await h.call('chats:create', { settings: { modelId: 'listener' } });
    const recording = wav(2);
    const add = (name: string) => h.call('attachments:add', { chatId: chat.id, name, mimeType: '', bytes: recording });
    const first = await add('question.wav');
    h.runtime.next().content('Paris.').done();
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: 'Answer what I asked.',
      attachmentIds: [first.id],
    });
    await h.finished(started.generationId);
    const sent = h.runtime.requests.at(-1)?.messages.at(-1)?.content;
    expect(sent).toEqual([
      { type: 'audio', bytes: expect.any(Uint8Array) },
      { type: 'text', text: 'Answer what I asked.' },
    ]);
    const heard = (sent as { bytes: Uint8Array }[])[0]?.bytes ?? new Uint8Array();
    expect(Buffer.from(heard).equals(Buffer.from(recording))).toBe(true);

    // A recording alone is a whole message, and earlier ones are replayed with the conversation.
    const second = await add('follow-up.wav');
    h.runtime.next().content('About two million.').done();
    const next = await h.call('messages:send', { chatId: chat.id, content: '', attachmentIds: [second.id] });
    await h.finished(next.generationId);
    const messages = h.runtime.requests.at(-1)?.messages ?? [];
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages.at(-1)?.content).toEqual([{ type: 'audio', bytes: expect.any(Uint8Array) }]);
    expect(messages[0]?.content).toEqual([
      { type: 'audio', bytes: expect.any(Uint8Array) },
      { type: 'text', text: 'Answer what I asked.' },
    ]);
  });

  it('never sends audio to a model that cannot hear it', async () => {
    const h = await chatHarness(tempDir());
    h.installed.push(MODELS.listener);
    for (const modelId of ['plain', 'seer']) {
      const chat = await h.call('chats:create', { settings: { modelId } });
      const meta = await h.call('attachments:add', { chatId: chat.id, name: 'memo.wav', mimeType: '', bytes: wav(1) });
      const error = await h.refused('messages:send', { chatId: chat.id, content: 'Listen.', attachmentIds: [meta.id] });
      expect(error).toEqual({
        code: 'invalid-request',
        message: expect.stringMatching(
          /^(Plain|Seer) cannot hear audio, and this conversation has a recording \(“memo.wav”\)\. Choose a model that takes audio/,
        ),
      });
      expect((await h.call('messages:path', { chatId: chat.id })).messages).toEqual([]);
    }
    expect(h.runtime.loads).toEqual([]);

    // Heard by a model that can, the conversation then stays with models that can; and one that hears
    // but does not see is refused an image the same way.
    const chat = await h.call('chats:create', { settings: { modelId: 'listener' } });
    const memo = await h.call('attachments:add', { chatId: chat.id, name: 'memo.wav', mimeType: '', bytes: wav(1) });
    const heard = await h.call('messages:send', { chatId: chat.id, content: '', attachmentIds: [memo.id] });
    await h.finished(heard.generationId);
    await h.call('chats:update', { chatId: chat.id, patch: { settings: { modelId: 'seer' } } });
    expect((await h.refused('messages:send', { chatId: chat.id, content: 'And?', attachmentIds: [] })).message).toMatch(
      /Seer cannot hear audio/,
    );
    expect(
      (await h.refused('messages:retry', { messageId: heard.assistantMessage.id, modelId: 'plain' })).message,
    ).toMatch(/Plain cannot hear audio/);
  });

  it('counts a recording once per prompt attempt, with the turn it belongs to', async () => {
    const bytes = wav(1);
    const turn = (id: string, content: string, audio: boolean) => ({
      id,
      role: 'user' as const,
      content,
      recall: [],
      attachments: audio
        ? [{ kind: 'audio' as const, name: 'a.wav', mimeType: 'audio/wav', text: null, pageCount: null, bytes }]
        : [],
    });
    const reply = { id: 'r', role: 'assistant' as const, content: 'Yes.', recall: [], attachments: [] };
    const count = async (messages: ChatMessage[]) =>
      messages.reduce(
        (sum, message) =>
          sum +
          (typeof message.content === 'string'
            ? 1
            : message.content.reduce((parts, part) => parts + (part.type === 'audio' ? 100 : 1), 0)),
        0,
      );
    const input = {
      instructions: '',
      project: null,
      systemPrompt: null,
      memories: { texts: [], partial: false },
      recall: [],
      turns: [turn('u1', 'Old question', true), reply, turn('u2', 'New question', false)],
    };
    expect((await buildPrompt(input, count, { contextLength: 200, reserve: 50 })).omitted).toBe(0);
    // Too little room for the old recording: it goes with its turn, and the newest message stays.
    const trimmed = await buildPrompt(input, count, { contextLength: 100, reserve: 50 });
    expect(trimmed.omitted).toBe(2);
    expect(trimmed.messages).toEqual([{ role: 'user', content: 'New question' }]);
  });
});

describe('migration to audio attachments', () => {
  it('rebuilds the attachments table of a version-5 database, keeping every row and its links', () => {
    const old = new Database(':memory:');
    for (const step of MIGRATIONS.slice(0, 5)) step(old);
    old.pragma('user_version = 5');
    old.exec(`
      INSERT INTO chats (id, title, created_at, updated_at) VALUES ('c', 'Chat', 1, 2);
      INSERT INTO messages (id, chat_id, role, content, status, created_at) VALUES ('m', 'c', 'user', 'hi', 'complete', 1);
    `);
    const insert = old.prepare(
      `INSERT INTO attachments (id, chat_id, message_id, position, kind, name, mime_type, size_bytes, extracted_chars,
         page_count, created_at, text, bytes) VALUES (?, 'c', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run('a1', 'm', 0, 'image', 'cat.png', 'image/png', 3, null, null, 5, null, Buffer.from([1, 2, 3]));
    insert.run('a2', 'm', 1, 'pdf', 'doc.pdf', 'application/pdf', 2, 4, 7, 6, 'text', Buffer.from([4, 5]));
    insert.run('a3', null, 0, 'text', 'draft.txt', 'text/plain', 1, 1, null, 7, 'd', Buffer.from([6]));
    expect(() =>
      insert.run('a4', null, 0, 'audio', 'x.wav', 'audio/wav', 1, null, null, 8, null, Buffer.from([7])),
    ).toThrow(/CHECK/);
    const before = old.prepare('SELECT * FROM attachments ORDER BY id').all();

    const db = openSerializedDatabase(old.serialize());
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(db.prepare('SELECT * FROM attachments ORDER BY id').all()).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'attachments' AND type = 'index'")
      .all();
    expect(indexes.map((row) => (row as { name: string }).name).filter((name) => !name.startsWith('sqlite_'))).toEqual([
      'attachments_message',
      'attachments_chat',
    ]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'attachments_rebuilt%'").all()).toEqual([]);

    const add = db.prepare(
      `INSERT INTO attachments (id, chat_id, message_id, kind, name, mime_type, size_bytes, created_at, bytes)
       VALUES (?, 'c', 'm', ?, 'n', 't', 1, 9, x'00')`,
    );
    add.run('a4', 'audio');
    expect(() => add.run('a5', 'video')).toThrow(/CHECK/);
    // Still tied to their message and chat: deleting the message takes its attachments, the chat the rest.
    db.prepare("DELETE FROM messages WHERE id = 'm'").run();
    expect(db.prepare('SELECT id FROM attachments').all()).toEqual([{ id: 'a3' }]);
    db.prepare("DELETE FROM chats WHERE id = 'c'").run();
    expect(db.prepare('SELECT count(*) AS n FROM attachments').get()).toEqual({ n: 0 });
  });
});
