import { AppError } from '../errors';
import { extractPdfText } from './pdf';
import type { NewAttachment } from './store';

const MB = 1024 * 1024;

export const ATTACHMENT_LIMITS = {
  imageBytes: 20 * MB,
  textBytes: 2 * MB,
  pdfBytes: 32 * MB,
  pdfPages: 2000,
  /** About 250K tokens: more than any context Locret loads by default, so the cap only stops absurd files. */
  extractedChars: 1_000_000,
  /** Decoded size guards against small files that expand to gigabytes of pixels in the model server. */
  imageSide: 16_384,
  imagePixels: 100_000_000,
  perMessage: 10,
} as const;

const MAX_NAME = 200;

/**
 * Formats the bundled llama-server decodes and the renderer can show. Tested against b12909: it also
 * accepts TIFF, and HEIC/AVIF when small, but a full-size iPhone HEIC or AVIF (a tiled image) is dropped
 * without an error and the model answers as if no image was sent, so those are refused here.
 */
type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/bmp';

export type Sniffed =
  | { kind: 'image'; mimeType: ImageType; width: number; height: number }
  | { kind: 'damaged-image'; mimeType: ImageType }
  | { kind: 'pdf' }
  | { kind: 'text'; text: string }
  | { kind: 'unsupported'; format: string | null };

/** Decides what a file is from its bytes alone; the name and declared type are never trusted. */
export function sniff(bytes: Uint8Array): Sniffed {
  const image = imageType(bytes);
  if (image) {
    const size = imageSize(image, bytes);
    return size ? { kind: 'image', mimeType: image, ...size } : { kind: 'damaged-image', mimeType: image };
  }
  const header = latin1(bytes, 0, Math.min(bytes.length, 1024)).indexOf('%PDF-');
  if (header === 0) return { kind: 'pdf' };
  const known = knownUnsupported(bytes);
  if (known) return { kind: 'unsupported', format: known };
  const text = utf8Text(bytes);
  if (text !== null) return { kind: 'text', text };
  // Readers accept a PDF header anywhere in the first kilobyte; a text file that mentions one stays text.
  return header > 0 ? { kind: 'pdf' } : { kind: 'unsupported', format: null };
}

export async function prepareAttachment(
  rawName: string,
  declaredType: string,
  bytes: Uint8Array,
): Promise<NewAttachment> {
  const name = cleanName(rawName);
  const quoted = `“${name}”`;
  assertFileSize(name, bytes.byteLength);
  const sniffed = sniff(bytes);
  switch (sniffed.kind) {
    case 'image': {
      within(quoted, bytes.byteLength, ATTACHMENT_LIMITS.imageBytes, 'Images');
      const { width, height } = sniffed;
      if (
        width > ATTACHMENT_LIMITS.imageSide ||
        height > ATTACHMENT_LIMITS.imageSide ||
        width * height > ATTACHMENT_LIMITS.imagePixels
      ) {
        throw new AppError('invalid-request', `${quoted} is ${width} × ${height} pixels, too large to attach`);
      }
      return { kind: 'image', name, mimeType: sniffed.mimeType, text: null, pageCount: null, bytes };
    }
    case 'damaged-image':
      throw new AppError('invalid-request', `${quoted} looks like an image but could not be read; it may be damaged`);
    case 'pdf': {
      const { text, pageCount } = await extractPdfText(bytes, quoted, {
        pages: ATTACHMENT_LIMITS.pdfPages,
        chars: ATTACHMENT_LIMITS.extractedChars,
      });
      return { kind: 'pdf', name, mimeType: 'application/pdf', text, pageCount, bytes };
    }
    case 'text': {
      within(quoted, bytes.byteLength, ATTACHMENT_LIMITS.textBytes, 'Text files');
      if (sniffed.text.trim() === '') throw new AppError('invalid-request', `${quoted} has no text in it`);
      const mimeType = /^text\/[a-z0-9.+-]+$/i.test(declaredType) ? declaredType.toLowerCase() : 'text/plain';
      return { kind: 'text', name, mimeType, text: sniffed.text, pageCount: null, bytes };
    }
    case 'unsupported':
      throw new AppError(
        'invalid-request',
        sniffed.format
          ? `${quoted} is a ${sniffed.format} image, which Locret cannot read yet. Convert it to JPEG or PNG first ` +
              '(in Preview: File › Export).'
          : `${quoted} is not a file Locret can read. Attach images (PNG, JPEG, GIF, WebP), PDFs, or text files.`,
      );
  }
}

