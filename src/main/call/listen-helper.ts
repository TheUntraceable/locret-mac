import { AUDIO_BYTES_PER_SECOND } from '../../shared/types';
import { AppError } from '../errors';
import { HelperChannel, type HelperReply } from '../helper-channel';
import { LISTEN_BLOCK_SAMPLES, type ListenProcess } from './listen';

/** Both models load in under half a second; the rest is for a Mac short of memory. */
const OPEN_TIMEOUT_MS = 30_000;
/** Answers take milliseconds. One this late is of no use to a call. */
const ANSWER_TIMEOUT_MS = 5_000;
const BLOCK_BYTES = LISTEN_BLOCK_SAMPLES * 2;
/** Smart Turn listens to no more than the end of a turn. */
const TURN_BYTES = 8 * AUDIO_BYTES_PER_SECOND;

const FAILED = 'The call stopped unexpectedly. Try again.';

/** native/locret-voice's other program, locret-listen, kept running for as long as a call. Killing it is what wipes it. */
export class ListenHelper implements ListenProcess {
  readonly #channel: HelperChannel;
  readonly #opened: Promise<HelperReply>;
  #requests = 0;

  constructor(binary: string) {
    this.#channel = new HelperChannel(binary, FAILED);
    this.#opened = this.#channel.ask({ op: 'open' }, OPEN_TIMEOUT_MS);
    this.#opened.catch(() => {});
  }

  get dead(): boolean {
    return this.#channel.dead;
  }

  async hear(samples: Uint8Array): Promise<number[]> {
    const blocks = samples.byteLength / BLOCK_BYTES;
    if (blocks === 0 || !Number.isInteger(blocks)) throw new Error('Sound to hear must be a whole number of blocks');
    const { speech } = await this.#ask('hear', samples);
    if (!Array.isArray(speech) || speech.length !== blocks || !speech.every(isProbability)) return this.#refuse();
    return speech;
  }

  async finished(samples: Uint8Array): Promise<number> {
    const { finished } = await this.#ask('turn', samples.subarray(-TURN_BYTES));
    return isProbability(finished) ? finished : this.#refuse();
  }

  kill(): void {
    this.#channel.kill();
  }

  async #ask(op: 'hear' | 'turn', samples: Uint8Array): Promise<Record<string, unknown>> {
    const opened = await this.#opened;
    if (opened.header.ok !== true) {
      this.kill();
      throw new AppError('unavailable', 'Calls can’t start: what listens for your voice could not be loaded.');
    }
    const id = ++this.#requests;
    const { header } = await this.#channel.ask({ op, id, bytes: samples.byteLength }, ANSWER_TIMEOUT_MS, [samples]);
    if (header.id !== id || typeof header.error === 'string') return this.#refuse();
    return header;
  }

  #refuse(): never {
    this.kill();
    throw new AppError('unavailable', FAILED);
  }
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}
