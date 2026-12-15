import { randomUUID } from 'node:crypto';
import { type Id, type SpeechChunk, type SpeechSource, VOICE_FORMAT } from '../../shared/types';
import { AppError } from '../errors';
import type { ModelRecord } from '../models/registry';
import { pace, stretch, stretchFor } from './pace';
import { lengths, nextPassage } from './spoken-text';
import type { VoiceProcess, VoiceSetup } from './voice-helper';
import type { VoiceStore } from './voices';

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
  /** Null for the sample line. */
  chatId: Id | null;
  /** How far into the reply's Markdown has been said. */
  from: number;
  queue: { text: string; pauseMs: number }[];
  over: boolean;
  asking: boolean;
  releaseLock: () => void;
  abandoned: NodeJS.Timeout | null;
}

const SAMPLE = 'This is how I sound when Locret reads a reply aloud. Every word of it is made on this Mac.';
const BYTES_PER_MS = (VOICE_FORMAT.sampleRate * 2) / 1000;

/**
 * Reads replies aloud in the owner's voice, one thing at a time. The page pulls the sound a passage ahead of
 * what it plays, so a reply is spoken while it is still being written, and stopping wastes nothing. Nothing
 * is stored: text goes to the helper, sound comes back, and both are gone once played.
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
    if (reply?.private && this.#privateChat !== null && this.#privateChat !== reply.chatId) this.reset();
    this.#ready();
    if (reply?.private) this.#privateChat = reply.chatId;
    const speech: Speech = {
      id: randomUUID(),
      source,
      chatId: reply?.chatId ?? null,
      from: 0,
      queue: reply ? [] : lengths(SAMPLE).map((text) => ({ text, pauseMs: 0 })),
      over: false,
      asking: false,
      releaseLock: this.options.autoLock.hold(),
      abandoned: null,
    };
    this.#speech = speech;
    this.#watch(speech);
    return { speechId: speech.id };
  }

  async next(speechId: Id): Promise<SpeechChunk | null> {
    const speech = this.#speech;
    if (!speech || speech.id !== speechId || speech.over) return null;
    if (speech.asking) throw new AppError('busy', 'The next part is already being made');
    speech.asking = true;
    if (speech.abandoned) clearTimeout(speech.abandoned);
    try {
      const passage = await this.#nextPassage(speech);
      if (!passage || speech.over) {
        this.#end(speech);
        return null;
      }
      const said = int16(await this.#ready().speak(passage.text));
      if (speech.over) return null;
      const longer = stretchFor(pace(said, passage.text), this.#ownPace, this.options.speed());
      const samples = stretch(said, longer);
      const pause = Math.round(passage.pauseMs * BYTES_PER_MS * 0.5) * 2;
      const padded = new Uint8Array(samples.byteLength + pause);
      padded.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
      return { samples: padded };
    } catch (error) {
      // Stopping is what made it fail.
      if (speech.over) return null;
      this.#end(speech);
      throw error;
    } finally {
      speech.asking = false;
      this.#watch(speech);
    }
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
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
    this.#privateChat = null;
    this.#voice?.kill();
    this.#voice = null;
  }

  #model(): ModelRecord | undefined {
    return this.options.models.records().find((record) => record.kind === 'voice');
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
    speech.releaseLock();
    if (this.#speech === speech) this.#speech = null;
    if (speech.asking) this.#voice?.stop();
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.reset(), this.options.idleMs ?? 120_000);
  }
}

/** Bytes as samples. They are copied, as they may start at an odd place in a larger buffer. */
const int16 = (bytes: Uint8Array) => new Int16Array(bytes.slice(0, bytes.byteLength & ~1).buffer);