/** The largest any attachment may be, checked before a picked file is read. */
export function assertFileSize(name: string, size: number): void {
  if (size === 0) throw new AppError('invalid-request', `“${name}” is empty`);
  within(`“${name}”`, size, ATTACHMENT_LIMITS.pdfBytes, 'Files');
}

/** Only the last path component, without control characters, so a name can never be read as a path or markup. */
export function cleanName(raw: string): string {
  const base = (raw.split(/[/\\]/).at(-1) ?? '').replace(/\p{Cc}|\p{Cf}/gu, '').trim();
  return Array.from(base).slice(0, MAX_NAME).join('') || 'Attachment';
}

function within(quoted: string, size: number, limit: number, what: string): void {
  if (size > limit) {
    throw new AppError(
      'invalid-request',
      `${quoted} is ${megabytes(size)}; ${what.toLowerCase()} can be at most ${megabytes(limit)}`,
    );
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1', start, end);
}

function imageType(bytes: Uint8Array): ImageType | null {
  const head = latin1(bytes, 0, 16);
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  // "BM" alone also starts ordinary text; the DIB header size must be one of the defined ones.
  if (
    head.startsWith('BM') &&
    bytes.length >= 26 &&
    [12, 40, 52, 56, 108, 124].includes(view(bytes).getUint32(14, true))
  ) {
    return 'image/bmp';
  }
  return null;
}

function knownUnsupported(bytes: Uint8Array): string | null {
  const head = latin1(bytes, 0, 16);
  if (head.slice(4, 8) === 'ftyp') {
    const brand = head.slice(8, 12);
    if (['avif', 'avis'].includes(brand)) return 'AVIF';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'HEIC';
  }
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return 'TIFF';
  return null;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function imageSize(type: ImageType, bytes: Uint8Array): { width: number; height: number } | null {
  const data = view(bytes);
  const size = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  try {
    switch (type) {
      case 'image/png':
        return latin1(bytes, 12, 16) === 'IHDR' ? size(data.getUint32(16), data.getUint32(20)) : null;
      case 'image/gif':
        return size(data.getUint16(6, true), data.getUint16(8, true));
      case 'image/bmp':
        return data.getUint32(14, true) === 12
          ? size(data.getUint16(18, true), data.getUint16(20, true))
          : size(Math.abs(data.getInt32(18, true)), Math.abs(data.getInt32(22, true)));
      case 'image/webp':
        return webpSize(bytes, data, size);
      case 'image/jpeg':
        return jpegSize(bytes, data, size);
    }
  } catch {
    // A file cut short reads past its end.
    return null;
  }
}

function webpSize(
  bytes: Uint8Array,
  data: DataView,
  size: (width: number, height: number) => { width: number; height: number } | null,
) {
  const chunk = latin1(bytes, 12, 16);
  if (chunk === 'VP8 ') return size(data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff);
  if (chunk === 'VP8L') {
    const bits = data.getUint32(21, true);
    return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === 'VP8X') {
    const uint24 = (offset: number) => data.getUint16(offset, true) | (data.getUint8(offset + 2) << 16);
    return size(uint24(24) + 1, uint24(27) + 1);
  }
  return null;
}

function jpegSize(
  bytes: Uint8Array,
  data: DataView,
  size: (width: number, height: number) => { width: number; height: number } | null,
) {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = data.getUint16(offset + 2);
    // Start-of-frame markers, except the ones that share the range (DHT, JPG, DAC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return size(data.getUint16(offset + 7), data.getUint16(offset + 5));
    }
    if (marker === 0xda || length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

/** UTF-8 (with or without a byte-order mark) that reads as text: no NULs, hardly any control characters. */
function utf8Text(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  let control = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0) return null;
    if ((code < 0x20 && ![0x09, 0x0a, 0x0c, 0x0d, 0x1b].includes(code)) || code === 0x7f) control++;
  }
  return control > text.length / 100 ? null : text;
}
