import { spawn } from 'node:child_process';
import { ATTACHMENT_LIMITS } from '../../shared/types';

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

/**
 * Runs native/locret-image: the image goes in through stdin and comes back through stdout, with no
 * arguments, an empty environment and no files, so nothing of it is ever on disk.
 */
export function convertImage(
  helper: string,
  bytes: Uint8Array,
  timeoutMs = CONVERSION_TIMEOUT_MS,
): Promise<ConvertedImage | ConversionFailure> {
  return new Promise((resolve) => {
    const child = spawn(helper, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let received = 0;
    let failure: ConversionFailure | null = null;
    const stop = (reason: ConversionFailure) => {
      failure ??= reason;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop({ ok: false, error: 'timeout' }), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_OUTPUT) stop({ ok: false, error: 'failed', detail: 'the converter replied with too much' });
      else chunks.push(chunk);
    });
    child.on('error', (error) => {
      failure ??= { ok: false, error: 'failed', detail: `the converter could not start (${error.message})` };
    });
    // The helper stops reading once it has more than it accepts; its reply on stdout says why.
    child.stdin.on('error', () => {});
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve(failure ?? reply(Buffer.concat(chunks), code, signal));
    });
    child.stdin.end(bytes);
  });
}

function reply(output: Buffer, code: number | null, signal: NodeJS.Signals | null): ConvertedImage | ConversionFailure {
  const newline = output.indexOf(0x0a);
  let header: Record<string, unknown> = {};
  try {
    header = JSON.parse(output.toString('utf8', 0, newline === -1 ? output.length : newline));
  } catch {}
  if (code === 0 && header.ok === true) {
    const bytes = new Uint8Array(output.subarray(newline + 1));
    const { type, width, height, length } = header;
    if (
      (type === 'image/jpeg' || type === 'image/png') &&
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      length === bytes.byteLength
    ) {
      return { ok: true, mimeType: type, width: width as number, height: height as number, bytes };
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
  const detail =
    typeof header.message === 'string' ? header.message : signal ? `signal ${signal}` : `exit code ${code}`;
  return { ok: false, error: 'failed', detail: `the converter failed (${detail})` };
}
