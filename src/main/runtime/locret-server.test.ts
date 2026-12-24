import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { tempDirs } from '../test/helpers';
import { LlamaServer } from './server-process';

const HELPER = join(__dirname, '..', '..', '..', 'resources', 'bin', 'locret-server', 'locret-server');
const FAKE = join(__dirname, '..', 'test', 'fake-llama-server.cpp');

const tempDir = tempDirs();
const servers: LlamaServer[] = [];
const listeners: Server[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) server.kill();
  for (const listener of listeners.splice(0)) listener.close();
});

/** The real helper beside a fake llama-server: it loads whatever library is in ../llama-server. */
const bin = mkdtempSync(join(tmpdir(), 'locret-test-'));
beforeAll(() => {
  mkdirSync(join(bin, 'locret-server'));
  mkdirSync(join(bin, 'llama-server'));
  copyFileSync(HELPER, join(bin, 'locret-server', 'locret-server'));
  const library = 'libllama-server-impl.dylib';
  const build = (...args: string[]) =>
    execFileSync('/usr/bin/clang++', ['-std=c++20', FAKE, ...args], { env: { ...process.env, TMPDIR: bin } });
  build('-dynamiclib', '-install_name', `@rpath/${library}`, '-o', join(bin, 'llama-server', library));
  build('-DSTANDALONE', '-o', join(bin, 'unsandboxed'));
}, 60_000);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function listen(where: { port: number; host: string } | { path: string }): Promise<Server> {
  const listener = createServer((socket) => socket.end());
  listeners.push(listener);
  return new Promise((resolve) => listener.listen(where, () => resolve(listener)));
}

async function start(binary: string, runDir = join(tempDir(), 'run')): Promise<LlamaServer> {
  const modelDir = join(realpathSync(tempDir()), 'a "model" folder');
  mkdirSync(modelDir);
  const model = join(modelDir, 'model.gguf');
  writeFileSync(model, 'weights');
  const secrets = join(dirname(modelDir), 'other');
  mkdirSync(secrets);
  writeFileSync(join(secrets, 'vault.db'), 'secret');
  const tcp = ((await listen({ port: 0, host: '127.0.0.1' })).address() as AddressInfo).port;
  const otherSocket = join(secrets, 's');
  await listen({ path: otherSocket });
  const server = await LlamaServer.start({
    binary,
    runDir,
    name: 'chat',
    modelDir,
    args: [
      ...['--model', model, '--private', join(secrets, 'vault.db'), '--private-folder', secrets],
      ...['--home', homedir(), '--tcp', String(tcp), '--other-socket', otherSocket, '--victim', String(process.pid)],
    ],
    readyTimeoutMs: 20_000,
  });
  servers.push(server);
  return server;
}

const SANDBOXED = join(bin, 'locret-server', 'locret-server');

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

describe('locret-server', () => {
  it('lets the server read its model and answer on its socket, and nothing else', async () => {
    const free = (await (await start(join(bin, 'unsandboxed'))).json('GET', '/')) as Record<string, boolean>;
    expect(Object.keys(free).length).toBeGreaterThan(20);
    expect(Object.entries(free).filter(([, worked]) => !worked)).toEqual([]);

    const held = (await (await start(SANDBOXED)).json('GET', '/')) as Record<string, boolean>;
    expect(Object.keys(held)).toEqual(Object.keys(free));
    expect(Object.keys(held).filter((attempt) => held[attempt])).toEqual(['answered', 'read model']);
  });

  it('ends when the app is killed outright', async () => {
    const dir = realpathSync(tempDir());
    writeFileSync(join(dir, 'key'), 'k\n');
    // Stands in for the app: starts the helper, says its pid, and waits to be killed.
    const script = `
      const { openSync } = require('node:fs');
      const child = require('node:child_process').spawn(process.argv[1], [process.argv[2], 'chat.sock', '--api-key-file', '/dev/fd/3'],
        { cwd: process.argv[2], env: {}, stdio: ['ignore', 'ignore', 'ignore', openSync(process.argv[2] + '/key')] });
      console.log(child.pid);
      setInterval(() => {}, 1000);`;
    const app = spawn(process.execPath, ['-e', script, SANDBOXED, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    const pid = await new Promise<number>((resolve) => app.stdout.once('data', (data) => resolve(Number(data))));
    while (!existsSync(join(dir, 'chat.sock'))) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await goneWithin(pid, 300)).toBe(false);
    app.kill('SIGKILL');
    expect(await goneWithin(pid, 1000)).toBe(true);
  });

  it('puts the socket in a private folder of its own when the data path is too long for one', async () => {
    const runDir = join(tempDir(), 'long'.repeat(20), 'run');
    // The user's own temp folder is watched by the image helper's test, which takes any new name in it for a leak.
    vi.stubEnv('TMPDIR', '/private/tmp');
    const before = new Set(readdirSync(tmpdir()));
    const folders = () =>
      readdirSync(tmpdir()).filter((name) => /^locret-[0-9a-f]{8}-/.test(name) && !before.has(name));
    const server = await start(SANDBOXED, runDir);
    expect(await server.json('GET', '/')).toMatchObject({ answered: true });
    expect(readdirSync(runDir)).toEqual(['chat.pid']);
    expect(folders()).toHaveLength(1);
    server.kill();
    expect(folders()).toEqual([]);
  });
});
