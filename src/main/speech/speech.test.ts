import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MANNER, VOICE_FORMAT, VOICE_LIMITS } from '../../shared/types';
import { storedAudioSeconds } from '../chat/attachments';
import type { ModelRecord } from '../models/registry';
import { modelRecord } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { openMemoryDatabase } from '../vault/database';
import { pace, stretch, stretchFor } from './pace';
import { Speaker, type SpeakerOptions } from './speaker';
import { VoiceHelper, type VoiceProcess, type VoiceSetup } from './voice-helper';
import { tidy, VoiceStore } from './voices';

const RATE = VOICE_FORMAT.sampleRate;

/** A WAV of `quiet` seconds of near silence, `seconds` of a tone at `level`, then near silence again. */
function recording(seconds: number, { quiet = 1, level = 0.05, rate = RATE as number } = {}): Uint8Array {
  const count = Math.round((seconds + 2 * quiet) * rate);
  const wav = Buffer.alloc(44 + count * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(count * 2, 40);
  for (let index = 0; index < count; index++) {
    const at = index / rate;
    const speaking = at >= quiet && at < quiet + seconds;
    wav.writeInt16LE(Math.round(Math.sin(at * 1400) * 32767 * (speaking ? level : 0.0003)), 44 + index * 2);
  }
  return new Uint8Array(wav);
}

describe('VoiceStore', () => {
  const store = () => {
    const db = openMemoryDatabase();
    return new VoiceStore(() => db);
  };

  it('keeps a recording trimmed and levelled, with its words, in the form the helper takes', () => {
    const voices = store();
    const [added] = voices.add(recording(5), '  So, what are   you doing?\n');
    expect(added).toMatchObject({ transcript: 'So, what are you doing?', chosen: true });
    expect(added?.seconds).toBeCloseTo(5.2, 1);
    const audio = voices.audio(added?.id ?? '');
    expect(storedAudioSeconds(audio, VOICE_FORMAT)).toBeCloseTo(5.2, 1);
    const { clips, chosen } = voices.clips();
    expect(chosen).toBe(0);
    expect(clips[0]?.samples.length).toBe(audio.length - 44);
  });

  it('refuses silence, too little or too much speech, missing words and any other kind of file', () => {
    const voices = store();
    expect(() => voices.add(recording(5, { level: 0.0005 }), 'words')).toThrow(/Not enough speech/);
    expect(() => voices.add(recording(1), 'words')).toThrow(/Not enough speech/);
    expect(() => voices.add(recording(VOICE_LIMITS.maxSeconds + 3), 'words')).toThrow(/Keep each recording under/);
    expect(() => voices.add(recording(5), '  ')).toThrow(/needs the words/);
    expect(() => voices.add(recording(5, { rate: 16_000 }), 'words')).toThrow(/isn’t a recording/);
    expect(() => voices.add(new Uint8Array(10), 'words')).toThrow(/isn’t a recording/);
    expect(voices.list()).toEqual([]);
  });

  it('has a manner of its own until the owner writes one, which may be nothing', () => {
    const voices = store();
    expect(voices.manner()).toBe(DEFAULT_MANNER);
    voices.setManner('Say mate.');
    expect(voices.manner()).toBe('Say mate.');
    voices.setManner('');
    expect(voices.manner()).toBe('');
  });

  it('always has exactly one chosen', () => {
    const voices = store();
    for (const words of ['one', 'two', 'three']) voices.add(recording(4), words);
    const chosen = () => voices.list().flatMap((item) => (item.chosen ? [item.transcript] : []));
    expect(chosen()).toEqual(['one']);
    voices.choose(voices.list()[2]?.id ?? '');
    expect(chosen()).toEqual(['three']);
    expect(voices.clips().chosen).toBe(2);
    voices.delete(voices.list()[2]?.id ?? '');
    expect(chosen()).toEqual(['one']);
    expect(() => voices.choose('gone')).toThrow(/no longer exists/);
    for (const item of voices.list()) voices.delete(item.id);
    expect(voices.list()).toEqual([]);
  });

  it('is not thrown by a knock on the desk', () => {
    const samples = new Float32Array(RATE * 6).map((_, index) =>
      index > RATE && index < RATE * 5 ? Math.sin(index / 30) * 0.05 : 0,
    );
    samples.fill(0.9, RATE * 3, RATE * 3 + 200);
    expect((tidy(samples)?.length ?? 0) / RATE).toBeCloseTo(4.2, 1);
  });

  it('leaves out the click that started or stopped it, but not a short last word', () => {
    const at = (second: number, ...spans: [number, number][]) => spans.some(([a, b]) => second > a && second < b);
    const said = (...spans: [number, number][]) =>
      new Float32Array(RATE * 8).map((_, index) =>
        at(index / RATE, ...spans) ? Math.sin(index / 30) * (index > RATE * 7 ? 0.4 : 0.05) : 0,
      );
    const seconds = (samples: Float32Array) => (tidy(samples)?.length ?? 0) / RATE;
    expect(seconds(said([0.1, 0.14], [1, 6], [7.5, 7.56]))).toBeCloseTo(5.2, 1);
    expect(seconds(said([1, 6], [6.4, 6.6]))).toBeCloseTo(5.8, 1);
    expect(tidy(said([2, 2.05], [7.5, 7.56]))).toBeNull();
  });
});

const VOICE_RECORD: ModelRecord = { ...modelRecord('ming', 'Ming', false), kind: 'voice' };

class FakeVoice implements VoiceProcess {
  dead = false;
  readonly said: string[] = [];
  stops = 0;
  /** While set, lines wait to be released or stopped. */
  held: { resolve: (samples: Uint8Array) => void; reject: (error: Error) => void } | null = null;
  holding = false;
  /** What each line sounds like, by its place among those said. */
  sound = (line: number) => new Uint8Array([line * 2 + 1, line * 2 + 2]);
  constructor(readonly setup: VoiceSetup) {}
  speak(text: string): Promise<Uint8Array> {
    this.said.push(text);
    if (!this.holding) return Promise.resolve(this.sound(this.said.length - 1));
    return new Promise((resolve, reject) => {
      this.held = { resolve, reject };
    });
  }
  stop() {
    this.stops++;
    this.held?.reject(new Error('stopped'));
  }
  kill() {
    this.dead = true;
    this.held?.reject(new Error('killed'));
  }
}

describe('pace', () => {
  const tone = (seconds: number, hz = 200) =>
    Int16Array.from({ length: Math.round(RATE * seconds) }, (_, i) => Math.sin((i * 2 * Math.PI * hz) / RATE) * 9000);
  const crossings = (samples: Int16Array) =>
    samples.reduce((sum, sample, i) => sum + (sample >= 0 && (samples[i - 1] ?? 0) < 0 ? 1 : 0), 0);

  it('counts letters against speech, not the silence around it', () => {
    const samples = new Int16Array(RATE * 4);
    samples.set(tone(2), RATE);
    expect(pace(samples, 'abcde fghij, klmno pqrst!')).toBeCloseTo(10, 0);
    expect(pace(samples, 'Yes.')).toBeNull();
    expect(pace(new Int16Array(RATE), 'abcde fghij')).toBeNull();
  });

  it('slows only what was rushed, then applies the speed asked for', () => {
    expect(stretchFor(20, 15, 1)).toBeCloseTo(1.333, 2);
    expect(stretchFor(12, 15, 1)).toBe(1);
    expect(stretchFor(null, 15, 0.8)).toBe(1.25);
    expect(stretchFor(60, 15, 1)).toBe(1.5);
    expect(stretchFor(15, 15, 1.15)).toBeCloseTo(0.87, 2);
  });

  it('makes speech longer without changing its pitch or its level', () => {
    const before = tone(2);
    const after = stretch(before, 1.3);
    expect(after.length / RATE).toBeCloseTo(2.6, 2);
    expect(crossings(after) / 2.6).toBeCloseTo(200, -1);
    const level = (samples: Int16Array) => Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
    expect(level(after) / level(before)).toBeCloseTo(1, 1);
    expect(stretch(before, 1)).toBe(before);
  });
});

describe('Speaker', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup(options: Partial<SpeakerOptions> = {}) {
    const voices: FakeVoice[] = [];
    const reply = { chatId: 'c1', content: 'That makes sense. ', finished: true, private: false };
    const models = [VOICE_RECORD];
    let holds = 0;
    const speaker = new Speaker({
      voices: { clips: () => ({ clips: [{ samples: Buffer.alloc(2), transcript: 'hi' }], chosen: 0 }), list: () => [] },
      speed: () => 1,
      models: { records: () => models, modelsRoot: '/models' },
      replies: { replyText: () => ({ ...reply }) },
      autoLock: {
        hold: () => {
          holds++;
          return () => void holds--;
        },
      },
      open: (given) => {
        const voice = new FakeVoice(given);
        voices.push(voice);
        return voice;
      },
      ...options,
    });
    return { speaker, voices, reply, models, holds: () => holds };
  }

  it('reads a reply while it is being written, and ends when it does', async () => {
    const { speaker, voices, reply, holds } = setup();
    reply.finished = false;
    const { speechId } = speaker.start({ messageId: 'm' });
    expect(voices[0]?.setup).toMatchObject({ model: '/models/ming', chosen: 0 });
    expect(holds()).toBe(1);
    expect(await speaker.next(speechId)).toEqual({ samples: new Uint8Array([1, 2]) });

    const waiting = speaker.next(speechId);
    await vi.advanceTimersByTimeAsync(500);
    expect(voices[0]?.said).toEqual(['That makes sense.']);
    reply.content += 'And here is one more thing, with 3 parts.';
    reply.finished = true;
    await vi.advanceTimersByTimeAsync(200);
    // The end of a paragraph is followed by silence.
    expect((await waiting)?.samples.length).toBeGreaterThan(20_000);
    expect(voices[0]?.said[1]).toBe('And here is one more thing, with three parts.');

    expect(await speaker.next(speechId)).toBeNull();
    expect(holds()).toBe(0);
    expect(await speaker.next(speechId)).toBeNull();
  });

  it('stops at once, even part way through a line, and lets the next thing start', async () => {
    const { speaker, voices, holds } = setup();
    const first = speaker.start({ messageId: 'm' });
    const voice = voices[0] as FakeVoice;
    voice.holding = true;
    const line = speaker.next(first.speechId);
    await vi.advanceTimersByTimeAsync(0);
    speaker.stop(first.speechId);
    expect(await line).toBeNull();
    expect(voice.stops).toBe(1);
    expect(holds()).toBe(0);

    voice.holding = false;
    const second = speaker.start({ sample: true });
    expect(await speaker.next(second.speechId)).not.toBeNull();
    expect(voices).toHaveLength(1);
    expect(await speaker.next(first.speechId)).toBeNull();
    // A late stop of the first does nothing to the second.
    speaker.stop(first.speechId);
    expect(holds()).toBe(1);
  });

  it('wipes the helper at lock, and after a while with nothing to say', async () => {
    const { speaker, voices, holds } = setup({ idleMs: 1000 });
    const { speechId } = speaker.start({ messageId: 'm' });
    speaker.reset();
    expect(voices[0]?.dead).toBe(true);
    expect(holds()).toBe(0);
    expect(await speaker.next(speechId)).toBeNull();

    const again = speaker.start({ messageId: 'm' });
    expect(voices).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(voices[1]?.dead).toBe(false);
    speaker.stop(again.speechId);
    await vi.advanceTimersByTimeAsync(999);
    expect(voices[1]?.dead).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(voices[1]?.dead).toBe(true);
  });

  it('does not hold off auto-lock for a page that stopped asking', async () => {
    const { speaker, holds } = setup({ abandonedMs: 1000 });
    const { speechId } = speaker.start({ messageId: 'm' });
    await speaker.next(speechId);
    expect(holds()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(holds()).toBe(0);
  });

  it('wipes the helper when a sealed or incognito chat it read from closes, and only stops for any other', async () => {
    const { speaker, voices, reply } = setup();
    speaker.start({ messageId: 'm' });
    speaker.chatEnded('other');
    speaker.chatEnded('c1');
    expect(voices[0]?.dead).toBe(false);

    reply.private = true;
    const { speechId } = speaker.start({ messageId: 'm' });
    await speaker.next(speechId);
    speaker.stop(speechId);
    expect(voices[0]?.dead).toBe(false);
    speaker.chatEnded('c1');
    expect(voices[0]?.dead).toBe(true);
  });

  it('says what is missing, holding nothing', () => {
    const none = setup({ voices: { clips: () => ({ clips: [], chosen: -1 }), list: () => [] } });
    expect(() => none.speaker.start({ sample: true })).toThrow(/Record your voice/);
    expect(none.holds()).toBe(0);
    const { speaker, models, voices } = setup();
    speaker.start({ sample: true });
    models.length = 0;
    speaker.modelsChanged();
    expect(voices[0]?.dead).toBe(true);
    expect(() => speaker.start({ sample: true })).toThrow(/Download the voice model/);
  });

  describe('saving a reply as audio', () => {
    const tempDir = tempDirs();
    const REPLY = 'That makes sense to me.\n\n```\ncode\n```\n\nHere is the second thing I wanted to say. And a third.';

    /** A folder to save into, and a dialog that answers with a file in it. */
    function place() {
      const dir = tempDir();
      return { files: () => readdirSync(dir), dialog: async (name: string) => join(dir, name), dir };
    }

    it('writes one WAV of exactly what reading it aloud yields, passage after passage', async () => {
      const open = (given: VoiceSetup) => {
        const voice = new FakeVoice(given);
        // Long enough to be slowed.
        voice.sound = (line) => new Uint8Array(new Int16Array(5000).fill(1000 * (line + 1)).buffer);
        return voice;
      };
      const read = setup({ open, speed: () => 0.8 });
      read.reply.content = REPLY;
      const { speechId } = read.speaker.start({ messageId: 'm' });
      const passages: Uint8Array[] = [];
      for (let chunk = await read.speaker.next(speechId); chunk; chunk = await read.speaker.next(speechId)) {
        passages.push(chunk.samples);
      }
      expect(passages.length).toBeGreaterThan(1);

      vi.setSystemTime(new Date(2026, 11, 27, 21, 30));
      const saved = setup({ open, speed: () => 0.8 });
      saved.reply.content = REPLY;
      const { dir, files, dialog } = place();
      const fileName = 'Locret reply 2026-12-27 2130.wav';
      expect(await saved.speaker.save('m', dialog)).toEqual({ status: 'saved', fileName });
      expect(files()).toEqual([fileName]);
      const wav = readFileSync(join(dir, fileName));
      expect(wav.subarray(VOICE_FORMAT.headerBytes).equals(Buffer.concat(passages))).toBe(true);
      expect(storedAudioSeconds(wav, VOICE_FORMAT)).toBeCloseTo((wav.length - VOICE_FORMAT.headerBytes) / 2 / RATE, 5);
      expect(saved.holds()).toBe(0);
    });

    it('makes no sound and writes nothing when the dialog is cancelled', async () => {
      const { speaker, voices, holds } = setup();
      let held = -1;
      const cancelled = speaker.save('m', async () => {
        held = holds();
        return null;
      });
      expect(await cancelled).toEqual({ status: 'cancelled' });
      expect(held).toBe(0);
      expect(voices).toHaveLength(0);
    });

    it('writes nothing after a lock, part way through or while the dialog is open', async () => {
      const { speaker, voices, reply, holds } = setup();
      const { files, dialog } = place();
      reply.content = REPLY;
      speaker.start({ messageId: 'm' });
      const voice = voices[0] as FakeVoice;
      voice.sound = (line) => {
        voice.holding = true;
        return new Uint8Array([line, line]);
      };
      const saving = speaker.save('m', dialog);
      await vi.advanceTimersByTimeAsync(0);
      expect(voice.said).toHaveLength(2);
      expect(holds()).toBe(1);
      speaker.reset();
      expect(holds()).toBe(0);
      expect(await saving).toEqual({ status: 'cancelled' });
      expect(voice.dead).toBe(true);

      const late = speaker.save('m', async (name) => {
        speaker.reset();
        return dialog(name);
      });
      expect(await late).toEqual({ status: 'cancelled' });
      expect(voices).toHaveLength(1);

      // Just as the last of the sound comes back.
      speaker.start({ messageId: 'm' });
      const next = voices[1] as FakeVoice;
      next.sound = (line) => {
        next.holding = line === 1;
        return new Uint8Array([line, line]);
      };
      const crossing = speaker.save('m', dialog);
      await vi.advanceTimersByTimeAsync(0);
      expect(next.said).toHaveLength(3);
      next.held?.resolve(new Uint8Array([9, 9]));
      speaker.reset();
      expect(await crossing).toEqual({ status: 'cancelled' });
      expect(holds()).toBe(0);
      expect(files()).toEqual([]);
    });

    it('gives way to reading aloud, and ends it in turn', async () => {
      const { speaker, voices, holds } = setup();
      const { files, dialog } = place();
      const first = speaker.start({ messageId: 'm' });
      const voice = voices[0] as FakeVoice;
      voice.holding = true;
      const saving = speaker.save('m', dialog);
      expect(await speaker.next(first.speechId)).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(voice.said).toHaveLength(1);

      const second = speaker.start({ messageId: 'm' });
      expect(await saving).toEqual({ status: 'cancelled' });
      expect(voice.stops).toBe(1);
      expect(files()).toEqual([]);
      expect(holds()).toBe(1);
      voice.holding = false;
      expect(await speaker.next(second.speechId)).not.toBeNull();
      // Only a save is cancelled by this.
      speaker.cancelSave();
      expect(holds()).toBe(1);
    });

    it('stops when asked to', async () => {
      const { speaker, voices, holds } = setup();
      const { files, dialog } = place();
      speaker.start({ messageId: 'm' });
      (voices[0] as FakeVoice).holding = true;
      const saving = speaker.save('m', dialog);
      await vi.advanceTimersByTimeAsync(0);
      speaker.cancelSave();
      expect(await saving).toEqual({ status: 'cancelled' });
      expect(holds()).toBe(0);
      expect(files()).toEqual([]);
      speaker.cancelSave();
    });

    it('refuses a reply still being written, and one with nothing to say', async () => {
      const { speaker, reply, holds } = setup();
      const { files, dialog } = place();
      reply.finished = false;
      await expect(speaker.save('m', dialog)).rejects.toThrow(/finished/);
      reply.finished = true;
      reply.content = '```\ncode\n```';
      await expect(speaker.save('m', dialog)).rejects.toThrow(/nothing in this reply/);
      expect(files()).toEqual([]);
      expect(holds()).toBe(0);
    });

    it('waits at the dialog for as long as the owner takes, though the helper is wiped meanwhile', async () => {
      const { speaker, voices, holds } = setup({ idleMs: 1000 });
      const { dialog } = place();
      speaker.start({ messageId: 'm' });
      const saving = speaker.save('m', async (name) => {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        expect(voices[0]?.dead).toBe(true);
        expect(holds()).toBe(0);
        return dialog(name);
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(await saving).toMatchObject({ status: 'saved' });
      expect(voices).toHaveLength(2);
    });

    it('wipes the helper when the sealed or incognito chat it saved from closes, and before another is read', async () => {
      const { speaker, voices, reply } = setup();
      const { dialog } = place();
      reply.private = true;
      await speaker.save('m', dialog);
      expect(voices[0]?.dead).toBe(false);
      reply.chatId = 'c2';
      await speaker.save('m', dialog);
      expect(voices[0]?.dead).toBe(true);
      expect(voices[1]?.dead).toBe(false);
      speaker.chatEnded('c1');
      expect(voices[1]?.dead).toBe(false);
      speaker.chatEnded('c2');
      expect(voices[1]?.dead).toBe(true);
    });
  });
});

describe('VoiceHelper', () => {
  const tempDir = tempDirs();
  const helpers: VoiceHelper[] = [];
  afterEach(() => {
    for (const helper of helpers.splice(0)) helper.kill();
  });

  /** A stand-in that checks its arguments, environment and recordings, then answers each line with its own text. */
  function open(behaviour = ''): VoiceHelper {
    const binary = join(tempDir(), 'fake-voice');
    writeFileSync(
      binary,
      `#!${process.execPath}
const keys = Object.keys(process.env).filter((key) => key !== '__CF_USER_TEXT_ENCODING');
let data = Buffer.alloc(0), opened = false;
const reply = (header, body = Buffer.alloc(0)) => {
  const bytes = Buffer.concat([Buffer.from(JSON.stringify({ ...header, bytes: body.length }) + '\\n'), body]);
  // In two pieces, so the reader must put a reply back together.
  process.stdout.write(bytes.subarray(0, 9));
  setTimeout(() => process.stdout.write(bytes.subarray(9)), 5);
};
process.stdin.on('data', (chunk) => {
  data = Buffer.concat([data, chunk]);
  for (;;) {
    const newline = data.indexOf(10);
    if (newline === -1) return;
    const request = JSON.parse(data.toString('utf8', 0, newline));
    const size = (request.clips ?? []).reduce((sum, clip) => sum + clip.bytes, 0);
    if (data.length < newline + 1 + size) return;
    const body = data.subarray(newline + 1, newline + 1 + size);
    data = data.subarray(newline + 1 + size);
    ${behaviour}
    if (request.op === 'open') {
      opened = process.argv.length === 2 && keys.length === 0 && body.toString() === 'abcdef';
      reply(opened ? { ok: true } : { error: 'bad start' });
    } else if (request.op === 'speak') reply({ id: request.id }, Buffer.from(request.text));
  }
});
`,
      { mode: 0o755 },
    );
    const clips = ['abcd', 'ef'].map((samples) => ({ samples: Buffer.from(samples), transcript: 'héllo\n' }));
    const helper = new VoiceHelper(binary, { model: '/m', clips, chosen: 1 });
    helpers.push(helper);
    return helper;
  }
  const said = (samples: Uint8Array) => Buffer.from(samples).toString();

  it('hands over the recordings, then answers line after line, with no arguments or environment', async () => {
    const helper = open();
    expect(said(await helper.speak('First line\nof it'))).toBe('First line\nof it');
    expect(said(await helper.speak('é'.repeat(100_000)))).toBe('é'.repeat(100_000));
  });

  it('fails what it was asked when it dies, speaks nonsense or cannot load the model', async () => {
    const dies = open(`if (request.op === 'speak') process.exit(1);`);
    await expect(dies.speak('x')).rejects.toThrow(/stopped unexpectedly/);
    expect(dies.dead).toBe(true);
    await expect(dies.speak('x')).rejects.toThrow(/stopped unexpectedly/);
    await expect(open(`process.stdout.write('nonsense\\n');`).speak('x')).rejects.toThrow(/stopped unexpectedly/);
    await expect(open(`reply({ error: 'no' }); continue;`).speak('x')).rejects.toThrow(/could not be loaded/);
  });

  it('never asks for a line that was stopped while the model was loading', async () => {
    const helper = open();
    const line = helper.speak('x');
    helper.stop();
    await expect(line).rejects.toThrow('Stopped');
  });
});
