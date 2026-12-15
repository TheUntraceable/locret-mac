import { describe, expect, it } from 'vitest';
import { AUDIO_BYTES_PER_SECOND } from '../../../shared/types';
import { encodeWav, formatDuration, loudness } from './wav';

describe('encodeWav', () => {
  it('writes exactly the file main stores: a 44-byte header, then 16-bit samples', () => {
    const bytes = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2, Number.NaN]));
    const view = new DataView(bytes.buffer);
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
    expect(bytes.length).toBe(44 + 16);
    expect([ascii(0, 4), ascii(8, 16), ascii(36, 40)]).toEqual(['RIFF', 'WAVEfmt ', 'data']);
    expect(view.getUint32(4, true)).toBe(bytes.length - 8);
    expect([view.getUint32(16, true), view.getUint16(20, true), view.getUint16(22, true)]).toEqual([16, 1, 1]);
    expect([view.getUint32(24, true), view.getUint32(28, true)]).toEqual([16_000, AUDIO_BYTES_PER_SECOND]);
    expect([view.getUint16(32, true), view.getUint16(34, true), view.getUint32(40, true)]).toEqual([2, 16, 16]);
    // Loud samples clip instead of wrapping round, and a sample that is not a number is silence.
    const samples = Array.from({ length: 8 }, (_, index) => view.getInt16(44 + index * 2, true));
    expect(samples).toEqual([0, 16_384, -16_384, 32_767, -32_768, 32_767, -32_768, 0]);
  });
});

describe('recording display', () => {
  it('measures loudness and formats lengths', () => {
    expect(loudness(new Float32Array())).toBe(0);
    expect(loudness(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect([0, 999, 59_400, 75_000, 600_000].map(formatDuration)).toEqual(['0:00', '0:01', '0:59', '1:15', '10:00']);
  });
});
