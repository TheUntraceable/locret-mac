import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDirs } from '../test/helpers';
import { cleanupStaleServers, explainLoadFailure } from './server-process';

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
