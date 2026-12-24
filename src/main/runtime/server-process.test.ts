import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDirs } from '../test/helpers';
import { cleanupStaleServers, explainLoadFailure, socketDirectory } from './server-process';

const tempDir = tempDirs();

function exited(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + 2000;
    const check = setInterval(() => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (!alive || Date.now() > deadline) {
        clearInterval(check);
        resolve(!alive);
      }
    }, 20);
  });
}

describe('cleanupStaleServers', () => {
  it('kills a llama-server left by a crashed run, removes its socket, and spares an unrelated reused pid', async () => {
    const dir = tempDir();
    const runDir = join(dir, 'run');
    // Stands in for a leftover server: any long-running program whose executable is named llama-server.
    const fakeServer = join(dir, 'llama-server');
    copyFileSync('/bin/sleep', fakeServer);
    const stale = spawn(fakeServer, ['30'], { stdio: 'ignore' });
    const bystander = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    try {
      cleanupStaleServers(runDir);
      writeFileSync(join(runDir, 'chat.pid'), `${stale.pid}\n`);
      writeFileSync(join(runDir, 'embedding.pid'), `${bystander.pid}\n`);
      writeFileSync(join(runDir, 'chat.sock'), '');
      await new Promise((resolve) => setTimeout(resolve, 100));

      cleanupStaleServers(runDir);
      expect(await exited(stale.pid ?? 0)).toBe(true);
      expect(() => process.kill(bystander.pid ?? 0, 0)).not.toThrow();
      expect(existsSync(join(runDir, 'chat.pid'))).toBe(false);
      expect(existsSync(join(runDir, 'embedding.pid'))).toBe(false);
      expect(existsSync(join(runDir, 'chat.sock'))).toBe(false);
    } finally {
      stale.kill('SIGKILL');
      bystander.kill('SIGKILL');
    }
  });
});

describe('socketDirectory', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is the run directory while its path is short enough for a socket', () => {
    const runDir = join('/Users/someone/Library/Application Support/Locret', 'run');
    expect(socketDirectory(runDir, 'embedding.sock')).toBe(runDir);
  });

  it('is otherwise a new private folder nobody can have made first, cleared at the next launch after a crash', () => {
    const runDir = join(tempDir(), 'long'.repeat(20), 'run');
    const elsewhere = tempDir();
    // The user's own temp folder is watched by the image helper's test, which takes any new name in it for a leak.
    vi.stubEnv('TMPDIR', '/private/tmp');
    const left = socketDirectory(runDir, 'embedding.sock');
    const another = socketDirectory(`${runDir}2`, 'embedding.sock');
    writeFileSync(join(left, 'embedding.sock'), '');
    expect(statSync(left).mode & 0o777).toBe(0o700);
    expect(Buffer.byteLength(join(left, 'embedding.sock'))).toBeLessThanOrEqual(103);
    expect(socketDirectory(runDir, 'embedding.sock')).not.toBe(left);

    // One with the right name that leads elsewhere is removed, and what it leads to is not.
    writeFileSync(join(elsewhere, 'kept'), '');
    symlinkSync(elsewhere, `${left.slice(0, -6)}linked`);
    cleanupStaleServers(runDir);
    const prefix = basename(left).slice(0, -6);
    expect(readdirSync(dirname(left)).filter((name) => name.startsWith(prefix))).toEqual([]);
    expect(existsSync(join(elsewhere, 'kept'))).toBe(true);
    expect(existsSync(another)).toBe(true);
    cleanupStaleServers(`${runDir}2`);
    expect(existsSync(another)).toBe(false);
  });
});

describe('explainLoadFailure', () => {
  it.each([
    ["llama_model_load: error loading model: unknown model architecture: 'mamba9'", /architecture \(mamba9\)/],
    ['ggml_metal_buffer: failed to allocate buffer of size 30000000000', /Not enough memory/],
    ['gguf_init_from_file_impl: invalid magic characters', /could not be loaded as a GGUF/],
    [
      'llama_model_load: error loading model: tensor data is not within the file bounds',
      /could not be loaded as a GGUF/,
    ],
    ['something else entirely', /stopped while loading \(exit code 1\)/],
  ])('explains %j', (log, expected) => {
    expect(explainLoadFailure(log, 'exit code 1')).toMatch(expected);
  });
});
