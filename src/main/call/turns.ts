import { ATTACHMENT_LIMITS, AUDIO_FORMAT, type CallActivity, type CallEvent } from '../../shared/types';
import { LISTEN_BLOCK_SAMPLES } from './listen';

const RATE = AUDIO_FORMAT.sampleRate;
const blocks = (ms: number) => Math.round((ms * RATE) / 1000 / LISTEN_BLOCK_SAMPLES);

/** What a call goes by. The times are in blocks of 32 ms. */
export const TURN_RULES = {
  /** Silero's own dividing line between speech and everything else. */
  speech: 0.5,
  /** Higher over a reply: the microphone hears some of it, even with its echo cancelled. */
  speechOverReply: 0.7,
  /** Longer than a cough or a click, shorter than "yes". */
  began: blocks(250),
  /** The first sound of a word is quieter than what is recognised as speech. */
  preRoll: blocks(300),
  /** Within speech the probability dips between words; a gap longer than this and it has stopped. */
  gap: blocks(150),
  /** Long enough to be the end of a phrase, short enough that an answer still feels prompt. */
  pause: blocks(300),
  /** One finished sentence can be judged .01 or .97 by how much silence follows it, so one judgement is not enough. */
  judgeAgain: blocks(400),
  /** At this or over, a pause is the end of the turn. */
  finished: 0.5,
  /** Whatever the judgement was, nobody waits longer than this for an answer. */
  silence: blocks(2500),
  /** Going back on a turn drops the reply being written, so it takes more than starting one. */
  carryOn: blocks(500),
  /** Soon enough that the reply falls quiet as the owner starts to talk over it. */
  suspect: blocks(250),
  /** Past "mm-hm" and a laugh, which are not meant to stop anyone. */
  interrupt: blocks(600),
  /** Playback starting is itself heard as sound before the canceller has caught up with it. */
  grace: blocks(500),
  /** The canceller learns the room from the first reply it hears. */
  settling: blocks(3000),
  /** The longest recording a message can carry. */
  longest: Math.floor((ATTACHMENT_LIMITS.audioSeconds * RATE) / LISTEN_BLOCK_SAMPLES),
} as const;

/** Speech that has not yet come to anything. */
interface Run {
  from: number;
  heard: number;
  gap: number;
}

interface Turn {
  from: number;
  /** The end of the last block that was speech. */
  spokenTo: number;
  /** The silence, in blocks, at which this pause is judged next. */
  judgeAt: number;
}

/**
 * Works out from the probability that each block is speech when the owner's turns begin and end, and when they
 * talk over a reply. Time is counted in blocks heard, so it runs exactly as fast as the sound does.
 */
export class TurnDetector {
  #heard = 0;
  #run: Run | null = null;
  #turn: Turn | null = null;
  /** Where the last turn began, for as long as it can still be carried on with. */
  #last: number | null = null;
  /** The end of the last turn; no other starts before it. */
  #spent = 0;
  #suspected = false;
  /** Blocks for which the reply being spoken has been audible. */
  #audible = 0;
  /** A reply has been heard on this call. */
  #settled = false;

  /**
   * The next block. `'judge'` asks for the turn so far to be put to `ListenProcess.finished`, and the answer given
   * to `judged` before the next block.
   */
  hear(probability: number, activity: CallActivity, interrupts: boolean): CallEvent | 'judge' | null {
    const at = this.#heard++;
    if (this.#turn) return this.#listen(this.#turn, at, probability);
    // The page pauses the reply while an interruption is suspected, and says so; it is still one reply.
    if (!this.#suspected) this.#follow(activity);
    const overReply = this.#suspected || activity === 'speaking';
    if (overReply && !this.#suspected && !(interrupts && this.#audible > this.#graceBlocks())) {
      this.#run = null;
      return null;
    }
    const run = this.#extend(at, probability >= (overReply ? TURN_RULES.speechOverReply : TURN_RULES.speech));
    if (overReply) return this.#overReply(run, at);
    if (!run) return null;
    // With no room left to carry on in, anything more is a turn of its own.
    if (this.#last !== null && at - this.#last < TURN_RULES.longest) {
      if (run.heard < TURN_RULES.carryOn) return null;
      this.#open(this.#last, at);
      return { type: 'carried-on' };
    }
    if (run.heard < TURN_RULES.began) return null;
    return { type: 'began', from: this.#open(run.from, at) };
  }

  judged(probability: number): CallEvent | null {
    if (!this.#turn || probability < TURN_RULES.finished) return null;
    return this.#close(this.#turn);
  }

  /** In samples: the earliest sound any event to come can point to, but for a turn carried on with. */
  get keepFrom(): number {
    const from = (this.#turn ?? this.#run)?.from ?? Math.max(this.#spent, this.#heard - TURN_RULES.preRoll);
    return from * LISTEN_BLOCK_SAMPLES;
  }

  get hearing(): boolean {
    return this.#run !== null || (this.#turn !== null && this.#heard - this.#turn.spokenTo <= TURN_RULES.gap);
  }

  #listen(turn: Turn, at: number, probability: number): CallEvent | 'judge' | null {
    if (probability >= TURN_RULES.speech) {
      turn.spokenTo = at + 1;
      turn.judgeAt = TURN_RULES.pause;
    }
    if (this.#heard - turn.from >= TURN_RULES.longest) return this.#close(turn);
    const silence = this.#heard - turn.spokenTo;
    if (silence >= TURN_RULES.silence) return this.#close(turn);
    if (silence < turn.judgeAt) return null;
    turn.judgeAt += TURN_RULES.judgeAgain;
    return 'judge';
  }

  #overReply(run: Run | null, at: number): CallEvent | null {
    if (!run) {
      if (!this.#suspected) return null;
      this.#suspected = false;
      return { type: 'dismissed' };
    }
    if (run.heard >= TURN_RULES.interrupt) return { type: 'interrupted', from: this.#open(run.from, at) };
    if (this.#suspected || run.heard < TURN_RULES.suspect) return null;
    this.#suspected = true;
    return { type: 'suspected' };
  }

  #follow(activity: CallActivity): void {
    if (activity !== 'thinking') this.#last = null;
    if (activity === 'speaking') {
      this.#audible++;
      return;
    }
    if (this.#audible > 0) this.#settled = true;
    this.#audible = 0;
  }

  #graceBlocks(): number {
    return this.#settled ? TURN_RULES.grace : TURN_RULES.settling;
  }

  #extend(at: number, speech: boolean): Run | null {
    if (speech) {
      this.#run ??= { from: Math.max(this.#spent, at - TURN_RULES.preRoll), heard: 0, gap: 0 };
      this.#run.heard++;
      this.#run.gap = 0;
    } else if (this.#run && ++this.#run.gap > TURN_RULES.gap) {
      this.#run = null;
    }
    return this.#run;
  }

  /** Answers with where the turn starts, in samples. */
  #open(from: number, at: number): number {
    this.#turn = { from, spokenTo: at + 1, judgeAt: TURN_RULES.pause };
    this.#run = null;
    this.#last = null;
    this.#suspected = false;
    if (this.#audible > 0) this.#settled = true;
    this.#audible = 0;
    return from * LISTEN_BLOCK_SAMPLES;
  }

  #close(turn: Turn): CallEvent {
    this.#turn = null;
    this.#last = turn.from;
    this.#spent = Math.min(this.#heard, turn.spokenTo + TURN_RULES.pause);
    return { type: 'ended', from: turn.from * LISTEN_BLOCK_SAMPLES, to: this.#spent * LISTEN_BLOCK_SAMPLES };
  }
}
