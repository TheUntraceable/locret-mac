import { ArrowUp, Brain, BrainOff, Paperclip, SlidersHorizontal, Square, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { Chat, Id } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ICON, ICON_SM } from '../components/ui/icon';
import { Tip } from '../components/ui/tooltip';
import { call } from '../ipc';
import { drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import { useStore } from '../lib/store';
import { composerFocus } from '../shell/commands';
import { chats, updateChat } from '../state/chats';
import { sendMessage, stopGeneration } from '../state/conversations';
import { live, useGenerating } from '../state/live';
import { loadInstalled, models, useChatModels } from '../state/models';
import { navigate, openChat } from '../state/ui';
import { attachFiles, attachProblems, pickFiles, setAttachProblem } from './attach';
import { FileChip } from './attachments';
import { ChatSettingsPopover } from './ChatSettingsPopover';
import {
  changeChatSettings,
  effectiveSettings,
  ensureChat,
  newChatSettings,
  thinkingOn,
  useChosenModel,
} from './chat-settings';
import { ModelPicker } from './ModelPicker';

const MAX_HEIGHT = 240;
const sending = new Set<string>();

export function Composer({ chatId, chat }: { chatId: Id | null; chat: Chat | null }) {
  const key = chatId ?? NEW_CHAT_DRAFT;
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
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
  const focusRequest = useStore(composerFocus, (n) => n);
  const field = useRef<HTMLTextAreaElement>(null);

  const current = effectiveSettings(chat, pending);
  const { model, implicit } = useChosenModel(current);
  const hasImages = draft.attachments.some((attachment) => attachment.kind === 'image');
  const blind = hasImages && model !== null && !model.vision;
  const visionModel = installed.find((candidate) => candidate.vision);
  const hasDraft = draft.text.trim() !== '' || draft.attachments.length > 0;
  const canSend = hasDraft && model !== null && !blind && !elsewhere;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the height is measured again whenever the text changes
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`;
    element.style.overflowY = element.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
  }, [draft.text]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus follows each request and each chat opened
  useEffect(() => {
    field.current?.focus();
  }, [focusRequest, key]);

  const submit = async () => {
    if (!canSend || !model || generating || sending.has(key)) return;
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
        body="Models run on this Mac. Download one from Hugging Face; it stays on this Mac and works offline."
        action={
          <Button size="sm" onClick={() => navigate({ name: 'models' })}>
            Install a model
          </Button>
        }
      />
    );
  }

  const thinking = thinkingOn(current);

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
      <div className="rounded-card border border-border bg-surface transition-colors duration-(--duration-fast) focus-within:border-border-strong">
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
          placeholder="Message Locret"
          aria-label="Message"
          onChange={(event) => drafts.setText(key, event.target.value)}
          onKeyDown={(event) => {
            const composing = event.nativeEvent.isComposing || event.keyCode === 229;
            if (event.key === 'Enter' && !event.shiftKey && !composing) {
              event.preventDefault();
              void submit();
            }
            if (event.key === 'Escape' && generating && chatId) {
              event.preventDefault();
              void stopGeneration(chatId);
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
          <div className="flex-1" />
          <ModelPicker
            installed={installed}
            chosen={model}
            contextLength={current.contextLength}
            onChoose={(choice) => changeChatSettings(chat, { modelId: choice.id })}
          />
          {generating ? (
            <Tip label="Stop" shortcut="Esc">
              <button
                type="button"
                aria-label="Stop"
                onClick={() => chatId && void stopGeneration(chatId)}
                className="no-drag ml-1 flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg hover:bg-fg/90"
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
                className="no-drag ml-1 flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg transition-colors duration-(--duration-fast) hover:bg-fg/90 disabled:bg-surface-3 disabled:text-faint"
              >
                <ArrowUp size={17} strokeWidth={2} aria-hidden />
              </button>
            </Tip>
          )}
        </div>
      </div>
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
