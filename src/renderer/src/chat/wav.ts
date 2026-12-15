import { AUDIO_FORMAT } from '../../../shared/types';

/** Mono samples at `sampleRate`, as the WAV file main takes (see `AUDIO_FORMAT` and `VOICE_FORMAT`). */
export function encodeWav(
  samples: Float32Array,
  sampleRate: number = AUDIO_FORMAT.sampleRate,
): Uint8Array<ArrayBuffer> {
  const { headerBytes, channels, bitsPerSample } = AUDIO_FORMAT;
  const dataBytes = samples.length * 2;
  const bytes = new Uint8Array(headerBytes + dataBytes);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) view.setUint8(offset + index, text.charCodeAt(index));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, (sampleRate * channels * bitsPerSample) / 8, true);
  view.setUint16(32, (channels * bitsPerSample) / 8, true);
  view.setUint16(34, bitsPerSample, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index] ?? 0;
    const value = Number.isFinite(sample) ? Math.round(sample * 32768) : 0;
    view.setInt16(headerBytes + index * 2, Math.max(-32768, Math.min(32767, value)), true);
  }
  return bytes;
}

/** Root mean square of a block of samples, for the level shown while recording. */
export function loudness(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

/** 75 seconds as "1:15". */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
