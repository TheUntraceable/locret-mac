import {
  Archive,
  ArchiveRestore,
  Ellipsis,
  Ghost,
  Lock,
  LockOpen,
  SlidersHorizontal,
  Star,
  Trash2,
} from 'lucide-react';
import { type DragEvent, useEffect, useState } from 'react';
import type { Chat, Id, Project } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ConfirmDialog } from '../components/ui/dialog';
import { ICON, ICON_SM } from '../components/ui/icon';
import { MenuButton } from '../components/ui/menu-entries';
import { useStore } from '../lib/store';
import { useMoveToProject } from '../projects/MoveToProject';
import { HeaderBar } from '../shell/HeaderBar';
import { RenameField } from '../shell/Sidebar';
import { archiveChat, chats, deleteChat, updateChat } from '../state/chats';
import { conversations, loadConversation } from '../state/conversations';
import { incognito, setIncognito } from '../state/incognito';
import { projects } from '../state/projects';
import { closeSealed, sealed, setSealed } from '../state/sealed';
import { navigate } from '../state/ui';
import { attachFiles } from './attach';
import { ChatSettingsPopover } from './ChatSettingsPopover';
import { Composer } from './Composer';
import { effectiveSettings, newChatSettings, webSearchOn } from './chat-settings';
import { INCOGNITO_NOTE, MessageList } from './MessageList';
import { DeleteSealedDialog, SEALED_NOTE, SealDialog, SealedChatClosed, SealedPill, UnsealDialog } from './sealing';

/** `projectId` is the project a new chat (chatId null) will be made in. */
export function ChatView({ chatId, projectId }: { chatId: Id | null; projectId: Id | null }) {
  const conversation = useStore(conversations, (state) => (chatId ? state[chatId] : undefined));
  const summary = useStore(chats, (state) => (chatId ? state.byId[chatId] : undefined));
  const pendingIncognito = useStore(incognito, (state) => state.pending);
  const pendingSettings = useStore(newChatSettings, (state) => state);
  const inProject = chatId === null ? projectId : (conversation?.chat?.projectId ?? summary?.projectId ?? null);
  const project = useStore(projects, (state) => state.items.find((item) => item.id === inProject));
  const closedSeal = useStore(
    sealed,
    (state) => chatId !== null && state.openId !== chatId && state.items.some((item) => item.id === chatId),
  );
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    // A sealed chat is read only once Touch ID has opened it (openSealed).
    if (chatId && sealed.get().openId !== chatId && !sealed.get().items.some((item) => item.id === chatId)) {
      void loadConversation(chatId);
    }
  }, [chatId]);

  const chat = conversation?.chat ?? null;
  const empty = chatId === null || (conversation?.status === 'ready' && conversation.messages.length === 0);
  const ghost = chatId === null ? pendingIncognito && !projectId : Boolean(chat?.incognito);
  const locked = Boolean(chat?.sealed);
  const web = webSearchOn(effectiveSettings(chat, pendingSettings));

  if (chatId !== null && closedSeal) return <SealedChatClosed chatId={chatId} />;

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
      <ChatHeader
        chatId={empty ? null : chatId}
        chat={chat}
        ghost={ghost}
        locked={locked}
        project={project ?? null}
        title={chat?.title ?? summary?.title ?? ''}
      />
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
            <p className="mb-6 text-balance text-center font-serif text-[22px] text-fg-2 leading-8">
              {ghost
                ? INCOGNITO_NOTE
                : locked
                  ? SEALED_NOTE
                  : web
                    ? 'Web search is on. The searches the model writes go to Exa, and can repeat words from this chat.'
                    : 'Everything stays on this Mac.'}
            </p>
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

