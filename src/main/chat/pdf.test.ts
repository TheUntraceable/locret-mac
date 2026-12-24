import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { chatHarness } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { launchTestPdfProcess } from '../test/pdf-process';
import { type PdfProcess, PdfReader } from './pdf';

const tempDir = tempDirs();
const LIMITS = { pages: 2000, chars: 1_000_000 };

function pdfOf(objects: Buffer[]): Uint8Array {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = 9;
  const push = (part: Buffer) => {
    parts.push(part);
    length += part.length;
  };
  objects.forEach((object, index) => {
    offsets.push(length);
    push(Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]));
  });
  const table = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  const size = objects.length + 1;
  const trailer = `trailer<</Size ${size}/Root 1 0 R>>\nstartxref\n${length}\n%%EOF`;
  push(Buffer.from(`xref\n0 ${size}\n0000000000 65535 f \n${table}${trailer}`));
  return new Uint8Array(Buffer.concat(parts));
}

const object = (text: string) => Buffer.from(text);
const stream = (dictionary: string, data: Buffer) =>
  Buffer.concat([object(`<<${dictionary}/Length ${data.length}>>\nstream\n`), data, object('\nendstream')]);

const page = (resources: string) => [
  object('<</Type/Catalog/Pages 2 0 R>>'),
  object('<</Type/Pages/Kids[3 0 R]/Count 1>>'),
  object(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 99]/Contents 5 0 R/Resources<<${resources}>>>>`),
  object('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'),
];

/** One page that draws the letter "a" ten to the power of `depth` times: each form draws the next ten times. */
function nestedForms(depth: number): Uint8Array {
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 9 9]';
  const levels = Array.from({ length: depth }, (_, level) =>
    stream(`${form}/Resources<</XObject<</X ${7 + level} 0 R>>>>`, object('/X Do '.repeat(10))),
  );
  return pdfOf([
    ...page('/XObject<</X 6 0 R>>'),
    stream('', object('/X Do')),
    ...levels,
    stream(`${form}/Resources<</Font<</F 4 0 R>>>>`, object('BT /F 9 Tf (a) Tj ET')),
  ]);
}

/** One page whose half a megabyte of content inflates to 512 MB of spaces. */
function inflating(): Uint8Array {
  const content = deflateSync(Buffer.alloc(512 * 1024 * 1024, ' '));
  return pdfOf([...page('/Font<</F 4 0 R>>'), stream('/Filter/FlateDecode', content)]);
}

/** A reader, and the processes it started. */
function reader(caps?: { timeoutMs: number; memoryBytes: number }) {
  const started: (PdfProcess & { pid: number | undefined })[] = [];
  const pdf = new PdfReader(() => {
    const process = launchTestPdfProcess();
    started.push(process);
    return process;
  }, caps);
  return { pdf, started };
}

async function gone(pid: number | undefined): Promise<void> {
  await expect.poll(() => running(pid), { timeout: 2000 }).toBe(false);
}

function running(pid: number | undefined): boolean {
  try {
    process.kill(pid ?? 0, 0);
    return true;
  } catch {
    return false;
  }
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: Error) => error,
  );

describe('reading PDFs', () => {
  it('stops a PDF that would take minutes, with this process free all along', async () => {
    const { pdf, started } = reader({ timeoutMs: 1500, memoryBytes: 1024 ** 3 });
    let longest = 0;
    let last = Date.now();
    const ticks = setInterval(() => {
      longest = Math.max(longest, Date.now() - last);
      last = Date.now();
    }, 10);
    const error = await failure(pdf.read(nestedForms(9), '“n.pdf”', LIMITS));
    clearInterval(ticks);
    expect(error).toMatchObject({
      code: 'invalid-request',
      message: '“n.pdf” took too long to read; it may be damaged',
    });
    expect(longest).toBeLessThan(500);
    await gone(started[0]?.pid);
  });

  it('stops a PDF that needs too much memory, buffers outside the JavaScript heap included', async () => {
    const { pdf, started } = reader({ timeoutMs: 20_000, memoryBytes: 300 * 1024 * 1024 });
    expect(await failure(pdf.read(inflating(), '“b.pdf”', LIMITS))).toMatchObject({
      code: 'invalid-request',
      message: '“b.pdf” needs too much memory to read; it may be damaged',
    });
    await gone(started[0]?.pid);
  });

  it('stops at the character limit inside a page', async () => {
    const { pdf } = reader();
    // The whole page is a billion characters.
    expect(await failure(pdf.read(nestedForms(9), '“n.pdf”', { pages: 1, chars: 5000 }))).toMatchObject({
      message: '“n.pdf” has more text than Locret can attach (over 5,000 characters)',
    });
    expect((await pdf.read(nestedForms(3), '“n.pdf”', LIMITS)).text).toHaveLength(1000);
  }, 15_000);

  it('says so when the process ends by itself', async () => {
    const pdf = new PdfReader(() => {
      const child = launchTestPdfProcess();
      return { ...child, send: () => child.kill() };
    });
    expect(await failure(pdf.read(nestedForms(1), '“n.pdf”', LIMITS))).toMatchObject({
      message: '“n.pdf” could not be read; it may be damaged or need too much memory',
    });
  });

  it('ends with the process when reset, and so does what was waiting', async () => {
    const { pdf, started } = reader();
    const first = failure(pdf.read(nestedForms(9), '“1.pdf”', LIMITS));
    const second = failure(pdf.read(nestedForms(1), '“2.pdf”', LIMITS));
    await expect.poll(() => running(started[0]?.pid)).toBe(true);
    pdf.reset();
    expect(await first).toMatchObject({ code: 'locked' });
    expect(await second).toMatchObject({ code: 'locked' });
    await gone(started[0]?.pid);
    expect(started).toHaveLength(1);
    expect((await pdf.read(nestedForms(1), '“3.pdf”', LIMITS)).text).toHaveLength(10);
  });

  it('is stopped by a lock, which attaches nothing', async () => {
    const h = await chatHarness(tempDir());
    const chat = await h.call('chats:create', { settings: { modelId: 'seer' } });
    const adding = failure(
      h.call('attachments:add', { chatId: chat.id, name: 'n.pdf', mimeType: '', bytes: nestedForms(9) }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const locked = Date.now();
    h.vault.lock();
    expect(await adding).toMatchObject({ code: 'locked' });
    expect(Date.now() - locked).toBeLessThan(500);
  });
});
