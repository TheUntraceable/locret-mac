import { Mic, Play, Square, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { type Id, type SpeechSpeed, VOICE_LIMITS, VOICE_MODEL, type VoiceRecording } from '../../../shared/types';
import { RecordingStatus } from '../chat/Composer';
import { RecordingError } from '../chat/microphone';
import { cancelRecording, finishRecording, recording, startRecording, VOICE_SAMPLE } from '../chat/recorder';
import { formatDuration } from '../chat/wav';
import { Button, IconButton } from '../components/ui/button';
import { Select, Switch, Textarea } from '../components/ui/controls';
import { ConfirmDialog, Dialog, DialogActions } from '../components/ui/dialog';
import { ICON_SM } from '../components/ui/icon';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { formatBytes } from '../lib/format';
import { useStore } from '../lib/store';
import { DownloadControls, DownloadProgress } from '../models/ModelsScreen';
import { deleteModel, models, upsertDownload } from '../state/models';
import { settings, updateSettings } from '../state/settings';
import { loadVoice, setVoice, speech, stopSpeech, trySample, useCanSpeak, voice } from '../state/speech';
import { Group, Heading, Row } from './SettingsScreen';
import { nextPassage, PASSAGES, pairFiles, voiceWav } from './voice-files';

const SPEEDS = [
  { value: '0.8', label: 'Slow' },
  { value: '0.9', label: 'A bit slower' },
  { value: '1', label: 'Like me' },
  { value: '1.15', label: 'Faster' },
];

export function Voice() {
  const canSpeak = useCanSpeak();
  const speakReplies = useStore(settings, (state) => state.status === 'ready' && state.value.speakReplies === true);
  const interrupts = useStore(settings, (state) => state.status !== 'ready' || state.value.voiceInterrupts !== false);
  const speed = useStore(settings, (state) => (state.status === 'ready' ? (state.value.speechSpeed ?? 1) : 1));
  const sample = useStore(speech, (state) => (state ? (state.starting ? 'starting' : 'speaking') : 'idle'));
  return (
    <>
      <Heading title="Voice" body="Locret can read replies aloud in your own voice, made entirely on this Mac." />
      <Group>
        <VoiceModel />
        <Row label="Read replies aloud" description="Each new reply is spoken as it is written.">
          <Switch
            label="Read replies aloud"
            checked={canSpeak && speakReplies}
            disabled={!canSpeak}
            onCheckedChange={(next) => void updateSettings({ speakReplies: next })}
          />
        </Row>
        <Row label="Speed" description="Measured against how fast you talk in your recordings.">
          <Select
            label="Speed"
            value={String(speed)}
            options={SPEEDS}
            onValueChange={(next) => void updateSettings({ speechSpeed: Number(next) as SpeechSpeed })}
          />
        </Row>
        <Row
          label="Interrupt by talking"
          description="Locret stops speaking when you talk over it on a call. Turn this off if it cuts itself off on loud speakers."
        >
          <Switch
            label="Interrupt by talking"
            checked={interrupts}
            onCheckedChange={(next) => void updateSettings({ voiceInterrupts: next })}
          />
        </Row>
        <Row
          label="Try it"
          description={canSpeak ? 'Hear a line in your voice.' : 'Needs the voice model and a recording of you.'}
        >
          <Button
            variant="secondary"
            size="sm"
            disabled={!canSpeak}
            onClick={() => (sample === 'idle' ? void trySample() : stopSpeech())}
          >
            {sample === 'idle' ? 'Play' : sample === 'starting' ? 'Starting…' : 'Stop'}
          </Button>
        </Row>
      </Group>
      <Manner />
      <Recordings />
    </>
  );
}

/** How replies read aloud are worded: it goes to the model with each one. */
function Manner() {
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const id = useId();
  useEffect(() => {
    call('voice:manner').then(
      (value) => {
        setSaved(value.text);
        setText(value.text);
      },
      (error) => toast('Couldn’t load how you talk.', { description: errorMessage(error), tone: 'danger' }),
    );
  }, []);
  const save = async () => {
    setSaving(true);
    try {
      const value = await call('voice:set-manner', { text: text.trim() });
      setSaved(value.text);
      setText(value.text);
    } catch (error) {
      toast('Couldn’t save how you talk.', { description: errorMessage(error), tone: 'danger' });
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="mt-8">
      <label htmlFor={id} className="font-semibold text-fg text-sm">
        How you talk
      </label>
      <p className="mt-0.5 mb-3 text-muted text-sm">
        Replies are worded this way on a call, and while “Read replies aloud” is on. Add the words and phrases you
        really use.
      </p>
      <Textarea
        id={id}
        rows={4}
        value={text}
        disabled={saved === null}
        maxLength={VOICE_LIMITS.mannerChars}
        onChange={(event) => setText(event.target.value)}
        className="w-full text-sm leading-[21px]"
      />
      {saved !== null && text !== saved && (
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setText(saved)}>
            Discard changes
          </Button>
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
    </section>
  );
}

function VoiceModel() {
  const installed = useStore(models, (state) => state.installed);
  const downloads = useStore(models, (state) => state.downloads);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const model = installed.status === 'ready' ? installed.value.find((item) => item.kind === 'voice') : undefined;
  const download =
    downloads.status === 'ready' && !model
      ? downloads.value.find((d) => d.kind === 'voice' && d.status !== 'cancelled' && d.status !== 'completed')
      : undefined;

  const start = async () => {
    setStarting(true);
    try {
      const { repoId, revision, filePath } = VOICE_MODEL;
      upsertDownload(await call('downloads:start', { kind: 'voice', repoId, revision, filePath, projectorPath: null }));
    } catch (error) {
      toast('Couldn’t start the download.', { description: errorMessage(error), tone: 'danger' });
    } finally {
      setStarting(false);
    }
  };

  return (
    <div>
      <Row
        label="Voice model"
        description={`${VOICE_MODEL.displayName}, ${formatBytes(VOICE_MODEL.sizeBytes)}. Uses about 3 GB of memory while it speaks.`}
      >
        {model ? (
          <IconButton label="Delete voice model" size="sm" onClick={() => setDeleting(true)}>
            <Trash2 {...ICON_SM} />
          </IconButton>
        ) : download ? (
          <DownloadControls download={download} />
        ) : (
          <Button
            variant="secondary"
            size="sm"
            disabled={starting || installed.status !== 'ready'}
            onClick={() => void start()}
          >
            Download
          </Button>
        )}
      </Row>
      {download && (
        <div className="px-4 pb-3.5">
          <DownloadProgress download={download} />
        </div>
      )}
      {model && (
        <ConfirmDialog
          open={deleting}
          onOpenChange={setDeleting}
          title="Delete the voice model?"
          description={`${formatBytes(model.sizeBytes)} will be removed from this Mac. Your recordings stay in the vault.`}
          confirmLabel="Delete model"
          onConfirm={() => deleteModel(model)}
        />
      )}
    </div>
  );
}

/** The recording being played back; one at a time, and it ends when Settings is left. */
function useListen() {
  const [playing, setPlaying] = useState<Id | null>(null);
  const player = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const stop = () => {
    player.current?.audio.pause();
    if (player.current) URL.revokeObjectURL(player.current.url);
    player.current = null;
    setPlaying(null);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: only as the page is left
  useEffect(() => stop, []);
  const toggle = async (recordingId: Id) => {
    const again = playing === recordingId;
    stop();
    if (again) return;
    stopSpeech();
    try {
      const { bytes } = await call('voice:audio', { recordingId });
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }));
      const audio = new Audio(url);
      player.current = { audio, url };
      audio.addEventListener('ended', stop);
      setPlaying(recordingId);
      await audio.play();
    } catch (error) {
      stop();
      toast('Couldn’t play that recording.', { description: errorMessage(error), tone: 'danger' });
    }
  };
  return { playing, toggle, stop };
}

function Recordings() {
  const state = useStore(voice, (current) => current);
  const listen = useListen();
  const [adding, setAdding] = useState(false);
  if (state.status === 'loading') return null;
  if (state.status === 'error') {
    return (
      <div className="mt-8 flex items-center gap-3 rounded-card border border-border px-4 py-3">
        <p className="flex-1 text-muted text-sm">Couldn’t load your recordings. {state.error}</p>
        <Button variant="secondary" size="xs" onClick={() => void loadVoice()}>
          Try again
        </Button>
      </div>
    );
  }
  const list = state.value;
  const change = async (channel: 'voice:choose' | 'voice:delete', recordingId: Id) => {
    listen.stop();
    stopSpeech();
    try {
      setVoice(await call(channel, { recordingId }));
    } catch (error) {
      toast(channel === 'voice:choose' ? 'Couldn’t choose that recording.' : 'Couldn’t delete that recording.', {
        description: errorMessage(error),
        tone: 'danger',
      });
    }
  };
  return (
    <section className="mt-8">
      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <h3 className="font-semibold text-fg text-sm">Your recordings</h3>
          <p className="mt-0.5 text-muted text-sm">
            Every one teaches Locret what you sound like. The one in use also sets the mood. They stay in your encrypted
            vault.
          </p>
        </div>
        {list.length < VOICE_LIMITS.recordings && (
          <Button variant="secondary" size="sm" className="shrink-0" onClick={() => setAdding(true)}>
            Add recording
          </Button>
        )}
      </div>
      {list.length === 0 ? (
        <p className="rounded-card border border-border px-4 py-3.5 text-muted text-sm">
          None yet. Read a short passage aloud to give Locret your voice; one is enough to start.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border bg-surface">
          {list.map((item) => (
            <RecordingRow
              key={item.id}
              item={item}
              playing={listen.playing === item.id}
              onPlay={() => void listen.toggle(item.id)}
              onChoose={() => void change('voice:choose', item.id)}
              onDelete={() => void change('voice:delete', item.id)}
            />
          ))}
        </ul>
      )}
      {adding && <AddRecording recorded={list.map((item) => item.transcript)} onClose={() => setAdding(false)} />}
    </section>
  );
}

function RecordingRow({
  item,
  playing,
  onPlay,
  onChoose,
  onDelete,
}: {
  item: VoiceRecording;
  playing: boolean;
  onPlay: () => void;
  onChoose: () => void;
  onDelete: () => void;
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <IconButton label={playing ? 'Stop' : 'Play recording'} size="sm" onClick={onPlay}>
        {playing ? (
          <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />
        ) : (
          <Play size={12} strokeWidth={0} fill="currentColor" aria-hidden />
        )}
      </IconButton>
      <div className="min-w-0 flex-1">
        <p className="truncate text-fg text-sm" title={item.transcript}>
          {item.transcript}
        </p>
        <p className="mt-0.5 text-faint text-xs tabular-nums">{formatDuration(item.seconds * 1000)}</p>
      </div>
      {item.chosen ? (
        <span className="text-success-fg text-xs">In use</span>
      ) : (
        <Button variant="ghost" size="xs" onClick={onChoose}>
          Use this one
        </Button>
      )}
      <IconButton label="Delete recording" size="sm" onClick={onDelete}>
        <Trash2 {...ICON_SM} />
      </IconButton>
    </li>
  );
}

/** Reads out a passage to record, or takes sound files with the words said in them. */
function AddRecording({ recorded, onClose }: { recorded: string[]; onClose: () => void }) {
  const [passage, setPassage] = useState(() => nextPassage(recorded));
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** Sound files whose words are not known, asked for one at a time. */
  const [unwritten, setUnwritten] = useState<File[]>([]);
  const [words, setWords] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const current = useStore(recording, (state) => (state?.chatId === VOICE_SAMPLE ? state : null));
  const [text, setText] = useState(() => PASSAGES[passage] ?? '');
  const another = () => {
    const next = (passage + 1) % PASSAGES.length;
    setPassage(next);
    setText(PASSAGES[next] ?? '');
  };

  useEffect(
    () => () => {
      if (recording.get()?.chatId === VOICE_SAMPLE) cancelRecording();
    },
    [],
  );

  const add = async (bytes: Uint8Array, transcript: string) => setVoice(await call('voice:add', { bytes, transcript }));

  const finish = async () => {
    setSaving(true);
    try {
      const bytes = await finishRecording();
      if (!bytes) return;
      await add(bytes, text);
      onClose();
    } catch (error) {
      setProblem(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const record = async () => {
    setProblem(null);
    try {
      await startRecording(VOICE_SAMPLE, () => void finish());
    } catch (error) {
      setProblem(error instanceof RecordingError ? error.message : 'The microphone couldn’t be started.');
    }
  };

  const take = async (files: File[]) => {
    setProblem(null);
    setSaving(true);
    const missing: File[] = [];
    const failed: string[] = [];
    for (const { audio, text: written } of pairFiles(files)) {
      const transcript = (await written?.text())?.trim();
      if (!transcript) {
        missing.push(audio);
        continue;
      }
      try {
        await add(await voiceWav(audio), transcript);
      } catch (error) {
        failed.push(`${audio.name}: ${describe(error)}`);
      }
    }
    setSaving(false);
    setUnwritten(missing);
    if (failed.length > 0) setProblem(failed.join(' '));
    else if (missing.length === 0) onClose();
  };

  const [asking] = unwritten;
  const saveWritten = async () => {
    if (!asking) return;
    setSaving(true);
    setProblem(null);
    try {
      await add(await voiceWav(asking), words);
      setWords('');
      setUnwritten(unwritten.slice(1));
      if (unwritten.length === 1) onClose();
    } catch (error) {
      setProblem(describe(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Add a recording"
      description={
        asking
          ? `Type exactly what is said in ${asking.name}.`
          : 'Say this the way you would to a friend, somewhere quiet. Change any of the words to how you’d put it.'
      }
    >
      {asking ? (
        <Textarea
          aria-label="Words said in the recording"
          rows={4}
          value={words}
          maxLength={VOICE_LIMITS.transcriptChars}
          onChange={(event) => setWords(event.target.value)}
          className="mt-4 w-full"
        />
      ) : (
        <>
          <Textarea
            aria-label="What you will say"
            rows={4}
            value={text}
            readOnly={current !== null}
            maxLength={VOICE_LIMITS.transcriptChars}
            onChange={(event) => setText(event.target.value)}
            className="mt-4 w-full font-serif text-[17px] leading-7"
          />
          <div className="mt-2 flex h-7 items-center justify-between text-sm">
            {current ? (
              <RecordingStatus state={current} />
            ) : (
              <button type="button" className="text-muted hover:text-fg" onClick={another}>
                Different passage
              </button>
            )}
          </div>
        </>
      )}
      {problem && (
        <p role="alert" className="mt-2 text-danger-fg text-sm">
          {problem}
        </p>
      )}
      <p className="mt-3 text-faint text-xs">Only add your own voice, or one you have permission to use.</p>
      <input
        ref={picker}
        type="file"
        multiple
        accept="audio/*,.txt"
        aria-label="Sound files"
        className="hidden"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length > 0) void take(files);
        }}
      />
      <DialogActions>
        {asking ? (
          <Button size="sm" disabled={saving || !words.trim()} onClick={() => void saveWritten()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        ) : current ? (
          <>
            <Button variant="secondary" size="sm" onClick={cancelRecording}>
              Start over
            </Button>
            <Button size="sm" disabled={saving} onClick={() => void finish()}>
              {saving ? 'Saving…' : 'Done'}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving}
              title="Sound files, each with a .txt of the same name holding the words said in it"
              onClick={() => picker.current?.click()}
            >
              Use files…
            </Button>
            <Button size="sm" disabled={saving || !text.trim()} onClick={() => void record()}>
              <Mic {...ICON_SM} />
              Record
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}

// `voiceWav` throws plain errors written for people; main's come through `errorMessage`.
const describe = (error: unknown) =>
  error instanceof Error && error.constructor === Error ? error.message : errorMessage(error);
