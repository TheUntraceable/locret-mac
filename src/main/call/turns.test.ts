import { describe, expect, it } from 'vitest';
import { ATTACHMENT_LIMITS, AUDIO_FORMAT, type CallActivity, type CallEvent } from '../../shared/types';
import { LISTEN_BLOCK_SAMPLES } from './listen';
import { TURN_RULES, TurnDetector } from './turns';

const { began, preRoll, gap, pause, judgeAgain, silence, carryOn, suspect, interrupt, grace, settling, longest } =
  TURN_RULES;
const samples = (blocks: number) => blocks * LISTEN_BLOCK_SAMPLES;

/** A call heard block by block. Each judgement asked for is answered with the next of `judgements`, else "finished". */
function call({ interrupts = true } = {}) {
  const turns = new TurnDetector();
  const judgements: number[] = [];
  let at = 0;
  let judged = 0;
  return {
    turns,
    judgements,
    at: () => at,
    judged: () => judged,
    hear(blocks: number, probability: number, activity: CallActivity = 'quiet') {
      const events: (CallEvent & { at: number })[] = [];
      for (let block = 0; block < blocks; block++) {
        let event = turns.hear(probability, activity, interrupts);
        at++;
        if (event === 'judge') {
          judged++;
          event = turns.judged(judgements.shift() ?? 0.9);
        }
        if (event) events.push({ ...event, at });
      }
      return events;
    },
  };
}

type Heard = ReturnType<typeof call>;
const types = (events: CallEvent[]) => events.map((event) => event.type);

/** One turn, spoken and answered: the call is now waiting for the reply. */
function answered(options?: { interrupts?: boolean }): Heard {
  const heard = call(options);
  heard.hear(20, 0);
  expect(types([...heard.hear(30, 0.9), ...heard.hear(pause, 0)])).toEqual(['began', 'ended']);
  return heard;
}

/** The same, with a first reply heard long enough for echo cancellation to have settled. */
function settled(options?: { interrupts?: boolean }): Heard {
  const heard = answered(options);
  heard.hear(settling, 0, 'speaking');
  return heard;
}

describe('a turn', () => {
  it('is not begun by a cough or a click, however often they come', () => {
    const heard = call();
    for (let cough = 0; cough < 20; cough++) {
      expect(heard.hear(began - 1, 0.95)).toEqual([]);
      expect(heard.turns.hearing).toBe(true);
      expect(heard.hear(gap + 1, 0.1)).toEqual([]);
      expect(heard.turns.hearing).toBe(false);
    }
  });

  it('begins a little before its first speech, and not before the call', () => {
    const heard = call();
    heard.hear(50, 0.2);
    expect(heard.hear(began, 0.5)).toEqual([{ type: 'began', from: samples(50 - preRoll), at: 50 + began }]);
    expect(call().hear(began, 0.9)[0]).toMatchObject({ from: 0 });
  });

  it('bridges the gaps between words before it has begun', () => {
    const heard = call();
    heard.hear(began - 1, 0.9);
    heard.hear(gap, 0.1);
    expect(types(heard.hear(1, 0.9))).toEqual(['began']);
  });

  it('ends at a pause judged finished, a little after its last speech', () => {
    const heard = call();
    heard.hear(20, 0);
    heard.hear(40, 0.9);
    expect(heard.hear(pause - 1, 0)).toEqual([]);
    expect(heard.judged()).toBe(0);
    expect(heard.hear(1, 0)).toEqual([
      { type: 'ended', from: samples(20 - preRoll), to: samples(60 + pause), at: 60 + pause },
    ]);
  });

  it('stays open through a pause judged unfinished, and is judged afresh at the next', () => {
    const heard = call();
    heard.judgements.push(0.49, 0.49, 0.5);
    heard.hear(30, 0.9);
    expect(heard.hear(pause + judgeAgain, 0)).toEqual([]);
    expect(heard.judged()).toBe(2);
    expect(heard.hear(10, 0.9)).toEqual([]);
    expect(heard.hear(pause - 1, 0)).toEqual([]);
    expect(heard.judged()).toBe(2);
    expect(heard.hear(1, 0)).toMatchObject([{ type: 'ended', from: 0 }]);
  });

  it('ends before the longest silence when a pause first judged unfinished is then judged finished', () => {
    const heard = call();
    heard.judgements.push(0.39, 0.01, 0.97);
    heard.hear(30, 0.9);
    expect(heard.hear(silence, 0)).toEqual([
      { type: 'ended', from: 0, to: samples(30 + pause), at: 30 + pause + 2 * judgeAgain },
    ]);
  });

  it('ends after a long enough silence however often it was judged unfinished, without the silence', () => {
    const heard = call();
    heard.judgements.push(...Array<number>(20).fill(0));
    heard.hear(30, 0.9);
    expect(heard.hear(silence - 1, 0)).toEqual([]);
    expect(heard.judged()).toBe(Math.ceil((silence - pause) / judgeAgain));
    expect(heard.hear(1, 0)).toMatchObject([{ type: 'ended', to: samples(30 + pause) }]);
  });

  it('is no longer than a message can carry, and what follows is another turn', () => {
    const heard = call();
    expect(types(heard.hear(longest - 1, 0.9))).toEqual(['began']);
    const [ended] = heard.hear(1, 0.9);
    expect(ended).toEqual({ type: 'ended', from: 0, to: samples(longest), at: longest });
    expect(samples(longest) / AUDIO_FORMAT.sampleRate).toBeLessThanOrEqual(ATTACHMENT_LIMITS.audioSeconds);
    expect(heard.hear(began, 0.9, 'thinking')).toMatchObject([{ type: 'began', from: samples(longest) }]);
  });

  it('keeps no more sound than an event to come can point to', () => {
    const heard = call();
    heard.hear(100, 0);
    expect(heard.turns.keepFrom).toBe(samples(100 - preRoll));
    heard.hear(3, 0.9);
    expect(heard.turns.keepFrom).toBe(samples(100 - preRoll));
    heard.hear(200, 0.9);
    expect(heard.turns.keepFrom).toBe(samples(100 - preRoll));
    heard.hear(pause + 50, 0);
    expect(heard.turns.keepFrom).toBe(samples(heard.at() - preRoll));
  });
});

