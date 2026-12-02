import type { Id } from '../../../shared/types';
import { createStore } from '../lib/store';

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

// Only this preference is kept between launches. It says nothing about the vault's contents, which
// must never reach browser storage.
const SIDEBAR_KEY = 'locret.sidebarCollapsed';

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

export const ui = createStore<UiState>({
  route: { name: 'chat', chatId: null },
  lastChat: null,
  sidebarCollapsed: readSidebarCollapsed(),
  showingArchived: false,
  paletteOpen: false,
  vaultDialog: null,
});

export function navigate(route: Route) {
  ui.set((state) => ({
    ...state,
    route,
    lastChat: state.route.name === 'chat' ? state.route.chatId : state.lastChat,
    paletteOpen: false,
  }));
}

export const leaveScreen = () => openChat(ui.get().lastChat);

export const openChat = (chatId: Id | null) => navigate({ name: 'chat', chatId });

export function toggleSidebar() {
  const collapsed = !ui.get().sidebarCollapsed;
  ui.set((state) => ({ ...state, sidebarCollapsed: collapsed }));
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0');
  } catch {
    // Storage can be unavailable; the sidebar then just forgets its state on the next launch.
  }
}

export const setPaletteOpen = (paletteOpen: boolean) => ui.set((state) => ({ ...state, paletteOpen }));
export const setShowingArchived = (showingArchived: boolean) => ui.set((state) => ({ ...state, showingArchived }));
export const setVaultDialog = (vaultDialog: VaultDialog) =>
  ui.set((state) => ({ ...state, vaultDialog, paletteOpen: false }));
