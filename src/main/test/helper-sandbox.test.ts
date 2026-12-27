import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { VOICE_MODEL } from '../../shared/types';
import { AUDIO_HELPER, IMAGE_HELPER } from './chat-harness';

// Asks the kernel what a running process may do. The answers are for the helpers as they are shipped, waiting
// for their first byte, and nothing is attempted. A path that does not exist is always refused, so only ones that
// do are asked about.
const ASK = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int sandbox_check(int pid, const char *operation, int filter, ...);
int main(int argc, char **argv) {
  int pid = atoi(argv[1]);
  if (argc == 2) return sandbox_check(pid, NULL, 0) == 1 ? 0 : 1;
  for (int i = 2; i + 1 < argc; i += 2) {
    const char *operation = argv[i], *subject = argv[i + 1];
    int filter = strncmp(operation, "mach-", 5) == 0 ? 2 : 1;
    int refused = *subject ? sandbox_check(pid, operation, filter, subject) : sandbox_check(pid, operation, 0);
    puts(refused == 0 ? "allowed" : refused == 1 ? "refused" : "not understood");
  }
}`;

type Question = [operation: string, subject: string];

const VOICE_FOLDER = join(AUDIO_HELPER, '..', '..', 'locret-voice');
const VOICE_HELPER = join(VOICE_FOLDER, 'locret-voice');
const LISTEN_HELPER = join(VOICE_FOLDER, 'locret-listen');
const voiceDir = VOICE_MODEL.repoId.replace('/', '__');
// As installs are named now: after the repo and the download (`#install` in models/downloads.ts).
const voiceModel = join('models', `${voiceDir}-0b8f3c52-6a1d-4e7f-9c20-5d3e8a7b1f46`, 'config.json');
const olderVoiceModel = join('models', voiceDir, 'config.json');

const REFUSED: Question[] = [
  ['file-read-data', homedir()],
  ['file-read-data', join('/System/Volumes/Data', homedir())],
  ['file-read-data', join(homedir(), 'Library', 'Application Support')],
  ['file-read-data', '/Users/Shared'],
  ['file-read-data', '/Volumes'],
  ['file-read-data', '/Applications'],
  ['file-read-data', '/private/tmp'],
  ['file-read-data', '/private/etc/hosts'],
  ['file-write-create', '/private/tmp'],
  ['file-write-create', homedir()],
  ['process-exec*', '/bin/ls'],
  ['process-fork', ''],
  ['signal', ''],
  ['network-outbound', ''],
  ['lsopen', ''],
  ['appleevent-send', ''],
  ['mach-lookup', 'com.apple.coreservices.launchservicesd'],
  ['mach-lookup', 'com.apple.pasteboard.1'],
  ['mach-lookup', 'com.apple.audio.audiohald'],
  ['mach-lookup', 'com.apple.SecurityServer'],
];

