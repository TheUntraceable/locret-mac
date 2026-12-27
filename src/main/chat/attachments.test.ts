import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_LIMITS } from '../../shared/types';
import { chatHarness, HELPERS, IMAGE_HELPER } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { colourAt, EXIF_MARKERS, makePhotos } from '../test/photos';
import { cleanName, prepareAttachment, sniff } from './attachments';
import { convertImage } from './image-helper';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const tempDir = tempDirs();
const prepare = (name: string, declaredType: string, data: Uint8Array) =>
  prepareAttachment(name, declaredType, data, HELPERS);
const PDF_MARKER = 'LOCRETPDFMARKER9e2b';

function bytes(...parts: (string | number[])[]): Uint8Array {
  return new Uint8Array(
    Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part)))),
  );
}

const le16 = (value: number) => [value & 0xff, value >> 8];
const le32 = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
const be32 = (value: number) => [(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];

const png = (width: number, height: number) =>
  bytes('\x89PNG\r\n\x1a\n', [0, 0, 0, 13], 'IHDR', be32(width), be32(height), [8, 2, 0, 0, 0, 0, 0, 0, 0]);
const gif = (width: number, height: number) => bytes('GIF89a', le16(width), le16(height), [0, 0, 0, 0, 0, 0]);
const jpeg = (width: number, height: number) =>
  bytes(
    [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10],
    'JFIF\0',
    [1, 1, 0, 0, 1, 0, 1, 0, 0],
    [0xff, 0xc4, 0x00, 0x04, 0x00, 0x00],
    [0xff, 0xc2, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3],
  );
const webp = (width: number, height: number) =>
  bytes(
    'RIFF',
    le32(30),
    'WEBPVP8X',
    le32(10),
    [0, 0, 0, 0],
    le32(width - 1).slice(0, 3),
    le32(height - 1).slice(0, 3),
  );
const bmp = (width: number, height: number) =>
  bytes('BM', le32(70), [0, 0, 0, 0], le32(54), le32(40), le32(width), le32(-height), [1, 0, 24, 0], le32(0));
const text = (value: string) => new TextEncoder().encode(value);

/** A real PDF, built by hand: one page per entry, each with that text, or a drawn line when empty. */
function pdf(pages: string[]): Uint8Array {
  const pageObjects: string[] = [];
  const kids: string[] = [];
  pages.forEach((pageText, index) => {
    const pageId = 4 + index * 2;
    const stream = pageText ? `BT /F1 18 Tf 72 720 Td (${pageText}) Tj ET` : '72 72 m 300 300 l S';
    kids.push(`${pageId} 0 R`);
    pageObjects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>\nendobj\n`,
      `${pageId + 1} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
    );
  });
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ...pageObjects,
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((object) => {
    const offset = out.length;
    out += object;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return text(out);
}

describe('sniffing', () => {
  it('reads the kind and image size from the bytes', () => {
    expect(sniff(png(1170, 2532))).toEqual({ kind: 'image', mimeType: 'image/png', width: 1170, height: 2532 });
    expect(sniff(jpeg(4032, 3024))).toEqual({ kind: 'image', mimeType: 'image/jpeg', width: 4032, height: 3024 });
    expect(sniff(gif(320, 200))).toEqual({ kind: 'image', mimeType: 'image/gif', width: 320, height: 200 });
    expect(sniff(webp(2048, 1536))).toEqual({ kind: 'image', mimeType: 'image/webp', width: 2048, height: 1536 });
    expect(sniff(bmp(640, 480))).toEqual({ kind: 'image', mimeType: 'image/bmp', width: 640, height: 480 });
    expect(sniff(pdf(['x']))).toEqual({ kind: 'pdf' });
    expect(sniff(text('# Notes\n\nfn main() {}\n'))).toEqual({ kind: 'text', text: '# Notes\n\nfn main() {}\n' });
    expect(sniff(bytes([0xef, 0xbb, 0xbf], 'with BOM'))).toEqual({ kind: 'text', text: 'with BOM' });
    expect(sniff(text('BMW and BMX are not bitmaps'))).toMatchObject({ kind: 'text' });
    expect(sniff(text('A note that mentions %PDF-1.7 is still text'))).toMatchObject({ kind: 'text' });
  });

  it('recognises photos to convert and rejects binary', () => {
    expect(sniff(bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic'))).toEqual({
      kind: 'photo',
      format: 'HEIC',
    });
    expect(sniff(bytes([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0]))).toEqual({ kind: 'photo', format: 'AVIF' });
    expect(sniff(bytes('II*\0', [8, 0, 0, 0]))).toEqual({ kind: 'photo', format: 'TIFF' });
    expect(sniff(bytes('MZ', [0x90, 0, 3, 0, 0, 0]))).toEqual({ kind: 'unsupported' });
    expect(sniff(bytes([0xc3, 0x28, 0x41]))).toEqual({ kind: 'unsupported' });
    expect(sniff(bytes('text with a NUL', [0], 'inside'))).toEqual({ kind: 'unsupported' });
    expect(sniff(bytes('\x89PNG\r\n\x1a\n', [0, 0]))).toEqual({ kind: 'damaged-image', mimeType: 'image/png' });
  });

  it('keeps only a plain file name', () => {
    expect(cleanName('/Users/me/Desktop/report.pdf')).toBe('report.pdf');
    expect(cleanName('..\\..\\evil‮txt.exe')).toBe('eviltxt.exe');
    expect(cleanName('line\nbreak.txt')).toBe('linebreak.txt');
    expect(cleanName('')).toBe('Attachment');
  });
});

describe('preparing attachments', () => {
  it('trusts the bytes over the name and declared type', async () => {
    expect(await prepare('photo.txt', 'text/plain', png(10, 10))).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      name: 'photo.txt',
    });
    expect(await prepare('notes.png', 'image/png', text('just text'))).toMatchObject({
      kind: 'text',
      mimeType: 'text/plain',
      text: 'just text',
    });
    expect(await prepare('a.md', 'text/markdown', text('# A'))).toMatchObject({ mimeType: 'text/markdown' });
  });

  it('refuses what it cannot use, saying why', async () => {
    const refusal = (name: string, data: Uint8Array) => prepare(name, '', data).catch((error: Error) => error);
    expect(await refusal('app.exe', bytes('MZ', [0x90, 0, 3, 0, 0, 0]))).toMatchObject({
      code: 'invalid-request',
      message:
        '“app.exe” is not a file Locret can read. Attach images (JPEG, PNG, HEIC, GIF, WebP and the like), ' +
        'audio (M4A, MP3, WAV and the like), PDFs, or text files.',
    });
    expect(await refusal('empty.txt', new Uint8Array())).toMatchObject({ message: '“empty.txt” is empty' });
    expect(await refusal('blank.txt', text('  \n\t '))).toMatchObject({ message: '“blank.txt” has no text in it' });
    expect(await refusal('bomb.png', png(100_000, 100_000))).toMatchObject({
      message: '“bomb.png” is 100000 × 100000 pixels, too large to attach',
    });
    expect(await refusal('tall.gif', gif(100, 20_000))).toMatchObject({ message: expect.stringMatching(/too large/) });

    const bigImage = new Uint8Array(ATTACHMENT_LIMITS.imageBytes + 1);
    bigImage.set(png(100, 100));
    expect(await refusal('big.png', bigImage)).toMatchObject({
      message: '“big.png” is 20 MB; images can be at most 20 MB',
    });
    expect(await refusal('big.txt', text('a'.repeat(ATTACHMENT_LIMITS.textBytes + 1)))).toMatchObject({
      message: '“big.txt” is 2.0 MB; text files can be at most 2.0 MB',
    });
    expect(await refusal('huge.bin', new Uint8Array(ATTACHMENT_LIMITS.pdfBytes + 1))).toMatchObject({
      message: '“huge.bin” is 32 MB; files can be at most 32 MB',
    });
  });

  it('extracts the text of a PDF, page by page', async () => {
    const prepared = await prepare('Report.pdf', 'application/pdf', pdf([`Hello ${PDF_MARKER}`, '', 'Page three']));
    expect(prepared).toMatchObject({ kind: 'pdf', mimeType: 'application/pdf', pageCount: 3 });
    expect(prepared.text).toBe(`Hello ${PDF_MARKER}\n\nPage three`);
  });

  it('says when a PDF has no text, is damaged, or is not a PDF at all', async () => {
    const refusal = (data: Uint8Array) => prepare('scan.pdf', '', data).catch((error: Error) => error);
    expect(await refusal(pdf(['', '']))).toMatchObject({
      code: 'invalid-request',
      message:
        '“scan.pdf” has no readable text. It may be a scan; Locret reads the text in a PDF, not pictures of pages.',
    });
    expect(await refusal(text('%PDF-1.7\n garbage that is not a PDF'))).toMatchObject({
      message: '“scan.pdf” could not be read as a PDF; it may be damaged',
    });
  });
});

