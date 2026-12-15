import type { Id } from '../../../shared/types';
import { call } from '../ipc';
import { createStore } from '../lib/store';
import { holdNavigation } from './incognito';
import { leaveSealed } from './sealed';

export type SettingsSection =
  | 'general'
  | 'instructions'
  | 'memory'
  | 'voice'
  | 'search'
  | 'vault'
  | 'security'
  | 'about';

export type Route =
  /** `projectId` puts a new chat (chatId null) in that project. */
  | { name: 'chat'; chatId: Id | null; projectId?: Id }
  | { name: 'project'; projectId: Id }
  | { name: 'models' }
  | { name: 'settings'; section: SettingsSection };

export type VaultDialog = 'export' | 'import' | null;

interface UiState {
  route: Route;
  /** Where Esc returns to from Models or Settings. */
  lastChat: Id | null;
  sidebarCollapsed: boolean;
  /** The sidebar lists archived chats instead of starred and recent ones. */
  showingArchived: boolean;
  /** Projects open in the sidebar, showing their chats. */
  expandedProjects: Id[];
  /** The sidebar shows the field that names a new project. */
  creatingProject: boolean;
  paletteOpen: boolean;
  vaultDialog: VaultDialog;
}

export const ui = createStore<UiState>({
  route: { name: 'chat', chatId: null },
  lastChat: null,
  sidebarCollapsed: false,
  showingArchived: false,
  expandedProjects: [],
  creatingProject: false,
  paletteOpen: false,
  vaultDialog: null,
});

export function navigate(route: Route) {
  if (holdNavigation(route)) return;
  leaveSealed(route);
  ui.set((state) => ({
    ...state,
    route,
    lastChat: state.route.name === 'chat' ? state.route.chatId : state.lastChat,
    paletteOpen: false,
  }));
}

export const leaveScreen = () => openChat(ui.get().lastChat);

export const openChat = (chatId: Id | null) => navigate({ name: 'chat', chatId });

export const restoreSidebar = (sidebarCollapsed: boolean) => ui.set((state) => ({ ...state, sidebarCollapsed }));

/**
 * Kept in main's settings, since a lock discards this page and all its storage. A main that does not
 * know the setting yet refuses it; the sidebar then keeps its state until the next lock, quietly.
 */
export function toggleSidebar() {
  const sidebarCollapsed = !ui.get().sidebarCollapsed;
  restoreSidebar(sidebarCollapsed);
  call('settings:update', { sidebarCollapsed }).catch(() => {});
}

export const restoreExpandedProjects = (expandedProjects: Id[]) => ui.set((state) => ({ ...state, expandedProjects }));

/** Kept in main's settings like the sidebar's own state, and as quietly. */
export function expandProject(projectId: Id, expanded: boolean) {
  const current = ui.get().expandedProjects;
  if (current.includes(projectId) === expanded) return;
  const expandedProjects = expanded ? [...current, projectId] : current.filter((id) => id !== projectId);
  restoreExpandedProjects(expandedProjects);
  call('settings:update', { expandedProjects }).catch(() => {});
}

/** Shows the sidebar's new-project field, bringing the sidebar back first if it was hidden. */
export function startNewProject() {
  if (ui.get().sidebarCollapsed) toggleSidebar();
  ui.set((state) => ({ ...state, showingArchived: false, creatingProject: true, paletteOpen: false }));
}

export const stopNewProject = () => ui.set((state) => ({ ...state, creatingProject: false }));

export const setPaletteOpen = (paletteOpen: boolean) => ui.set((state) => ({ ...state, paletteOpen }));
export const setShowingArchived = (showingArchived: boolean) => ui.set((state) => ({ ...state, showingArchived }));
export const setVaultDialog = (vaultDialog: VaultDialog) =>
  ui.set((state) => ({ ...state, vaultDialog, paletteOpen: false }));