describe('the sandbox of the native helpers', () => {
  let dir = '';
  let child: ChildProcess | null = null;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'locret-test-')));
    writeFileSync(join(dir, 'ask.c'), ASK);
    execFileSync('/usr/bin/cc', ['-o', join(dir, 'ask'), join(dir, 'ask.c')], { env: { TMPDIR: dir } });
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    child?.kill('SIGKILL');
  });

  /** A file in a home folder made for the test, which the helpers take for the owner's. */
  function owned(...path: string[]): string {
    const file = join(dir, 'home', 'Library', 'Application Support', ...path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'private');
    return file;
  }

  async function answers(helper: string, questions: Question[]): Promise<string[]> {
    const env = { CFFIXED_USER_HOME: join(dir, 'home') };
    child = spawn(helper, [], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    const ask = (...args: string[]) =>
      execFileSync(join(dir, 'ask'), [String(child?.pid), ...args], { encoding: 'utf8', stdio: 'pipe' });
    await expect.poll(() => ask(), { timeout: 10_000 }).toBe('');
    const lines = ask(...questions.flat())
      .trim()
      .split('\n');
    return questions.map((question, index) => `${lines[index]}: ${question.join(' ')}`);
  }
  const all = (answer: string, questions: Question[]) =>
    questions.map((question) => `${answer}: ${question.join(' ')}`);

  // So a refusal means something.
  const ALLOWED: Question[] = [['file-read-data', '/System/Library/CoreServices/SystemVersion.plist']];

  it.each([
    ['image', IMAGE_HELPER],
    ['audio', AUDIO_HELPER],
  ])('keeps the %s helper from files, other programs and the network', async (_name, helper) => {
    const refused: Question[] = [
      ...REFUSED,
      ['file-read-data', helper],
      ['file-read-data', owned('Locret', 'vault.db')],
      ['file-write-data', owned('Locret', 'vault.db')],
      ['file-read-data', owned('Locret', voiceModel)],
    ];
    expect(await answers(helper, [...refused, ...ALLOWED])).toEqual([
      ...all('refused', refused),
      ...all('allowed', ALLOWED),
    ]);
  });

  /** The user's cache folder, and in it that of compiled Metal shaders. */
  function caches(): { cache: string; shaders: string } {
    const userCache = execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim();
    const cache = realpathSync(userCache);
    const shaders = join(cache, 'com.apple.metal');
    mkdirSync(shaders, { recursive: true });
    return { cache, shaders };
  }

  it('gives the listening helper only the folder it is in besides', async () => {
    const { shaders } = caches();
    const allowed: Question[] = [
      ...ALLOWED,
      ['file-read-data', LISTEN_HELPER],
      ['file-read-data', join(VOICE_FOLDER, 'mlx.metallib')],
      ['file-read-data', join(VOICE_FOLDER, 'listen', 'silero-vad', 'model.safetensors')],
      ['file-read-data', join(VOICE_FOLDER, 'listen', 'smart-turn', 'model.safetensors')],
    ];
    const refused: Question[] = [
      ...REFUSED,
      ['file-read-data', owned('Locret', 'vault.db')],
      ['file-write-data', owned('Locret', 'vault.db')],
      ['file-read-data', owned('Locret', voiceModel)],
      ['file-write-create', VOICE_FOLDER],
      ['file-read-data', shaders],
      ['file-write-create', shaders],
      ['mach-lookup', 'com.apple.bsd.dirhelper'],
    ];
    expect(await answers(LISTEN_HELPER, [...refused, ...allowed])).toEqual([
      ...all('refused', refused),
      ...all('allowed', allowed),
    ]);
  });

  it('gives the voice helper only its model, its shaders and the shader cache besides', async () => {
    const { cache, shaders } = caches();
    const allowed: Question[] = [
      ...ALLOWED,
      ['file-read-data', owned('Locret', voiceModel)],
      ['file-read-data', owned('Locret', olderVoiceModel)],
      ['file-read-data', owned('Locret-dev', voiceModel)],
      ['file-read-data', owned('Locret-dev-insecure', voiceModel)],
      ['file-read-data', VOICE_HELPER],
      ['file-read-data', shaders],
      ['file-write-create', shaders],
    ];
    const refused: Question[] = [
      ...REFUSED,
      ['file-read-data', owned('Locret', 'vault.db')],
      ['file-write-data', owned('Locret', 'vault.db')],
      ['file-read-data', owned('Locret', 'models', 'someone__else', 'model.gguf')],
      ['file-read-data', owned('Locret', 'models', `${voiceDir}-other`, 'config.json')],
      ['file-write-data', owned('Locret', voiceModel)],
      ['file-write-create', cache],
      ['file-read-data', cache],
    ];
    expect(await answers(VOICE_HELPER, [...refused, ...allowed])).toEqual([
      ...all('refused', refused),
      ...all('allowed', allowed),
    ]);
  });
});
