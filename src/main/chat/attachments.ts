import { ATTACHMENT_LIMITS, AUDIO_BYTES_PER_SECOND, AUDIO_FORMAT, type VOICE_FORMAT } from '../../shared/types';
import { AppError } from '../errors';
import { convertAudio } from './audio-helper';
import { convertImage } from './image-helper';
import type { PdfReader } from './pdf';
import type { NewAttachment } from './store';

const MB = 1024 * 1024;
const MAX_NAME = 200;
const MAX_FILE_BYTES = Math.max(
  ATTACHMENT_LIMITS.imageBytes,
  ATTACHMENT_LIMITS.textBytes,
  ATTACHMENT_LIMITS.pdfBytes,
  ATTACHMENT_LIMITS.audioBytes,
);

/**
 * Formats the bundled llama-server decodes and the renderer can show. Tested against b12909: it also
 * accepts TIFF, and HEIC/AVIF when small, but a full-size iPhone HEIC or AVIF (a tiled image) is dropped
 * without an error and the model answers as if no image was sent.
 */
type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/bmp';

/** Formats Chromium cannot show or llama-server cannot be trusted with; stored as what the image helper makes of them. */
type PhotoFormat = 'HEIC' | 'AVIF' | 'TIFF';

export type Sniffed =
  | { kind: 'image'; mimeType: ImageType; width: number; height: number }
  | { kind: 'photo'; format: PhotoFormat }
  | { kind: 'damaged-image'; mimeType: ImageType }
  /** Something the audio helper should try; `stored` when it is already exactly what Locret keeps. */
  | { kind: 'audio'; stored: boolean }
  | { kind: 'pdf' }
  | { kind: 'text'; text: string }
  | { kind: 'unsupported' };

/** Decides what a file is from its bytes alone; the name and declared type are never trusted. */
export function sniff(bytes: Uint8Array): Sniffed {
  const image = imageType(bytes);
  if (image) {
    const size = imageSize(image, bytes);
    return size ? { kind: 'image', mimeType: image, ...size } : { kind: 'damaged-image', mimeType: image };
  }
  const header = latin1(bytes, 0, Math.min(bytes.length, 1024)).indexOf('%PDF-');
  if (header === 0) return { kind: 'pdf' };
  const photo = photoFormat(bytes);
  if (photo) return { kind: 'photo', format: photo };
  if (looksLikeAudio(bytes)) return { kind: 'audio', stored: storedAudioSeconds(bytes) !== null };
  const text = utf8Text(bytes);
  if (text !== null) return { kind: 'text', text };
  // Readers accept a PDF header anywhere in the first kilobyte; a text file that mentions one stays text.
  return header > 0 ? { kind: 'pdf' } : { kind: 'unsupported' };
}

/** What reads the formats this process does not decode itself, all in memory. */
export interface AttachmentHelpers {
  /** Paths to native/locret-image and native/locret-audio. */
  image: string;
  audio: string;
  pdf: PdfReader;
}

export async function prepareAttachment(
  rawName: string,
  declaredType: string,
  bytes: Uint8Array,
  helpers: AttachmentHelpers,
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
        throw tooManyPixels(quoted, width, height);
      }
      // A camera's JPEG carries its EXIF: often the GPS position, and an orientation llama-server ignores.
      if (sniffed.mimeType === 'image/jpeg' && jpegHasMetadata(bytes)) {
        return convertPhoto(name, quoted, bytes, helpers.image);
      }
      return { kind: 'image', name, mimeType: sniffed.mimeType, text: null, pageCount: null, bytes };
    }
    case 'photo':
      within(quoted, bytes.byteLength, ATTACHMENT_LIMITS.imageBytes, 'Images');
      return convertPhoto(name, quoted, bytes, helpers.image);
    case 'damaged-image':
      throw damaged(quoted);
    case 'audio':
      within(quoted, bytes.byteLength, ATTACHMENT_LIMITS.audioBytes, 'Audio files');
      // A recording made in Locret arrives as it is stored; anything else is decoded by the helper.
      return storeAudio(name, quoted, sniffed.stored ? bytes : await decodeAudio(quoted, bytes, helpers.audio));
    case 'pdf': {
      const { text, pageCount } = await helpers.pdf.read(bytes, quoted, {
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
        `${quoted} is not a file Locret can read. Attach images (JPEG, PNG, HEIC, GIF, WebP and the like), ` +
          'audio (M4A, MP3, WAV and the like), PDFs, or text files.',
      );
  }
}

/** Upright, metadata-free and no larger than the model can use; see native/locret-image for the details. */
async function convertPhoto(name: string, quoted: string, bytes: Uint8Array, helper: string): Promise<NewAttachment> {
  const result = await convertImage(helper, bytes);
  if (!result.ok) {
    switch (result.error) {
      case 'unreadable':
        throw damaged(quoted);
      case 'too-large':
        throw result.width && result.height
          ? tooManyPixels(quoted, result.width, result.height)
          : new AppError('invalid-request', `${quoted} is too large to attach`);
      case 'timeout':
        throw new AppError('invalid-request', `${quoted} took too long to convert; it may be damaged`);
      case 'failed':
        throw new AppError('internal', `${quoted} could not be converted: ${result.detail}`);
    }
  }
  // Whatever the helper says, only an image this module itself recognises is stored.
  const check = sniff(result.bytes);
  if (
    check.kind !== 'image' ||
    check.mimeType !== result.mimeType ||
    check.width !== result.width ||
    check.height !== result.height
  ) {
    throw new AppError('internal', `${quoted} could not be converted: the converter’s output did not check out`);
  }
  return { kind: 'image', name, mimeType: result.mimeType, text: null, pageCount: null, bytes: result.bytes };
}

