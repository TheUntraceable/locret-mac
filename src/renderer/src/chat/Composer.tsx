import {
  ArrowUp,
  Brain,
  BrainOff,
  Check,
  CornerDownRight,
  Globe,
  GlobeOff,
  Mic,
  Paperclip,
  Phone,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Chat, Id } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ICON, ICON_SM } from '../components/ui/icon';
import { Kbd } from '../components/ui/kbd';
import { Tip } from '../components/ui/tooltip';
import { call } from '../ipc';
import { type Draft, drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import type { QueuedMessage } from '../lib/queue';
import { useStore } from '../lib/store';
import { composerFocus } from '../shell/commands';
import { currentCall, endCall, startCall } from '../state/call';
import { chats, updateChat } from '../state/chats';
import { sendMessage } from '../state/conversations';
import { incognito } from '../state/incognito';
import { generationFor, live, useGenerating } from '../state/live';
import { loadInstalled, models, useChatModels } from '../state/models';
import { replyQueue } from '../state/queue';
import { saving, useCanSpeak } from '../state/speech';
import { navigate, openChat } from '../state/ui';
import { attachFiles, attachProblems, attachRecording, pickFiles, recordAudio, setAttachProblem } from './attach';
import { FileChip } from './attachments';
import { CallBar } from './CallBar';
import { ChatSettingsPopover } from './ChatSettingsPopover';
import {
  changeChatSettings,
  effectiveSettings,
  ensureChat,
  newChatProject,
  newChatSettings,
  thinkingOn,
  useChosenModel,
  webSearchOn,
} from './chat-settings';
import { LevelMeter } from './LevelMeter';
import { ModelPicker } from './ModelPicker';
import { cancelRecording, type RecordingState, recording } from './recorder';
import { formatDuration } from './wav';

const MAX_HEIGHT = 240;
const sending = new Set<string>();
/** The chat whose composer is on screen; undefined while there is no composer. */
let onScreen: Id | null | undefined;

export function Composer({ chatId, chat }: { chatId: Id | null; chat: Chat | null }) {
  const key = chatId ?? NEW_CHAT_DRAFT;
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
  const queued = useSyncExternalStore(replyQueue.subscribe, () => replyQueue.get(key));
  const queueWaiting = useSyncExternalStore(replyQueue.subscribe, () => replyQueue.waiting(key));
  const problem = useStore(attachProblems, (state) => (chatId ? state[chatId] : undefined));
  const generating = useGenerating(chatId);
  // Main writes one reply at a time across all chats.
  const elsewhere = useStore(
    live,
    (replies) => Object.values(replies).find((reply) => reply.chatId !== chatId)?.chatId,
  );
  const elsewhereTitle = useStore(chats, (state) => (elsewhere ? state.byId[elsewhere]?.title : undefined));
  const installedState = useStore(models, (state) => state.installed);
  const installed = useChatModels();
  const pending = useStore(newChatSettings, (state) => state);
  const pendingIncognito = useStore(incognito, (state) => state.pending);
  const focusRequest = useStore(composerFocus, (n) => n);
  const field = useRef<HTMLTextAreaElement>(null);

  const current = effectiveSettings(chat, pending);
  const { model, implicit } = useChosenModel(current);
  const hasImages = draft.attachments.some((attachment) => attachment.kind === 'image');
  const blind = hasImages && model !== null && !model.vision;
  const visionModel = installed.find((candidate) => candidate.vision);
  const hasAudio = draft.attachments.some((attachment) => attachment.kind === 'audio');
  const deaf = hasAudio && model !== null && !model.audio;
  const audioModel = installed.find((candidate) => candidate.audio);
  const recordingNow = useStore(recording, (state) => state);
  const recordingHere = recordingNow !== null && recordingNow.chatId === chatId ? recordingNow : null;
  const canSpeak = useCanSpeak();
  const callIn = useStore(currentCall, (state) => state?.chatId ?? null);
  const callHere = callIn !== null && callIn === chatId;
  const savingAudio = useStore(saving, (state) => state !== null);
  const hasDraft = draft.text.trim() !== '' || draft.attachments.length > 0;
  const canSend = hasDraft && model !== null && !blind && !deaf && !elsewhere && !recordingHere;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the height is measured again whenever the text changes, or the field comes back
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`;
    element.style.overflowY = element.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
  }, [draft.text, callHere]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus follows each request, each chat opened and the end of a call
  useEffect(() => {
    field.current?.focus();
  }, [focusRequest, key, callHere]);

  // Nothing is recorded out of sight: leaving the chat, or the composer going away, ends the recording.
  useEffect(
    () => () => {
      if (chatId && recording.get()?.chatId === chatId) cancelRecording();
    },
    [chatId],
  );

  // The same for a call. A new chat's first message moves the composer down the page, which is another one taking
  // this one's place at once, so it is asked afterwards whether the chat still has one.
  useEffect(() => {
    onScreen = chatId;
    return () => {
      onScreen = undefined;
      queueMicrotask(() => {
        const now = currentCall.get();
        if (now && now.chatId !== onScreen) endCall();
      });
    };
  }, [chatId]);

  /** The draft leaves the composer for the queue, or to be sent once the reply is stopped. */
  const take = (id: Id): Draft => {
    const taken = drafts.get(key);
    drafts.clear(key);
    setAttachProblem(id, null);
    return taken;
  };

  // Read from the store at the keypress, not from the last render, which can be a reply behind.
  const submit = async () => {
    if (!canSend || !model) return;
    if (chatId && (generationFor(chatId) || sending.has(key))) {
      replyQueue.add(chatId, take(chatId));
      return;
    }
    if (sending.has(key)) return;
    const sent = drafts.get(key);
    sending.add(key);
    // The model shown is the one sent with, so a guess here becomes the chat's choice.
    const pin = implicit ? { modelId: model.id } : {};
    const id = await ensureChat(chatId, pin);
    if (!id || (chatId && implicit && !(await updateChat(id, { settings: pin })))) {
      sending.delete(key);
      return;
    }
    drafts.clear(id);
    setAttachProblem(id, null);
    const ok = await sendMessage(
      id,
      sent.text.trim(),
      sent.attachments.map((attachment) => attachment.id),
    );
    if (!ok) {
      drafts.setText(id, sent.text);
      drafts.addAttachments(id, sent.attachments);
    }
    sending.delete(key);
  };

  const startCallHere = async () => {
    if (!model) return;
    // As when sending: the model shown is the one that will answer.
    const pin = implicit ? { modelId: model.id } : {};
    const id = await ensureChat(chatId, pin);
    if (!id || (chatId && implicit && !(await updateChat(id, { settings: pin })))) return;
    setAttachProblem(id, null);
    await startCall(id);
  };

  const sendNow = () => {
    if (!chatId || !generationFor(chatId)) {
      void submit();
      return;
    }
    if (canSend) void replyQueue.sendNow(chatId, take(chatId));
  };

  const stop = () => {
    if (chatId) void replyQueue.stop(chatId);
  };

  const remove = (attachmentId: Id) => {
    drafts.removeAttachment(key, attachmentId);
    call('attachments:remove', { attachmentId }).catch(() => {
      // Main keeps an unsent attachment it could not remove until the chat is deleted; nothing to show.
    });
  };

  if (installedState.status === 'error') {
    return (
      <Notice
        title="Couldn’t load your models."
        body={installedState.error}
        action={
          <Button variant="secondary" size="sm" onClick={() => void loadInstalled()}>
            Try again
          </Button>
        }
      />
    );
  }

  if (installedState.status === 'ready' && installed.length === 0) {
    return (
      <Notice
        title="You need a model to start chatting."
        body="Download one from Hugging Face. It runs on this Mac and works offline."
        action={
          <Button size="sm" onClick={() => navigate({ name: 'models' })}>
            Install a model
          </Button>
        }
      />
    );
  }

  const thinking = thinkingOn(current);
  const web = webSearchOn(current);
  // An incognito or sealed chat never searches the web, so it is not offered the switch.
  const local = chat ? Boolean(chat.incognito || chat.sealed) : pendingIncognito && !newChatProject();

  return (
    <div className="flex flex-col gap-2">
      {blind && (
        <p className="flex flex-wrap items-center gap-x-2 px-1 text-sm text-warning">
          {model.displayName} can’t see images. Choose a model that can, or remove the images.
          {visionModel && (
            <button
              type="button"
              onClick={() => changeChatSettings(chat, { modelId: visionModel.id })}
              className="font-medium text-fg underline decoration-border-strong underline-offset-4 hover:decoration-fg"
            >
              Use {visionModel.displayName}
            </button>
          )}
        </p>
      )}
      {deaf && (
        <p className="flex flex-wrap items-center gap-x-2 px-1 text-sm text-warning">
          {model.displayName} can’t hear audio. Choose a model that can, or remove the recording.
          {audioModel && (
            <button
              type="button"
              onClick={() => changeChatSettings(chat, { modelId: audioModel.id })}
              className="font-medium text-fg underline decoration-border-strong underline-offset-4 hover:decoration-fg"
            >
              Use {audioModel.displayName}
            </button>
          )}
        </p>
      )}
      {elsewhere && hasDraft && (
        <p className="flex flex-wrap items-center gap-x-2 px-1 text-muted text-sm">
          Locret writes one reply at a time, and one is being written in “{elsewhereTitle ?? 'another chat'}”.
          <button
            type="button"
            onClick={() => openChat(elsewhere)}
            className="font-medium text-fg underline decoration-border-strong underline-offset-4 hover:decoration-fg"
          >
            Go to it
          </button>
        </p>
      )}
      {chatId && queued.length > 0 && <Queue chatId={chatId} queued={queued} waiting={queueWaiting && !generating} />}
      {problem && chatId && (
        <div role="alert" className="flex items-start gap-2 px-1 text-sm">
          <div className="min-w-0 flex-1">
            <p className="text-danger-fg">{problem.title}</p>
            {problem.details.map((detail) => (
              <p key={detail} className="mt-0.5 text-muted">
                {detail}
              </p>
            ))}
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setAttachProblem(chatId, null)}
            className="-mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-[6px] text-faint hover:bg-surface-2 hover:text-fg"
          >
            <X {...ICON_SM} />
          </button>
        </div>
      )}
      {callHere ? (
        <CallBar chatId={callIn} />
      ) : (
        <div className="relative rounded-card border border-border bg-surface transition-colors duration-(--duration-fast) focus-within:border-border-strong">
          {draft.attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pt-3">
              {draft.attachments.map((attachment) => (
                <FileChip key={attachment.id} attachment={attachment} onRemove={() => remove(attachment.id)} />
              ))}
            </div>
          )}
          <textarea
            ref={field}
            value={draft.text}
            rows={1}
            placeholder={generating ? 'Queue a message' : 'Message Locret'}
            aria-label="Message"
            onChange={(event) => drafts.setText(key, event.target.value)}
            onKeyDown={(event) => {
              const composing = event.nativeEvent.isComposing || event.keyCode === 229;
              if (event.key === 'Enter' && !event.shiftKey && !composing) {
                event.preventDefault();
                if (event.metaKey) sendNow();
                else void submit();
              }
              if (event.key === 'Escape' && generating) {
                event.preventDefault();
                stop();
              }
            }}
            onPaste={(event) => {
              const files = [...event.clipboardData.files];
              if (files.length === 0) return;
              if (!event.clipboardData.getData('text/plain')) event.preventDefault();
              void attachFiles(chatId, files);
            }}
            className="selectable block max-h-60 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[15px] text-fg leading-[23px] outline-none placeholder:text-faint"
          />
          <div className="flex items-center gap-1 px-2 pt-1 pb-2">
            <IconButton label="Attach files" size="sm" onClick={() => void pickFiles(chatId)}>
              <Paperclip {...ICON} />
            </IconButton>
            {(model?.audio || recordingHere) && (
              <IconButton
                label="Record audio"
                size="sm"
                active={recordingHere !== null}
                disabled={recordingNow !== null || callIn !== null}
                className={recordingHere ? 'disabled:text-fg' : ''}
                onClick={() => void recordAudio(chatId)}
              >
                <Mic {...ICON} />
              </IconButton>
            )}
            {model?.audio && canSpeak && (
              <IconButton
                label="Start a call"
                size="sm"
                disabled={recordingNow !== null || elsewhere !== undefined || savingAudio || queued.length > 0}
                onClick={() => void startCallHere()}
              >
                <Phone {...ICON} />
              </IconButton>
            )}
            <ChatSettingsPopover
              chat={chat}
              side="top"
              align="start"
              trigger={
                <IconButton label="Chat settings" size="sm">
                  <SlidersHorizontal {...ICON} />
                </IconButton>
              }
            />
            {model?.reasoning && (
              <IconButton
                label={thinking ? 'Thinking is on' : 'Thinking is off'}
                size="sm"
                aria-pressed={thinking}
                active={thinking}
                onClick={() => changeChatSettings(chat, { thinking: !thinking })}
              >
                {thinking ? <Brain {...ICON} /> : <BrainOff {...ICON} />}
              </IconButton>
            )}
            {!local && (
              <IconButton
                label={web ? 'Web search is on' : 'Web search is off'}
                size="sm"
                aria-pressed={web}
                active={web}
                onClick={() => changeChatSettings(chat, { webSearch: !web })}
              >
                {web ? <Globe {...ICON} /> : <GlobeOff {...ICON} />}
              </IconButton>
            )}
            {recordingHere ? <RecordingStatus state={recordingHere} /> : <div className="flex-1" />}
            <ModelPicker
              installed={installed}
              chosen={model}
              contextLength={current.contextLength}
              onChoose={(choice) => changeChatSettings(chat, { modelId: choice.id })}
            />
            {recordingHere ? (
              <>
                <IconButton label="Discard recording" size="sm" className="ml-1" onClick={cancelRecording}>
                  <X {...ICON} />
                </IconButton>
                <Tip label="Finish recording">
                  <button
                    type="button"
                    aria-label="Finish recording"
                    disabled={recordingHere.finishing}
                    onClick={() => void attachRecording()}
                    className="no-drag ml-1 flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg hover:bg-accent/90 disabled:bg-surface-3 disabled:text-faint"
                  >
                    <Check size={16} strokeWidth={2.25} aria-hidden />
                  </button>
                </Tip>
              </>
            ) : generating ? (
              <Tip label="Stop" shortcut="Esc">
                <button
                  type="button"
                  aria-label="Stop"
                  onClick={stop}
                  className="no-drag ml-1 flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg hover:bg-accent/90"
                >
                  <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />
                </button>
              </Tip>
            ) : (
              <Tip label="Send" shortcut="↵">
                <button
                  type="button"
                  aria-label="Send"
                  disabled={!canSend}
                  onClick={() => void submit()}
                  className="no-drag ml-1 flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg transition-colors duration-(--duration-fast) hover:bg-accent/90 disabled:bg-surface-3 disabled:text-faint"
                >
                  <ArrowUp size={17} strokeWidth={2} aria-hidden />
                </button>
              </Tip>
            )}
          </div>
          {generating && (
            // In the padding under the composer, so it comes and goes without moving the conversation.
            <p className="absolute top-full right-1 mt-1 flex gap-3 text-faint text-xs" aria-hidden>
              <span>
                <Kbd>↵</Kbd> queue
              </span>
              <span>
                <Kbd>⌘↵</Kbd> send now
              </span>
              <span>
                <Kbd>esc</Kbd> stop
              </span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** That the microphone is live, for how long, and that it hears something. */
export function RecordingStatus({ state }: { state: RecordingState }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 pl-1.5 text-sm" role="status" aria-label="Recording">
      <span className="size-2 shrink-0 animate-pulse rounded-full bg-danger" aria-hidden />
      <span className="text-fg tabular-nums">{formatDuration(now - state.startedAt)}</span>
      <LevelMeter level={state.level} />
      <span className="truncate text-faint">{state.finishing ? 'Saving…' : 'Recording'}</span>
    </div>
  );
}

/** Messages waiting for the reply being written; each goes when the one before it is answered. */
function Queue({ chatId, queued, waiting }: { chatId: Id; queued: readonly QueuedMessage[]; waiting: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <ol aria-label="Queued messages" className="flex flex-col gap-1">
        {queued.map((message) => {
          const text = message.text.trim();
          const files = message.attachments.length;
          return (
            <li key={message.id} className="flex h-8 items-center gap-2 rounded-control border border-border pr-1 pl-3">
              <CornerDownRight {...ICON_SM} className="shrink-0 text-faint" />
              <span className="min-w-0 flex-1 truncate text-fg-2 text-sm">
                {text || message.attachments.map((attachment) => attachment.name).join(', ')}
              </span>
              {text && files > 0 && (
                <span className="flex shrink-0 items-center gap-1 text-faint text-xs tabular-nums">
                  <Paperclip {...ICON_SM} />
                  {files}
                </span>
              )}
              <Button variant="ghost" size="xs" onClick={() => replyQueue.remove(chatId, message.id)}>
                Remove
              </Button>
            </li>
          );
        })}
      </ol>
      {waiting && (
        <p className="flex flex-wrap items-center gap-x-2 px-1 text-muted text-sm">
          The last reply didn’t finish, so {queued.length === 1 ? 'this is' : 'these are'} waiting.
          <button
            type="button"
            onClick={() => replyQueue.sendNext(chatId)}
            className="font-medium text-fg underline decoration-border-strong underline-offset-4 hover:decoration-fg"
          >
            Send next
          </button>
        </p>
      )}
    </div>
  );
}

function Notice({ title, body, action }: { title: string; body: string; action: React.ReactNode }) {
  return (
    <div className="flex items-center gap-4 rounded-card border border-border bg-surface px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <p className="font-medium text-fg text-sm">{title}</p>
        <p className="mt-0.5 text-muted text-sm">{body}</p>
      </div>
      {action}
    </div>
  );
}
