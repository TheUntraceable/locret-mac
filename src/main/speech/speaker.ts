import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { type ExportResult, type Id, type SpeechChunk, type SpeechSource, VOICE_FORMAT } from '../../shared/types';
import { AppError } from '../errors';
import type { ModelRecord } from '../models/registry';
import { writePrivateFile } from '../private-files';
import { pace, stretch, stretchFor } from './pace';
import { lengths, nextPassage } from './spoken-text';
import type { VoiceProcess, VoiceSetup } from './voice-helper';
import { type VoiceStore, wavHeader } from './voices';

export interface SpeakerOptions {
  voices: Pick<VoiceStore, 'clips' | 'list'>;
  models: { records(): ModelRecord[]; modelsRoot: string };
  replies: {
    replyText(messageId: Id): { chatId: Id; content: string; finished: boolean; private: boolean };
  };
  autoLock: { hold(): () => void };
  open: (setup: VoiceSetup) => VoiceProcess;
  /** Against the owner's own pace. */
  speed: () => number;
  /** How long the voice model stays in memory with nothing to say. */
  idleMs?: number;
  /** How long a page may go without asking for more before reading is taken to be over. */
  abandonedMs?: number;
  pollMs?: number;
}

interface Speech {
  id: Id;
  source: SpeechSource;
  /** Made into a file by main, not pulled by the page. */
  saving: boolean;
  /** Null for the sample line. */
  chatId: Id | null;
  /** How far into the reply's Markdown has been said. */
  from: number;
  queue: { text: string; pauseMs: number }[];
  over: boolean;
  asking: boolean;
  /** Null while a save waits for the owner to say where it goes. */
  releaseLock: (() => void) | null;
  abandoned: NodeJS.Timeout | null;
}

const SAMPLE = 'This is how I sound when Locret reads a reply aloud. Every word of it is made on this Mac.';
const BYTES_PER_MS = (VOICE_FORMAT.sampleRate * 2) / 1000;

/**
 * Reads replies aloud in the owner's voice, one thing at a time. The page pulls the sound a passage ahead of
 * what it plays, so a reply is spoken while it is still being written, and stopping wastes nothing. Nothing
 * is stored: text goes to the helper, sound comes back, and both are gone once played. The one exception is a
 * reply the owner asks to save, which takes its turn here like any other and ends as one file.
 *
 * The helper has seen the text, so it is killed at lock, when a sealed or incognito chat it read from
 * closes, when the recordings or the model change, and after a while with nothing to say.
 */
export class Speaker {
  #speech: Speech | null = null;
  #voice: VoiceProcess | null = null;
  /** How fast the owner speaks, over all their recordings. */
  #ownPace: number | null = null;
  #idle: NodeJS.Timeout | null = null;
  /** The sealed or incognito chat the helper has read from, whose text goes when that chat does. */
  #privateChat: Id | null = null;

  constructor(private readonly options: SpeakerOptions) {}

