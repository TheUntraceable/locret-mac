import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ChevronRight,
  Cpu,
  Ellipsis,
  Folder,
  FolderOpen,
  Lock,
  LockOpen,
  type LucideIcon,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  Settings,
  SquarePen,
  Star,
  StarOff,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type ChatSummary, type Id, PROJECT_LIMITS, type Project, type SealedChatSummary } from '../../../shared/types';
import { DeleteSealedDialog, SealDialog } from '../chat/sealing';
import { IconButton } from '../components/ui/button';
import { ConfirmDialog } from '../components/ui/dialog';
import { ICON, ICON_SM } from '../components/ui/icon';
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
import { formatDate } from '../lib/format';
import { useStore } from '../lib/store';
import { DeleteProjectDialog } from '../projects/DeleteProjectDialog';
import { MoveToProject } from '../projects/MoveToProject';
import {
  archiveChat,
  type ChatList,
  chats,
  deleteChat,
  loadChatList,
  loadMoreChats,
  loadMoreProjectChats,
  loadProjectChats,
  updateChat,
} from '../state/chats';
import { conversations } from '../state/conversations';
import { useGenerating } from '../state/live';
import { models } from '../state/models';
import { createProject, loadProjects, projects, updateProject } from '../state/projects';
import { openSealed, sealed } from '../state/sealed';
import {
  expandProject,
  navigate,
  openChat,
  setPaletteOpen,
  setShowingArchived,
  startNewProject,
  stopNewProject,
  toggleSidebar,
  ui,
} from '../state/ui';
import { lock, newChat, newChatIn } from './commands';

