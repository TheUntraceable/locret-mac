import { spawn } from 'node:child_process';

export type HelperRun =
  | { ok: true; header: Record<string, unknown>; body: Uint8Array; code: number | null; signal: NodeJS.Signals | null }
  | { ok: false; error: 'timeout' }
  | { ok: false; error: 'failed'; detail: string };

/**
 * Runs one of the native converters (native/locret-image, native/locret-audio): the file goes in through
 * stdin and the reply comes back through stdout, with no arguments, an empty environment and no files, so
 * nothing of it is ever on disk. The reply is one JSON line, then the converted bytes.
 */
export function runHelper(helper: string, bytes: Uint8Array, timeoutMs: number, maxOutput: number): Promise<HelperRun> {
  return new Promise((resolve) => {
    const child = spawn(helper, [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let received = 0;
    let failure: HelperRun | null = null;
    const stop = (reason: HelperRun) => {
      failure ??= reason;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop({ ok: false, error: 'timeout' }), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxOutput) stop({ ok: false, error: 'failed', detail: 'the converter replied with too much' });
      else chunks.push(chunk);
    });
    child.on('error', (error) => {
      failure ??= { ok: false, error: 'failed', detail: `the converter could not start (${error.message})` };
    });
    // The helper stops reading once it has more than it accepts; its reply on stdout says why.
    child.stdin.on('error', () => {});
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) {
        resolve(failure);
        return;
      }
      const output = Buffer.concat(chunks);
      const newline = output.indexOf(0x0a);
      let header: Record<string, unknown> = {};
      try {
        header = JSON.parse(output.toString('utf8', 0, newline === -1 ? output.length : newline));
      } catch {}
      const body = new Uint8Array(newline === -1 ? Buffer.alloc(0) : output.subarray(newline + 1));
      resolve({ ok: true, header, body, code, signal });
    });
    child.stdin.end(bytes);
  });
}

/** What a helper that failed without saying why is reported as. */
export function helperFailure(run: Extract<HelperRun, { ok: true }>): string {
  const { header, code, signal } = run;
  const detail =
    typeof header.message === 'string' ? header.message : signal ? `signal ${signal}` : `exit code ${code}`;
  return `the converter failed (${detail})`;
}
