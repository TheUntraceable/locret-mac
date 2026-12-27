import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ExportResult, InstalledModel, Settings, VoiceRecording } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { models } from './models';
import { settings } from './settings';
import { readAloud, replyBegan, saveAudio, saving, setVoice, speech, stopSaving, stopSpeech } from './speech';
import { ui } from './ui';

vi.mock('../components/ui/toast', () => ({ toast: vi.fn() }));

/** Main, with the save it has in hand. */
let answer: ((result: ExportResult) => void) | null = null;
const invoke = vi.fn(async (channel: string) => {
  if (channel === 'speech:save') {
    const value = await new Promise<ExportResult>((resolve) => {
      answer = resolve;
    });
    return { ok: true, value };
  }
  if (channel === 'speech:start' || channel === 'speech:cancel-save') answer?.({ status: 'cancelled' });
  if (channel === 'speech:next') return new Promise(() => {});
  return { ok: true, value: { speechId: 's' } };
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', { locret: { invoke } });
  vi.stubGlobal(
    'AudioContext',
    class {
      close = async () => {};
    },
  );
});
afterEach(() => {
  stopSpeech();
  vi.unstubAllGlobals();
});

test('a saved reply is named, and no longer being saved', async () => {
  const done = saveAudio('m');
  expect(saving.get()).toEqual({ messageId: 'm' });
  answer?.({ status: 'saved', fileName: 'Reply.wav' });
  await done;
  expect(toast).toHaveBeenCalledWith('Audio saved.', { description: 'Saved as Reply.wav.' });
  expect(saving.get()).toBeNull();
});

test('says so when reading aloud took the place of a save, but not when the owner cancelled it', async () => {
  let done = saveAudio('m');
  answer?.({ status: 'cancelled' });
  await done;
  done = saveAudio('m');
  stopSaving();
  await done;
  expect(toast).not.toHaveBeenCalled();

  done = saveAudio('m');
  void readAloud('c', 'other');
  await done;
  expect(toast).toHaveBeenCalledExactlyOnceWith('Stopped saving the audio.');
});

test('a new reply is not read by itself while another is being saved', async () => {
  settings.set({ status: 'ready', value: { speakReplies: true } as Settings });
  models.set((state) => ({ ...state, installed: { status: 'ready', value: [{ kind: 'voice' } as InstalledModel] } }));
  setVoice([{} as VoiceRecording]);
  ui.set((state) => ({ ...state, route: { name: 'chat', chatId: 'c' } }));
  const done = saveAudio('m');
  replyBegan('c', 'new', false);
  expect(speech.get()).toBeNull();
  answer?.({ status: 'saved', fileName: 'Reply.wav' });
  await done;
  replyBegan('c', 'new', false);
  expect(speech.get()).toMatchObject({ messageId: 'new' });
});
