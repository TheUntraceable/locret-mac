import {
  AUDIO_FORMAT,
  CALL_FEED_SECONDS,
  type CallActivity,
  type CallEvent,
  type CallVerdict,
  type Id,
} from '../../../shared/types';
import { closeMicrophone, type Microphone, monoSamples, openMicrophone, RecordingError } from '../chat/microphone';
import { recording } from '../chat/recorder';
import { Resampler } from '../chat/resampler';
import { Tape } from '../chat/tape';
import { encodeWav, meterLevel, pcm16, recordingName } from '../chat/wav';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore } from '../lib/store';
import { conversations, editMessage, sendMessage, stopGeneration } from './conversations';
import { generationFor, live } from './live';
import { pauseSpeech, resumeSpeech, speech, stopSpeech } from './speech';
import { ui } from './ui';

export type CallPhase = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking';

/** The call in progress, if any: one at a time. Only its state; the sound is in `active`. */
export interface CallState {
  chatId: Id;
  phase: CallPhase;
  /** How loud the last moment was, 0 to 1. */
  level: number;
}

export const currentCall = createStore<CallState | null>(null);

/** A turn, from its beginning until its reply is heard: until then the owner may carry on with it. */
interface Turn {
  from: number;
  /** The message it was last sent as, which is replaced if they do. */
  messageId: Id | null;
}

interface ActiveCall {
  /** Null until main has begun it. */
  id: Id | null;
  chatId: Id;
  microphone: Microphone | null;
  tape: Tape;
  /** How much of the tape main has been sent. */
  fed: number;
  feeding: boolean;
  turn: Turn | null;
  /** The owner has the floor: a turn is in progress. */
  talking: boolean;
  /** Turns ended and not yet sent; they go one at a time, in order. */
  sending: number;
  sent: Promise<void>;
}

// As with a recording, the samples stay out of the store and out of React, and go when the call does.
let active: ActiveCall | null = null;

const FEED_SAMPLES = AUDIO_FORMAT.sampleRate / 10;
const MAX_FEED_SAMPLES = AUDIO_FORMAT.sampleRate * CALL_FEED_SECONDS;
const LEVEL_INTERVAL_MS = 80;

