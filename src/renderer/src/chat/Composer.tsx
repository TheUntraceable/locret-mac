import { ArrowUp, Paperclip, SlidersHorizontal, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { Chat, Id } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ICON } from '../components/ui/icon';
import { toast } from '../components/ui/toast';
import { Tip } from '../components/ui/tooltip';
import { call, errorMessage } from '../ipc';
import { drafts, NEW_CHAT_DRAFT } from '../lib/drafts';
import { useStore } from '../lib/store';
import { composerFocus } from '../shell/commands';
import { sendMessage, stopGeneration } from '../state/conversations';
import { useGenerating } from '../state/live';
import { loadInstalled, models, useChatModels } from '../state/models';
import { settings as appSettings } from '../state/settings';
import { navigate } from '../state/ui';
import { FileChip } from './attachments';
import { ChatSettingsPopover } from './ChatSettingsPopover';
import { changeChatSettings, chosenModel, effectiveSettings, ensureChat, newChatSettings } from './chat-settings';
import { ModelPicker } from './ModelPicker';

const MAX_HEIGHT = 240;
const sending = new Set<string>();

export async function attachFiles(chatId: Id | null, files: File[]) {
  if (files.length === 0) return;
  const id = await ensureChat(chatId);
  if (!id) return;
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const meta = await call('attachments:add', {
        chatId: id,
        name: file.name || 'Pasted image',
        mimeType: file.type || 'application/octet-stream',
        bytes,
      });
      drafts.addAttachments(id, [meta]);
    } catch (error) {
      toast(`Couldn’t attach ${file.name || 'that file'}.`, { description: errorMessage(error), tone: 'danger' });
    }
  }
}

export function Composer({ chatId, chat }: { chatId: Id | null; chat: Chat | null }) {
  const key = chatId ?? NEW_CHAT_DRAFT;
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
  const generating = useGenerating(chatId);
  const installedState = useStore(models, (state) => state.installed);
  const installed = useChatModels();
  const app = useStore(appSettings, (state) => state);
  const pending = useStore(newChatSettings, (state) => state);
  const focusRequest = useStore(composerFocus, (n) => n);
  const field = useRef<HTMLTextAreaElement>(null);

  const current = effectiveSettings(chat, pending);
  const model = chosenModel(current, app.status === 'ready' ? app.value.defaultModelId : null, installed);
  const hasImages = draft.attachments.some((attachment) => attachment.kind === 'image');
  const visionModel = installed.find((candidate) => candidate.vision);
  const canSend = (draft.text.trim() !== '' || draft.attachments.length > 0) && model !== null;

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
    if (!canSend || generating || sending.has(key)) return;
    const sent = drafts.get(key);
    sending.add(key);
    const id = await ensureChat(chatId);
    if (!id) {
      sending.delete(key);
      return;
    }
    drafts.clear(id);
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

  const pick = async () => {
    const id = await ensureChat(chatId);
    if (!id) return;
    try {
      drafts.addAttachments(id, await call('attachments:pick', { chatId: id }));
    } catch (error) {
      toast('Couldn’t attach files.', { description: errorMessage(error), tone: 'danger' });
    }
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

  return (
    <div className="flex flex-col gap-2">
      {hasImages && model && !model.vision && (
        <p className="flex flex-wrap items-center gap-x-2 px-1 text-sm text-warning">
          {model.displayName} can’t see images, so it will only get their names.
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
          <IconButton label="Attach files" size="sm" onClick={() => void pick()}>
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
          <div className="flex-1" />
          <ModelPicker
            installed={installed}
            chosen={model}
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
