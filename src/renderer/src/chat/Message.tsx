import {
  BookmarkCheck,
  BrainOff,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Gauge,
  Globe,
  History,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Square,
  Volume2,
} from 'lucide-react';
import { memo, useState } from 'react';
import type { Id, MemoryItem, Message, RecallSource, WebSearch } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ICON_SM } from '../components/ui/icon';
import { MenuContent, MenuGroup, MenuItem, MenuRoot, MenuTrigger } from '../components/ui/menu';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../components/ui/popover';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { copyText } from '../lib/clipboard';
import { formatCount, formatSeconds } from '../lib/format';
import { useStore } from '../lib/store';
import { updateChat } from '../state/chats';
import { conversations, focusMessage, retryMessage, switchVersion } from '../state/conversations';
import { thinkingTimes, useLiveReply } from '../state/live';
import { models, useChatModels } from '../state/models';
import { readAloud, saveAudio, saving, speech, stopSaving, stopSpeech, useCanSpeak } from '../state/speech';
import { openChat } from '../state/ui';
import { siteFirst, TypesetLink } from '../typeset/link';
import { Markdown } from '../typeset/markdown';
import { MessageAttachments } from './attachments';
import { DEFAULT_CHAT_SETTINGS, useChosenModel } from './chat-settings';
import { EditMessage } from './EditMessage';
import { type ReplyNote, replyNotes, thoughtMs } from './outcome';

interface MessageProps {
  message: Message;
  /** The newest reply keeps its actions visible; older ones show them on hover. */
  latest: boolean;
}

export const MessageView = memo(function MessageView({ message, latest }: MessageProps) {
  return message.role === 'user' ? (
    <UserMessage message={message} />
  ) : (
    <AssistantMessage message={message} latest={latest} />
  );
});

function UserMessage({ message }: { message: Message }) {
  const [editing, setEditing] = useState(false);
  if (editing) return <EditMessage message={message} onDone={() => setEditing(false)} />;
  return (
    <div className="group relative flex flex-col items-end gap-2">
      {message.attachments.length > 0 && <MessageAttachments attachments={message.attachments} />}
      {message.content && (
        <div className="selectable max-w-[72%] whitespace-pre-wrap break-words rounded-card bg-surface px-4 py-2.5 text-[15px] text-fg leading-[23px]">
          {message.content}
        </div>
      )}
      {/* Hangs below the bubble in the gap to the next message, so it takes no room until shown. */}
      <div className="absolute top-full right-0 -mr-1 flex items-center gap-0.5 pt-0.5 opacity-0 transition-opacity duration-(--duration-fast) focus-within:opacity-100 group-hover:opacity-100">
        <CopyButton text={message.content} />
        <IconButton label="Edit" size="sm" onClick={() => setEditing(true)}>
          <Pencil {...ICON_SM} />
        </IconButton>
        <VersionSwitch message={message} />
      </div>
    </div>
  );
}

function AssistantMessage({ message, latest }: MessageProps) {
  const reply = useLiveReply(message.id);
  const chat = useStore(conversations, (state) => state[message.chatId]?.chat ?? null);
  const settings = chat?.settings ?? DEFAULT_CHAT_SETTINGS;
  const { model: nextModel } = useChosenModel(settings);
  const streaming = message.status === 'streaming';
  const content = streaming && reply ? reply.content : message.content;
  const reasoning = streaming && reply ? reply.reasoning : (message.reasoning ?? '');
  const answering = content.length > 0;
  const [showStats, setShowStats] = useState(false);
  const speaking = useStore(speech, (state) => state?.messageId === message.id);
  const savingAudio = useStore(saving, (state) => state?.messageId === message.id);
  const notes = replyNotes(message, settings, nextModel?.reasoning ?? false);

  return (
    <article className="group" aria-busy={streaming}>
      {message.recall.length > 0 && <RecallChip sources={message.recall} />}
      {reasoning && (
        <Reasoning
          text={reasoning}
          live={streaming && !answering}
          ms={streaming ? null : thoughtMs(message, thinkingTimes.get(message.id))}
        />
      )}
      {message.webSearches.map((search) => (
        <WebSearchChip key={search.id} search={search} />
      ))}
      {answering && (
        <div className="selectable font-serif text-fg text-prose leading-(--text-prose--line-height)">
          <Markdown markdown={content} />
        </div>
      )}
      {notes.map((note) => (
        <Outcome key={note.text} note={note} message={message} />
      ))}
      {message.savedMemories.map((memory) => (
        <SavedMemory key={memory.id} memory={memory} />
      ))}
      {streaming ? (
        <Pending started={answering || reasoning !== ''} stopReading={speaking} />
      ) : (
        <>
          <div
            className={`-ml-1.5 mt-1 flex items-center gap-0.5 transition-opacity duration-(--duration-fast) ${latest || speaking || savingAudio ? '' : 'opacity-0 focus-within:opacity-100 group-hover:opacity-100'}`}
          >
            {answering && <CopyButton text={content} />}
            {answering && <ReadAloudButton message={message} />}
            {answering && <SaveAudioButton messageId={message.id} busy={savingAudio} />}
            {/* A note about how the reply ended already offers Retry beside it. */}
            {!notes.some((note) => note.retry) && <RetryButton message={message} />}
            <VersionSwitch message={message} />
            {message.stats && (
              <IconButton
                label={showStats ? 'Hide details' : 'Show details'}
                size="sm"
                active={showStats}
                aria-pressed={showStats}
                onClick={() => setShowStats(!showStats)}
              >
                <Gauge {...ICON_SM} />
              </IconButton>
            )}
          </div>
          {showStats && message.stats && <Stats message={message} />}
        </>
      )}
    </article>
  );
}

