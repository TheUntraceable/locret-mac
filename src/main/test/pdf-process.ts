import { execFileSync, fork } from 'node:child_process';
import { join } from 'node:path';
import type { PdfProcess, PdfReply } from '../chat/pdf';

// What Electron gives a utility process, over Node's own channel, and how it looks from inside.
const UTILITY_PROCESS = `data:text/javascript,${encodeURIComponent(`
  process.type = 'utility';
  Object.defineProperty(process, 'versions', { value: { ...process.versions, electron: '0' } });
  process.parentPort = {
    once: (_event, listener) => process.once('message', (data) => listener({ data })),
    postMessage: (message) => process.send(message),
  };
`)}`;

/** The real worker in a Node process, as `launchPdfProcess` runs it in the app. */
export function launchTestPdfProcess(): PdfProcess & { pid: number | undefined } {
  const child = fork(join(__dirname, '..', 'chat', 'pdf-worker.ts'), [], {
    env: {},
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    execArgv: ['--max-old-space-size=1024', '--import', UTILITY_PROCESS],
  });
  return {
    pid: child.pid,
    send: (request) => child.send(request),
    onReply: (listener) => child.on('message', (reply) => listener(reply as PdfReply)),
    onExit: (listener) => child.on('exit', () => listener()),
    memoryBytes: () => {
      try {
        return Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' })) * 1024;
      } catch {
        return 0;
      }
    },
    kill: () => child.kill('SIGKILL'),
  };
}