describe('photos', () => {
  const spawned = vi.mocked(spawn);
  let dir = '';
  let photos: ReturnType<typeof makePhotos>;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'locret-photos-'));
    photos = makePhotos(dir);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    spawned.mockClear();
  });

  const read = (path: string) => new Uint8Array(readFileSync(path));
  const expectColour = (actual: number[], expected: number[]) =>
    actual.forEach((value, index) => {
      expect(Math.abs(value - (expected[index] ?? 0))).toBeLessThan(16);
    });
  const RED = [220, 20, 20];
  const BLUE = [20, 20, 220];
  const contains = (data: Uint8Array, marker: string) => Buffer.from(data).includes(marker);

  it('converts HEIC, AVIF and TIFF through the handlers into JPEGs the model is sent', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const added = [];
    for (const [name, path] of [
      ['IMG_0001.HEIC', photos.heic],
      ['photo.avif', photos.avif],
      ['scan.tiff', photos.tiff],
    ] as const) {
      const meta = await h.call('attachments:add', { chatId: chat.id, name, mimeType: '', bytes: read(path) });
      expect(meta).toMatchObject({ kind: 'image', name, mimeType: 'image/jpeg' });
      const { bytes } = await h.call('attachments:get', { attachmentId: meta.id });
      expect(meta.sizeBytes).toBe(bytes.byteLength);
      // 4032 × 3024, as a 12-megapixel phone photo, down to 2048 on the long edge.
      expect(sniff(bytes)).toEqual({ kind: 'image', mimeType: 'image/jpeg', width: 2048, height: 1536 });
      expectColour(colourAt(dir, bytes, 1024, 768), RED);
      added.push(meta);
    }

    h.picked.push(photos.largeHeic);
    const [picked] = await h.call('attachments:pick', { chatId: chat.id });
    if (!picked) throw new Error('nothing picked');
    expect(picked).toMatchObject({ kind: 'image', name: 'large.heic', mimeType: 'image/jpeg' });
    const large = (await h.call('attachments:get', { attachmentId: picked.id })).bytes;
    expect(sniff(large)).toMatchObject({ width: 2048, height: 1536 });
    expectColour(colourAt(dir, large, 1024, 8), RED);
    expectColour(colourAt(dir, large, 1024, 1527), BLUE);

    const first = added[0];
    if (!first) throw new Error('nothing added');
    const started = await h.call('messages:send', {
      chatId: chat.id,
      content: 'What is it?',
      attachmentIds: [first.id],
    });
    await h.finished(started.generationId);
    const stored = (await h.call('attachments:get', { attachmentId: first.id })).bytes;
    expect(h.runtime.requests[0]?.messages.at(-1)?.content).toEqual([
      { type: 'image', mimeType: 'image/jpeg', bytes: stored },
      { type: 'text', text: 'What is it?' },
    ]);
  });

  it('converts a photo for an incognito chat too, keeping it out of the vault', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' }, incognito: true });
    const meta = await h.call('attachments:add', {
      chatId: chat.id,
      name: 'located.heic',
      mimeType: '',
      bytes: read(photos.locatedHeic),
    });
    expect(meta).toMatchObject({ kind: 'image', mimeType: 'image/jpeg' });
    const { bytes } = await h.call('attachments:get', { attachmentId: meta.id });
    expect(sniff(bytes)).toMatchObject({ width: 400, height: 600 });
    for (const marker of EXIF_MARKERS) expect(contains(bytes, marker)).toBe(false);
    expect(h.rawBytes().includes(Buffer.from(bytes.subarray(200, 264)))).toBe(false);
  });

  it('turns photos upright and leaves their EXIF and GPS position behind', async () => {
    for (const path of [photos.locatedHeic, photos.locatedJpeg]) {
      const source = read(path);
      for (const marker of EXIF_MARKERS) expect(contains(source, marker)).toBe(true);
      const prepared = await prepare('located', '', source);
      expect(prepared.mimeType).toBe('image/jpeg');
      // 600 × 400 with orientation 6: red on top as stored, on the right once turned.
      expect(sniff(prepared.bytes)).toMatchObject({ width: 400, height: 600 });
      expectColour(colourAt(dir, prepared.bytes, 8, 300), BLUE);
      expectColour(colourAt(dir, prepared.bytes, 391, 300), RED);
      for (const marker of [...EXIF_MARKERS, 'GPS']) expect(contains(prepared.bytes, marker)).toBe(false);
      // The only EXIF ImageIO writes itself: colour space and pixel size, no GPS pointer (tag 0x8825).
      expect(Buffer.from(prepared.bytes).includes(Buffer.from([0x88, 0x25]))).toBe(false);
    }
    expect(spawned).toHaveBeenCalledTimes(2);

    // A JPEG with no metadata is stored as sent, without the helper.
    const plain = jpeg(640, 480);
    expect((await prepare('plain.jpg', '', plain)).bytes).toBe(plain);
    expect(spawned).toHaveBeenCalledTimes(2);
  });

  it('keeps transparency as PNG and never enlarges', async () => {
    const prepared = await prepare('cutout.heic', '', read(photos.cutoutHeic));
    expect(sniff(prepared.bytes)).toEqual({ kind: 'image', mimeType: 'image/png', width: 400, height: 300 });
  });

  it('never develops a camera RAW file, only reads the TIFF preview in it', async () => {
    const prepared = await prepare('IMG.DNG', '', read(photos.raw));
    expect(sniff(prepared.bytes)).toMatchObject({ width: 160, height: 120 });
  });

  it('refuses damaged photos, saying so', async () => {
    const damaged = {
      code: 'invalid-request',
      message: '“IMG.HEIC” looks like an image but could not be read; it may be damaged',
    };
    expect(await prepare('IMG.HEIC', '', read(photos.cutShort)).catch((error) => error)).toMatchObject(damaged);
    const garbage = bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic', 'x'.repeat(5000));
    expect(await prepare('IMG.HEIC', '', garbage).catch((error) => error)).toMatchObject(damaged);
  });

  it('enforces the limits before the helper and inside it', async () => {
    const huge = new Uint8Array(ATTACHMENT_LIMITS.imageBytes + 1);
    huge.set(read(photos.heic));
    expect(await prepare('huge.heic', '', huge).catch((error) => error)).toMatchObject({
      message: '“huge.heic” is 20 MB; images can be at most 20 MB',
    });
    expect(spawned).not.toHaveBeenCalled();

    // Neither size is known to main: the helper reads it from the header and stops before decoding. The
    // same TIFF made smaller converts, so it is the size that is refused.
    expect(sniff((await prepare('small.tiff', '', read(photos.smallTiff))).bytes)).toMatchObject({ width: 300 });
    expect(await prepare('wide.tiff', '', read(photos.wideTiff)).catch((error) => error)).toMatchObject({
      message: '“wide.tiff” is 16385 × 4 pixels, too large to attach',
    });
    expect(await prepare('many.tiff', '', read(photos.manyPixelsTiff)).catch((error) => error)).toMatchObject({
      message: '“many.tiff” is 10001 × 10001 pixels, too large to attach',
    });
    expect(await convertImage(IMAGE_HELPER, huge)).toEqual({ ok: false, error: 'too-large' });
  });

  it('gives the helper nothing but stdin, and nothing is written while it works', { timeout: 120_000 }, async () => {
    const cache = execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim();
    const watchedConversion = async () => {
      const events: string[] = [];
      const watchers = [tmpdir(), cache].map((path) =>
        watch(path, { recursive: true }, (_event, name) => {
          // Other test files make their vaults here at the same time.
          if (name && !String(name).startsWith('locret-test-')) events.push(`${path}: ${name}`);
        }),
      );
      try {
        await prepare('IMG_0001.HEIC', '', read(photos.heic));
        await prepare('located.heic', '', read(photos.locatedHeic));
        await new Promise((resolve) => setTimeout(resolve, 300));
      } finally {
        for (const watcher of watchers) watcher.close();
      }
      return events;
    };
    // Every app on the Mac shares these folders. What the helper wrote would show each time, so one quiet
    // window is proof enough, and what another app writes in the others is not.
    let events = await watchedConversion();
    for (let tries = 1; events.length > 0 && tries < 20; tries++) events = await watchedConversion();
    expect(events).toEqual([]);
    expect(spawned.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of spawned.mock.calls) {
      expect(call).toEqual([IMAGE_HELPER, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] }]);
    }
  });

  it('kills a helper that hangs, and says when the helper fails', async () => {
    const hang = join(dir, 'hang.sh');
    writeFileSync(hang, '#!/bin/sh\nexec /bin/sleep 30\n');
    chmodSync(hang, 0o700);
    const started = Date.now();
    expect(await convertImage(hang, read(photos.heic), 300)).toEqual({ ok: false, error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = spawned.mock.results[0]?.value.pid;
    expect(() => process.kill(pid, 0)).toThrow();

    expect(
      await prepareAttachment('IMG.HEIC', '', read(photos.heic), { ...HELPERS, image: join(dir, 'missing') }).catch(
        (error) => error,
      ),
    ).toMatchObject({
      code: 'internal',
      message: expect.stringMatching(/^“IMG.HEIC” could not be converted: the converter could not start/),
    });
  });
});