/** The project a chat is in, quietly ahead of its title; it leads to the project's page. */
function ProjectCrumb({ project }: { project: Project }) {
  return (
    <>
      <button
        type="button"
        onClick={() => navigate({ name: 'project', projectId: project.id })}
        title="Open project"
        className="no-drag h-7 max-w-40 shrink-0 truncate rounded-control px-1.5 text-muted text-sm hover:bg-surface hover:text-fg"
      >
        {project.name}
      </button>
      <span className="shrink-0 text-faint text-sm" aria-hidden>
        /
      </span>
    </>
  );
}

function ChatHeader({
  chatId,
  chat,
  ghost,
  locked,
  project,
  title,
}: {
  chatId: Id | null;
  chat: Chat | null;
  ghost: boolean;
  locked: boolean;
  project: Project | null;
  title: string;
}) {
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingSeal, setConfirmingSeal] = useState(false);
  const [confirmingUnseal, setConfirmingUnseal] = useState(false);
  const asking = useStore(sealed, (state) => state.asking !== null);
  const move = useMoveToProject(chat);

  // Nothing about an incognito chat is kept, so it has no name, star or archive; once its first
  // message is sent it stays incognito. Nor is one ever in a project, so a new chat in one has no switch.
  // A new chat can be sealed from the start instead, which asks for Touch ID there and then.
  if (chatId === null || ghost) {
    return (
      <HeaderBar>
        {ghost ? (
          <span className="flex h-6 items-center gap-1.5 rounded-full border border-border-2 px-2.5 font-medium text-fg-2 text-xs">
            <Ghost {...ICON_SM} />
            Incognito
          </span>
        ) : locked ? (
          <SealedPill />
        ) : (
          <div className="flex min-w-0 items-center gap-0.5">
            {project && <ProjectCrumb project={project} />}
            <span className="px-1.5 text-faint text-sm">New chat</span>
          </div>
        )}
        <div className="flex-1" />
        {chatId === null && !project && (
          <>
            <IconButton
              label={locked ? 'Turn sealed off' : 'Seal this chat'}
              aria-pressed={locked}
              active={locked}
              disabled={asking}
              onClick={() => void setSealed(chat, !locked)}
            >
              <Lock {...ICON} />
            </IconButton>
            <IconButton
              label={ghost ? 'Turn incognito off' : 'Go incognito'}
              aria-pressed={ghost}
              active={ghost}
              disabled={asking}
              onClick={() => void setIncognito(chat, !ghost)}
            >
              <Ghost {...ICON} />
            </IconButton>
          </>
        )}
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
        {locked && <SealedPill />}
        {project && <ProjectCrumb project={project} />}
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
        {chat && !locked && (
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
      {chat && locked && (
        <Button variant="secondary" size="xs" className="mr-1" onClick={closeSealed}>
          <Lock {...ICON_SM} />
          Seal now
        </Button>
      )}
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
          <MenuButton
            label="More"
            align="end"
            entries={[
              ...(locked
                ? [{ label: 'Unseal…', icon: LockOpen, onSelect: () => setConfirmingUnseal(true) }]
                : [
                    ...(move ? [move] : []),
                    {
                      label: chat.archived ? 'Unarchive' : 'Archive',
                      icon: chat.archived ? ArchiveRestore : Archive,
                      onSelect: () => void archiveChat(chatId, !chat.archived),
                    },
                    { label: 'Seal chat…', icon: Lock, onSelect: () => setConfirmingSeal(true) },
                  ]),
              'separator',
              { label: 'Delete…', icon: Trash2, tone: 'danger', onSelect: () => setConfirmingDelete(true) },
            ]}
          >
            <Ellipsis {...ICON} />
          </MenuButton>
          {locked ? (
            <>
              <UnsealDialog chatId={chatId} open={confirmingUnseal} onOpenChange={setConfirmingUnseal} />
              <DeleteSealedDialog chatId={chatId} open={confirmingDelete} onOpenChange={setConfirmingDelete} />
            </>
          ) : (
            <>
              <SealDialog chat={chat} open={confirmingSeal} onOpenChange={setConfirmingSeal} />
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
        </>
      )}
    </HeaderBar>
  );
}
