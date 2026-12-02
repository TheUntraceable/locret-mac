import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Cpu,
  Ellipsis,
  Lock,
  type LucideIcon,
  PanelLeft,
  Pencil,
  Search,
  Settings,
  SquarePen,
  Star,
  StarOff,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatListFilter, ChatSummary } from '../../../shared/types';
import { IconButton } from '../components/ui/button';
import { ConfirmDialog } from '../components/ui/dialog';
import { ICON } from '../components/ui/icon';
import {
  ContextMenuContent,
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuContent,
  MenuItem,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../components/ui/menu';
import { useStore } from '../lib/store';
import { archiveChat, chats, deleteChat, loadChatList, loadMoreChats, updateChat } from '../state/chats';
import { conversations } from '../state/conversations';
import { useGenerating } from '../state/live';
import { models } from '../state/models';
import { navigate, openChat, setPaletteOpen, setShowingArchived, toggleSidebar, ui } from '../state/ui';
import { lock, newChat } from './commands';

export function Sidebar() {
  const route = useStore(ui, (state) => state.route);
  const onNewChat = useStore(conversations, (state) => {
    if (route.name !== 'chat') return false;
    if (route.chatId === null) return true;
    const conversation = state[route.chatId];
    return conversation?.status === 'ready' && conversation.messages.length === 0;
  });
  const showingArchived = useStore(ui, (state) => state.showingArchived);
  const downloading = useStore(models, (state) =>
    state.downloads.status === 'ready' ? state.downloads.value.filter((d) => d.status === 'downloading').length : 0,
  );

  return (
    <aside className="flex w-64 shrink-0 flex-col border-border border-r" aria-label="Chats">
      <div className="drag-region flex h-13 shrink-0 items-center justify-end px-2.5">
        <IconButton label="Hide sidebar" shortcut="⌘B" onClick={toggleSidebar}>
          <PanelLeft {...ICON} />
        </IconButton>
      </div>
      <nav className="flex flex-col gap-px px-2">
        <NavRow icon={SquarePen} label="New chat" hint="⌘N" current={onNewChat} onClick={newChat} />
        <NavRow icon={Search} label="Search" hint="⌘K" onClick={() => setPaletteOpen(true)} />
      </nav>
      {showingArchived ? <ArchivedChats /> : <ChatSections />}
      <nav className="flex flex-col gap-px border-border border-t p-2">
        <NavRow
          icon={Cpu}
          label="Models"
          current={route.name === 'models'}
          onClick={() => navigate({ name: 'models' })}
          hint={downloading > 0 ? `${downloading} downloading` : undefined}
          hintAlways={downloading > 0}
        />
        <NavRow
          icon={Settings}
          label="Settings"
          hint="⌘,"
          current={route.name === 'settings'}
          onClick={() => navigate({ name: 'settings', section: 'general' })}
        />
        <NavRow icon={Lock} label="Lock" hint="⌘L" onClick={lock} />
      </nav>
    </aside>
  );
}

function NavRow({
  icon: Icon,
  label,
  hint,
  hintAlways = false,
  current = false,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  hintAlways?: boolean;
  current?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={current ? 'page' : undefined}
      className={`group flex h-8 w-full items-center gap-2.5 rounded-control px-2 text-left text-sm transition-colors duration-(--duration-fast) ${current ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-raised hover:text-fg'}`}
    >
      <Icon {...ICON} className={current ? 'text-fg' : 'text-muted group-hover:text-fg'} />
      <span className="flex-1 truncate">{label}</span>
      {hint && (
        <span
          className={`text-faint text-xs tabular-nums transition-opacity duration-(--duration-fast) ${hintAlways ? '' : 'opacity-0 group-hover:opacity-100'}`}
        >
          {hint}
        </span>
      )}
    </button>
  );
}

function useSortedChats(filter: ChatListFilter) {
  const { byId, lists } = useStore(chats, (state) => state);
  return useMemo(
    () =>
      lists[filter].ids
        .map((id) => byId[id])
        .filter((chat): chat is ChatSummary => chat !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [byId, lists, filter],
  );
}

function ChatSections() {
  const starred = useSortedChats('starred');
  const recents = useSortedChats('recents');
  const recentList = useStore(chats, (state) => state.lists.recents);
  const starredList = useStore(chats, (state) => state.lists.starred);
  const failed = recentList.status === 'error' ? recentList : starredList.status === 'error' ? starredList : null;
  const ready = recentList.status === 'ready' && starredList.status === 'ready';

  return (
    <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      {failed ? (
        <div className="px-2 py-1 text-sm">
          <p className="text-fg-2">Couldn’t load your chats.</p>
          <p className="mt-0.5 text-faint text-xs">{failed.error}</p>
          <button
            type="button"
            className="mt-2 font-medium text-fg text-sm underline decoration-border-strong underline-offset-4 hover:decoration-fg"
            onClick={() => {
              void loadChatList('starred');
              void loadChatList('recents');
            }}
          >
            Try again
          </button>
        </div>
      ) : ready && starred.length === 0 && recents.length === 0 ? (
        <p className="px-2 py-1 text-faint text-sm">Your chats will appear here.</p>
      ) : (
        <>
          {starred.length > 0 && (
            <Section label="Starred">
              {starred.map((chat) => (
                <ChatRow key={chat.id} chat={chat} />
              ))}
            </Section>
          )}
          {recents.length > 0 && (
            <Section label="Recents">
              {recents.map((chat) => (
                <ChatRow key={chat.id} chat={chat} />
              ))}
            </Section>
          )}
          {recentList.cursor && <LoadMore filter="recents" />}
        </>
      )}
      {ready && (
        <button
          type="button"
          onClick={() => setShowingArchived(true)}
          className="mt-3 flex h-7 items-center gap-2 rounded-control px-2 text-faint text-xs hover:text-fg-2"
        >
          <Archive size={13} strokeWidth={1.75} aria-hidden />
          Archived chats
        </button>
      )}
    </div>
  );
}

function ArchivedChats() {
  const archived = useSortedChats('archived');
  const list = useStore(chats, (state) => state.lists.archived);

  useEffect(() => {
    void loadChatList('archived');
  }, []);

  return (
    <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      <button
        type="button"
        onClick={() => setShowingArchived(false)}
        className="mb-1 flex h-7 items-center gap-2 rounded-control px-2 font-medium text-faint text-xs hover:text-fg-2"
      >
        <ArrowLeft size={13} strokeWidth={1.75} aria-hidden />
        Archived
      </button>
      {list.status === 'error' && (
        <p className="px-2 py-1 text-faint text-sm">Couldn’t load archived chats. {list.error}</p>
      )}
      {list.status === 'ready' && archived.length === 0 && (
        <p className="px-2 py-1 text-faint text-sm">Chats you archive will be kept here.</p>
      )}
      <div className="flex flex-col gap-px">
        {archived.map((chat) => (
          <ChatRow key={chat.id} chat={chat} />
        ))}
      </div>
      {list.cursor && <LoadMore filter="archived" />}
    </div>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="mb-4" aria-label={label}>
      <h2 className="flex h-7 items-center px-2 font-medium text-faint text-xs">{label}</h2>
      <div className="flex flex-col gap-px">{children}</div>
    </section>
  );
}

/** Loads the next page when it scrolls into view. */
function LoadMore({ filter }: { filter: ChatListFilter }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMoreChats(filter);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [filter]);
  return <div ref={ref} className="h-8" aria-hidden />;
}

function ChatRow({ chat }: { chat: ChatSummary }) {
  const current = useStore(ui, (state) => state.route.name === 'chat' && state.route.chatId === chat.id);
  const generating = useGenerating(chat.id);
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Choosing Rename moves focus into the field, so the menu must not hand it back to its trigger.
  const renameChosen = useRef(false);

  const startRename = () => {
    renameChosen.current = true;
    setRenaming(true);
  };

  const items = (
    <>
      <MenuItem onClick={startRename}>
        <Pencil {...ICON} />
        Rename
      </MenuItem>
      <MenuItem onClick={() => void updateChat(chat.id, { starred: !chat.starred })}>
        {chat.starred ? <StarOff {...ICON} /> : <Star {...ICON} />}
        {chat.starred ? 'Unstar' : 'Star'}
      </MenuItem>
      <MenuItem onClick={() => void archiveChat(chat.id, !chat.archived)}>
        {chat.archived ? <ArchiveRestore {...ICON} /> : <Archive {...ICON} />}
        {chat.archived ? 'Unarchive' : 'Archive'}
      </MenuItem>
      <MenuSeparator />
      <MenuItem tone="danger" onClick={() => setConfirmingDelete(true)}>
        <Trash2 {...ICON} />
        Delete…
      </MenuItem>
    </>
  );
  const finalFocus = () => {
    const skip = renameChosen.current;
    renameChosen.current = false;
    return !skip;
  };

  return (
    <ContextMenuRoot>
      <ContextMenuTrigger className="group relative data-popup-open:[&>button]:bg-raised data-popup-open:[&>button]:text-fg">
        {renaming ? (
          <RenameField
            title={chat.title}
            className="w-full"
            onDone={(title) => {
              setRenaming(false);
              if (title && title !== chat.title) void updateChat(chat.id, { title });
            }}
          />
        ) : (
          <button
            type="button"
            onClick={() => openChat(chat.id)}
            aria-current={current ? 'page' : undefined}
            className={`flex h-8 w-full items-center rounded-control pr-9 pl-2 text-left text-sm transition-colors duration-(--duration-fast) ${current ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-raised hover:text-fg'}`}
          >
            <span className="truncate">{chat.title}</span>
          </button>
        )}
        {!renaming && (
          <div className="absolute top-0.5 right-0.5 flex size-7 items-center justify-center">
            {generating && (
              <span
                className="live-mark group-focus-within:hidden group-hover:hidden"
                role="img"
                aria-label="Writing a reply"
              />
            )}
            <MenuRoot>
              <MenuTrigger
                render={
                  <IconButton
                    label={`Actions for ${chat.title}`}
                    size="sm"
                    tooltip={false}
                    className={`absolute inset-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 ${current ? 'hover:bg-surface-3' : ''}`}
                  >
                    <Ellipsis {...ICON} />
                  </IconButton>
                }
              />
              <MenuContent finalFocus={finalFocus}>{items}</MenuContent>
            </MenuRoot>
          </div>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent finalFocus={finalFocus}>{items}</ContextMenuContent>
      <ConfirmDialog
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title="Delete this chat?"
        description={`“${chat.title}” and all its messages will be removed from this Mac. This can’t be undone.`}
        confirmLabel="Delete chat"
        onConfirm={() => deleteChat(chat.id)}
      />
    </ContextMenuRoot>
  );
}

export function RenameField({
  title,
  onDone,
  className = '',
}: {
  title: string;
  onDone: (title: string | null) => void;
  className?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value?.trim() || null);
  };
  useEffect(() => {
    // After the menu that asked for it has closed and released focus.
    const frame = requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <input
      ref={ref}
      defaultValue={title}
      aria-label="Chat title"
      maxLength={200}
      onBlur={(event) => finish(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) finish(event.currentTarget.value);
        if (event.key === 'Escape') {
          event.stopPropagation();
          finish(null);
        }
      }}
      className={`no-drag selectable h-8 rounded-control border border-border-strong bg-field px-2 text-fg text-sm outline-none ${className}`}
    />
  );
}