async function decodeAudio(quoted: string, bytes: Uint8Array, helper: string): Promise<Uint8Array> {
  const result = await convertAudio(helper, bytes);
  if (result.ok) return result.bytes;
  switch (result.error) {
    case 'unreadable':
      throw new AppError(
        'invalid-request',
        `${quoted} looks like audio but could not be read; it may be damaged, or in a format this Mac cannot decode`,
      );
    case 'too-large':
      throw new AppError('invalid-request', `${quoted} is too large to attach`);
    case 'too-long':
      throw tooLong(quoted, result.seconds ?? null);
    case 'timeout':
      throw new AppError('invalid-request', `${quoted} took too long to convert; it may be damaged`);
    case 'failed':
      throw new AppError('internal', `${quoted} could not be converted: ${result.detail}`);
  }
}

/** Whatever made the bytes, only audio this module itself finds to be in the stored form is kept. */
function storeAudio(name: string, quoted: string, bytes: Uint8Array): NewAttachment {
  const seconds = storedAudioSeconds(bytes);
  if (seconds === null) {
    throw new AppError('internal', `${quoted} could not be converted: the converter’s output did not check out`);
  }
  if (seconds === 0) throw new AppError('invalid-request', `${quoted} has no sound in it`);
  if (seconds > ATTACHMENT_LIMITS.audioSeconds) throw tooLong(quoted, seconds);
  return { kind: 'audio', name, mimeType: 'audio/wav', text: null, pageCount: null, bytes };
}

function tooLong(quoted: string, seconds: number | null): AppError {
  const limit = `audio can be at most ${ATTACHMENT_LIMITS.audioSeconds / 60} minutes`;
  if (seconds === null) return new AppError('invalid-request', `${quoted} is too long; ${limit}`);
  const length = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  return new AppError('invalid-request', `${quoted} is ${length} long; ${limit}`);
}

/**
 * Seconds of sound if the bytes are exactly `format` (the header, then samples to the end of the file
 * and nothing else), or null. Such a file has no room for tags, and the model server reads it as is.
 */
export function storedAudioSeconds(
  bytes: Uint8Array,
  format: typeof AUDIO_FORMAT | typeof VOICE_FORMAT = AUDIO_FORMAT,
): number | null {
  const { headerBytes, sampleRate, channels, bitsPerSample } = format;
  if (bytes.length < headerBytes) return null;
  const data = view(bytes);
  const blockAlign = (channels * bitsPerSample) / 8;
  const bytesPerSecond = sampleRate * blockAlign;
  const dataBytes = bytes.length - headerBytes;
  const ok =
    latin1(bytes, 0, 4) === 'RIFF' &&
    data.getUint32(4, true) === bytes.length - 8 &&
    latin1(bytes, 8, 16) === 'WAVEfmt ' &&
    data.getUint32(16, true) === 16 &&
    data.getUint16(20, true) === 1 &&
    data.getUint16(22, true) === channels &&
    data.getUint32(24, true) === sampleRate &&
    data.getUint32(28, true) === bytesPerSecond &&
    data.getUint16(32, true) === blockAlign &&
    data.getUint16(34, true) === bitsPerSample &&
    latin1(bytes, 36, 40) === 'data' &&
    data.getUint32(40, true) === dataBytes &&
    dataBytes % blockAlign === 0;
  return ok ? dataBytes / bytesPerSecond : null;
}

/** Length of a stored audio attachment, from its size alone. */
export function storedAudioDurationMs(sizeBytes: number): number {
  return Math.round(((sizeBytes - AUDIO_FORMAT.headerBytes) / AUDIO_BYTES_PER_SECOND) * 1000);
}

/**
 * Containers and streams the audio helper may be able to decode. Only a hint: the helper decides, and a
 * video in an MP4 container is refused there unless it has a sound track it can read.
 */
function looksLikeAudio(bytes: Uint8Array): boolean {
  const head = latin1(bytes, 0, 16);
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') return true;
  if (head.startsWith('FORM') && ['AIFF', 'AIFC'].includes(head.slice(8, 12))) return true;
  if (head.startsWith('fLaC') || head.startsWith('caff') || head.startsWith('OggS') || head.startsWith('ID3')) {
    return true;
  }
  // MPEG-4 audio (M4A, and the MP4 and 3GPP files voice recorders write); HEIC and AVIF were taken above.
  if (head.slice(4, 8) === 'ftyp') return true;
  // An MPEG audio frame (MP3 without tags) or ADTS AAC: eleven or twelve set bits, which UTF-8 text never has.
  return bytes.length > 4 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0 && (bytes[1] ?? 0) !== 0xff;
}

const damaged = (quoted: string) =>
  new AppError('invalid-request', `${quoted} looks like an image but could not be read; it may be damaged`);

const tooManyPixels = (quoted: string, width: number, height: number) =>
  new AppError('invalid-request', `${quoted} is ${width} × ${height} pixels, too large to attach`);

/** The largest any attachment may be, checked before a picked file is read. */
export function assertFileSize(name: string, size: number): void {
  if (size === 0) throw new AppError('invalid-request', `“${name}” is empty`);
  within(`“${name}”`, size, MAX_FILE_BYTES, 'Files');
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

function photoFormat(bytes: Uint8Array): PhotoFormat | null {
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

/** EXIF and XMP (APP1) or IPTC (APP13), anywhere before the image data. */
function jpegHasMetadata(bytes: Uint8Array): boolean {
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xe1 || marker === 0xed) return true;
    if (marker === 0xda) return false;
    offset += 2 + ((bytes[offset + 2] ?? 0) << 8) + (bytes[offset + 3] ?? 0);
  }
  return false;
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
