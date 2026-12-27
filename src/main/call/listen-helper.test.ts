import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIO_BYTES_PER_SECOND } from '../../shared/types';
import { tempDirs } from '../test/helpers';
import { LISTEN_BLOCK_SAMPLES } from './listen';
import { ListenHelper } from './listen-helper';

const BLOCK_BYTES = LISTEN_BLOCK_SAMPLES * 2;

const tempDir = tempDirs();
const helpers: ListenHelper[] = [];
afterEach(() => {
  for (const helper of helpers.splice(0)) helper.kill();
});

function start(binary: string): ListenHelper {
  const helper = new ListenHelper(binary);
  helpers.push(helper);
  return helper;
}

describe('ListenHelper', () => {
  /**
   * A stand-in that checks its arguments and environment, then finds each block as likely to be speech as its first
   * byte in hundredths, and a turn as finished as its first and last bytes together.
   */
  function open(behaviour = ''): ListenHelper {
    const binary = join(tempDir(), 'fake-listen');
    writeFileSync(
      binary,
      `#!${process.execPath}
const keys = Object.keys(process.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING');
let data = Buffer.alloc(0);
const reply = (header) => {
  const line = JSON.stringify(header) + '\\n';
  // In two pieces, so the reader must put a reply back together.
  process.stdout.write(line.slice(0, 9));
  setTimeout(() => process.stdout.write(line.slice(9)), 5);
};
process.stdin.on('data', (chunk) => {
  data = Buffer.concat([data, chunk]);
  for (;;) {
    const newline = data.indexOf(10);
    if (newline === -1) return;
    const request = JSON.parse(data.toString('utf8', 0, newline));
    const size = request.bytes ?? 0;
    if (data.length < newline + 1 + size) return;
    const body = data.subarray(newline + 1, newline + 1 + size);
    data = data.subarray(newline + 1 + size);
    ${behaviour}
    if (request.op === 'open') reply(process.argv.length === 2 && keys.length === 0 ? { ok: true } : { error: 'no' });
    else if (request.op === 'hear') {
      const speech = [];
      for (let at = 0; at < size; at += ${BLOCK_BYTES}) speech.push(body[at] / 100);
      reply({ id: request.id, speech });
    } else if (request.op === 'turn') reply({ id: request.id, finished: (body[0] + body[size - 1]) / 100 });
  }
});
`,
      { mode: 0o755 },
    );
    return start(binary);
  }
  /** One block for each value, filled with it: 10 is a newline, which must not end a request early. */
  const blocks = (...values: number[]) => Buffer.concat(values.map((value) => Buffer.alloc(BLOCK_BYTES, value)));

  it('asks one thing after another, with no arguments or environment', async () => {
    const helper = open();
    expect(await helper.hear(blocks(10, 0, 100))).toEqual([0.1, 0, 1]);
    expect(await helper.finished(blocks(10, 20))).toBe(0.3);
    expect(await helper.hear(blocks(50))).toEqual([0.5]);
  });

  it('sends no more of a turn than its last 8 seconds', async () => {
    const turn = Buffer.alloc(9 * AUDIO_BYTES_PER_SECOND, 40);
    turn.fill(1, AUDIO_BYTES_PER_SECOND);
    expect(await open().finished(turn)).toBe(0.02);
  });

  it('refuses sound that is not a whole number of blocks', async () => {
    const helper = open();
    await expect(helper.hear(blocks(1).subarray(2))).rejects.toThrow(/whole number of blocks/);
    await expect(helper.hear(new Uint8Array())).rejects.toThrow(/whole number of blocks/);
    expect(await helper.hear(blocks(1))).toEqual([0.01]);
  });

  it('fails what it was asked when it dies or cannot load its models', async () => {
    const dies = open(`if (request.op === 'hear') process.exit(1);`);
    const asked = [dies.hear(blocks(1)), dies.finished(blocks(1))];
    for (const answer of asked) await expect(answer).rejects.toThrow(/stopped unexpectedly/);
    expect(dies.dead).toBe(true);
    await expect(dies.hear(blocks(1))).rejects.toThrow(/stopped unexpectedly/);

    const empty = open(`reply({ error: 'no' }); continue;`);
    await expect(empty.hear(blocks(1))).rejects.toThrow(/could not be loaded/);
    expect(empty.dead).toBe(true);
  });

  it.each([
    ['not JSON', `process.stdout.write('nonsense\\n');`],
    ['an error', `reply({ id: request.id, error: 'no' });`],
    ['the answer to something else', `reply({ id: 7, speech: [0.5] });`],
    ['too few blocks', `reply({ id: request.id, speech: [] });`],
    ['what is no probability', `reply({ id: request.id, speech: [2] });`],
  ])('kills a helper that answers with %s', async (_what, answer) => {
    const helper = open(`if (request.op === 'hear') { ${answer} continue; }`);
    await expect(helper.hear(blocks(1))).rejects.toThrow(/stopped unexpectedly/);
    expect(helper.dead).toBe(true);
  });
});

