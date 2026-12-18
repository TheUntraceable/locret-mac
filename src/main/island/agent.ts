import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, openSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { ensurePrivateDir } from '../private-files';

/*
 * The line protocol with native/locret-island, version 1: one line each way, and nothing else. macOS keeps what
 * the agent shows in its own databases, so nothing here may say anything about a chat.
 *
 *   main → agent
 *     nonce <32 hex digits>       first, once; the click URLs carry it
 *     vault unlocked              the key, "Unlocked"
 *     vault until <seconds>       the same, counting down to that Unix time
 *     vault end
 *     reply thinking | reply writing | reply ready
 *     reply end
 *     quit
 *
 *   agent → main
 *     ready 1 <pid>               after the nonce, once whatever an earlier run left behind is ended
 *     unavailable                 macOS refused an activity
 *     open | lock                 the island was clicked, or Lock now, by a URL with this run's nonce
 *     ended vault | ended reply   macOS ended that activity (its eight hours, or the owner dismissed it)
 *
 * Any other line ends it: main kills an agent that says something else, and the agent exits on one. So do quit,
 * the end of its input and SIGTERM; each first ends every activity at once.
 */

export type IslandCommand =
  | 'vault unlocked'
  | `vault until ${number}`
  | 'vault end'
  | 'reply thinking'
  | 'reply writing'
  | 'reply ready'
  | 'reply end';

export type IslandEvent = 'ready' | 'unavailable' | 'open' | 'lock' | 'ended vault' | 'ended reply' | 'exit';

/** What the coordinator needs of the agent; tests give it one that shows nothing. */
export interface IslandAgentProcess {
  /** Dropped until the agent is ready. */
  send(command: IslandCommand): void;
  /** Ends every activity and exits; nothing more is heard from it. */
  stop(): void;
}

const READY = /^ready 1 ([1-9][0-9]{0,9})$/;
const EVENTS = new Set<string>(['unavailable', 'open', 'lock', 'ended vault', 'ended reply']);
const MAX_LINE = 64;
/** The first start of a copy registers it with LaunchServices, which takes a few seconds. */
const START_TIMEOUT_MS = 15_000;
const ALIVE_CHECK_MS = 1_000;
const KILL_AFTER_MS = 2_000;

const execFileAsync = promisify(execFile);

export interface Processes {
  alive(pid: number): boolean;
  /** The executable the process runs; null if it cannot be told. */
  executable(pid: number): Promise<string | null>;
  kill(pid: number): void;
}

const PROCESSES: Processes = {
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
  executable: async (pid) => {
    try {
      const { stdout } = await execFileAsync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { env: {} });
      return stdout.replace(/\n$/, '');
    } catch {
      return null;
    }
  },
  kill: (pid) => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  },
};

/**
 * One run of the agent. It is not a child of Locret (LaunchServices starts it), so it is reached through its
 * stdin and stdout only, and stopped by ending its input: it then ends its activities and exits, or is killed.
 * macOS never tells libuv that a FIFO's writer has gone, so its death is noticed by its process id instead.
 */
export class IslandAgent implements IslandAgentProcess {
  readonly #executable: string;
  readonly #listener: (event: IslandEvent) => void;
  readonly #processes: Processes;
  #input: Writable | null = null;
  #output: Readable | null = null;
  #answered: (() => void) | null = null;
  #watch: NodeJS.Timeout | null = null;
  #pid: number | null = null;
  #ready = false;
  #gone = false;
  #buffer = '';

  /** `executable` is the agent's own, so that a process id the system has given to another is never killed. */
  constructor(executable: string, listener: (event: IslandEvent) => void, processes = PROCESSES) {
    this.#executable = executable;
    this.#listener = listener;
    this.#processes = processes;
  }

  get gone(): boolean {
    return this.#gone;
  }

  /** The agent's stdout; `answered` runs at its first line, or when it is gone without one. */
  listen(output: Readable, answered: () => void): void {
    this.#output = output;
    this.#answered = answered;
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => this.#receive(chunk));
    output.on('error', () => this.fail());
    output.on('close', () => this.fail());
  }

  /** The agent's stdin: the nonce goes first. */
  connect(input: Writable): void {
    this.#input = input;
    input.on('error', () => this.fail());
    if (this.#gone) {
      input.destroy();
      return;
    }
    input.write(`nonce ${randomBytes(16).toString('hex')}\n`);
  }

