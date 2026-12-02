import type { AppCommand, Id } from '../../../shared/types';
import { call } from '../ipc';
import type { Action } from '../lib/actions';
import { createStore } from '../lib/store';
import {
  expandProject,
  navigate,
  openChat,
  setPaletteOpen,
  setShowingArchived,
  setVaultDialog,
  startNewProject,
  toggleSidebar,
  ui,
} from '../state/ui';

/** Bumped to ask the composer on screen to take focus. */
export const composerFocus = createStore(0);
export const focusComposer = () => composerFocus.set((n) => n + 1);

export function newChat() {
  openChat(null);
  focusComposer();
}

/** The project opens in the sidebar, so the chat is seen arriving in it. */
export function newChatIn(projectId: Id) {
  expandProject(projectId, true);
  navigate({ name: 'chat', chatId: null, projectId });
  focusComposer();
}

export const lock = () => void call('vault:lock');

/** The one list of commands: the keyboard shortcuts and the ⌘K palette both read it. */
export const ACTIONS: readonly Action[] = [
  { id: 'new-chat', title: 'New chat', keywords: ['start'], shortcut: { key: 'n' }, run: newChat },
  {
    id: 'search',
    title: 'Search',
    shortcut: { key: 'k' },
    inPalette: false,
    run: () => setPaletteOpen(!ui.get().paletteOpen),
  },
  {
    id: 'models',
    title: 'Open models',
    keywords: ['download', 'install', 'hugging', 'face'],
    run: () => navigate({ name: 'models' }),
  },
  {
    id: 'settings',
    title: 'Open settings',
    keywords: ['preferences'],
    shortcut: { key: ',' },
    run: () => navigate({ name: 'settings', section: 'general' }),
  },
  {
    id: 'memory',
    title: 'Open memory',
    keywords: ['remember', 'settings'],
    run: () => navigate({ name: 'settings', section: 'memory' }),
  },
  { id: 'sidebar', title: 'Toggle sidebar', keywords: ['hide', 'show'], shortcut: { key: 'b' }, run: toggleSidebar },
  {
    id: 'archived',
    title: 'Show archived chats',
    keywords: ['archive'],
    run: () => {
      if (ui.get().sidebarCollapsed) toggleSidebar();
      setShowingArchived(true);
      setPaletteOpen(false);
    },
  },
  { id: 'new-project', title: 'New project', keywords: ['folder', 'create'], run: startNewProject },
  { id: 'export', title: 'Export vault…', keywords: ['backup', 'save'], run: () => setVaultDialog('export') },
  { id: 'import', title: 'Import vault…', keywords: ['restore'], run: () => setVaultDialog('import') },
  { id: 'lock', title: 'Lock', keywords: ['touch', 'id'], shortcut: { key: 'l' }, run: lock },
];

const runById = (id: string) => ACTIONS.find((action) => action.id === id)?.run();

/** What the native menu's commands map to; the renderer owns their behaviour. */
export const APP_COMMANDS: Record<AppCommand, () => void> = {
  'new-chat': () => runById('new-chat'),
  'open-search': () => setPaletteOpen(true),
  'open-settings': () => runById('settings'),
  'export-vault': () => runById('export'),
  'import-vault': () => runById('import'),
};