/** Starts a call in this chat: from here the owner talks and is answered aloud, until `endCall`. */
export async function startCall(chatId: Id): Promise<void> {
  const { route } = ui.get();
  // Left while it was being made ready: a call is never out of sight.
  if (route.name !== 'chat' || route.chatId !== chatId) return;
  if (active || recording.get()) return;
  stopSpeech();
  const current: ActiveCall = {
    id: null,
    chatId,
    microphone: null,
    tape: new Tape(),
    fed: 0,
    feeding: false,
    turn: null,
    talking: false,
    sending: 0,
    sent: Promise.resolve(),
  };
  active = current;
  currentCall.set({ chatId, phase: 'starting', level: 0 });
  try {
    // Before main begins the call, which it would give up on while macOS asks about the microphone.
    const microphone = await openMicrophone({
      sampleRate: { ideal: AUDIO_FORMAT.sampleRate },
      // The replies come out of the speakers, and must not be heard as the owner.
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
    if (active !== current) {
      closeMicrophone(microphone);
      return;
    }
    current.microphone = microphone;
    const { callId } = await call('call:start', { chatId });
    if (active !== current) {
      await call('call:end', { callId });
      return;
    }
    current.id = callId;
    showPhase(current);
    void listen(current, microphone);
  } catch (error) {
    if (active !== current) return;
    endCall();
    const description = error instanceof RecordingError ? error.message : errorMessage(error);
    toast('Couldn’t start the call.', { description, tone: 'danger' });
  }
}

/** Hangs up. What the owner was saying is not sent; a reply being written goes on as text. */
export function endCall(): void {
  const current = active;
  active = null;
  currentCall.set(null);
  if (!current) return;
  if (current.microphone) closeMicrophone(current.microphone);
  if (current.id) void call('call:end', { callId: current.id }).catch(() => {});
  if (speech.get()?.chatId === current.chatId) stopSpeech();
}

async function listen(current: ActiveCall, { reader }: Microphone): Promise<void> {
  let resampler: Resampler | null = null;
  let levelAt = 0;
  for (;;) {
    // A device that went away ends the frames, or fails.
    const frames = await reader.read().then(
      ({ value }) => value,
      () => undefined,
    );
    if (active !== current) {
      frames?.close();
      return;
    }
    if (!frames) {
      endCall();
      toast('The call ended.', { description: 'The microphone was disconnected.', tone: 'danger' });
      return;
    }
    const { sampleRate } = frames;
    const block = monoSamples(frames);
    frames.close();
    // The rate changes when headphones are plugged in.
    if (resampler?.from !== sampleRate) resampler = new Resampler(sampleRate, AUDIO_FORMAT.sampleRate);
    current.tape.push(sampleRate === AUDIO_FORMAT.sampleRate ? block : resampler.push(block));
    const now = performance.now();
    if (now - levelAt >= LEVEL_INTERVAL_MS) {
      levelAt = now;
      const level = meterLevel(block);
      currentCall.set((state) => state && { ...state, level });
    }
    void feed(current);
  }
}

/** Sends main what it has not heard yet, one request at a time; what is said meanwhile goes in the next. */
async function feed(current: ActiveCall): Promise<void> {
  if (current.feeding || !current.id) return;
  current.feeding = true;
  try {
    while (current.tape.end - current.fed >= FEED_SAMPLES) {
      const to = Math.min(current.tape.end, current.fed + MAX_FEED_SAMPLES);
      const samples = pcm16(current.tape.cut(current.fed, to));
      current.fed = to;
      const activity = activityOf(current);
      // Its reply has been heard, or came to nothing; main no longer lets it be carried on with either.
      if (activity !== 'thinking' && !current.talking) current.turn = null;
      const verdict = await call('call:feed', { callId: current.id, samples, activity });
      if (active !== current) return;
      if (!verdict) {
        endCall();
        toast('The call ended.', {
          description: 'Locret stopped getting sound from the microphone. Call again to carry on.',
        });
        return;
      }
      act(current, verdict, activity);
    }
  } catch (error) {
    if (active !== current) return;
    endCall();
    toast('The call ended.', { description: errorMessage(error), tone: 'danger' });
  } finally {
    current.feeding = false;
  }
}

/** What the page is doing, as main is told it. */
function activityOf({ chatId, turn, talking, sending }: ActiveCall): CallActivity {
  const read = speech.get();
  const reading = read?.chatId === chatId;
  if (reading && !read.starting && !read.paused) return 'speaking';
  const answering = sending > 0 || reading || generationFor(chatId) !== null;
  return turn && !talking && answering ? 'thinking' : 'quiet';
}

function act(current: ActiveCall, { hearing, keepFrom, events }: CallVerdict, activity: CallActivity): void {
  for (const event of events) respond(current, event);
  // The first words of a reply wait while the owner may be carrying on, rather than talk over them.
  if (activity === 'thinking' && !current.talking) {
    if (hearing) pauseSpeech();
    else resumeSpeech();
  }
  showPhase(current);
  current.tape.dropBefore(Math.min(keepFrom, current.turn?.from ?? keepFrom));
}

function respond(current: ActiveCall, event: CallEvent): void {
  switch (event.type) {
    case 'began':
    case 'interrupted':
      current.turn = { from: event.from, messageId: null };
      takeFloor(current);
      break;
    case 'carried-on':
      takeFloor(current);
      break;
    case 'ended':
      current.talking = false;
      if (current.turn) queueTurn(current, current.turn, event.from, event.to);
      break;
    case 'suspected':
      pauseSpeech();
      break;
    case 'dismissed':
      resumeSpeech();
      break;
  }
}

function takeFloor(current: ActiveCall): void {
  current.talking = true;
  void stopGeneration(current.chatId);
}

function queueTurn(current: ActiveCall, turn: Turn, from: number, to: number): void {
  const bytes = encodeWav(current.tape.cut(from, to));
  current.sending++;
  current.sent = current.sent.then(() => sendTurn(current, turn, bytes)).finally(() => current.sending--);
}

async function sendTurn(current: ActiveCall, turn: Turn, bytes: Uint8Array): Promise<void> {
  const { chatId } = current;
  // Carried on with before it could be sent: the whole of it goes when it ends.
  const reopened = () => current.talking && current.turn === turn;
  if (active !== current || reopened()) return;
  try {
    const name = recordingName('Call');
    const { id } = await call('attachments:add', { chatId, name, mimeType: 'audio/wav', bytes });
    // Main writes one reply at a time, and one that has been stopped takes a moment to end.
    if (generationFor(chatId)) {
      void stopGeneration(chatId);
      await replyEnded(chatId);
    }
    if (active !== current || reopened()) {
      await call('attachments:remove', { attachmentId: id }).catch(() => {});
      return;
    }
    const earlier = messagesOf(chatId).find((message) => message.id === turn.messageId);
    const sent = earlier ? await editMessage(chatId, earlier.id, '', [id]) : await sendMessage(chatId, '', [id]);
    // Why not has been shown.
    if (!sent) {
      if (active === current) endCall();
      return;
    }
    turn.messageId = messagesOf(chatId).findLast((message) => message.role === 'user')?.id ?? null;
    // They started talking again while it was on its way.
    if (active === current && current.talking) void stopGeneration(chatId);
  } catch (error) {
    if (active !== current) return;
    endCall();
    toast('The call ended.', { description: errorMessage(error), tone: 'danger' });
  }
}

const messagesOf = (chatId: Id) => conversations.get()[chatId]?.messages ?? [];

function replyEnded(chatId: Id): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (generationFor(chatId)) return;
      unsubscribe();
      resolve();
    };
    const unsubscribe = live.subscribe(check);
    check();
  });
}

function showPhase(current: ActiveCall): void {
  const phase = phaseOf(current);
  currentCall.set((state) => (state && state.phase !== phase ? { ...state, phase } : state));
}

function phaseOf(current: ActiveCall): CallPhase {
  if (current.talking) return 'hearing';
  const activity = activityOf(current);
  // Held for a moment in case someone is cutting in, a reply is still being spoken.
  if (activity === 'quiet' && speech.get()?.chatId === current.chatId) return 'speaking';
  return activity === 'quiet' ? 'listening' : activity;
}
