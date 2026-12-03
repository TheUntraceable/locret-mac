import type { MenuItemConstructorOptions } from 'electron';
import { NATIVE_MENU_LIMITS, type NativeMenuEntry } from '../shared/types';
import { AppError } from './errors';

type Point = { x: number; y: number };

/**
 * Shows a menu over the app's window and returns what closes it, or null when there is no window.
 * `closed` runs once the menu has gone, chosen from or not.
 */
export type ShowMenu = (
  template: MenuItemConstructorOptions[],
  at: Point | null,
  closed: () => void,
) => (() => void) | null;

interface OpenMenu {
  settle(id: string | null): void;
  close(): void;
}

/**
 * The sidebar's menus in the macOS appearance. Labels can name projects, so nothing of a menu is kept
 * once it has closed, and a lock closes the one that is open.
 */
export class NativeMenus {
  #open: OpenMenu | null = null;

  constructor(private readonly show: ShowMenu) {}

  async popup(request: unknown): Promise<string | null> {
    const { items, at } = parseMenuRequest(request);
    this.#dismiss();
    return new Promise((resolve) => {
      const open: OpenMenu = {
        settle: (id) => {
          if (this.#open !== open) return;
          this.#open = null;
          resolve(id);
        },
        close: () => {},
      };
      this.#open = open;
      // On macOS Electron reports the item before the close: AppKit sends the item's action after
      // -menuDidClose:, and Electron posts `closed` as a task from there so that the action runs first.
      const close = this.show(menuTemplate(items, open.settle), at, () => open.settle(null));
      if (close) open.close = close;
      else open.settle(null);
    });
  }

  onLock(): void {
    this.#dismiss();
  }

  #dismiss(): void {
    const open = this.#open;
    if (!open) return;
    open.settle(null);
    open.close();
  }
}

export function menuTemplate(entries: NativeMenuEntry[], choose: (id: string) => void): MenuItemConstructorOptions[] {
  return entries.map((entry): MenuItemConstructorOptions => {
    if (entry.type === 'separator') return { type: 'separator' };
    // Electron reads a single & as a Windows access key and drops it, even on macOS.
    const label = entry.label.replaceAll('&', '&&');
    const enabled = entry.enabled ?? true;
    if (entry.type === 'submenu') return { label, enabled, submenu: menuTemplate(entry.items, choose) };
    return {
      label,
      enabled,
      ...(entry.checked === undefined ? {} : { type: 'checkbox', checked: entry.checked }),
      click: () => choose(entry.id),
    };
  });
}

/** The renderer's menu, checked whole before anything is built from it. */
export function parseMenuRequest(request: unknown): { items: NativeMenuEntry[]; at: Point | null } {
  if (!isObject(request)) throw invalid('A menu request must be an object');
  only(request, ['items', 'at']);
  const ids = new Set<string>();
  let count = 0;

  const entries = (value: unknown, depth: number): NativeMenuEntry[] => {
    if (!Array.isArray(value) || value.length === 0) throw invalid('A menu needs at least one item');
    return value.map((entry): NativeMenuEntry => {
      if (++count > NATIVE_MENU_LIMITS.items)
        throw invalid(`A menu can have at most ${NATIVE_MENU_LIMITS.items} items`);
      if (!isObject(entry)) throw invalid('A menu item must be an object');
      switch (entry.type) {
        case 'separator':
          only(entry, ['type']);
          return { type: 'separator' };
        case 'item': {
          only(entry, ['type', 'id', 'label', 'enabled', 'checked']);
          const id = entry.id;
          if (typeof id !== 'string' || id.length === 0 || id.length > NATIVE_MENU_LIMITS.idChars || ids.has(id)) {
            throw invalid(`Menu item ids must be distinct strings of at most ${NATIVE_MENU_LIMITS.idChars} characters`);
          }
          ids.add(id);
          return {
            type: 'item',
            id,
            label: label(entry.label),
            enabled: flag(entry.enabled, true),
            ...(entry.checked === undefined ? {} : { checked: flag(entry.checked, false) }),
          };
        }
        case 'submenu':
          only(entry, ['type', 'label', 'enabled', 'items']);
          if (depth >= NATIVE_MENU_LIMITS.depth) {
            throw invalid(`Menus can be nested at most ${NATIVE_MENU_LIMITS.depth} deep`);
          }
          return {
            type: 'submenu',
            label: label(entry.label),
            enabled: flag(entry.enabled, true),
            items: entries(entry.items, depth + 1),
          };
        default:
          throw invalid('Unknown menu item type');
      }
    });
  };

  const items = entries(request.items, 1);
  return { items, at: request.at === undefined ? null : point(request.at) };
}

function label(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > NATIVE_MENU_LIMITS.labelChars ||
    /\p{Cc}/u.test(value)
  ) {
    throw invalid(`A menu label must be one line of at most ${NATIVE_MENU_LIMITS.labelChars} characters`);
  }
  return value;
}

function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw invalid('enabled and checked must be true or false');
  return value;
}

// Electron wants whole numbers; anything this far out is not on any screen.
const MAX_COORDINATE = 100_000;

function point(value: unknown): Point {
  if (!isObject(value)) throw invalid('at must be { x, y }');
  only(value, ['x', 'y']);
  const coordinate = (n: unknown) => {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > MAX_COORDINATE) {
      throw invalid(`at.x and at.y must be numbers from 0 to ${MAX_COORDINATE}`);
    }
    return Math.round(n);
  };
  return { x: coordinate(value.x), y: coordinate(value.y) };
}

function only(value: Record<string, unknown>, keys: string[]): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw invalid(`Unexpected ${key} in a menu request`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): AppError {
  return new AppError('invalid-request', message);
}
