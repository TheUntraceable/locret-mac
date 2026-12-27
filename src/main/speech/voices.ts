import { randomUUID } from 'node:crypto';
import { DEFAULT_MANNER, type Id, VOICE_FORMAT, VOICE_LIMITS, type VoiceRecording } from '../../shared/types';
import { storedAudioSeconds } from '../chat/attachments';
import { AppError } from '../errors';
import type { VaultDatabase } from '../vault/database';

const MANNER_KEY = 'spoken_manner';

/** The owner's recordings of their own voice, kept in the vault with the words said in each. */
export class VoiceStore {
  constructor(private readonly db: () => VaultDatabase) {}

  /** How replies read aloud are to be worded. */
  manner(): string {
    const row = this.db().prepare('SELECT value FROM meta WHERE key = ?').get(MANNER_KEY) as
      | { value: string }
      | undefined;
    return row?.value ?? DEFAULT_MANNER;
  }

  setManner(text: string): string {
    this.db()
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(MANNER_KEY, text);
    return text;
  }

  list(): VoiceRecording[] {
    const rows = this.db()
      .prepare('SELECT id, transcript, seconds, created_at, chosen FROM voice_recordings ORDER BY created_at, rowid')
      .all() as { id: Id; transcript: string; seconds: number; created_at: number; chosen: number }[];
    return rows.map(({ created_at, chosen, ...row }) => ({ ...row, createdAt: created_at, chosen: chosen === 1 }));
  }

  add(bytes: Uint8Array, transcript: string): VoiceRecording[] {
    const words = transcript.replace(/\s+/g, ' ').trim();
    if (!words) throw new AppError('invalid-request', 'A recording needs the words that are said in it');
    if (words.length > VOICE_LIMITS.transcriptChars) {
      throw new AppError('invalid-request', `Keep the words to ${VOICE_LIMITS.transcriptChars} characters`);
    }
    const raw = storedAudioSeconds(bytes, VOICE_FORMAT);
    if (raw === null || raw > VOICE_LIMITS.rawSeconds) {
      throw new AppError('invalid-request', 'That isn’t a recording Locret can use');
    }
    const samples = tidy(readSamples(bytes));
    const seconds = (samples?.length ?? 0) / VOICE_FORMAT.sampleRate;
    if (!samples || seconds < VOICE_LIMITS.minSeconds) {
      throw new AppError('invalid-request', 'Not enough speech was heard in that. Try again, a little louder.');
    }
    if (seconds > VOICE_LIMITS.maxSeconds) {
      throw new AppError(
        'invalid-request',
        `That is ${Math.round(seconds)} seconds of speech. Keep each recording under ${VOICE_LIMITS.maxSeconds}; about ten is best.`,
      );
    }
    const db = this.db();
    db.transaction(() => {
      const { count } = db.prepare('SELECT count(*) AS count FROM voice_recordings').get() as { count: number };
      if (count >= VOICE_LIMITS.recordings) {
        throw new AppError('invalid-request', `There are already ${count} recordings. Delete one first.`);
      }
      db.prepare(
        'INSERT INTO voice_recordings (id, transcript, seconds, created_at, chosen, audio) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(randomUUID(), words, seconds, Date.now(), count === 0 ? 1 : 0, writeWav(samples));
    })();
    return this.list();
  }

  choose(id: Id): VoiceRecording[] {
    const db = this.db();
    this.#require(id);
    db.transaction(() => {
      db.prepare('UPDATE voice_recordings SET chosen = 0 WHERE chosen = 1').run();
      db.prepare('UPDATE voice_recordings SET chosen = 1 WHERE id = ?').run(id);
    })();
    return this.list();
  }

  /** Deleting the chosen one leaves the oldest of the rest chosen. */
  delete(id: Id): VoiceRecording[] {
    const db = this.db();
    this.#require(id);
    db.transaction(() => {
      db.prepare('DELETE FROM voice_recordings WHERE id = ?').run(id);
      const rest = this.list();
      if (rest[0] && !rest.some((recording) => recording.chosen)) this.choose(rest[0].id);
    })();
    return this.list();
  }

  audio(id: Id): Uint8Array {
    return this.#require(id);
  }

  /** Everything the voice helper is given: bare samples, oldest first, and which one is chosen. */
  clips(): { clips: { samples: Buffer; transcript: string }[]; chosen: number } {
    const list = this.list();
    return {
      clips: list.map(({ id, transcript }) => ({
        samples: this.#require(id).subarray(VOICE_FORMAT.headerBytes),
        transcript,
      })),
      chosen: list.findIndex((recording) => recording.chosen),
    };
  }

  #require(id: Id): Buffer {
    const row = this.db().prepare('SELECT audio FROM voice_recordings WHERE id = ?').get(id) as
      | { audio: Buffer }
      | undefined;
    if (!row) throw new AppError('not-found', 'That recording no longer exists');
    return row.audio;
  }
}

