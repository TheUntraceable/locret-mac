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
  bytes.set(pcm16(samples), headerBytes);
  return bytes;
}

/** Mono samples as they are inside that file, with no header. */
export function pcm16(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index] ?? 0;
    const value = Number.isFinite(sample) ? Math.round(sample * 32768) : 0;
    view.setInt16(index * 2, Math.max(-32768, Math.min(32767, value)), true);
  }
  return bytes;
}

/** What a recording made now is called. */
export function recordingName(kind: 'Recording' | 'Call'): string {
  const time = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `${kind} ${time.replaceAll(':', '.')}.wav`;
}

/** Root mean square of a block of samples, for the level shown while recording. */
export function loudness(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

/** The same as a place on a meter, 0 to 1. Speech sits far below full scale; this puts a normal voice around the middle. */
export const meterLevel = (samples: Float32Array) => Math.min(1, loudness(samples) * 6);

/** 75 seconds as "1:15". */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