// Opt-in, the real models on speech made by macOS: LOCRET_E2E=1 bun run test src/main/call/listen-helper.test.ts
describe.skipIf(process.env.LOCRET_E2E !== '1')('locret-listen', () => {
  const BINARY = join(__dirname, '..', '..', '..', 'resources', 'bin', 'locret-voice', 'locret-listen');
  const silence = (seconds: number) => Buffer.alloc(seconds * AUDIO_BYTES_PER_SECOND);

  function say(words: string): Buffer {
    const file = join(tempDir(), 'said.wav');
    execFileSync('/usr/bin/say', ['-o', file, '--file-format=WAVE', '--data-format=LEI16@16000', words]);
    const wav = readFileSync(file);
    let at = 12;
    while (wav.toString('latin1', at, at + 4) !== 'data') at += 8 + wav.readUInt32LE(at + 4);
    return wav.subarray(at + 8, at + 8 + wav.readUInt32LE(at + 4));
  }

  it('hears speech where there is some, carrying on from one call to the next', async () => {
    const helper = start(BINARY);
    const sound = Buffer.concat([silence(1.024), say('I think we should leave at nine tomorrow.'), silence(1.024)]);
    const whole = sound.subarray(0, Math.floor(sound.length / BLOCK_BYTES) * BLOCK_BYTES);
    const heard: number[] = [];
    const took: number[] = [];
    for (let at = 0; at < whole.length; at += 3 * BLOCK_BYTES) {
      const began = performance.now();
      heard.push(...(await helper.hear(whole.subarray(at, at + 3 * BLOCK_BYTES))));
      took.push(performance.now() - began);
    }
    console.log('[e2e] speech', heard.map((value) => value.toFixed(2)).join(' '));
    console.log('[e2e] slowest hear after the first', Math.max(...took.slice(1)).toFixed(1), 'ms');

    expect(Math.max(...heard.slice(0, 31))).toBeLessThan(0.1);
    expect(Math.max(...heard.slice(-20))).toBeLessThan(0.1);
    const first = heard.findIndex((value) => value > 0.5);
    const last = heard.findLastIndex((value) => value > 0.5);
    expect((last - first) * 0.032).toBeGreaterThan(1.5);
    expect(Math.min(...heard.slice(first, last + 1))).toBeGreaterThan(0.5);
    // Asked all at once by a helper that has heard nothing else, it says the same.
    const again = await start(BINARY).hear(whole);
    expect(again).toEqual(heard.map((value) => expect.closeTo(value, 3)));
  });

  it('tells a finished sentence from one broken off', async () => {
    const helper = start(BINARY);
    const finished = async (words: string) => {
      const answer = await helper.finished(Buffer.concat([say(words), silence(0.2)]));
      console.log('[e2e] finished', answer.toFixed(3), words);
      return answer;
    };
    expect(await finished('I think we should leave at nine tomorrow.')).toBeGreaterThan(0.8);
    expect(await finished('I think we should leave at, um,')).toBeLessThan(0.2);
  });
});