function readSamples(wav: Uint8Array): Float32Array {
  const view = new DataView(wav.buffer, wav.byteOffset + VOICE_FORMAT.headerBytes);
  const samples = new Float32Array((wav.byteLength - VOICE_FORMAT.headerBytes) / 2);
  for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 32768;
  return samples;
}

/** What goes before `dataBytes` of samples in a `VOICE_FORMAT` WAV. */
export function wavHeader(dataBytes: number): Buffer {
  const { headerBytes, sampleRate, channels, bitsPerSample } = VOICE_FORMAT;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(headerBytes);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(headerBytes + dataBytes - 8, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

function writeWav(samples: Float32Array): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), index * 2);
  });
  return Buffer.concat([wavHeader(data.length), data]);
}

const SPEECH_LEVEL = 0.1;
const PEAK = 0.89;
/** Quieter than this is an empty room or a muted microphone, whatever is loudest in it. */
const SILENCE = 0.002;

/**
 * A recording as the voice model is best given it, or null when there is no speech in it: silence off both
 * ends, since the model carries on from the last moment it hears, and speech at an even level. The click of
 * the button or key that stopped the recording is off too: carrying on from one, the model drops the ends of lines.
 */
export function tidy(samples: Float32Array, sampleRate: number = VOICE_FORMAT.sampleRate): Float32Array | null {
  const size = Math.round(sampleRate / 50);
  const mean = samples.reduce((sum, sample) => sum + sample, 0) / Math.max(1, samples.length);
  const centred = samples.map((sample) => sample - mean);
  const levels = Array.from({ length: Math.floor(centred.length / size) }, (_, index) => {
    const block = centred.subarray(index * size, (index + 1) * size);
    return Math.sqrt(block.reduce((sum, sample) => sum + sample * sample, 0) / size);
  });
  // Near the loudest, but not the very loudest, which may be a knock on the desk.
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.95)] ?? 0;
  if (loud < SILENCE) return null;
  const speaking = (level: number) => level > loud * 10 ** (-25 / 20);
  const pad = Math.round(sampleRate / 10);
  const [first, last] = speechBlocks(levels.map(speaking));
  if (first === last) return null;
  const start = Math.max(0, first * size - pad);
  const end = Math.min(centred.length, last * size + pad);
  const kept = centred.subarray(start, end);

  const spoken = levels.filter((level) => level > loud * 0.1);
  const level = Math.sqrt(spoken.reduce((sum, value) => sum + value * value, 0) / spoken.length);
  const peak = kept.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
  const gain = Math.min(SPEECH_LEVEL / level, PEAK / peak);
  return kept.map((sample) => sample * gain);
}

/**
 * Where speech starts and ends, in blocks of 20 ms: from the first stretch of sound to the last, leaving out
 * at either end any shorter than a word and well apart from the rest.
 */
function speechBlocks(loud: boolean[]): [number, number] {
  const APART = 8;
  const WORD = 7;
  const stretches: [number, number][] = [];
  loud.forEach((on, index) => {
    if (!on) return;
    const current = stretches.at(-1);
    if (current && index - current[1] < APART) current[1] = index + 1;
    else stretches.push([index, index + 1]);
  });
  const words = stretches.filter(([from, to]) => to - from >= WORD);
  return [words[0]?.[0] ?? 0, words.at(-1)?.[1] ?? 0];
}
