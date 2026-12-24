import { app, utilityProcess } from 'electron';
import type { PdfProcess, PdfReply } from './pdf';
import workerPath from './pdf-worker?modulePath';

/** Runs pdf-worker.ts in a utility process: Node without Electron's APIs, an empty environment and no output. */
export function launchPdfProcess(): PdfProcess {
  const child = utilityProcess.fork(workerPath, [], {
    env: {},
    stdio: 'ignore',
    serviceName: 'Locret PDF Reader',
    // Catches what the parent's watch on its memory would miss while the main process is busy.
    execArgv: ['--max-old-space-size=1024'],
  });
  let killed = false;
  // `child.kill()` asks with SIGTERM; this must also stop one that is deep in a loop. There is no pid to
  // signal until it has started.
  const kill = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  };
  child.on('spawn', () => {
    if (killed) kill();
  });
  // V8 running out of memory; 'exit' follows.
  child.on('error', () => {});
  return {
    send: (request) => child.postMessage(request),
    onReply: (listener) => child.on('message', (reply: PdfReply) => listener(reply)),
    onExit: (listener) => child.on('exit', listener),
    memoryBytes: () => {
      const metric = app.getAppMetrics().find(({ pid }) => pid === child.pid);
      return (metric?.memory.workingSetSize ?? 0) * 1024;
    },
    kill: () => {
      killed = true;
      kill();
    },
  };
}
