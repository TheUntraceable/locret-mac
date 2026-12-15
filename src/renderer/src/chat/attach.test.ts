import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { RequestChannel } from '../../../shared/contract';
import { ATTACHMENT_LIMITS, type AttachmentMeta } from '../../../shared/types';
import { drafts } from '../lib/drafts';
import { attachFiles, attachProblems, MAX_FILE_BYTES, pickFiles } from './attach';

const meta = (id: string, name: string): AttachmentMeta => ({
  id,
  kind: 'image',
  name,
  mimeType: 'image/png',
  sizeBytes: 10,
  extractedChars: null,
  pageCount: null,
  durationMs: null,
  createdAt: 0,
});

const UNREADABLE = '“setup.exe” is not a file Locret can read. Attach images, PDFs, or text files.';
const calls: { channel: RequestChannel; request: unknown }[] = [];

beforeEach(() => {
  calls.length = 0;
  attachProblems.set({});
  drafts.clear('chat');
  vi.stubGlobal('window', {
    locret: {
      invoke: async (channel: RequestChannel, request: { name?: string }) => {
        calls.push({ channel, request });
        if (channel === 'attachments:add') {
          if (request.name === 'setup.exe')
            return { ok: false, error: { code: 'invalid-request', message: UNREADABLE } };
          return { ok: true, value: meta(`id-${request.name}`, request.name ?? '') };
        }
        if (channel === 'attachments:pick') {
          return {
            ok: false,
            error: { code: 'invalid-request', message: '“Archive.zip” is not a file Locret can read' },
          };
        }
        return { ok: true, value: undefined };
      },
      on: () => () => {},
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

const file = (name: string, size = 10) =>
  ({ name, size, type: '', arrayBuffer: async () => new ArrayBuffer(size) }) as File;

describe('attaching dropped or pasted files', () => {
  test('a refused file is named under the composer, with main’s words, and the others are attached', async () => {
    await attachFiles('chat', [file('a.png'), file('setup.exe'), file('b.png')]);
    expect(drafts.get('chat').attachments.map((a) => a.name)).toEqual(['a.png', 'b.png']);
    expect(attachProblems.get().chat).toEqual({ title: 'One of those files wasn’t attached.', details: [UNREADABLE] });
  });

  test('a file too large for main is refused here without being read or sent', async () => {
    await attachFiles('chat', [file('film.mov', MAX_FILE_BYTES * 2)]);
    expect(calls.filter((call) => call.channel === 'attachments:add')).toEqual([]);
    expect(attachProblems.get().chat?.details).toEqual(['“film.mov” is 64 MB; files can be at most 32 MB.']);
  });

  test('the largest file main accepts of any kind is sent, and one byte more is not', async () => {
    await attachFiles('chat', [file('scan.pdf', ATTACHMENT_LIMITS.pdfBytes)]);
    await attachFiles('chat', [file('bigger.pdf', ATTACHMENT_LIMITS.pdfBytes + 1)]);
    expect(calls.filter((call) => call.channel === 'attachments:add').map((call) => call.request)).toMatchObject([
      { name: 'scan.pdf' },
    ]);
  });

  test('more files than a message can carry are refused together', async () => {
    await attachFiles(
      'chat',
      Array.from({ length: ATTACHMENT_LIMITS.perMessage + 1 }, (_, i) => file(`${i}.png`)),
    );
    expect(calls).toEqual([]);
    expect(attachProblems.get().chat?.title).toBe('Nothing was attached.');
  });

  test('a new attempt clears the last problem', async () => {
    await attachFiles('chat', [file('setup.exe')]);
    await attachFiles('chat', [file('c.png')]);
    expect(attachProblems.get().chat).toBeUndefined();
  });
});

describe('attaching from the open panel', () => {
  test('main adds none of the chosen files when one is refused, and says which, as a sentence', async () => {
    await pickFiles('chat');
    expect(drafts.get('chat').attachments).toEqual([]);
    expect(attachProblems.get().chat).toEqual({
      title: 'Nothing was attached.',
      details: ['“Archive.zip” is not a file Locret can read.'],
    });
  });
});
