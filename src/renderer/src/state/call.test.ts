import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_FORMAT,
  type CallActivity,
  type CallEvent,
  type Chat,
  type InstalledModel,
  type Message,
  type Settings,
  type VoiceRecording,
} from '../../../shared/types';
import { recording } from '../chat/recorder';
import { toast } from '../components/ui/toast';
import { currentCall, endCall, startCall } from './call';
import { conversations } from './conversations';
import { finishReply, generationFor, live } from './live';
import { models } from './models';
import { settings } from './settings';
import { setVoice, speech, stopSpeech } from './speech';
import { ui } from './ui';

vi.mock('../components/ui/toast', () => ({ toast: vi.fn() }));

const FEED = AUDIO_FORMAT.sampleRate / 10;

interface Verdict {
  hearing?: boolean;
  keepFrom?: number;
  events?: CallEvent[];
}

/** Main, the microphone and the speakers. */
function world() {
  const requests: { channel: string; request: Record<string, unknown> }[] = [];
  const frames: Float32Array[] = [];
  let wake: (() => void) | null = null;
  let heard = 0;
  let nextId = 0;
  const state = {
    requests,
    /** Answers to the feeds to come, in order; then nothing more happens. Null is a call that is over. */
    verdicts: [] as (Verdict | null)[],
    activities: [] as CallActivity[],
    /** Whether `speech:next` has sound to give. */
    audible: false,
    /** While set, attachments wait to be stored. */
    storing: null as Promise<void> | null,
    contexts: [] as { state: string }[],
    microphone: 'closed',
    of: (channel: string) => requests.filter((entry) => entry.channel === channel).map((entry) => entry.request),
    /** Says this much, each sample telling where in the call it was, and lets main answer. */
    async say(feeds = 1) {
      for (let feed = 0; feed < feeds; feed++) {
        frames.push(new Float32Array(FEED).map((_, index) => (heard + index) / 32768));
        heard += FEED;
        wake?.();
        await settle();
      }
    },
    unplug() {
      state.microphone = 'closed';
      wake?.();
    },
  };
  const message = (role: 'user' | 'assistant', attachments: string[] = []): Message =>
    ({ id: `${role}-${++nextId}`, role, content: '', status: 'complete', attachments, savedMemories: [] }) as never;
  const started = (request: Record<string, unknown>) => ({
    generationId: `generation-${++nextId}`,
    chatId: 'c',
    userMessage: message('user', request.attachmentIds as string[]),
    assistantMessage: message('assistant'),
  });
  const answers: Record<string, (request: Record<string, unknown>) => unknown> = {
    'call:start': () => ({ callId: 'call' }),
    'call:feed': ({ activity }) => {
      state.activities.push(activity as CallActivity);
      const verdict = state.verdicts.shift();
      return verdict === null ? null : { hearing: false, keepFrom: 0, events: [], ...verdict };
    },
    'attachments:add': async () => {
      await state.storing;
      return { id: `sound-${++nextId}` };
    },
    'messages:send': started,
    'messages:edit': started,
    'speech:start': () => ({ speechId: `speech-${++nextId}` }),
    'speech:next': async () => {
      while (!state.audible) await new Promise((resolve) => setTimeout(resolve, 10));
      return { samples: new Uint8Array(44_100 * 2 * 60) };
    },
  };
  vi.stubGlobal('window', {
    locret: {
      invoke: async (channel: string, request: Record<string, unknown>) => {
        requests.push({ channel, request });
        return { ok: true, value: await answers[channel]?.(request) };
      },
    },
  });
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async (constraints: unknown) => {
        requests.push({ channel: 'microphone', request: constraints as Record<string, unknown> });
        state.microphone = 'open';
        const track = { stop: () => state.unplug() };
        return { getAudioTracks: () => [track], getTracks: () => [track] };
      },
    },
  });
  vi.stubGlobal(
    'MediaStreamTrackProcessor',
    class {
      readable = {
        getReader: () => ({
          cancel: async () => {},
          read: async () => {
            while (frames.length === 0 && state.microphone === 'open') {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            const samples = frames.shift();
            if (!samples) return { done: true };
            const value = {
              numberOfFrames: samples.length,
              numberOfChannels: 1,
              sampleRate: AUDIO_FORMAT.sampleRate,
              copyTo: (destination: Float32Array) => destination.set(samples),
              close: () => {},
            };
            return { value, done: false };
          },
        }),
      };
    },
  );
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running';
      currentTime = 0;
      constructor() {
        state.contexts.push(this);
      }
      async suspend() {
        this.state = 'suspended';
      }
      async resume() {
        this.state = 'running';
      }
      async close() {
        this.state = 'closed';
      }
      createBuffer(_channels: number, length: number, rate: number) {
        return { duration: length / rate, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() {
        return { connect: () => {}, start: () => {} };
      }
    },
  );
  return state;
}

/** Long enough for anything already on its way, and for a waiting `speech:next` to look again. */
const settle = () => vi.advanceTimersByTimeAsync(20);