describe('carrying on', () => {
  it('opens the turn again, from where it began, when more is said before any reply is heard', () => {
    const heard = answered();
    heard.hear(60, 0, 'thinking');
    expect(heard.hear(carryOn - 1, 0.9, 'thinking')).toEqual([]);
    expect(types(heard.hear(1, 0.9, 'thinking'))).toEqual(['carried-on']);
    expect(heard.hear(pause, 0)).toMatchObject([
      { type: 'ended', from: samples(20 - preRoll), to: samples(heard.at()) },
    ]);
  });

  it('takes more than a cough', () => {
    const heard = answered();
    heard.hear(carryOn - 1, 0.9, 'thinking');
    heard.hear(gap + 1, 0, 'thinking');
    expect(heard.hear(carryOn - 1, 0.9, 'thinking')).toEqual([]);
  });

  it('is over once the reply has been heard, or has come to nothing', () => {
    const heard = answered();
    heard.hear(10, 0, 'quiet');
    expect(types(heard.hear(began, 0.9, 'thinking'))).toEqual(['began']);
    const spoken = settled();
    spoken.hear(1, 0, 'quiet');
    expect(types(spoken.hear(carryOn, 0.9, 'quiet'))).toEqual(['began']);
  });
});

describe('cutting in', () => {
  it('is suspected, then confirmed, and is the start of the next turn', () => {
    const heard = settled();
    heard.hear(20, 0.3, 'speaking');
    const start = heard.at();
    expect(heard.hear(suspect, 0.8, 'speaking')).toEqual([{ type: 'suspected', at: start + suspect }]);
    expect(heard.hear(interrupt - suspect, 0.8, 'quiet')).toEqual([
      { type: 'interrupted', from: samples(start - preRoll), at: start + interrupt },
    ]);
    expect(heard.hear(pause, 0)).toMatchObject([{ type: 'ended', from: samples(start - preRoll) }]);
  });

  it('was nothing if the speech stops, and can be suspected again at once', () => {
    const heard = settled();
    heard.hear(1, 0, 'speaking');
    expect(types(heard.hear(suspect, 0.8, 'speaking'))).toEqual(['suspected']);
    expect(heard.hear(gap, 0, 'quiet')).toEqual([]);
    expect(types(heard.hear(1, 0, 'quiet'))).toEqual(['dismissed']);
    expect(types(heard.hear(suspect, 0.8, 'speaking'))).toEqual(['suspected']);
  });

  it('takes surer speech than a turn does, as the microphone hears the reply', () => {
    const heard = settled();
    expect(heard.hear(200, 0.69, 'speaking')).toEqual([]);
    expect(types(heard.hear(suspect, 0.7, 'speaking'))).toEqual(['suspected']);
  });

  it('is not listened for as the first reply of a call begins, and only briefly not in later ones', () => {
    const heard = answered();
    expect(heard.hear(settling, 0.95, 'speaking')).toEqual([]);
    expect(heard.hear(suspect - 1, 0.95, 'speaking')).toEqual([]);
    expect(types(heard.hear(1, 0.95, 'speaking'))).toEqual(['suspected']);

    const later = settled();
    later.hear(10, 0, 'quiet');
    expect(later.hear(grace + suspect - 1, 0.95, 'speaking')).toEqual([]);
    expect(types(later.hear(1, 0.95, 'speaking'))).toEqual(['suspected']);
  });

  it('never happens when it is turned off', () => {
    const heard = settled({ interrupts: false });
    expect(heard.hear(500, 0.99, 'speaking')).toEqual([]);
    expect(types(heard.hear(began, 0.9, 'quiet'))).toEqual(['began']);
  });
});
