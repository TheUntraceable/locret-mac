import { ATTACHMENT_LIMITS, AUDIO_BYTES_PER_SECOND, AUDIO_FORMAT } from '../../shared/types';
import { helperFailure, runHelper } from './helper-process';

export type ConvertedAudio = { ok: true; bytes: Uint8Array };

export type AudioConversionFailure =
  | { ok: false; error: 'unreadable' | 'timeout' | 'too-large' }
  | { ok: false; error: 'too-long'; seconds?: number }
  | { ok: false; error: 'failed'; detail: string };

/** Ten minutes of AAC decodes in about a second; this only catches a helper that hangs. */
export const AUDIO_CONVERSION_TIMEOUT_MS = 30_000;

const MAX_OUTPUT = AUDIO_FORMAT.headerBytes + ATTACHMENT_LIMITS.audioSeconds * AUDIO_BYTES_PER_SECOND + 4096;

/** Runs native/locret-audio; see `runHelper` for how the bytes travel. What comes back is checked by the caller. */
export async function convertAudio(
  helper: string,
  bytes: Uint8Array,
  timeoutMs = AUDIO_CONVERSION_TIMEOUT_MS,
): Promise<ConvertedAudio | AudioConversionFailure> {
  const run = await runHelper(helper, bytes, timeoutMs, MAX_OUTPUT);
  if (!run.ok) return run;
  const { header, body, code } = run;
  if (code === 0 && header.ok === true) {
    if (header.type === 'audio/wav' && header.length === body.byteLength) return { ok: true, bytes: body };
    return { ok: false, error: 'failed', detail: 'the converter’s reply was malformed' };
  }
  if (header.error === 'unreadable' || header.error === 'too-large') return { ok: false, error: header.error };
  if (header.error === 'too-long') {
    return Number.isInteger(header.seconds)
      ? { ok: false, error: 'too-long', seconds: header.seconds as number }
      : { ok: false, error: 'too-long' };
  }
  return { ok: false, error: 'failed', detail: helperFailure(run) };
}