  send(command: IslandCommand): void {
    if (this.#ready && !this.#gone) this.#input?.write(`${command}\n`);
  }

  stop(): void {
    if (this.#gone) return;
    if (this.#ready) this.#input?.write('quit\n');
    this.#close();
  }

  /** It could not start, died, or said something outside the protocol. */
  fail(): void {
    if (this.#gone) return;
    this.#close();
    this.#listener('exit');
  }

  #close(): void {
    this.#gone = true;
    this.#answer();
    if (this.#watch) clearInterval(this.#watch);
    this.#input?.end();
    this.#output?.destroy();
    const pid = this.#pid;
    if (pid === null) return;
    // Given time to end its activities first: killed, it would leave them until they go stale.
    setTimeout(async () => {
      if (!this.#processes.alive(pid)) return;
      if ((await this.#processes.executable(pid)) === this.#executable) this.#processes.kill(pid);
    }, KILL_AFTER_MS).unref();
  }

  #answer(): void {
    const answered = this.#answered;
    this.#answered = null;
    answered?.();
  }

  #receive(chunk: string): void {
    if (this.#gone) return;
    this.#buffer += chunk;
    for (let newline = this.#buffer.indexOf('\n'); newline !== -1; newline = this.#buffer.indexOf('\n')) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      this.#answer();
      if (!this.#heard(line)) {
        this.fail();
        return;
      }
      if (this.#gone) return;
    }
    if (this.#buffer.length > MAX_LINE) this.fail();
  }

  #heard(line: string): boolean {
    const ready = READY.exec(line);
    if (ready && !this.#ready) {
      const pid = Number(ready[1]);
      this.#pid = pid;
      this.#ready = true;
      this.#watch = setInterval(() => {
        if (!this.#processes.alive(pid)) this.fail();
      }, ALIVE_CHECK_MS);
      this.#watch.unref();
      this.#listener('ready');
      return true;
    }
    if (line === 'unavailable' || (this.#ready && EVENTS.has(line))) {
      this.#listener(line as IslandEvent);
      return true;
    }
    return false;
  }
}

/**
 * Starts `Locret Island.app` through LaunchServices, which alone may show Live Activities, with its stdin and
 * stdout on two FIFOs in `runDir` that are removed once it has both open. Nothing goes in argv but the FIFOs and
 * the app, and no environment.
 */
export function launchIslandAgent(app: string, runDir: string, listener: (event: IslandEvent) => void): IslandAgent {
  const agent = new IslandAgent(join(app, 'Contents', 'MacOS', 'Locret Island'), listener);
  void connect(agent, app, runDir).catch(() => agent.fail());
  return agent;
}

async function connect(agent: IslandAgent, app: string, runDir: string): Promise<void> {
  ensurePrivateDir(runDir);
  const name = `island-${randomBytes(8).toString('hex')}`;
  const input = join(runDir, `${name}.in`);
  const output = join(runDir, `${name}.out`);
  const timer = setTimeout(() => agent.fail(), START_TIMEOUT_MS);
  const held: number[] = [];
  try {
    await execFileAsync('/usr/bin/mkfifo', ['-m', '600', input, output], { env: {} });
    if (agent.gone) return;
    // Opening a FIFO waits for the other end, so every end is opened without waiting, and main holds the far end
    // of each until the agent has answered: a read with no writer is taken for the end of input, and a write
    // with no reader fails. LaunchServices opens the agent's stdin and closes it again before the agent starts.
    const read = openSync(output, constants.O_RDONLY | constants.O_NONBLOCK);
    held.push(openSync(output, constants.O_WRONLY | constants.O_NONBLOCK));
    held.push(openSync(input, constants.O_RDONLY | constants.O_NONBLOCK));
    const write = openSync(input, constants.O_WRONLY | constants.O_NONBLOCK);
    const answered = new Promise<void>((resolve) =>
      agent.listen(new Socket({ fd: read, readable: true, writable: false }), resolve),
    );
    agent.connect(new Socket({ fd: write, readable: false, writable: true }));
    const opener = spawn('/usr/bin/open', ['-n', '-g', '--stdin', input, '--stdout', output, app], {
      env: {},
      stdio: 'ignore',
    });
    opener.on('error', () => agent.fail());
    opener.on('exit', (code) => {
      if (code !== 0) agent.fail();
    });
    await answered;
  } finally {
    clearTimeout(timer);
    for (const fd of held) closeSync(fd);
    rmSync(input, { force: true });
    rmSync(output, { force: true });
  }
}