describe('attachment storage', () => {
  it('stores in the vault, reads back, and removes only what was never sent', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const file = pdf([`Quarterly ${PDF_MARKER}`]);
    const meta = await h.call('attachments:add', { chatId: chat.id, name: 'q.pdf', mimeType: 'whatever', bytes: file });
    expect(meta).toMatchObject({
      kind: 'pdf',
      name: 'q.pdf',
      mimeType: 'application/pdf',
      sizeBytes: file.byteLength,
      extractedChars: `Quarterly ${PDF_MARKER}`.length,
      pageCount: 1,
    });
    expect(await h.call('attachments:get', { attachmentId: meta.id })).toEqual({ meta, bytes: file });

    const draft = await h.call('attachments:add', { chatId: chat.id, name: 'd.txt', mimeType: '', bytes: text('d') });
    await h.call('attachments:remove', { attachmentId: draft.id });
    expect((await h.refused('attachments:get', { attachmentId: draft.id })).code).toBe('not-found');

    const started = await h.call('messages:send', { chatId: chat.id, content: 'Read this', attachmentIds: [meta.id] });
    expect(started.userMessage?.attachments).toEqual([meta]);
    await h.finished(started.generationId);
    expect((await h.refused('attachments:remove', { attachmentId: meta.id })).code).toBe('invalid-request');
    expect(h.runtime.requests[0]?.messages.at(-1)).toEqual({
      role: 'user',
      content: `Attached PDF "q.pdf", 1 page:\n\`\`\`\nQuarterly ${PDF_MARKER}\n\`\`\`\n\nRead this`,
    });
    // A file already sent cannot be sent again with another message.
    expect(
      (await h.refused('messages:send', { chatId: chat.id, content: 'again', attachmentIds: [meta.id] })).code,
    ).toBe('invalid-request');
    expect(h.rawBytes().includes(PDF_MARKER)).toBe(false);
  });

  it('gives an edited message its own copy of the files it keeps', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const file = await h.call('attachments:add', { chatId: chat.id, name: 'a.txt', mimeType: '', bytes: text('A') });
    const added = await h.call('attachments:add', { chatId: chat.id, name: 'b.txt', mimeType: '', bytes: text('B') });
    const first = await h.call('messages:send', { chatId: chat.id, content: 'one', attachmentIds: [file.id] });
    await h.finished(first.generationId);
    const user = first.userMessage;
    if (!user) throw new Error('missing');

    const edit = await h.call('messages:edit', {
      messageId: user.id,
      content: 'two',
      attachmentIds: [file.id, added.id],
    });
    await h.finished(edit.generationId);
    const copies = edit.userMessage?.attachments ?? [];
    expect(copies.map((attachment) => attachment.name)).toEqual(['a.txt', 'b.txt']);
    expect(copies[0]?.id).not.toBe(file.id);
    expect(copies[1]?.id).toBe(added.id);

    h.vault.database.prepare('DELETE FROM messages WHERE id = ?').run(user.id);
    expect((await h.refused('attachments:get', { attachmentId: file.id })).code).toBe('not-found');
    expect(
      new TextDecoder().decode((await h.call('attachments:get', { attachmentId: copies[0]?.id ?? '' })).bytes),
    ).toBe('A');

    const other = await h.chatWith(['elsewhere']);
    expect(
      (await h.refused('messages:send', { chatId: other.id, content: 'x', attachmentIds: [copies[0]?.id ?? ''] })).code,
    ).toBe('invalid-request');
  });

  it('validates requests before touching anything', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', {});
    expect(
      (await h.refused('attachments:add', { chatId: chat.id, name: 'x', mimeType: '', bytes: 'no' as never })).code,
    ).toBe('invalid-request');
    expect((await h.refused('messages:send', { chatId: chat.id, content: '  ', attachmentIds: [] })).code).toBe(
      'invalid-request',
    );
    expect((await h.refused('chats:update', { chatId: chat.id, patch: { settings: { temperature: 9 } } })).code).toBe(
      'invalid-request',
    );
    expect((await h.refused('chats:update', { chatId: chat.id, patch: { settings: { modelId: 'nope' } } })).code).toBe(
      'not-found',
    );
    expect((await h.refused('instructions:set', { text: 'x'.repeat(8001) })).code).toBe('invalid-request');
    expect((await h.refused('chats:list', { filter: 'all' as never })).code).toBe('invalid-request');
  });
});
