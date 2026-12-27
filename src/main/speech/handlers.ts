import { type Id, type SpeechSource, VOICE_FORMAT, VOICE_LIMITS } from '../../shared/types';
import { AppError } from '../errors';
import type { IpcRouter } from '../ipc';
import type { Speaker } from './speaker';
import type { VoiceStore } from './voices';

const MAX_BYTES = VOICE_FORMAT.headerBytes + (VOICE_LIMITS.rawSeconds + 1) * VOICE_FORMAT.sampleRate * 2;

/** As with the vault's files, only main's own dialog names a path. Null means the owner cancelled. */
export interface SpeechDialogs {
  audioPath(defaultName: string): Promise<string | null>;
}

export function registerSpeechHandlers(
  router: IpcRouter,
  { voices, speaker, dialogs }: { voices: VoiceStore; speaker: Speaker; dialogs: SpeechDialogs },
): void {
  // The helper holds the recordings it was started with; a change starts it afresh next time.
  const changed = <T>(value: T): T => {
    speaker.reset();
    return value;
  };
  router.handle('voice:list', () => voices.list());
  router.handle('voice:add', (request) => {
    const { bytes, transcript } = (request ?? {}) as { bytes?: unknown; transcript?: unknown };
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BYTES) {
      throw new AppError('invalid-request', 'That isn’t a recording Locret can use');
    }
    if (typeof transcript !== 'string' || transcript.length > 10_000) {
      throw new AppError('invalid-request', 'transcript must be a string');
    }
    return changed(voices.add(bytes, transcript));
  });
  router.handle('voice:choose', (request) => changed(voices.choose(id(request, 'recordingId'))));
  router.handle('voice:delete', (request) => changed(voices.delete(id(request, 'recordingId'))));
  router.handle('voice:audio', (request) => ({ bytes: voices.audio(id(request, 'recordingId')) }));
  router.handle('voice:manner', () => ({ text: voices.manner() }));
  router.handle('voice:set-manner', (request) => {
    const { text } = (request ?? {}) as { text?: unknown };
    if (typeof text !== 'string' || text.length > VOICE_LIMITS.mannerChars) {
      throw new AppError('invalid-request', `Keep it to ${VOICE_LIMITS.mannerChars} characters`);
    }
    return { text: voices.setManner(text.trim()) };
  });

  router.handle('speech:start', (request) => speaker.start(source(request)));
  router.handle('speech:next', (request) => speaker.next(id(request, 'speechId')));
  router.handle('speech:stop', (request) => {
    speaker.stop(id(request, 'speechId'));
    return undefined;
  });
  router.handle('speech:save', (request) => speaker.save(id(request, 'messageId'), dialogs.audioPath));
  router.handle('speech:cancel-save', () => {
    speaker.cancelSave();
    return undefined;
  });
}

function source(request: unknown): SpeechSource {
  if ((request as { sample?: unknown } | undefined)?.sample === true) return { sample: true };
  return { messageId: id(request, 'messageId') };
}

function id(request: unknown, key: string): Id {
  const value = (request as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 100) {
    throw new AppError('invalid-request', `${key} must be a non-empty string`);
  }
  return value;
}