const finish = (status: Message['status'] = 'complete') => {
  const reply = conversations.get().c?.messages.at(-1);
  if (reply) finishReply({ generationId: generationFor('c') ?? '', chatId: 'c', message: { ...reply, status } });
};

/** The first and last sample of a WAV, which tell where in the call it was cut from. */
function span(bytes: unknown): [number, number] {
  const view = new DataView((bytes as Uint8Array).buffer);
  return [view.getInt16(AUDIO_FORMAT.headerBytes, true), view.getInt16(view.byteLength - 2, true)];
}

describe('a call', () => {
  let main: ReturnType<typeof world>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    main = world();
    settings.set({ status: 'ready', value: { speakReplies: false } as Settings });
    models.set((state) => ({ ...state, installed: { status: 'ready', value: [{ kind: 'voice' } as InstalledModel] } }));
    setVoice([{} as VoiceRecording]);
    ui.set((state) => ({ ...state, route: { name: 'chat', chatId: 'c' } }));
    live.set({});
    conversations.set({
      c: {
        chatId: 'c',
        chat: { id: 'c' } as Chat,
        status: 'ready',
        error: null,
        messages: [],
        olderCursor: null,
        loadingOlder: false,
        focus: null,
      },
    });
    await startCall('c');
  });
  afterEach(() => {
    endCall();
    stopSpeech();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Says a turn that starts 800 samples in and is judged over after three feeds. */
  const sayTurn = async () => {
    main.verdicts.push({}, { hearing: true, events: [{ type: 'began', from: 800 }] });
    await main.say(2);
    expect(currentCall.get()?.phase).toBe('hearing');
    main.verdicts.push({ keepFrom: 3 * FEED, events: [{ type: 'ended', from: 800, to: 2 * FEED }] });
    await main.say();
  };

  it('asks for the echo of its own voice to be taken out', () => {
    expect(main.of('microphone')[0]).toMatchObject({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    expect(currentCall.get()).toMatchObject({ chatId: 'c', phase: 'listening' });
  });

  it('sends a finished turn as a recording, reads the reply aloud, then listens again', async () => {
    await sayTurn();
    const [added] = main.of('attachments:add');
    expect(added).toMatchObject({ chatId: 'c', mimeType: 'audio/wav' });
    expect(added?.name).toMatch(/^Call \d\d\.\d\d\.\d\d\.wav$/);
    expect(span(added?.bytes)).toEqual([800, 2 * FEED - 1]);
    expect(main.of('messages:send')).toEqual([{ chatId: 'c', content: '', attachmentIds: [expect.any(String)] }]);
    // Though replies are not read aloud otherwise.
    expect(speech.get()).toMatchObject({ chatId: 'c', starting: true });

    await main.say();
    expect(currentCall.get()?.phase).toBe('thinking');
    main.audible = true;
    await settle();
    await main.say();
    expect(currentCall.get()?.phase).toBe('speaking');
    finish();
    await main.say();
    expect(currentCall.get()?.phase).toBe('speaking');
    stopSpeech();
    await main.say();
    expect(currentCall.get()?.phase).toBe('listening');
    expect(main.activities).toEqual(['quiet', 'quiet', 'quiet', 'thinking', 'speaking', 'speaking', 'quiet']);
  });

  it('stops the reply and replaces the message when the owner carries on', async () => {
    await sayTurn();
    const first = conversations.get().c?.messages[0]?.id;
    main.verdicts.push({ hearing: true }, { hearing: true, events: [{ type: 'carried-on' }] });
    await main.say(2);
    expect(main.of('generation:stop')).toHaveLength(1);
    expect(speech.get()).toBeNull();
    expect(currentCall.get()?.phase).toBe('hearing');

    main.verdicts.push({ keepFrom: 6 * FEED, events: [{ type: 'ended', from: 800, to: 6 * FEED }] });
    await main.say();
    // Main writes one reply at a time, and the one that was stopped has not ended yet.
    expect(main.of('messages:edit')).toEqual([]);
    finish('stopped');
    await settle();
    expect(main.of('messages:edit')).toEqual([{ messageId: first, content: '', attachmentIds: [expect.any(String)] }]);
    expect(span(main.of('attachments:add')[1]?.bytes)).toEqual([800, 6 * FEED - 1]);
    expect(main.of('messages:send')).toHaveLength(1);
  });

  it('sends a turn carried on with as a new message when the earlier one is gone', async () => {
    await sayTurn();
    main.verdicts.push({ events: [{ type: 'carried-on' }] });
    await main.say();
    finish('stopped');
    conversations.set((state) => (state.c ? { c: { ...state.c, messages: [] } } : state));
    main.verdicts.push({ events: [{ type: 'ended', from: 800, to: 5 * FEED }] });
    await main.say();
    expect(main.of('messages:edit')).toEqual([]);
    expect(main.of('messages:send')).toHaveLength(2);
  });

  it('never sends the first part of a turn carried on with before it had gone', async () => {
    let stored = () => {};
    main.storing = new Promise((resolve) => {
      stored = resolve;
    });
    await sayTurn();
    main.verdicts.push({ events: [{ type: 'carried-on' }] });
    await main.say();
    stored();
    await settle();
    expect(main.of('messages:send')).toEqual([]);
    expect(main.of('attachments:remove')).toHaveLength(1);
    main.verdicts.push({ events: [{ type: 'ended', from: 800, to: 5 * FEED }] });
    await main.say();
    expect(main.of('messages:send')).toHaveLength(1);
  });

  it('holds the first words of a reply back while the owner may be carrying on', async () => {
    await sayTurn();
    main.verdicts.push({ hearing: true });
    await main.say();
    main.audible = true;
    await settle();
    expect(main.contexts[0]?.state).toBe('suspended');
    main.verdicts.push({ hearing: false });
    await main.say();
    expect(main.activities.at(-1)).toBe('thinking');
    expect(main.contexts[0]?.state).toBe('running');
    await main.say();
    expect(main.activities.at(-1)).toBe('speaking');
  });

  it('pauses the reply when it may be interrupted, and stops it for good only when it is', async () => {
    await sayTurn();
    main.audible = true;
    await settle();
    main.verdicts.push({ hearing: true, events: [{ type: 'suspected' }] });
    await main.say();
    expect(main.contexts[0]?.state).toBe('suspended');
    main.verdicts.push({ events: [{ type: 'dismissed' }] });
    await main.say();
    expect(main.activities.at(-1)).toBe('quiet');
    expect(main.contexts[0]?.state).toBe('running');
    expect(main.of('generation:stop')).toEqual([]);

    main.verdicts.push({ hearing: true, events: [{ type: 'suspected' }] });
    main.verdicts.push({ hearing: true, events: [{ type: 'interrupted', from: 6 * FEED }] });
    await main.say(2);
    expect(main.contexts[0]?.state).toBe('closed');
    expect(main.of('generation:stop')).toHaveLength(1);
    finish('stopped');
    main.verdicts.push({ events: [{ type: 'ended', from: 6 * FEED, to: 8 * FEED }] });
    await main.say();
    // A turn of its own: what it interrupted was the answer to a finished one.
    expect(main.of('messages:edit')).toEqual([]);
    expect(main.of('messages:send')).toHaveLength(2);
  });

  it('sends nothing when it ends part way through a turn, and lets a reply finish as text', async () => {
    await sayTurn();
    endCall();
    expect(main.of('generation:stop')).toEqual([]);
    expect(speech.get()).toBeNull();
    expect(generationFor('c')).not.toBeNull();
    finish();

    await startCall('c');
    main.verdicts.push({ events: [{ type: 'began', from: 0 }] });
    await main.say();
    endCall();
    await main.say(3);
    expect(currentCall.get()).toBeNull();
    expect(main.microphone).toBe('closed');
    expect(main.of('call:end')).toHaveLength(2);
    expect(main.of('messages:send')).toHaveLength(1);
  });

  it('queues what is said while main is listening, and sends it on in order', async () => {
    let answer = () => {};
    const { invoke } = window.locret as unknown as { invoke: (channel: string, request: object) => Promise<unknown> };
    let held = true;
    vi.stubGlobal('window', {
      locret: {
        invoke: async (channel: string, request: object) => {
          if (channel === 'call:feed' && held) {
            held = false;
            await new Promise<void>((resolve) => {
              answer = resolve;
            });
          }
          return invoke(channel, request);
        },
      },
    });
    await main.say(30);
    expect(main.of('call:feed')).toEqual([]);
    answer();
    await settle();
    const fed = main.of('call:feed').map((request) => request.samples as Uint8Array);
    // Two seconds is the most main takes at once.
    expect(fed.map((samples) => samples.length / 2)).toEqual([FEED, 20 * FEED, 9 * FEED]);
    const all = new Int16Array(new Uint8Array(fed.flatMap((samples) => [...samples])).buffer);
    expect(all.every((sample, index) => sample === Math.min(index, 32767))).toBe(true);
  });

  it('ends, and says so, when main ends it or the microphone goes away', async () => {
    main.verdicts.push(null);
    await main.say();
    expect(currentCall.get()).toBeNull();
    expect(toast).toHaveBeenCalledTimes(1);

    await startCall('c');
    main.unplug();
    await settle();
    expect(currentCall.get()).toBeNull();
    expect(toast).toHaveBeenLastCalledWith('The call ended.', expect.objectContaining({ tone: 'danger' }));
  });

  it('does not start in a chat that has been left', async () => {
    endCall();
    ui.set((state) => ({ ...state, route: { name: 'models' } }));
    await startCall('c');
    expect(currentCall.get()).toBeNull();
    expect(main.of('microphone')).toHaveLength(1);
  });

  it('does not start while something is being recorded', async () => {
    endCall();
    recording.set({ chatId: 'c', startedAt: 0, level: 0, finishing: false });
    await startCall('c');
    expect(currentCall.get()).toBeNull();
    recording.set(null);
  });
});
