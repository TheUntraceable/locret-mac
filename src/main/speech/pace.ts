import { VOICE_FORMAT } from '../../shared/types';

const BLOCK = VOICE_FORMAT.sampleRate / 50;
/** Beyond this, stretched speech starts to sound stretched. */
const MOST = 1.5;
const LEAST = 0.8;

/** Letters said per second of speech, silences left out; null when there is too little to tell. */
export function pace(samples: Int16Array, text: string): number | null {
  const levels: number[] = [];
  for (let start = 0; start + BLOCK <= samples.length; start += BLOCK) {
    let sum = 0;
    for (let index = start; index < start + BLOCK; index++) sum += (samples[index] ?? 0) ** 2;
    levels.push(Math.sqrt(sum / BLOCK));
  }
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.95)] ?? 0;
  const seconds = levels.filter((level) => level > loud * 0.06).length / 50;
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return loud > 0 && letters >= 8 && seconds >= 0.3 ? letters / seconds : null;
}

/**
 * How much longer to make a line. The voice model's pace wanders, by a third or more on short casual lines; one
 * it rushed is brought back to the owner's own pace. One already slower is left as it is: that is expression.
 */
export function stretchFor(line: number | null, own: number | null, speed: number): number {
  const rushed = line !== null && own !== null ? Math.max(1, line / own) : 1;
  return Math.min(MOST, Math.max(LEAST, rushed / speed));
}

/**
 * The same speech over `factor` times as long, at the same pitch (WSOLA): short overlapping pieces are laid
 * further apart than they were, each taken from where it best continues the one before.
 */
export function stretch(samples: Int16Array, factor: number): Int16Array {
  const hop = Math.round(VOICE_FORMAT.sampleRate * 0.015);
  const search = Math.round(VOICE_FORMAT.sampleRate * 0.008);
  if (Math.abs(factor - 1) < 0.03 || samples.length < hop * 4) return samples;
  const out = new Int16Array(Math.round(samples.length * factor));
  out.set(samples.subarray(0, hop));
  // Where the piece before would have carried on from.
  let follows = hop;
  for (let at = hop; at < out.length; at += hop) {
    const wanted = Math.round(at / factor);
    const from = Math.max(0, Math.min(samples.length - hop, bestMatch(samples, follows, wanted, hop, search)));
    for (let index = 0; index < hop && at + index < out.length; index++) {
      const fade = 0.5 - 0.5 * Math.cos((Math.PI * index) / hop);
      out[at + index] = (samples[follows + index] ?? 0) * (1 - fade) + (samples[from + index] ?? 0) * fade;
    }
    follows = from + hop;
  }
  return out;
}

/** The start near `wanted` whose sound is most like what is at `follows`: coarsely first, then to the sample. */
function bestMatch(samples: Int16Array, follows: number, wanted: number, length: number, search: number): number {
  const likeness = (start: number) => {
    let product = 0;
    let energy = 1;
    for (let index = 0; index < length; index += 4) {
      const candidate = samples[start + index] ?? 0;
      product += candidate * (samples[follows + index] ?? 0);
      energy += candidate * candidate;
    }
    return product / Math.sqrt(energy);
  };
  const around = (centre: number, reach: number, step: number) => {
    let best = centre;
    let most = Number.NEGATIVE_INFINITY;
    for (let start = Math.max(0, centre - reach); start <= centre + reach; start += step) {
      const value = likeness(start);
      if (value > most) {
        most = value;
        best = start;
      }
    }
    return best;
  };
  return around(around(wanted, search, 8), 7, 1);
}
