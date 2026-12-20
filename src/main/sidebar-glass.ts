import type { BrowserWindow } from 'electron';
import { bundledBinary } from './paths';

interface GlassAddon {
  available(): boolean;
  show(handle: Buffer, x: number, y: number, width: number, radius: number): boolean;
  hide(handle: Buffer): boolean;
}

/**
 * Where the panel sits in the window. The page lays its sidebar out to match: 256 is `w-64` on the
 * sidebar in shell/Sidebar.tsx, and the inset and radius reach styles.css as the variables below.
 */
const PANEL = { sidebarWidth: 256, inset: 8, radius: 16 };

let addon: GlassAddon | null | undefined;

// Loaded on first use and only once: a Mac where it cannot load keeps the sidebar material instead.
function load(): GlassAddon | null {
  if (addon !== undefined) return addon;
  addon = null;
  if (process.platform !== 'darwin') return addon;
  try {
    const module = { exports: {} as GlassAddon };
    process.dlopen(module, bundledBinary('locret-glass', 'locret-glass.node'));
    if (module.exports.available()) addon = module.exports;
  } catch {
    // Left null.
  }
  return addon;
}

/** Whether this Mac draws sidebars as glass panels (macOS 26 and later). */
export function sidebarGlassAvailable(): boolean {
  return load() !== null;
}

/** What styles.css needs to lay the sidebar out over the panel; nothing where there is no glass. */
export function sidebarGlassCss(): string {
  if (!sidebarGlassAvailable()) return '';
  return `:root { --system-sidebar: glass; --system-sidebar-inset: ${PANEL.inset}px; --system-sidebar-radius: ${PANEL.radius}px; }`;
}

/** Puts the panel under the page, where the sidebar is. False if the system has none to give. */
export function showSidebarGlass(window: BrowserWindow): boolean {
  const glass = load();
  if (!glass) return false;
  return glass.show(
    window.getNativeWindowHandle(),
    PANEL.inset,
    PANEL.inset,
    PANEL.sidebarWidth - 2 * PANEL.inset,
    PANEL.radius,
  );
}

export function hideSidebarGlass(window: BrowserWindow): void {
  load()?.hide(window.getNativeWindowHandle());
}
