// What Chromium gives for a microphone track; lib.dom does not describe these everywhere.
interface AudioFrames {
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: 'f32-planar' }): void;
  close(): void;
}
type TrackProcessor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<AudioFrames> };

export interface Microphone {
  stream: MediaStream;
  reader: ReadableStreamDefaultReader<AudioFrames>;
}

const NOT_ALLOWED =
  'Locret isn’t allowed to use the microphone. Allow it in System Settings › Privacy & Security › Microphone, ' +
  'then try again.';
const NOT_FOUND = 'No microphone was found. Connect one and try again.';

/** Why the microphone could not be used, in words for the owner. */
export class RecordingError extends Error {}

/** The default microphone, heard in mono where it can be. Whoever opens it closes it. */
export async function openMicrophone(constraints: MediaTrackConstraints): Promise<Microphone> {
  const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor;
  if (!navigator.mediaDevices?.getUserMedia || !Processor) {
    throw new RecordingError('Recording isn’t available here.');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: { ideal: 1 }, ...constraints },
      video: false,
    });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') throw new RecordingError(NOT_ALLOWED);
    if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new RecordingError(NOT_FOUND);
    throw new RecordingError('The microphone couldn’t be started. Check it isn’t in use elsewhere and try again.');
  }
  const track = stream.getAudioTracks()[0];
  if (!track) throw new RecordingError(NOT_FOUND);
  return { stream, reader: new Processor({ track }).readable.getReader() };
}

export function closeMicrophone({ stream, reader }: Microphone): void {
  void reader.cancel().catch(() => {});
  for (const track of stream.getTracks()) track.stop();
}

export function monoSamples(frames: AudioFrames): Float32Array<ArrayBuffer> {
  const mono = new Float32Array(frames.numberOfFrames);
  frames.copyTo(mono, { planeIndex: 0, format: 'f32-planar' });
  if (frames.numberOfChannels === 1) return mono;
  const channel = new Float32Array(frames.numberOfFrames);
  for (let plane = 1; plane < frames.numberOfChannels; plane++) {
    frames.copyTo(channel, { planeIndex: plane, format: 'f32-planar' });
    for (let index = 0; index < mono.length; index++) mono[index] = (mono[index] ?? 0) + (channel[index] ?? 0);
  }
  for (let index = 0; index < mono.length; index++) mono[index] = (mono[index] ?? 0) / frames.numberOfChannels;
  return mono;
}
