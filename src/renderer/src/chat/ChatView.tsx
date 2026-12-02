import { Archive, ArchiveRestore, Ellipsis, SlidersHorizontal, Star, Trash2 } from 'lucide-react';
import { type DragEvent, useEffect, useState } from 'react';
import type { Chat, Id } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ConfirmDialog } from '../components/ui/dialog';
import { ICON } from '../components/ui/icon';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { useStore } from '../lib/store';
import { HeaderBar } from '../shell/HeaderBar';
import { RenameField } from '../shell/Sidebar';
import { archiveChat, chats, deleteChat, updateChat } from '../state/chats';
import { conversations, loadConversation } from '../state/conversations';
import { attachFiles } from './attach';
import { ChatSettingsPopover } from './ChatSettingsPopover';
import { Composer } from './Composer';
import { MessageList } from './MessageList';

export function ChatView({ chatId }: { chatId: Id | null }) {
  const conversation = useStore(conversations, (state) => (chatId ? state[chatId] : undefined));
  const summary = useStore(chats, (state) => (chatId ? state.byId[chatId] : undefined));
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (chatId) void loadConversation(chatId);
  }, [chatId]);

  const chat = conversation?.chat ?? null;
  const empty = chatId === null || (conversation?.status === 'ready' && conversation.messages.length === 0);

  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  const dropProps = {
    onDragEnter: (event: DragEvent) => {
      if (hasFiles(event)) setDragging(true);
    },
    onDragOver: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (event: DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDragging(false);
      void attachFiles(chatId, [...event.dataTransfer.files]);
    },
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col" {...dropProps}>
      {/* A chat with nothing sent yet (a file was attached to it) is still the new chat to the person. */}
      <ChatHeader chatId={empty ? null : chatId} chat={chat} title={chat?.title ?? summary?.title ?? ''} />
      {chat?.archived && (
        <div className="mx-auto flex w-full max-w-[768px] items-center gap-3 px-6 pb-2 text-muted text-sm">
          This chat is archived.
          <button
            type="button"
            onClick={() => void archiveChat(chat.id, false)}
            className="font-medium text-fg underline decoration-border-strong underline-offset-4 hover:decoration-fg"
          >
            Unarchive
          </button>
        </div>
      )}
      {conversation?.status === 'error' ? (
        <div className="flex flex-1 items-center justify-center px-6">
          <div className="max-w-sm text-center">
            <p className="font-medium text-fg">Couldn’t open this chat.</p>
            <p className="mt-1 text-muted text-sm">{conversation.error}</p>
            <Button
              variant="secondary"
              size="sm"
              className="mt-4"
              onClick={() => chatId && void loadConversation(chatId)}
            >
              Try again
            </Button>
          </div>
        </div>
      ) : empty ? (
        <div className="flex flex-1 flex-col justify-center overflow-y-auto pb-[12vh]">
          <div className="mx-auto w-full max-w-[768px] px-6">
            <p className="mb-6 text-center font-serif text-[22px] text-fg-2 leading-8">Everything stays on this Mac.</p>
            <Composer chatId={chatId} chat={chat} />
          </div>
        </div>
      ) : (
        <>
          {conversation?.status === 'ready' ? <MessageList conversation={conversation} /> : <div className="flex-1" />}
          <div className="mx-auto w-full max-w-[768px] px-6 pb-5">
            <Composer chatId={chatId} chat={chat} />
          </div>
        </>
      )}
      {dragging && (
        <div className="pointer-events-none absolute inset-2 top-13 z-20 flex items-center justify-center rounded-card border border-border-strong bg-bg/85">
          <p className="text-fg-2 text-sm">Drop files to attach them</p>
        </div>
      )}
    </div>
  );
}

function ChatHeader({ chatId, chat, title }: { chatId: Id | null; chat: Chat | null; title: string }) {
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  if (chatId === null) {
    return (
      <HeaderBar>
        <span className="px-1.5 text-faint text-sm">New chat</span>
        <div className="flex-1" />
        <ChatSettingsPopover
          chat={chat}
          trigger={
            <IconButton label="Chat settings">
              <SlidersHorizontal {...ICON} />
            </IconButton>
          }
        />
      </HeaderBar>
    );
  }

  return (
    <HeaderBar>
      <div className="flex min-w-0 items-center gap-0.5">
        {renaming ? (
          <RenameField
            title={title}
            className="h-7 w-[26rem] max-w-full text-sm"
            onDone={(next) => {
              setRenaming(false);
              if (next && next !== title) void updateChat(chatId, { title: next });
            }}
          />
        ) : (
          <button
            type="button"
            onClick={() => setRenaming(true)}
            title="Rename"
            className="no-drag h-7 min-w-0 truncate rounded-control px-1.5 font-medium text-fg text-sm hover:bg-surface"
          >
            {title}
          </button>
        )}
        {chat && (
          <IconButton
            label={chat.starred ? 'Unstar' : 'Star'}
            size="sm"
            aria-pressed={chat.starred}
            onClick={() => void updateChat(chatId, { starred: !chat.starred })}
            className={chat.starred ? 'text-fg' : ''}
          >
            <Star {...ICON} fill={chat.starred ? 'currentColor' : 'none'} />
          </IconButton>
        )}
      </div>
      <div className="flex-1" />
      {chat && (
        <>
          <ChatSettingsPopover
            chat={chat}
            trigger={
              <IconButton label="Chat settings">
                <SlidersHorizontal {...ICON} />
              </IconButton>
            }
          />
          <MenuRoot>
            <MenuTrigger
              render={
                <IconButton label="More">
                  <Ellipsis {...ICON} />
                </IconButton>
              }
            />
            <MenuContent align="end">
              <MenuItem onClick={() => void archiveChat(chatId, !chat.archived)}>
                {chat.archived ? <ArchiveRestore {...ICON} /> : <Archive {...ICON} />}
                {chat.archived ? 'Unarchive' : 'Archive'}
              </MenuItem>
              <MenuSeparator />
              <MenuItem tone="danger" onClick={() => setConfirmingDelete(true)}>
                <Trash2 {...ICON} />
                Delete…
              </MenuItem>
            </MenuContent>
          </MenuRoot>
          <ConfirmDialog
            open={confirmingDelete}
            onOpenChange={setConfirmingDelete}
            title="Delete this chat?"
            description={`“${title}” and all its messages will be removed from this Mac. This can’t be undone.`}
            confirmLabel="Delete chat"
            onConfirm={() => deleteChat(chatId)}
          />
        </>
      )}
    </HeaderBar>
  );
}
