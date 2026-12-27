import { ATTACHMENT_LIMITS, AUDIO_FORMAT, type Id, VOICE_FORMAT, VOICE_LIMITS } from '../../../shared/types';
import { createStore } from '../lib/store';
import { currentCall } from '../state/call';
import { stopSpeech } from '../state/speech';
import { closeMicrophone, type Microphone, monoSamples, openMicrophone } from './microphone';
import { encodeWav, meterLevel } from './wav';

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

interface Session {
  chatId: Id;
  microphone: Microphone;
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

/**
 * Starts recording from the default microphone. `onLimit` is called when the longest recording a message
 * can carry has been reached; the caller then finishes it. Rejects with a RecordingError the owner can read.
 */
export async function startRecording(chatId: Id, onLimit: () => void): Promise<void> {
  if (session || currentCall.get()) return;
  stopSpeech();
  const ownVoice = chatId === VOICE_SAMPLE;
  const microphone = await openMicrophone({
    sampleRate: { ideal: ownVoice ? VOICE_FORMAT.sampleRate : AUDIO_FORMAT.sampleRate },
    // Clean-up that helps a message be understood changes how a voice sounds.
    ...(ownVoice ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : {}),
  });
  // Another recording or a call began while macOS was asking.
  if (session || currentCall.get()) {
    closeMicrophone(microphone);
    return;
  }
  const current: Session = { chatId, microphone, blocks: [], frames: 0, sampleRate: 0, drained: Promise.resolve() };
  session = current;
  recording.set({ chatId, startedAt: Date.now(), level: 0, finishing: false });
  current.drained = drain(current, onLimit);
}

async function drain(current: Session, onLimit: () => void): Promise<void> {
  let levelAt = 0;
  let limited = false;
  try {
    for (;;) {
      const { value: frames, done } = await current.microphone.reader.read();
      if (done || !frames) return;
      try {
        // A device that changes rate mid-recording (headphones plugged in) would garble the rest.
        if (current.sampleRate !== 0 && frames.sampleRate !== current.sampleRate) continue;
        current.sampleRate = frames.sampleRate;
        const block = monoSamples(frames);
        current.blocks.push(block);
        current.frames += block.length;
        const now = performance.now();
        if (now - levelAt >= LEVEL_INTERVAL_MS && session === current) {
          levelAt = now;
          const level = meterLevel(block);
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

/** Stops and throws away the recording in progress. */
export function cancelRecording(): void {
  const current = session;
  session = null;
  recording.set(null);
  if (!current) return;
  closeMicrophone(current.microphone);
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
  closeMicrophone(current.microphone);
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
