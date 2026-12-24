import type { PdfReply, PdfRequest } from './pdf';

// The far side of `PdfReader`: one PDF arrives, one reply leaves, and the process is killed. pdf.js never
// evaluates code from a PDF (it has no eval path since v6 and scripting lives in the viewer, which is not
// loaded), is given the bytes so it opens no URL, renders nothing, decodes no images, loads no WebAssembly,
// and has no API that writes files.
process.parentPort.once('message', ({ data }) => {
  extract(data as PdfRequest).then(
    (reply) => process.parentPort.postMessage(reply),
    () => process.exit(1),
  );
});

// pdf.js takes any Electron process that names its type, bar the main one, for a web page, and would then
// fetch its data files.
Reflect.deleteProperty(process, 'type');

async function extract({ bytes, pdfjsRoot, limits }: PdfRequest): Promise<PdfReply> {
  const { getDocument, PasswordException, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({
    data: bytes,
    cMapUrl: `${pdfjsRoot}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfjsRoot}/standard_fonts/`,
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
    const document = await task.promise;
    const pageCount = document.numPages;
    if (pageCount > limits.pages) return { ok: false, reason: 'pages', pageCount };
    const pages: string[] = [];
    let length = 0;
    for (let number = 1; number <= pageCount; number++) {
      const page = await document.getPage(number);
      let text = '';
      // Read as it is found: one page can draw the same text a billion times. The process is about to end,
      // so a page left part-way is not cancelled.
      const reader = page.streamTextContent().getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        for (const item of chunk.value.items) {
          if (!('str' in item)) continue;
          text += item.str;
          if (item.hasEOL) text += '\n';
        }
        if (length + text.length > limits.chars) return { ok: false, reason: 'chars' };
      }
      page.cleanup();
      text = text.replace(/[ \t]+\n/g, '\n').trim();
      pages.push(text);
      length += text.length;
    }
    return { ok: true, text: pages.filter(Boolean).join('\n\n'), pageCount };
  } catch (error) {
    return { ok: false, reason: error instanceof PasswordException ? 'password' : 'damaged' };
  }
}