  start(source: SpeechSource): { speechId: Id } {
    const reply = 'messageId' in source ? this.options.replies.replyText(source.messageId) : null;
    if (this.#speech) this.#end(this.#speech);
    this.#readyFor(reply);
    const speech = newSpeech(source, reply?.chatId ?? null);
    speech.releaseLock = this.options.autoLock.hold();
    this.#speech = speech;
    this.#watch(speech);
    return { speechId: speech.id };
  }

  async next(speechId: Id): Promise<SpeechChunk | null> {
    const speech = this.#speech;
    if (!speech || speech.id !== speechId || speech.over) return null;
    if (speech.asking) throw new AppError('busy', 'The next part is already being made');
    if (speech.abandoned) clearTimeout(speech.abandoned);
    try {
      const samples = await this.#nextSamples(speech);
      if (samples) return { samples };
      this.#end(speech);
      return null;
    } catch (error) {
      // Stopping is what made it fail.
      if (speech.over) return null;
      this.#end(speech);
      throw error;
    } finally {
      this.#watch(speech);
    }
  }

  /**
   * Writes a finished reply, as it would be read aloud, to the WAV file `choosePath` answers with (null when the
   * owner cancels). The file is written once, whole, so a save that was ended leaves nothing behind.
   */
  async save(messageId: Id, choosePath: (defaultName: string) => Promise<string | null>): Promise<ExportResult> {
    const reply = this.options.replies.replyText(messageId);
    if (!reply.finished) throw new AppError('busy', 'Wait until the reply is finished, then save it.');
    if (this.#speech) this.#end(this.#speech);
    const speech = { ...newSpeech({ messageId }, reply.chatId), saving: true };
    this.#speech = speech;
    try {
      const path = await choosePath(audioFileName(new Date()));
      // The vault may have locked while the dialog was open.
      if (path === null || speech.over) return { status: 'cancelled' };
      speech.releaseLock = this.options.autoLock.hold();
      this.#readyFor(reply);
      const passages: Uint8Array[] = [];
      for (;;) {
        const samples = await this.#nextSamples(speech);
        if (speech.over) return { status: 'cancelled' };
        if (!samples) break;
        passages.push(samples);
      }
      if (passages.length === 0) throw new AppError('invalid-request', 'There is nothing in this reply to say.');
      const bytes = passages.reduce((sum, { byteLength }) => sum + byteLength, 0);
      writePrivateFile(path, Buffer.concat([wavHeader(bytes), ...passages]));
      return { status: 'saved', fileName: basename(path) };
    } catch (error) {
      if (speech.over) return { status: 'cancelled' };
      throw error;
    } finally {
      this.#end(speech);
    }
  }

  cancelSave(): void {
    if (this.#speech?.saving) this.#end(this.#speech);
  }

  /** Whether there is a voice model, and a voice for it. */
  canSpeak(): boolean {
    return this.#model() !== undefined && this.options.voices.list().length > 0;
  }

  /** Stopping something already over is not an error: the click and the end can cross. */
  stop(speechId: Id): void {
    if (this.#speech?.id === speechId) this.#end(this.#speech);
  }

  /** A chat is being deleted or closed. */
  chatEnded(chatId: Id): void {
    if (this.#privateChat === chatId) this.reset();
    else if (this.#speech?.chatId === chatId) this.#end(this.#speech);
  }

  /** The voice in memory no longer matches the recordings or the installed model. */
  modelsChanged(): void {
    if (this.#voice && !this.#model()) this.reset();
  }

  /** Ends what is being said and wipes the helper. Registered with vault.onLock, and run at quit. */
  reset(): void {
    if (this.#speech) this.#end(this.#speech);
    this.#wipe();
  }

  #wipe(): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
    this.#privateChat = null;
    this.#voice?.kill();
    this.#voice = null;
  }

  #model(): ModelRecord | undefined {
    return this.options.models.records().find((record) => record.kind === 'voice');
  }

  /** Before a reply is read: a helper that has read one private chat never goes on to another. */
  #readyFor(reply: { chatId: Id; private: boolean } | null): void {
    if (reply?.private && this.#privateChat !== null && this.#privateChat !== reply.chatId) this.#wipe();
    this.#ready();
    if (reply?.private) this.#privateChat = reply.chatId;
  }

  /** The helper, started if need be; it loads while the first words are still being written. */
  #ready(): VoiceProcess {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
    if (this.#voice && !this.#voice.dead) return this.#voice;
    const model = this.#model();
    if (!model) throw new AppError('unavailable', 'Download the voice model in Settings › Voice first.');
    const { clips, chosen } = this.options.voices.clips();
    if (clips.length === 0) throw new AppError('unavailable', 'Record your voice in Settings › Voice first.');
    const paces = clips.flatMap(({ samples, transcript }) => pace(int16(samples), transcript) ?? []);
    this.#ownPace = paces.length > 0 ? paces.reduce((sum, value) => sum + value, 0) / paces.length : null;
    this.#voice = this.options.open({
      model: `${this.options.models.modelsRoot}/${model.dir}`,
      clips,
      chosen: Math.max(0, chosen),
    });
    return this.#voice;
  }

  /** The next passage as it is heard, at the owner's pace and with the pause after it; null once there is no more. */
  async #nextSamples(speech: Speech): Promise<Uint8Array | null> {
    speech.asking = true;
    try {
      const passage = await this.#nextPassage(speech);
      if (!passage || speech.over) return null;
      const said = int16(await this.#ready().speak(passage.text));
      if (speech.over) return null;
      const longer = stretchFor(pace(said, passage.text), this.#ownPace, this.options.speed());
      const samples = stretch(said, longer);
      const pause = Math.round(passage.pauseMs * BYTES_PER_MS * 0.5) * 2;
      const padded = new Uint8Array(samples.byteLength + pause);
      padded.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
      return padded;
    } finally {
      speech.asking = false;
    }
  }

  /** The next thing to say, waiting for it to be written; null at the end of the reply. */
  async #nextPassage(speech: Speech): Promise<{ text: string; pauseMs: number } | null> {
    const { source } = speech;
    for (;;) {
      if (speech.over) return null;
      const queued = speech.queue.shift();
      if (queued) return queued;
      if (!('messageId' in source)) return null;
      const { content, finished } = this.options.replies.replyText(source.messageId);
      const passage = nextPassage(content, speech.from, finished);
      if (passage) {
        speech.from = passage.next;
        const pieces = lengths(passage.text);
        speech.queue = pieces.map((text, index) => ({
          text,
          pauseMs: index === pieces.length - 1 ? passage.pauseMs : 0,
        }));
        continue;
      }
      if (finished) return null;
      await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 100));
    }
  }

  // Reading holds auto-lock off, so a page that stops asking must not hold it off for good.
  #watch(speech: Speech): void {
    if (speech.over) return;
    if (speech.abandoned) clearTimeout(speech.abandoned);
    speech.abandoned = setTimeout(() => this.#end(speech), this.options.abandonedMs ?? 60_000);
  }

  #end(speech: Speech): void {
    if (speech.over) return;
    speech.over = true;
    speech.queue = [];
    if (speech.abandoned) clearTimeout(speech.abandoned);
    speech.releaseLock?.();
    if (this.#speech === speech) this.#speech = null;
    if (speech.asking) this.#voice?.stop();
    if (this.#idle) clearTimeout(this.#idle);
    // Not reset(): a save may by then be waiting for the owner to say where it goes.
    this.#idle = setTimeout(() => this.#wipe(), this.options.idleMs ?? 120_000);
  }
}

const newSpeech = (source: SpeechSource, chatId: Id | null): Speech => ({
  id: randomUUID(),
  source,
  saving: false,
  chatId,
  from: 0,
  queue: 'sample' in source ? lengths(SAMPLE).map((text) => ({ text, pauseMs: 0 })) : [],
  over: false,
  asking: false,
  releaseLock: null,
  abandoned: null,
});

function audioFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `Locret reply ${date} ${pad(now.getHours())}${pad(now.getMinutes())}.wav`;
}

/** Bytes as samples. They are copied, as they may start at an odd place in a larger buffer. */
const int16 = (bytes: Uint8Array) => new Int16Array(bytes.slice(0, bytes.byteLength & ~1).buffer);
