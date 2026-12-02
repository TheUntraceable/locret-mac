import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { AppError } from '../errors';

// Read-only data shipped with pdf.js (CJK character maps, standard font metrics), read from disk by path;
// nothing is fetched.
const PDFJS_ROOT = dirname(createRequire(__filename).resolve('pdfjs-dist/package.json'));

/**
 * Text only, in the main process. pdf.js never evaluates code from a PDF (it has no eval path since v6 and
 * scripting lives in the viewer, which is not loaded), is given the bytes so it opens no URL, renders
 * nothing, decodes no images, loads no WebAssembly, and has no API that writes files.
 */
export async function extractPdfText(
  bytes: Uint8Array,
  quoted: string,
  limits: { pages: number; chars: number },
): Promise<{ text: string; pageCount: number }> {
  const { getDocument, PasswordException, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    // pdf.js takes ownership of the buffer it is given.
    data: bytes.slice(),
    cMapUrl: `${join(PDFJS_ROOT, 'cmaps')}/`,
    cMapPacked: true,
    standardFontDataUrl: `${join(PDFJS_ROOT, 'standard_fonts')}/`,
    useWasm: false,
    useSystemFonts: false,
    disableFontFace: true,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    let document: Awaited<typeof task.promise>;
    try {
      document = await task.promise;
    } catch (error) {
      if (error instanceof PasswordException) {
        throw new AppError(
          'invalid-request',
          `${quoted} is password-protected; remove the password and attach it again`,
        );
      }
      throw new AppError('invalid-request', `${quoted} could not be read as a PDF; it may be damaged`);
    }
    const pageCount = document.numPages;
    if (pageCount > limits.pages) {
      throw new AppError('invalid-request', `${quoted} has ${pageCount} pages; PDFs can have at most ${limits.pages}`);
    }
    const pages: string[] = [];
    let length = 0;
    for (let number = 1; number <= pageCount; number++) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      page.cleanup();
      let text = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        text += item.str;
        if (item.hasEOL) text += '\n';
      }
      text = text.replace(/[ \t]+\n/g, '\n').trim();
      pages.push(text);
      length += text.length;
      if (length > limits.chars) {
        throw new AppError(
          'invalid-request',
          `${quoted} has more text than Locret can attach (over ${limits.chars.toLocaleString('en-US')} characters)`,
        );
      }
    }
    const text = pages.filter(Boolean).join('\n\n');
    if (!text.trim()) {
      throw new AppError(
        'invalid-request',
        `${quoted} has no readable text. It may be a scan; Locret reads the text in a PDF, not pictures of pages.`,
      );
    }
    return { text, pageCount };
  } finally {
    await task.destroy();
  }
}
