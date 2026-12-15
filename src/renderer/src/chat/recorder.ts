import { ATTACHMENT_LIMITS, AUDIO_FORMAT, type Id, VOICE_FORMAT, VOICE_LIMITS } from '../../../shared/types';
import { createStore } from '../lib/store';
import { stopSpeech } from '../state/speech';
import { encodeWav, loudness } from './wav';

/** The recording in progress, if any: one at a time, for one chat or (as `VOICE_SAMPLE`) of the owner's voice. Only its state; the sound is in `session`. */
export interface RecordingState {
  chatId: Id;
  startedAt: number;
  /** How loud the last moment was, 0 to 1, so the composer can show that the microphone hears something. */
  level: number;
  /** Being turned into a file after Stop. */
  finishing: boolean;
}

/** Stands in for a chat's id while a recording is of the owner's voice, in Settings. */
export const VOICE_SAMPLE: Id = 'voice';

export const recording = createStore<RecordingState | null>(null);

// What Chromium gives for a microphone track; lib.dom does not describe these everywhere.
interface AudioFrames {
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: 'f32-planar' }): void;
  close(): void;
}
type TrackProcessor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<AudioFrames> };

interface Session {
  chatId: Id;
  stream: MediaStream;
  reader: ReadableStreamDefaultReader<AudioFrames>;
  /** Mono blocks at the microphone's own rate; resampled once, at the end. */
  blocks: Float32Array[];
  frames: number;
  sampleRate: number;
  drained: Promise<void>;
}

// The samples stay out of the store and out of React: they are held only until the recording is attached
// or cancelled, and a lock discards this page and them with it.
let session: Session | null = null;

const LEVEL_INTERVAL_MS = 80;
const NOT_ALLOWED =
  'Locret isn’t allowed to use the microphone. Allow it in System Settings › Privacy & Security › Microphone, ' +
  'then try again.';

export class RecordingError extends Error {}

/**
 * Starts recording from the default microphone. `onLimit` is called when the longest recording a message
 * can carry has been reached; the caller then finishes it. Rejects with a RecordingError the owner can read.
 */
export async function startRecording(chatId: Id, onLimit: () => void): Promise<void> {
  if (session) return;
  stopSpeech();
  const ownVoice = chatId === VOICE_SAMPLE;
  const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor;
  if (!navigator.mediaDevices?.getUserMedia || !Processor) {
    throw new RecordingError('Recording isn’t available here.');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        sampleRate: { ideal: ownVoice ? VOICE_FORMAT.sampleRate : AUDIO_FORMAT.sampleRate },
        // Clean-up that helps a message be understood changes how a voice sounds.
        ...(ownVoice ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : {}),
      },
      video: false,
    });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') throw new RecordingError(NOT_ALLOWED);
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      throw new RecordingError('No microphone was found. Connect one and try again.');
    }
    throw new RecordingError('The microphone couldn’t be started. Check it isn’t in use elsewhere and try again.');
  }
  const track = stream.getAudioTracks()[0];
  // Another recording began, or this one was cancelled, while macOS was asking.
  if (!track || session) {
    for (const other of stream.getTracks()) other.stop();
    if (!track) throw new RecordingError('No microphone was found. Connect one and try again.');
    return;
  }
  const reader = new Processor({ track }).readable.getReader();
  const current: Session = { chatId, stream, reader, blocks: [], frames: 0, sampleRate: 0, drained: Promise.resolve() };
  session = current;
  recording.set({ chatId, startedAt: Date.now(), level: 0, finishing: false });
  current.drained = drain(current, onLimit);
}

async function drain(current: Session, onLimit: () => void): Promise<void> {
  let levelAt = 0;
  let limited = false;
  try {
    for (;;) {
      const { value: frames, done } = await current.reader.read();
      if (done || !frames) return;
      try {
        // A device that changes rate mid-recording (headphones plugged in) would garble the rest.
        if (current.sampleRate !== 0 && frames.sampleRate !== current.sampleRate) continue;
        current.sampleRate = frames.sampleRate;
        const block = new Float32Array(frames.numberOfFrames);
        frames.copyTo(block, { planeIndex: 0, format: 'f32-planar' });
        if (frames.numberOfChannels > 1) {
          const channel = new Float32Array(frames.numberOfFrames);
          for (let plane = 1; plane < frames.numberOfChannels; plane++) {
            frames.copyTo(channel, { planeIndex: plane, format: 'f32-planar' });
            for (let index = 0; index < block.length; index++)
              block[index] = (block[index] ?? 0) + (channel[index] ?? 0);
          }
          for (let index = 0; index < block.length; index++)
            block[index] = (block[index] ?? 0) / frames.numberOfChannels;
        }
        current.blocks.push(block);
        current.frames += block.length;
        const now = performance.now();
        if (now - levelAt >= LEVEL_INTERVAL_MS && session === current) {
          levelAt = now;
          // Speech sits far below full scale; this puts a normal voice around the middle of the meter.
          const level = Math.min(1, loudness(block) * 6);
          recording.set((state) => (state && !state.finishing ? { ...state, level } : state));
        }
        if (!limited && current.frames >= longest(current) * current.sampleRate) {
          limited = true;
          onLimit();
        }
      } finally {
        frames.close();
      }
    }
  } catch {
    // The reader was cancelled, or the device went away; what was heard until then is kept.
  }
}

const longest = (current: Session) =>
  current.chatId === VOICE_SAMPLE ? VOICE_LIMITS.rawSeconds : ATTACHMENT_LIMITS.audioSeconds;

function release(current: Session): void {
  void current.reader.cancel().catch(() => {});
  for (const track of current.stream.getTracks()) track.stop();
}

/** Stops and throws away the recording in progress. */
export function cancelRecording(): void {
  const current = session;
  session = null;
  recording.set(null);
  if (!current) return;
  release(current);
  current.blocks.length = 0;
}

/**
 * Stops the recording and returns it as the WAV file main stores as it is, or null when nothing was heard
 * (or it was cancelled meanwhile).
 */
export async function finishRecording(): Promise<Uint8Array<ArrayBuffer> | null> {
  const current = session;
  if (!current || recording.get()?.finishing) return null;
  recording.set((state) => (state ? { ...state, finishing: true, level: 0 } : state));
  release(current);
  await current.drained;
  try {
    if (session !== current || current.frames === 0) return null;
    const limit = longest(current) * current.sampleRate;
    const samples = new Float32Array(Math.min(current.frames, limit));
    let offset = 0;
    for (const block of current.blocks) {
      if (offset >= samples.length) break;
      samples.set(block.subarray(0, samples.length - offset), offset);
      offset += block.length;
    }
    const target = current.chatId === VOICE_SAMPLE ? VOICE_FORMAT.sampleRate : AUDIO_FORMAT.sampleRate;
    const resampled = await resample(samples, current.sampleRate, target);
    return session === current ? encodeWav(resampled, target) : null;
  } finally {
    current.blocks.length = 0;
    if (session === current) {
      session = null;
      recording.set(null);
    }
  }
}

async function resample(samples: Float32Array<ArrayBuffer>, sampleRate: number, target: number): Promise<Float32Array> {
  if (sampleRate === target) return samples;
  const length = Math.max(1, Math.round((samples.length * target) / sampleRate));
  const context = new OfflineAudioContext(1, length, target);
  const buffer = context.createBuffer(1, samples.length, sampleRate);
  buffer.copyToChannel(samples, 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  return (await context.startRendering()).getChannelData(0);
}
