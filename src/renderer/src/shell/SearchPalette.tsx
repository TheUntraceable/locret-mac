import { Dialog } from '@base-ui/react/dialog';
import { ArrowRight, CornerDownLeft, Folder, MessageSquare, Search, SquareSlash } from 'lucide-react';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChatSummary, Id, MessageSearchHit, SearchMatch, SearchResults } from '../../../shared/types';
import { ICON, ICON_SM } from '../components/ui/icon';
import { Kbd } from '../components/ui/kbd';
import { call, errorMessage } from '../ipc';
import { filterActions, shortcutLabel } from '../lib/actions';
import { latestOnly } from '../lib/latest';
import { useStore } from '../lib/store';
import { chats } from '../state/chats';
import { focusMessage } from '../state/conversations';
import { loadSearchStatus, models } from '../state/models';
import { projects } from '../state/projects';
import { navigate, openChat, setPaletteOpen, ui } from '../state/ui';
import { ACTIONS } from './commands';
import { activeIndex, matchingChats, matchingProjects, namesAction, withoutTitleEchoes } from './palette';

interface Item {
  key: string;
  group: string;
  run: () => void;
  content: ReactNode;
}

const searchMessages = latestOnly((query: string) => call('search:query', { query, limit: 20 }));
const DEBOUNCE_MS = 120;

type SearchState =
  | { status: 'idle' }
  | { status: 'searching'; previous: SearchResults | null }
  | { status: 'done'; results: SearchResults }
  | { status: 'error'; error: string };

