import { ATTACHMENT_LIMITS } from '../../shared/types';
import { helperFailure, runHelper } from './helper-process';

export type ConvertedImage = {
  ok: true;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
  bytes: Uint8Array;
};

export type ConversionFailure =
  | { ok: false; error: 'unreadable' | 'timeout' }
  | { ok: false; error: 'too-large'; width?: number; height?: number }
  | { ok: false; error: 'failed'; detail: string };

/** Decoding even a 48-megapixel HEIC takes well under a second; this only catches a helper that hangs. */
export const CONVERSION_TIMEOUT_MS = 15_000;

// A 2048-pixel PNG of pure noise is about 17 MB, so a correct reply never comes near this.
const MAX_OUTPUT = ATTACHMENT_LIMITS.imageBytes + 4096;

/** Runs native/locret-image; see `runHelper` for how the bytes travel. */
export async function convertImage(
  helper: string,
  bytes: Uint8Array,
  timeoutMs = CONVERSION_TIMEOUT_MS,
): Promise<ConvertedImage | ConversionFailure> {
  const run = await runHelper(helper, bytes, timeoutMs, MAX_OUTPUT);
  if (!run.ok) return run;
  const { header, body, code } = run;
  if (code === 0 && header.ok === true) {
    const { type, width, height, length } = header;
    if (
      (type === 'image/jpeg' || type === 'image/png') &&
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      length === body.byteLength
    ) {
      return { ok: true, mimeType: type, width: width as number, height: height as number, bytes: body };
    }
    return { ok: false, error: 'failed', detail: 'the converter’s reply was malformed' };
  }
  if (header.error === 'unreadable') return { ok: false, error: 'unreadable' };
  if (header.error === 'too-large') {
    const size = Number.isInteger(header.width) && Number.isInteger(header.height);
    return size
      ? { ok: false, error: 'too-large', width: header.width as number, height: header.height as number }
      : { ok: false, error: 'too-large' };
  }
  return { ok: false, error: 'failed', detail: helperFailure(run) };
}
