import type { Id } from '../../../shared/types';
import { call } from '../ipc';
import { createStore } from '../lib/store';
import { holdNavigation } from './incognito';

export type SettingsSection = 'general' | 'instructions' | 'memory' | 'search' | 'vault' | 'about';

export type Route =
  | { name: 'chat'; chatId: Id | null }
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
  paletteOpen: boolean;
  vaultDialog: VaultDialog;
}

export const ui = createStore<UiState>({
  route: { name: 'chat', chatId: null },
  lastChat: null,
  sidebarCollapsed: false,
  showingArchived: false,
  paletteOpen: false,
  vaultDialog: null,
});

export function navigate(route: Route) {
  if (holdNavigation(route)) return;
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

export const setPaletteOpen = (paletteOpen: boolean) => ui.set((state) => ({ ...state, paletteOpen }));
export const setShowingArchived = (showingArchived: boolean) => ui.set((state) => ({ ...state, showingArchived }));
export const setVaultDialog = (vaultDialog: VaultDialog) =>
  ui.set((state) => ({ ...state, vaultDialog, paletteOpen: false }));
