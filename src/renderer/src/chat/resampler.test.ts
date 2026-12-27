import { describe, expect, it } from 'vitest';
import { Resampler } from './resampler';
import { loudness } from './wav';

const tone = (rate: number, hz: number, seconds = 1) =>
  new Float32Array(rate * seconds).map((_, index) => Math.sin((2 * Math.PI * hz * index) / rate) * 0.5);

/** Fed in pieces of the sizes given, over and over. */
function resample(samples: Float32Array, from: number, sizes: number[]): Float32Array {
  const resampler = new Resampler(from, 16_000);
  const pieces: number[] = [];
  for (let at = 0, turn = 0; at < samples.length; turn++) {
    const size = sizes[turn % sizes.length] ?? 1;
    pieces.push(...resampler.push(samples.subarray(at, at + size)));
    at += size;
  }
  return new Float32Array(pieces);
}

describe('Resampler', () => {
  it.each([8_000, 24_000, 44_100, 48_000])('keeps speech from %i Hz as it was, only at the new rate', (rate) => {
    const out = resample(tone(rate, 1000), rate, [480]);
    expect(Math.abs(out.length - 16_000)).toBeLessThan(80);
    const expected = tone(16_000, 1000);
    for (let index = 200; index < out.length - 200; index++) {
      expect(Math.abs((out[index] ?? 0) - (expected[index] ?? 0))).toBeLessThan(0.005);
    }
  });

  it('gives the same sound however it is cut up', () => {
    const samples = tone(44_100, 700, 0.3);
    expect(resample(samples, 44_100, [1, 7, 441, 100])).toEqual(resample(samples, 44_100, [samples.length]));
  });

  it('drops what the new rate cannot hold, where it would turn into other sounds', () => {
    expect(loudness(resample(tone(48_000, 11_000), 48_000, [480]).subarray(200))).toBeLessThan(0.001);
  });
});
