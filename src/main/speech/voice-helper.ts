import { AppError } from '../errors';
import { HelperChannel, type HelperReply } from '../helper-channel';

export interface VoiceClip {
  samples: Uint8Array;
  transcript: string;
}

export interface VoiceSetup {
  /** The voice model's directory. */
  model: string;
  clips: VoiceClip[];
  /** Index of the clip whose manner is imitated. */
  chosen: number;
}

/** What `Speaker` needs of the helper; tests give it one that makes no sound. */
export interface VoiceProcess {
  /** Samples for one length of text. Rejects if it is stopped or the helper is killed. */
  speak(text: string): Promise<Uint8Array>;
  /** Gives up on what is being said; its `speak` rejects. */
  stop(): void;
  kill(): void;
  readonly dead: boolean;
}

/** Reading the weights takes a second or two; the first ever start also compiles the GPU shaders. */
const OPEN_TIMEOUT_MS = 120_000;
const SPEAK_TIMEOUT_MS = 90_000;

/**
 * native/locret-voice, kept running between lines because its model is slow to load and holds 3 GB. Killing it is
 * what wipes it.
 */
export class VoiceHelper implements VoiceProcess {
  readonly #channel: HelperChannel;
  readonly #opened: Promise<HelperReply>;
  #lines = 0;
  #stops = 0;

  constructor(binary: string, setup: VoiceSetup) {
    this.#channel = new HelperChannel(binary, 'The voice stopped unexpectedly. Try again.');
    const clips = setup.clips.map(({ samples, transcript }) => ({ bytes: samples.byteLength, text: transcript }));
    this.#opened = this.#channel.ask(
      { op: 'open', model: setup.model, chosen: setup.chosen, clips },
      OPEN_TIMEOUT_MS,
      setup.clips.map(({ samples }) => samples),
    );
    this.#opened.catch(() => {});
  }

  get dead(): boolean {
    return this.#channel.dead;
  }

  async speak(text: string): Promise<Uint8Array> {
    const stops = this.#stops;
    const opened = await this.#opened;
    if (stops !== this.#stops) throw new AppError('cancelled', 'Stopped');
    if (opened.header.ok !== true) {
      this.kill();
      throw new AppError(
        'unavailable',
        'The voice model could not be loaded. Delete it in Settings and download it again.',
      );
    }
    const { header, body } = await this.#channel.ask({ op: 'speak', id: ++this.#lines, text }, SPEAK_TIMEOUT_MS);
    if (typeof header.error === 'string') throw new AppError('unavailable', 'Part of this couldn’t be read aloud.');
    return body;
  }

  stop(): void {
    this.#stops++;
    this.#channel.tell({ op: 'stop' });
  }

  kill(): void {
    this.#channel.kill();
  }
}
