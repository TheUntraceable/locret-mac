import { Ellipsis, Folder, Pencil, SquarePen, Star, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { type ChatSummary, type Id, PROJECT_LIMITS, type Project } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { Textarea } from '../components/ui/controls';
import { ICON, ICON_SM } from '../components/ui/icon';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { toast } from '../components/ui/toast';
import { formatCount, formatDate } from '../lib/format';
import { useStore } from '../lib/store';
import { newChatIn } from '../shell/commands';
import { HeaderBar } from '../shell/HeaderBar';
import { RenameField } from '../shell/Sidebar';
import { chats, loadMoreProjectChats, loadProjectChats } from '../state/chats';
import { projects, updateProject } from '../state/projects';
import { openChat } from '../state/ui';
import { DeleteProjectDialog } from './DeleteProjectDialog';

export function ProjectView({ projectId }: { projectId: Id }) {
  const project = useStore(projects, (state) => state.items.find((item) => item.id === projectId));
  const loading = useStore(projects, (state) => state.status === 'loading');
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Choosing Rename moves focus into the field, so the menu must not hand it back to its trigger.
  const renameChosen = useRef(false);

  if (!project) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <HeaderBar />
        {!loading && (
          <div className="flex flex-1 items-center justify-center px-6 pb-[12vh]">
            <p className="text-muted text-sm">This project no longer exists.</p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBar>
        <div className="flex min-w-0 items-center gap-1.5 pl-1.5">
          <Folder {...ICON} className="shrink-0 text-muted" />
          {renaming ? (
            <RenameField
              title={project.name}
              label="Project name"
              maxLength={PROJECT_LIMITS.nameChars}
              className="h-7 w-[20rem] max-w-full text-sm"
              onDone={(name) => {
                setRenaming(false);
                if (name && name !== project.name) void updateProject(project.id, { name });
              }}
            />
          ) : (
            <h1 className="min-w-0">
              <button
                type="button"
                onClick={() => setRenaming(true)}
                title="Rename"
                className="no-drag h-7 max-w-full truncate rounded-control px-1.5 font-medium text-fg text-sm hover:bg-surface"
              >
                {project.name}
              </button>
            </h1>
          )}
        </div>
        <div className="flex-1" />
        <Button variant="ghost" size="xs" onClick={() => newChatIn(project.id)} className="text-fg-2">
          <SquarePen {...ICON_SM} />
          New chat
        </Button>
        <MenuRoot>
          <MenuTrigger
            render={
              <IconButton label="More">
                <Ellipsis {...ICON} />
              </IconButton>
            }
          />
          <MenuContent
            align="end"
            finalFocus={() => {
              const skip = renameChosen.current;
              renameChosen.current = false;
              return !skip;
            }}
          >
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
          </MenuContent>
        </MenuRoot>
      </HeaderBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[640px] px-6 pt-4 pb-16">
          <Instructions key={project.id} project={project} />
          <ProjectChats project={project} />
        </div>
      </div>
      <DeleteProjectDialog project={project} open={confirmingDelete} onOpenChange={setConfirmingDelete} />
    </div>
  );
}

function Instructions({ project }: { project: Project }) {
  const [text, setText] = useState(project.instructions);
  const [saving, setSaving] = useState(false);
  const id = useId();
  const saved = project.instructions;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    if (await updateProject(project.id, { instructions: text.trim() })) {
      setText(text.trim());
      toast('Project instructions saved.');
    }
    setSaving(false);
  };

  return (
    <section aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="font-semibold text-fg text-xl tracking-[-0.01em]">
        Instructions
      </h2>
      <p className="mt-1 mb-4 text-muted text-sm">
        Given to the model in every chat in this project, after your own instructions and before a chat’s own system
        prompt.
      </p>
      <form onSubmit={save}>
        <label htmlFor={id} className="sr-only">
          Project instructions
        </label>
        <Textarea
          id={id}
          value={text}
          maxLength={PROJECT_LIMITS.instructionsChars}
          onChange={(event) => setText(event.target.value)}
          placeholder="For example: This is our trip to Japan in April, two adults. Keep budgets in pounds and plans walkable."
          rows={7}
          className="text-sm leading-[21px]"
        />
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-faint text-xs tabular-nums">
            {formatCount(text.length)} / {formatCount(PROJECT_LIMITS.instructionsChars)} characters
          </span>
          <div className="flex gap-2">
            {text !== saved && (
              <Button variant="ghost" size="sm" onClick={() => setText(saved)}>
                Discard changes
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              variant={text === saved ? 'secondary' : 'primary'}
              disabled={saving || text === saved}
            >
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </form>
    </section>
  );
}

function ProjectChats({ project }: { project: Project }) {
  const list = useStore(chats, (state) => state.projects[project.id]);
  const byId = useStore(chats, (state) => state.byId);
  const sorted = useMemo(
    () =>
      (list?.ids ?? [])
        .map((chatId) => byId[chatId])
        .filter((chat): chat is ChatSummary => chat !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [list, byId],
  );

  useEffect(() => {
    if (!list) void loadProjectChats(project.id);
  }, [list, project.id]);

  return (
    <section className="mt-10" aria-label="Chats">
      <h2 className="font-semibold text-fg text-xl tracking-[-0.01em]">Chats</h2>
      {list?.status === 'error' && (
        <div className="mt-3 flex items-center gap-3 rounded-card border border-border px-4 py-3">
          <p className="flex-1 text-muted text-sm">Couldn’t load this project’s chats. {list.error}</p>
          <Button variant="secondary" size="xs" onClick={() => void loadProjectChats(project.id)}>
            Try again
          </Button>
        </div>
      )}
      {list?.status === 'ready' && sorted.length === 0 && (
        <p className="mt-1 text-muted text-sm">
          No chats yet. Start one with New chat, or move one here from its menu.
        </p>
      )}
      {sorted.length > 0 && (
        <ul className="mt-3 divide-y divide-border overflow-hidden rounded-card border border-border bg-surface">
          {sorted.map((chat) => (
            <li key={chat.id}>
              <button
                type="button"
                onClick={() => openChat(chat.id)}
                className="flex h-11 w-full items-center gap-3 px-4 text-left text-sm transition-colors duration-(--duration-fast) hover:bg-surface-2"
              >
                <span className="min-w-0 flex-1 truncate text-fg-2">{chat.title}</span>
                {chat.starred && <Star {...ICON_SM} className="shrink-0 text-faint" />}
                <span className="shrink-0 text-faint text-xs tabular-nums">{formatDate(chat.updatedAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {list?.cursor && (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => void loadMoreProjectChats(project.id)}>
          {list.loadingMore ? 'Loading…' : 'Show more'}
        </Button>
      )}
    </section>
  );
}
