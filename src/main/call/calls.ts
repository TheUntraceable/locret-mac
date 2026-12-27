import { randomUUID } from 'node:crypto';
import { AUDIO_FORMAT, type CallActivity, type CallEvent, type CallVerdict, type Id } from '../../shared/types';
import { AppError } from '../errors';
import { LISTEN_BLOCK_SAMPLES, type ListenProcess } from './listen';
import { TurnDetector } from './turns';

export interface CallsOptions {
  /** Whether the model that would reply in this chat hears audio. */
  hears: (chatId: Id) => boolean;
  /** Whether there is a voice to answer in. */
  canSpeak: () => boolean;
  /** Whether talking over a reply stops it. */
  interrupts: () => boolean;
  autoLock: { hold(): () => void };
  open: () => ListenProcess;
  /** How long a page may go without sending sound before the call is taken to be over. */
  abandonedMs?: number;
}

interface Call {
  id: Id;
  chatId: Id;
  helper: ListenProcess;
  turns: TurnDetector;
  /** What did not fill a block; it goes first in the next feed. */
  rest: Uint8Array;
  /** The sound `finished` is asked about: the turn in progress, or the moment before one. */
  recent: Uint8Array[];
  /** Samples since the call began. */
  heard: number;
  feeding: boolean;
  over: boolean;
  /** Set while a turn is in progress. */
  releaseLock: (() => void) | null;
  abandoned: NodeJS.Timeout | null;
}

const BLOCK_BYTES = LISTEN_BLOCK_SAMPLES * 2;
/** Whether someone has finished is judged from at most their last eight seconds. */
const JUDGED_BLOCKS = Math.floor((8 * AUDIO_FORMAT.sampleRate) / LISTEN_BLOCK_SAMPLES);

/**
 * The one call there can be. The page feeds it what the microphone hears and is told what that comes to; the page
 * keeps the recording, and cuts each finished turn out of it. Here the sound is held only as far back as judging the
 * turn in progress needs, and goes when the turn does. Someone speaking holds auto-lock off; an open call does not.
 */
export class Calls {
  #call: Call | null = null;

  constructor(private readonly options: CallsOptions) {}

  start(chatId: Id): { callId: Id } {
    this.reset();
    if (!this.options.hears(chatId)) {
      throw new AppError('unavailable', 'This chat’s model can’t hear audio. Choose one that can, then call.');
    }
    if (!this.options.canSpeak()) {
      throw new AppError('unavailable', 'Download the voice model and record your voice in Settings › Voice first.');
    }
    const call: Call = {
      id: randomUUID(),
      chatId,
      helper: this.options.open(),
      turns: new TurnDetector(),
      rest: new Uint8Array(),
      recent: [],
      heard: 0,
      feeding: false,
      over: false,
      releaseLock: null,
      abandoned: null,
    };
    this.#call = call;
    this.#watch(call);
    return { callId: call.id };
  }

  async feed(callId: Id, samples: Uint8Array, activity: CallActivity): Promise<CallVerdict | null> {
    const call = this.#call;
    if (!call || call.id !== callId) return null;
    if (call.feeding) throw new AppError('busy', 'The last of the sound is still being listened to');
    call.feeding = true;
    if (call.abandoned) clearTimeout(call.abandoned);
    try {
      const events = await this.#listen(call, samples, activity);
      return call.over ? null : { hearing: call.turns.hearing, keepFrom: call.turns.keepFrom, events };
    } catch (error) {
      // Ending the call is what made it fail.
      if (call.over) return null;
      this.#end(call);
      throw error;
    } finally {
      call.feeding = false;
      this.#watch(call);
    }
  }

  /** Ending a call already over is not an error: the click and the end can cross. */
  end(callId: Id): void {
    if (this.#call?.id === callId) this.#end(this.#call);
  }

  active(chatId: Id): boolean {
    return this.#call?.chatId === chatId;
  }

  /** A chat is being deleted or closed. */
  chatEnded(chatId: Id): void {
    if (this.active(chatId)) this.reset();
  }

  /** Registered with vault.onLock, and run at quit. */
  reset(): void {
    if (this.#call) this.#end(this.#call);
  }

  async #listen(call: Call, samples: Uint8Array, activity: CallActivity): Promise<CallEvent[]> {
    const sound = Buffer.concat([call.rest, samples]);
    const whole = sound.subarray(0, sound.length - (sound.length % BLOCK_BYTES));
    call.rest = sound.subarray(whole.length);
    const events: CallEvent[] = [];
    if (whole.length === 0) return events;
    const interrupts = this.options.interrupts();
    let doing = activity;
    for (const [index, probability] of (await call.helper.hear(whole)).entries()) {
      if (call.over) return events;
      call.recent.push(whole.subarray(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES));
      call.heard += LISTEN_BLOCK_SAMPLES;
      let event = call.turns.hear(probability, doing, interrupts);
      if (event === 'judge') {
        const finished = await call.helper.finished(Buffer.concat(call.recent.slice(-JUDGED_BLOCKS)));
        if (call.over) return events;
        event = call.turns.judged(finished);
      }
      if (event) {
        events.push(event);
        // What the page will be doing once it hears of this, for what is left of this feed.
        if (event.type === 'ended') doing = 'thinking';
        if (event.type === 'dismissed') doing = 'speaking';
        this.#hold(call, event);
      }
      const wanted = Math.min(JUDGED_BLOCKS, (call.heard - call.turns.keepFrom) / LISTEN_BLOCK_SAMPLES);
      call.recent.splice(0, call.recent.length - wanted);
    }
    return events;
  }

  #hold(call: Call, event: CallEvent): void {
    if (event.type === 'ended') {
      call.releaseLock?.();
      call.releaseLock = null;
    } else if (event.type === 'began' || event.type === 'carried-on' || event.type === 'interrupted') {
      call.releaseLock = this.options.autoLock.hold();
    }
  }

  // A page that has gone must not leave the helper running, or auto-lock held off part way through a turn.
  #watch(call: Call): void {
    if (call.over) return;
    call.abandoned = setTimeout(() => this.#end(call), this.options.abandonedMs ?? 10_000);
  }

  #end(call: Call): void {
    call.over = true;
    this.#call = null;
    if (call.abandoned) clearTimeout(call.abandoned);
    call.releaseLock?.();
    call.recent = [];
    call.rest = new Uint8Array();
    call.helper.kill();
  }
}