export function SearchPalette() {
  const open = useStore(ui, (state) => state.paletteOpen);
  return (
    <Dialog.Root open={open} onOpenChange={setPaletteOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-bg/60 transition-opacity duration-(--duration-fast) data-ending-style:opacity-0 data-starting-style:opacity-0" />
        {/* Not back to where focus was when New project has put it in the sidebar's name field. */}
        <Dialog.Popup
          finalFocus={() => !ui.get().creatingProject}
          className="pop fixed top-[12vh] left-1/2 z-50 flex max-h-[min(560px,76vh)] w-[min(640px,calc(100vw-32px))] -translate-x-1/2 flex-col overflow-hidden rounded-card border border-border-2 bg-surface text-fg outline-none [--transform-origin:top]"
        >
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          {open && <Palette />}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Palette() {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SearchState>({ status: 'idle' });
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const { byId, lists, projects: projectLists } = useStore(chats, (state) => state);
  const projectItems = useStore(projects, (state) => state.items);
  const index = useStore(models, (state) => state.search);
  const trimmed = query.trim();
  const meaning = index.status === 'ready' ? index.value.embeddingModel : null;
  const meaningReady = meaning === 'ready';

  // biome-ignore lint/correctness/useExhaustiveDependencies: asks again once the search model is ready, so matches by meaning join those by words
  useEffect(() => {
    if (!trimmed) {
      setSearch({ status: 'idle' });
      return;
    }
    setSearch((current) => ({
      status: 'searching',
      previous: current.status === 'done' ? current.results : current.status === 'searching' ? current.previous : null,
    }));
    const timer = setTimeout(() => {
      searchMessages(trimmed).then(
        (result) => {
          if (result.current) setSearch({ status: 'done', results: result.value });
        },
        (error) => setSearch({ status: 'error', error: errorMessage(error) }),
      );
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed, meaningReady]);

  const results = search.status === 'done' ? search.results : search.status === 'searching' ? search.previous : null;
  // Only a model that is not there needs the person to act; one starting or downloading will be ready on its own.
  const meaningMissing = meaning === 'missing';
  const meaningSoon = meaning === 'loading' || meaning === 'downloading';

  // The search model starts on first use, so its state may have moved on since the session loaded.
  useEffect(() => {
    void loadSearchStatus();
  }, []);

  const items = useMemo(() => {
    const out: Item[] = [];
    const close = () => setPaletteOpen(false);
    const matched = filterActions(ACTIONS, trimmed);
    const actionItems = matched.map(
      (action): Item => ({
        key: `action-${action.id}`,
        group: 'Actions',
        run: () => {
          close();
          action.run();
        },
        content: (
          <>
            <SquareSlash {...ICON} className="shrink-0 text-faint" />
            <span className="flex-1 truncate">{action.title}</span>
            {action.shortcut && <Kbd>{shortcutLabel(action.shortcut)}</Kbd>}
          </>
        ),
      }),
    );
    const commandFirst = namesAction(matched, trimmed);
    if (commandFirst) out.push(...actionItems);
    const projectName = (projectId: Id | null | undefined) =>
      projectId ? projectItems.find((project) => project.id === projectId)?.name : undefined;
    const chatItem = (chat: ChatSummary, group: string): Item => ({
      key: `chat-${chat.id}`,
      group,
      run: () => {
        close();
        openChat(chat.id);
      },
      content: (
        <>
          <MessageSquare {...ICON} className="shrink-0 text-faint" />
          <span className="flex-1 truncate">{chat.title}</span>
          <InProject name={projectName(chat.projectId)} />
        </>
      ),
    });

    if (!trimmed) {
      const recent = [
        ...new Set([
          ...lists.starred.ids,
          ...lists.recents.ids,
          ...Object.values(projectLists).flatMap((list) => list.ids),
        ]),
      ]
        .map((id) => byId[id])
        .filter((chat): chat is ChatSummary => chat !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 5);
      for (const chat of recent) out.push(chatItem(chat, 'Recent chats'));
    } else {
      for (const project of matchingProjects(projectItems, trimmed)) {
        out.push({
          key: `project-${project.id}`,
          group: 'Projects',
          run: () => {
            close();
            navigate({ name: 'project', projectId: project.id });
          },
          content: (
            <>
              <Folder {...ICON} className="shrink-0 text-faint" />
              <span className="flex-1 truncate">{project.name}</span>
            </>
          ),
        });
      }
      const found = results?.chats.map((hit) => hit.chat) ?? [];
      const listed = matchingChats(Object.values(byId), trimmed, found);
      for (const chat of listed) out.push(chatItem(chat, 'Chats'));
      for (const hit of withoutTitleEchoes(results?.messages ?? [], listed)) {
        out.push({
          key: `message-${hit.messageId}`,
          group: 'Messages',
          run: () => {
            close();
            openChat(hit.chatId);
            void focusMessage(hit.chatId, hit.messageId);
          },
          content: <MessageHit hit={hit} project={projectName(hit.projectId)} />,
        });
      }
    }
    if (!commandFirst) out.push(...actionItems);
    return out;
  }, [trimmed, byId, lists, projectLists, projectItems, results]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts again from the top
  useEffect(() => setActiveKey(null), [trimmed]);
  const current = activeIndex(
    items.map((item) => item.key),
    activeKey,
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: keeps the highlighted row in view as it moves
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const searching = search.status === 'searching';
  const nothing = trimmed && !searching && items.every((item) => item.group === 'Actions');

  return (
    <>
      <div className="flex h-13 shrink-0 items-center gap-3 border-border border-b px-4">
        <Search {...ICON} className="shrink-0 text-muted" />
        <input
          // biome-ignore lint/a11y/noAutofocus: the palette exists to be typed into
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search chats, projects and messages, or type a command"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={items[current] ? `${listId}-${current}` : undefined}
          aria-label="Search"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const step = event.key === 'ArrowDown' ? 1 : -1;
              const next = items[(current + step + items.length) % Math.max(items.length, 1)];
              if (next) setActiveKey(next.key);
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              items[current]?.run();
            }
          }}
          className="selectable h-full min-w-0 flex-1 bg-transparent text-[15px] text-fg outline-none placeholder:text-faint"
        />
        {searching && <span className="text-faint text-xs">Searching…</span>}
      </div>
      <div ref={list} id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {trimmed && meaningMissing && (
          <div className="mx-1 mt-1 mb-1.5 flex items-center gap-3 rounded-[7px] border border-border px-2.5 py-2 text-sm">
            <span className="flex-1 text-muted">
              Finding messages by meaning needs the search model. Exact words still match.
            </span>
            <button
              type="button"
              onClick={() => navigate({ name: 'models' })}
              className="flex shrink-0 items-center gap-1 rounded-[5px] font-medium text-fg-2 text-xs hover:text-fg"
            >
              Get it in Models <ArrowRight size={12} strokeWidth={1.75} aria-hidden />
            </button>
          </div>
        )}
        {trimmed && meaningSoon && (
          <p className="px-2.5 pt-1.5 pb-1 text-faint text-xs">
            {meaning === 'downloading'
              ? 'Matching exact words while the search model downloads.'
              : 'Matching exact words while the search model starts.'}
          </p>
        )}
        {search.status === 'error' && (
          <p className="px-2.5 py-2 text-danger-fg text-sm">Couldn’t search inside messages. {search.error}</p>
        )}
        {nothing && search.status !== 'error' && (
          <p className="px-2.5 pt-3 pb-2 text-muted text-sm">No chats, projects or messages match “{trimmed}”.</p>
        )}
        {items.map((item, i) => (
          <div key={item.key}>
            {item.group !== items[i - 1]?.group && (
              <div className="px-2.5 pt-2.5 pb-1 font-medium text-faint text-xs">{item.group}</div>
            )}
            <div
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              tabIndex={-1}
              onMouseMove={() => i !== current && setActiveKey(item.key)}
              onClick={item.run}
              onKeyDown={undefined}
              className={`flex min-h-9 items-center gap-3 rounded-[7px] px-2.5 py-1.5 text-sm ${i === current ? 'bg-surface-3 text-fg' : 'text-fg-2'}`}
            >
              {item.content}
            </div>
          </div>
        ))}
      </div>
      <div className="flex h-9 shrink-0 items-center gap-4 border-border border-t px-4 text-faint text-xs">
        <span className="flex items-center gap-1.5">
          <Kbd>↑↓</Kbd> Move
        </span>
        <span className="flex items-center gap-1.5">
          <CornerDownLeft {...ICON_SM} /> Open
        </span>
        <span className="flex items-center gap-1.5">
          <Kbd>Esc</Kbd> Close
        </span>
      </div>
    </>
  );
}

const MATCH_LABEL: Record<SearchMatch, string> = { keyword: 'Words', semantic: 'Meaning', both: 'Words and meaning' };

function InProject({ name }: { name: string | undefined }) {
  return name ? <span className="max-w-[40%] shrink-0 truncate text-faint text-xs">{name}</span> : null;
}

function MessageHit({ hit, project }: { hit: MessageSearchHit; project: string | undefined }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of hit.highlights) {
    if (start < at) continue;
    parts.push(hit.snippet.slice(at, start));
    parts.push(
      <mark key={start} className="rounded-[2px] bg-border-strong/55 text-fg">
        {hit.snippet.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  parts.push(hit.snippet.slice(at));
  return (
    <div className="min-w-0 flex-1 py-0.5">
      <div className="flex items-center gap-2">
        <span className="truncate text-fg-2 text-xs">
          {project && <span className="text-faint">{project} / </span>}
          {hit.chatTitle}
        </span>
        <span className="ml-auto shrink-0 text-2xs text-faint">{MATCH_LABEL[hit.match]}</span>
      </div>
      <div className="mt-0.5 line-clamp-2 text-muted">
        {hit.role === 'user' && <span className="text-faint">You: </span>}
        {parts}
      </div>
    </div>
  );
}