/**
 * Before the first token, a reply may be waiting for its model to load, which takes seconds (minutes
 * for a large model the first time); main says so through the runtime state.
 */
function Pending({ started, stopReading }: { started: boolean; stopReading: boolean }) {
  const loading = useStore(models, (state) =>
    !started && state.runtime?.status === 'loading' ? state.runtime.modelId : null,
  );
  const installed = useChatModels();
  const name = installed.find((model) => model.id === loading)?.displayName;
  return (
    <div className="flex h-8 items-center gap-2.5">
      <span className="live-mark" role="img" aria-label="Writing" />
      {loading && <span className="text-muted text-sm">Loading {name ?? 'the model'}…</span>}
      {started && stopReading && (
        <IconButton label="Stop reading" size="sm" onClick={stopSpeech}>
          <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />
        </IconButton>
      )}
    </div>
  );
}

function Reasoning({ text, live, ms }: { text: string; live: boolean; ms: number | null }) {
  // Open while the model thinks; once the answer starts it folds away unless the person chose.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? live;
  const label = live ? 'Thinking' : ms ? `Thought for ${formatSeconds(ms)}` : 'Thought process';
  return (
    <div className="mb-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setChosen(!open)}
        className="-ml-1 flex h-7 items-center gap-1 rounded-control px-1 text-muted text-sm hover:text-fg"
      >
        {label}
        <ChevronDown
          {...ICON_SM}
          className={`transition-transform duration-(--duration-fast) ease-(--ease-out) ${open ? '' : '-rotate-90'}`}
        />
      </button>
      {open && (
        <div className="selectable mt-1 mb-1 ml-1 border-border-2 border-l pl-4 font-serif text-[15px] text-muted leading-[1.6]">
          <Markdown markdown={text} />
        </div>
      )}
    </div>
  );
}

function Outcome({ note, message }: { note: ReplyNote; message: Message }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
      <span className={note.tone === 'danger' ? 'text-danger-fg' : 'text-muted'}>{note.text}</span>
      {note.retry && (
        <Button variant="secondary" size="xs" onClick={() => void retryMessage(message.chatId, message.id)}>
          <RotateCcw {...ICON_SM} />
          Retry
        </Button>
      )}
      {note.thinkingOff && (
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void updateChat(message.chatId, { settings: { thinking: false } })}
        >
          <BrainOff {...ICON_SM} />
          Turn off thinking
        </Button>
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      label={copied ? 'Copied' : 'Copy'}
      size="sm"
      onClick={async () => {
        await copyText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1_500);
      }}
    >
      {copied ? <Check {...ICON_SM} /> : <Copy {...ICON_SM} />}
    </IconButton>
  );
}

/** Reads the reply in the owner's voice; not offered until there is one (Settings › Voice). */
function ReadAloudButton({ message }: { message: Message }) {
  const canSpeak = useCanSpeak();
  const state = useStore(speech, (current) =>
    current?.messageId !== message.id ? 'idle' : current.starting ? 'starting' : 'speaking',
  );
  if (!canSpeak) return null;
  return (
    <IconButton
      label={state === 'idle' ? 'Read aloud' : 'Stop reading'}
      size="sm"
      active={state !== 'idle'}
      onClick={() => (state === 'idle' ? void readAloud(message.chatId, message.id) : stopSpeech())}
    >
      {state === 'idle' ? (
        <Volume2 {...ICON_SM} />
      ) : state === 'starting' ? (
        <LoaderCircle {...ICON_SM} className="animate-spin" />
      ) : (
        <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />
      )}
    </IconButton>
  );
}

