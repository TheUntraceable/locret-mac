import { type Id, type SpeechSource, VOICE_FORMAT, type VoiceRecording } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore, useStore } from '../lib/store';
import { currentCall } from './call';
import { type Loadable, models } from './models';
import { settings } from './settings';
import { ui } from './ui';

/** The owner's recordings of their voice; their sound stays in main. */
export const voice = createStore<Loadable<VoiceRecording[]>>({ status: 'loading' });

export async function loadVoice() {
  try {
    setVoice(await call('voice:list'));
  } catch (error) {
    voice.set({ status: 'error', error: errorMessage(error) });
  }
}

export const setVoice = (value: VoiceRecording[]) => voice.set({ status: 'ready', value });

const hasModel = (state: ReturnType<typeof models.get>) =>
  state.installed.status === 'ready' && state.installed.value.some((model) => model.kind === 'voice');
const hasRecording = (state: Loadable<VoiceRecording[]>) => state.status === 'ready' && state.value.length > 0;

export const useVoiceModel = () => useStore(models, hasModel);

/** Whether replies can be read aloud: the model is here and there is a voice for it. */
export function useCanSpeak(): boolean {
  const model = useStore(models, hasModel);
  const recorded = useStore(voice, hasRecording);
  return model && recorded;
}

/** What is being read aloud. `chatId` and `messageId` are null for the sample line in Settings. */
export interface SpeechState {
  chatId: Id | null;
  messageId: Id | null;
  /** Nothing has been heard of it yet. */
  starting: boolean;
  /** Held part way, or before its first sound, until `resumeSpeech`. */
  paused: boolean;
}

export const speech = createStore<SpeechState | null>(null);

interface Playback {
  id: Id | null;
  context: AudioContext;
  /** When, on the context's clock, the sound queued so far ends. */
  endsAt: number;
}

let playback: Playback | null = null;
/** The reply to read once the one being read is over: the answer to a message that had been waiting its turn. */
let following: { chatId: Id; messageId: Id } | null = null;

/** Main is asked for more once less than this is left to play; a passage takes about a third of its length to make. */
const AHEAD_SECONDS = 12;

export function stopSpeech() {
  const current = playback;
  playback = null;
  following = null;
  speech.set(null);
  if (!current) return;
  // Closing drops the sound queued in it, at once.
  void current.context.close();
  if (current.id) void call('speech:stop', { speechId: current.id }).catch(() => {});
}

/** Silences what is being read, to go on from the same place. */
export function pauseSpeech() {
  if (!playback || speech.get()?.paused) return;
  void playback.context.suspend();
  speech.set((state) => state && { ...state, paused: true });
}

export function resumeSpeech() {
  if (!playback || !speech.get()?.paused) return;
  void playback.context.resume();
  speech.set((state) => state && { ...state, paused: false });
}

/** The reply being saved as an audio file, from the click until main has written it. */
export const saving = createStore<{ messageId: Id } | null>(null);

export async function saveAudio(messageId: Id) {
  stopSpeech();
  const current = { messageId };
  saving.set(current);
  try {
    const result = await call('speech:save', { messageId });
    if (result.status === 'saved') {
      toast('Audio saved.', { description: `Saved as ${result.fileName}.` });
      return;
    }
    // Main answers a dialog the owner cancelled in the same way, so look for what took this one's place.
    const now = saving.get();
    if (now && (now !== current || speech.get())) toast('Stopped saving the audio.');
  } catch (error) {
    toast('Couldn’t save the audio.', { description: errorMessage(error), tone: 'danger' });
  } finally {
    saving.set((now) => (now === current ? null : now));
  }
}

export function stopSaving() {
  saving.set(null);
  void call('speech:cancel-save').catch(() => {});
}

async function speak(source: SpeechSource, chatId: Id | null) {
  stopSpeech();
  const current: Playback = { id: null, context: new AudioContext({ sampleRate: VOICE_FORMAT.sampleRate }), endsAt: 0 };
  playback = current;
  speech.set({ chatId, messageId: 'messageId' in source ? source.messageId : null, starting: true, paused: false });
  const over = () => playback !== current;
  try {
    const { speechId } = await call('speech:start', source);
    if (over()) {
      await call('speech:stop', { speechId });
      return;
    }
    current.id = speechId;
    for (;;) {
      const chunk = await call('speech:next', { speechId });
      if (over()) return;
      if (!chunk) break;
      play(current, chunk.samples);
      speech.set((state) => (state?.starting ? { ...state, starting: false } : state));
      await until(current, AHEAD_SECONDS);
      if (over()) return;
    }
    current.id = null;
    await until(current, 0);
    if (over()) return;
    const next = following;
    stopSpeech();
    if (next) void readAloud(next.chatId, next.messageId);
  } catch (error) {
    if (over()) return;
    stopSpeech();
    toast('Couldn’t read that aloud.', { description: errorMessage(error), tone: 'danger' });
  }
}

function play(current: Playback, bytes: Uint8Array) {
  const count = Math.floor(bytes.byteLength / 2);
  if (count === 0) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const buffer = current.context.createBuffer(1, count, VOICE_FORMAT.sampleRate);
  const channel = buffer.getChannelData(0);
  for (let index = 0; index < count; index++) channel[index] = view.getInt16(index * 2, true) / 32768;
  const source = current.context.createBufferSource();
  source.buffer = buffer;
  source.connect(current.context.destination);
  // A moment's lead, or the first sound of a passage that came late would be cut.
  const at = Math.max(current.endsAt, current.context.currentTime + 0.05);
  source.start(at);
  current.endsAt = at + buffer.duration;
}

/** Waits until no more than `seconds` of sound are left to play, or this playback is over. */
async function until(current: Playback, seconds: number) {
  while (playback === current && current.endsAt - current.context.currentTime > seconds) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const readAloud = (chatId: Id, messageId: Id) => speak({ messageId }, chatId);
export const trySample = () => speak({ sample: true }, null);

/**
 * A reply has begun in the chat on screen: whatever was being read gives way to it, and it is read as it is
 * written if the owner asked for that, or is on a call there. The answer to a `queued` message waits for the one before to be read.
 */
export function replyBegan(chatId: Id, messageId: Id, queued: boolean) {
  const { route } = ui.get();
  if (route.name !== 'chat' || route.chatId !== chatId) return;
  const state = settings.get();
  const onCall = currentCall.get()?.chatId === chatId;
  const wanted = onCall || (state.status === 'ready' && state.value.speakReplies === true);
  const speaks = wanted && hasModel(models.get()) && hasRecording(voice.get());
  if (queued && speech.get()) {
    if (speaks) following = { chatId, messageId };
    return;
  }
  stopSpeech();
  // Reading aloud would end a save, which only the owner may do; on a call they are waiting to be answered.
  if (speaks && (onCall || !saving.get())) void readAloud(chatId, messageId);
}

/** On every change of screen: the stop button is in the chat being read, or in Settings, so it ends when that is left. */
export function stopSpeechElsewhere() {
  const now = speech.get();
  if (!now) return;
  const { route } = ui.get();
  const here = now.chatId === null ? route.name === 'settings' : route.name === 'chat' && route.chatId === now.chatId;
  if (!here) stopSpeech();
}