export function Sidebar() {
  const route = useStore(ui, (state) => state.route);
  const onNewChat = useStore(conversations, (state) => {
    if (route.name !== 'chat') return false;
    if (route.chatId === null) return !route.projectId;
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

function useSortedChats(list: ChatList | undefined) {
  const byId = useStore(chats, (state) => state.byId);
  return useMemo(
    () =>
      (list?.ids ?? [])
        .map((id) => byId[id])
        .filter((chat): chat is ChatSummary => chat !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [byId, list],
  );
}

function ChatSections() {
  const recentList = useStore(chats, (state) => state.lists.recents);
  const starredList = useStore(chats, (state) => state.lists.starred);
  const starred = useSortedChats(starredList);
  const recents = useSortedChats(recentList);
  const noProjects = useStore(projects, (state) => state.status === 'ready' && state.items.length === 0);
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
              void loadProjects();
            }}
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          {starred.length > 0 && (
            <Section label="Starred">
              {starred.map((chat) => (
                <ChatRow key={chat.id} chat={chat} />
              ))}
            </Section>
          )}
          <ProjectsSection />
          <SealedSection />
          {recents.length > 0 && (
            <Section label="Recents">
              {recents.map((chat) => (
                <ChatRow key={chat.id} chat={chat} />
              ))}
            </Section>
          )}
          {recentList.cursor && <LoadMore load={() => loadMoreChats('recents')} />}
          {ready && noProjects && starred.length === 0 && recents.length === 0 && (
            <p className="px-2 py-1 text-faint text-sm">Your chats will appear here.</p>
          )}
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
  const list = useStore(chats, (state) => state.lists.archived);
  const archived = useSortedChats(list);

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
      {list.cursor && <LoadMore load={() => loadMoreChats('archived')} />}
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
function LoadMore({ load }: { load: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) latest.current();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} className="h-8" aria-hidden />;
}

/** Quiet until used: a heading with one way to add a project, then a row per project. */
function ProjectsSection() {
  const { status, items } = useStore(projects, (state) => state);
  const creating = useStore(ui, (state) => state.creatingProject);

  return (
    <section className="mb-4" aria-label="Projects">
      <div className="flex h-7 items-center justify-between pr-0.5 pl-2">
        <h2 className="font-medium text-faint text-xs">Projects</h2>
        <IconButton label="New project" size="sm" onClick={startNewProject} className="size-6 text-faint">
          <Plus {...ICON_SM} />
        </IconButton>
      </div>
      <div className="flex flex-col gap-px">
        {creating && <NewProjectField />}
        {status === 'error' && <p className="px-2 py-1 text-faint text-xs">Couldn’t load your projects.</p>}
        {items.map((project) => (
          <ProjectRow key={project.id} project={project} />
        ))}
      </div>
    </section>
  );
}

/** Return makes the project and opens it, ready for its instructions; leaving the field with a name keeps it. */
function NewProjectField() {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const finish = async (value: string, open: boolean) => {
    if (done.current) return;
    done.current = true;
    stopNewProject();
    const name = value.trim();
    if (!name) return;
    const project = await createProject(name);
    if (project && open) navigate({ name: 'project', projectId: project.id });
  };
  useEffect(() => {
    const frame = requestAnimationFrame(() => ref.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div className="flex h-8 items-center gap-2.5 rounded-control border border-border-strong bg-field pl-2">
      <Folder {...ICON} className="shrink-0 text-muted" />
      <input
        ref={ref}
        aria-label="Project name"
        placeholder="Project name"
        maxLength={PROJECT_LIMITS.nameChars}
        onBlur={(event) => {
          // From ⌘K, the palette keeps pulling focus into itself until it has finished closing.
          if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[role=dialog]')) {
            requestAnimationFrame(() => ref.current?.focus());
            return;
          }
          void finish(event.currentTarget.value, false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) void finish(event.currentTarget.value, true);
          if (event.key === 'Escape') {
            event.stopPropagation();
            void finish('', false);
          }
        }}
        className="no-drag selectable h-full min-w-0 flex-1 bg-transparent pr-2 text-fg text-sm outline-none placeholder:text-faint"
      />
    </div>
  );
}

function ProjectRow({ project }: { project: Project }) {
  const expanded = useStore(ui, (state) => state.expandedProjects.includes(project.id));
  const current = useStore(ui, (state) => state.route.name === 'project' && state.route.projectId === project.id);
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const renameChosen = useRef(false);
  const open = () => navigate({ name: 'project', projectId: project.id });
  const toggle = () => expandProject(project.id, !expanded);

  const items = (
    <>
      <MenuItem onClick={open}>
        <FolderOpen {...ICON} />
        Open project
      </MenuItem>
      <MenuItem onClick={() => newChatIn(project.id)}>
        <SquarePen {...ICON} />
        New chat in project
      </MenuItem>
      <MenuItem
        onClick={() => {
          renameChosen.current = true;
          setRenaming(true);
        }}
      >
        <Pencil {...ICON} />
        Rename
      </MenuItem>
      <MenuSeparator />
      <MenuItem tone="danger" onClick={() => setConfirmingDelete(true)}>
        <Trash2 {...ICON} />
        Delete project…
      </MenuItem>
    </>
  );
  const finalFocus = () => {
    const skip = renameChosen.current;
    renameChosen.current = false;
    return !skip;
  };

  return (
    <div>
      <ContextMenuRoot>
        <ContextMenuTrigger className="group relative data-popup-open:[&>div:first-child]:bg-raised">
          {renaming ? (
            <RenameField
              title={project.name}
              label="Project name"
              maxLength={PROJECT_LIMITS.nameChars}
              className="w-full"
              onDone={(name) => {
                setRenaming(false);
                if (name && name !== project.name) void updateProject(project.id, { name });
              }}
            />
          ) : (
            <div
              className={`flex h-8 items-center rounded-control text-sm transition-colors duration-(--duration-fast) ${current ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-raised hover:text-fg'}`}
            >
              <button
                type="button"
                onClick={toggle}
                aria-expanded={expanded}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} ${project.name}`}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted hover:text-fg"
              >
                <span className="group-hover:hidden">{expanded ? <FolderOpen {...ICON} /> : <Folder {...ICON} />}</span>
                <ChevronRight
                  {...ICON}
                  className={`hidden transition-transform duration-(--duration-fast) group-hover:block ${expanded ? 'rotate-90' : ''}`}
                />
              </button>
              <button
                type="button"
                onClick={open}
                aria-current={current ? 'page' : undefined}
                className="flex h-8 min-w-0 flex-1 items-center pr-16 text-left"
              >
                <span className="truncate">{project.name}</span>
              </button>
            </div>
          )}
          {!renaming && (
            <div className="absolute top-0.5 right-0.5 flex items-center">
              <IconButton
                label={`New chat in ${project.name}`}
                size="sm"
                tooltip={false}
                onClick={() => newChatIn(project.id)}
                className={`opacity-0 focus-visible:opacity-100 group-hover:opacity-100 ${current ? 'hover:bg-surface-3' : ''}`}
              >
                <SquarePen {...ICON_SM} />
              </IconButton>
              <MenuRoot>
                <MenuTrigger
                  render={
                    <IconButton
                      label={`Actions for ${project.name}`}
                      size="sm"
                      tooltip={false}
                      className={`opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 ${current ? 'hover:bg-surface-3' : ''}`}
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
      </ContextMenuRoot>
      {expanded && <ProjectChats projectId={project.id} />}
      <DeleteProjectDialog project={project} open={confirmingDelete} onOpenChange={setConfirmingDelete} />
    </div>
  );
}

function ProjectChats({ projectId }: { projectId: Id }) {
  const list = useStore(chats, (state) => state.projects[projectId]);
  const sorted = useSortedChats(list);

  useEffect(() => {
    if (!list) void loadProjectChats(projectId);
  }, [list, projectId]);

  return (
    <div className="flex flex-col gap-px pt-px">
      {sorted.map((chat) => (
        <ChatRow key={chat.id} chat={chat} indent />
      ))}
      {list?.status === 'ready' && sorted.length === 0 && (
        <p className="flex h-7 items-center pl-8 text-faint text-xs">No chats yet</p>
      )}
      {list?.status === 'error' && (
        <p className="flex h-7 items-center pl-8 text-faint text-xs">Couldn’t load these chats.</p>
      )}
      {list?.cursor && <LoadMore load={() => loadMoreProjectChats(projectId)} />}
    </div>
  );
}

/** Listed by date alone: the title is inside the sealed part, and opening one asks for Touch ID. */
function SealedSection() {
  const items = useStore(sealed, (state) => state.items);
  if (items.length === 0) return null;
  return (
    <Section label="Sealed">
      {items.map((item) => (
        <SealedRow key={item.id} item={item} />
      ))}
    </Section>
  );
}

function SealedRow({ item }: { item: SealedChatSummary }) {
  const current = useStore(ui, (state) => state.route.name === 'chat' && state.route.chatId === item.id);
  const open = useStore(sealed, (state) => state.openId === item.id);
  const generating = useGenerating(item.id);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const show = () => {
    openChat(item.id);
    // Leaving an incognito chat with something in it waits for a confirmation first.
    const { route } = ui.get();
    if (route.name === 'chat' && route.chatId === item.id) void openSealed(item.id);
  };

  const items = (
    <>
      <MenuItem onClick={show}>
        <LockOpen {...ICON} />
        Open
      </MenuItem>
      <MenuSeparator />
      <MenuItem tone="danger" onClick={() => setConfirmingDelete(true)}>
        <Trash2 {...ICON} />
        Delete…
      </MenuItem>
    </>
  );

  return (
    <ContextMenuRoot>
      <ContextMenuTrigger className="group relative data-popup-open:[&>button]:bg-raised data-popup-open:[&>button]:text-fg">
        <button
          type="button"
          onClick={show}
          aria-current={current ? 'page' : undefined}
          aria-label={`Sealed chat, last changed ${formatDate(item.updatedAt)}${open ? ', open' : ''}`}
          className={`flex h-8 w-full items-center gap-2 rounded-control pr-9 pl-2 text-left text-sm transition-colors duration-(--duration-fast) ${current ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-raised hover:text-fg'}`}
        >
          {open ? (
            <LockOpen {...ICON_SM} className="shrink-0 text-muted" />
          ) : (
            <Lock {...ICON_SM} className="shrink-0 text-muted" />
          )}
          <span className="truncate">Sealed chat</span>
          <span className="ml-auto shrink-0 text-faint text-xs tabular-nums">{formatDate(item.updatedAt)}</span>
        </button>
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
                  label="Actions for this sealed chat"
                  size="sm"
                  tooltip={false}
                  className={`absolute inset-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 ${current ? 'hover:bg-surface-3' : ''}`}
                >
                  <Ellipsis {...ICON} />
                </IconButton>
              }
            />
            <MenuContent>{items}</MenuContent>
          </MenuRoot>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>{items}</ContextMenuContent>
      <DeleteSealedDialog chatId={item.id} open={confirmingDelete} onOpenChange={setConfirmingDelete} />
    </ContextMenuRoot>
  );
}

function ChatRow({ chat, indent = false }: { chat: ChatSummary; indent?: boolean }) {
  const current = useStore(ui, (state) => state.route.name === 'chat' && state.route.chatId === chat.id);
  const generating = useGenerating(chat.id);
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingSeal, setConfirmingSeal] = useState(false);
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
      <MoveToProject chat={chat} />
      <MenuItem onClick={() => void archiveChat(chat.id, !chat.archived)}>
        {chat.archived ? <ArchiveRestore {...ICON} /> : <Archive {...ICON} />}
        {chat.archived ? 'Unarchive' : 'Archive'}
      </MenuItem>
      <MenuItem onClick={() => setConfirmingSeal(true)}>
        <Lock {...ICON} />
        Seal chat…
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
            className={`flex h-8 w-full items-center rounded-control pr-9 text-left text-sm transition-colors duration-(--duration-fast) ${indent ? 'pl-8' : 'pl-2'} ${current ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-raised hover:text-fg'}`}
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
      <SealDialog chat={chat} open={confirmingSeal} onOpenChange={setConfirmingSeal} />
    </ContextMenuRoot>
  );
}

export function RenameField({
  title,
  onDone,
  label = 'Chat title',
  maxLength = 200,
  className = '',
}: {
  title: string;
  onDone: (title: string | null) => void;
  label?: string;
  maxLength?: number;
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
      aria-label={label}
      maxLength={maxLength}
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