/** Saves the reply, in the owner's voice, as a file where they choose. */
function SaveAudioButton({ messageId, busy }: { messageId: Id; busy: boolean }) {
  const canSpeak = useCanSpeak();
  if (!canSpeak) return null;
  return (
    <IconButton
      label={busy ? 'Stop saving' : 'Save as audio'}
      size="sm"
      active={busy}
      onClick={() => (busy ? stopSaving() : void saveAudio(messageId))}
    >
      {busy ? <LoaderCircle {...ICON_SM} className="animate-spin" /> : <Download {...ICON_SM} />}
    </IconButton>
  );
}

function RetryButton({ message }: { message: Message }) {
  const installed = useChatModels();
  const used = message.stats?.modelId;
  return (
    <div className="flex items-center">
      <IconButton label="Retry" size="sm" onClick={() => void retryMessage(message.chatId, message.id)}>
        <RotateCcw {...ICON_SM} />
      </IconButton>
      {installed.length > 1 && (
        <MenuRoot>
          <MenuTrigger
            render={
              <IconButton label="Retry with another model" size="sm" className="-ml-1 w-4">
                <ChevronDown size={12} strokeWidth={1.75} aria-hidden />
              </IconButton>
            }
          />
          <MenuContent className="w-64">
            <MenuGroup label="Retry with">
              {installed.map((model) => (
                <MenuItem key={model.id} onClick={() => void retryMessage(message.chatId, message.id, model.id)}>
                  <span className="flex-1 truncate">{model.displayName}</span>
                  {model.id === used && <span className="text-faint text-xs">Used here</span>}
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuContent>
        </MenuRoot>
      )}
    </div>
  );
}

export function VersionSwitch({ message }: { message: Message }) {
  const { ids, index } = message.siblings;
  if (ids.length < 2) return null;
  return (
    <div className="flex items-center text-muted">
      <IconButton
        label="Previous version"
        size="sm"
        className="w-6"
        disabled={index === 0}
        onClick={() => void switchVersion(message.chatId, message, -1)}
      >
        <ChevronLeft {...ICON_SM} />
      </IconButton>
      <span className="min-w-9 text-center text-xs tabular-nums" aria-live="polite">
        {index + 1} / {ids.length}
      </span>
      <IconButton
        label="Next version"
        size="sm"
        className="w-6"
        disabled={index === ids.length - 1}
        onClick={() => void switchVersion(message.chatId, message, 1)}
      >
        <ChevronRight {...ICON_SM} />
      </IconButton>
    </div>
  );
}

function Stats({ message }: { message: Message }) {
  const stats = message.stats;
  if (!stats) return null;
  const parts = [
    stats.modelName,
    `${stats.tokensPerSecond.toFixed(1)} tokens/s`,
    `${formatCount(stats.completionTokens)} tokens out`,
    `${formatCount(stats.promptTokens)} in`,
  ];
  if (stats.reasoningTokens) parts.push(`${formatCount(stats.reasoningTokens)} thinking`);
  parts.push(`first token in ${(stats.timeToFirstTokenMs / 1000).toFixed(1)} s`);
  if (stats.stopReason === 'max-tokens') parts.push('stopped at the token limit');
  return <p className="selectable mt-1 text-faint text-xs tabular-nums">{parts.join(' · ')}</p>;
}

function RecallChip({ sources }: { sources: RecallSource[] }) {
  const chatCount = new Set(sources.map((source) => source.chatId)).size;
  return (
    <PopoverRoot>
      <PopoverTrigger className="-ml-1 mb-2 flex h-7 items-center gap-1.5 rounded-control px-1.5 text-muted text-sm hover:bg-surface hover:text-fg data-popup-open:bg-surface data-popup-open:text-fg">
        <History {...ICON_SM} />
        Recalled from {chatCount} {chatCount === 1 ? 'chat' : 'chats'}
      </PopoverTrigger>
      <PopoverContent className="w-96 py-1" label="Recalled snippets">
        <p className="px-3 pt-2 pb-1.5 text-faint text-xs">
          These snippets from earlier chats were given to the model.
        </p>
        {sources.map((source) => (
          <button
            key={`${source.chatId}-${source.messageId}`}
            type="button"
            onClick={() => {
              openChat(source.chatId);
              void focusMessage(source.chatId, source.messageId);
            }}
            className="mx-1 block w-[calc(100%-8px)] rounded-[7px] px-2 py-2 text-left hover:bg-surface-3 focus-visible:bg-surface-3"
          >
            <span className="block truncate font-medium text-fg text-sm">{source.chatTitle}</span>
            <span className="mt-0.5 line-clamp-2 block text-muted text-sm">{source.snippet}</span>
          </button>
        ))}
      </PopoverContent>
    </PopoverRoot>
  );
}

/** What left the Mac for this reply: the query, word for word, and what came back. Pages are shown, never opened. */
export function WebSearchChip({ search }: { search: WebSearch }) {
  const query = `“${search.query}”`;
  if (search.pending || search.error || search.results.length === 0) {
    return (
      <div className="mb-2 flex min-h-7 items-start gap-1.5 py-1 text-sm">
        {search.pending ? (
          <LoaderCircle {...ICON_SM} className="mt-[3px] shrink-0 animate-spin text-faint" />
        ) : (
          <Globe {...ICON_SM} className="mt-[3px] shrink-0 text-faint" />
        )}
        <span className="selectable wrap-anywhere min-w-0 text-muted">
          {search.pending
            ? `Searching the web for ${query}…`
            : search.error
              ? `Searched the web for ${query}. ${search.error}`
              : `Searched the web for ${query}. Nothing was found.`}
        </span>
      </div>
    );
  }
  const count = search.results.length;
  return (
    <PopoverRoot>
      {/* Never cut short: this is the record of what was sent. */}
      <PopoverTrigger className="-ml-1 mb-2 flex min-h-7 max-w-full items-start gap-1.5 rounded-control px-1.5 py-1 text-left text-muted text-sm hover:bg-surface hover:text-fg data-popup-open:bg-surface data-popup-open:text-fg">
        <Globe {...ICON_SM} className="mt-[3px] shrink-0" />
        <span className="wrap-anywhere min-w-0">
          Searched the web for {query} · {count} {count === 1 ? 'page' : 'pages'}
        </span>
      </PopoverTrigger>
      <PopoverContent className="w-96 py-1" label="Web search results">
        <p className="selectable wrap-anywhere px-3 pt-2 pb-1.5 text-faint text-xs">
          Locret sent {query} to Exa, and gave the model these pages’ text for this reply.
        </p>
        {search.results.map((result) => (
          <div key={result.url} className="mx-1 rounded-[7px] px-2 py-2">
            <span className="selectable block truncate font-medium text-fg text-sm">{result.title}</span>
            <span className="wrap-anywhere mt-0.5 line-clamp-5 text-muted text-sm">
              <TypesetLink
                href={result.url}
                className="underline decoration-border-strong underline-offset-2 hover:text-fg"
              >
                {siteFirst(result.url)}
              </TypesetLink>
            </span>
          </div>
        ))}
      </PopoverContent>
    </PopoverRoot>
  );
}

function SavedMemory({ memory }: { memory: MemoryItem }) {
  const [state, setState] = useState<'saved' | 'forgetting' | 'forgotten'>('saved');
  const [restoredId, setRestoredId] = useState<Id | null>(null);
  const forget = async () => {
    setState('forgetting');
    try {
      await call('memory:delete', { memoryId: restoredId ?? memory.id });
      setState('forgotten');
    } catch (error) {
      setState('saved');
      toast('Couldn’t forget that.', { description: errorMessage(error), tone: 'danger' });
    }
  };
  const undo = async () => {
    try {
      setRestoredId((await call('memory:add', { text: memory.text })).id);
      setState('saved');
    } catch (error) {
      toast('Couldn’t restore that memory.', { description: errorMessage(error), tone: 'danger' });
    }
  };
  return (
    <div className="mt-3 flex items-center gap-2 text-sm">
      <BookmarkCheck {...ICON_SM} className="shrink-0 text-faint" />
      <span className="min-w-0 truncate text-muted">
        {state === 'forgotten' ? 'Forgotten.' : <>Saved to memory: {memory.text}</>}
      </span>
      <button
        type="button"
        disabled={state === 'forgetting'}
        onClick={() => void (state === 'forgotten' ? undo() : forget())}
        className="shrink-0 font-medium text-fg-2 underline decoration-border-strong underline-offset-4 hover:text-fg hover:decoration-fg"
      >
        {state === 'forgotten' ? 'Undo' : 'Forget'}
      </button>
    </div>
  );
}
