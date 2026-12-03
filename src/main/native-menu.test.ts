import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { NATIVE_MENU_LIMITS, type NativeMenuEntry } from '../shared/types';
import { menuTemplate, NativeMenus, parseMenuRequest, type ShowMenu } from './native-menu';

const ROW_MENU: NativeMenuEntry[] = [
  { type: 'item', id: '0', label: 'Rename' },
  {
    type: 'submenu',
    label: 'Move to project',
    items: [
      { type: 'item', id: '1.0', label: 'R&D', checked: true },
      { type: 'item', id: '1.1', label: 'Garden', checked: false },
      { type: 'separator' },
      { type: 'item', id: '1.3', label: 'No project', checked: false },
    ],
  },
  { type: 'item', id: '2', label: 'Archive', enabled: false },
  { type: 'separator' },
  { type: 'item', id: '3', label: 'Delete…' },
];

/** Stands in for Electron: records what would be shown and lets the test pick or dismiss. */
function fakeMenus() {
  const shown: {
    template: MenuItemConstructorOptions[];
    at: { x: number; y: number } | null;
    closed: () => void;
    close: ReturnType<typeof vi.fn>;
  }[] = [];
  const show: ShowMenu = (template, at, closed) => {
    const close = vi.fn();
    shown.push({ template, at, closed, close });
    return close;
  };
  const menus = new NativeMenus(show);
  const click = (index: number, path: number[]) => {
    let items = shown[index]?.template ?? [];
    let item: MenuItemConstructorOptions | undefined;
    for (const step of path) {
      item = items[step];
      items = (item?.submenu as MenuItemConstructorOptions[] | undefined) ?? [];
    }
    (item?.click as (() => void) | undefined)?.();
  };
  return { menus, shown, click };
}

describe('native menus', () => {
  it('build the same items, order, states and submenu as the request', () => {
    const template = menuTemplate(parseMenuRequest({ items: ROW_MENU }).items, () => {});
    expect(template.map((item) => item.type ?? item.label)).toEqual([
      'Rename',
      'Move to project',
      'Archive',
      'separator',
      'Delete…',
    ]);
    expect(template[2]).toMatchObject({ label: 'Archive', enabled: false });
    expect(template[0]).toMatchObject({ enabled: true });
    expect(template[0]?.type).toBeUndefined();
    const submenu = template[1]?.submenu as MenuItemConstructorOptions[];
    expect(submenu.map((item) => [item.type, item.label, item.checked])).toEqual([
      // A single & would vanish from a macOS menu item.
      ['checkbox', 'R&&D', true],
      ['checkbox', 'Garden', false],
      ['separator', undefined, undefined],
      ['checkbox', 'No project', false],
    ]);
  });

  it('report the chosen item, then nothing more when the menu closes after it', async () => {
    const { menus, shown, click } = fakeMenus();
    const chosen = menus.popup({ items: ROW_MENU, at: { x: 10.4, y: 30.6 } });
    expect(shown[0]?.at).toEqual({ x: 10, y: 31 });
    click(0, [1, 1]);
    shown[0]?.closed();
    expect(await chosen).toBe('1.1');
  });

  it('report null when the menu closes with nothing chosen, at the pointer when no position is given', async () => {
    const { menus, shown } = fakeMenus();
    const chosen = menus.popup({ items: ROW_MENU });
    expect(shown[0]?.at).toBeNull();
    shown[0]?.closed();
    expect(await chosen).toBeNull();
  });

  it('close the open menu when another is asked for, or when the vault locks', async () => {
    const { menus, shown, click } = fakeMenus();
    const first = menus.popup({ items: ROW_MENU });
    const second = menus.popup({ items: ROW_MENU });
    expect(await first).toBeNull();
    expect(shown[0]?.close).toHaveBeenCalledOnce();

    menus.onLock();
    expect(await second).toBeNull();
    expect(shown[1]?.close).toHaveBeenCalledOnce();
    // Whatever the menu does on its way out is not taken.
    click(1, [0]);
    shown[1]?.closed();
    expect(await second).toBeNull();

    menus.onLock();
    expect(shown[1]?.close).toHaveBeenCalledOnce();
  });

  it('report null at once when there is no window to show it on', async () => {
    const menus = new NativeMenus(() => null);
    expect(await menus.popup({ items: ROW_MENU })).toBeNull();
  });

  const item = (id: string, label = 'Item'): NativeMenuEntry => ({ type: 'item', id, label });
  const many = (n: number) => Array.from({ length: n }, (_, i) => item(String(i)));

  it.each([
    ['not an object', null],
    ['a list', [item('a')]],
    ['no items', { items: [] }],
    ['an unknown field', { items: [item('a')], role: 'quit' }],
    ['an unknown item type', { items: [{ type: 'role', id: 'a', label: 'Quit' }] }],
    ['an item field Electron would act on', { items: [{ ...item('a'), accelerator: 'Cmd+Q' }] }],
    ['too many items', { items: many(NATIVE_MENU_LIMITS.items + 1) }],
    [
      'too many items counted across submenus',
      {
        items: [{ type: 'submenu', label: 'More', items: many(NATIVE_MENU_LIMITS.items) }, { type: 'separator' }],
      },
    ],
    ['an empty label', { items: [item('a', '')] }],
    ['a label too long', { items: [item('a', 'x'.repeat(NATIVE_MENU_LIMITS.labelChars + 1))] }],
    ['a label over two lines', { items: [item('a', 'Garden\nRebuild')] }],
    ['a label that is not a string', { items: [{ type: 'item', id: 'a', label: 7 }] }],
    ['a repeated id', { items: [item('a'), item('a')] }],
    ['an id too long', { items: [item('x'.repeat(NATIVE_MENU_LIMITS.idChars + 1))] }],
    ['enabled that is not a boolean', { items: [{ ...item('a'), enabled: 'yes' }] }],
    [
      'menus nested too deep',
      { items: [{ type: 'submenu', label: 'A', items: [{ type: 'submenu', label: 'B', items: [item('a')] }] }] },
    ],
    ['an empty submenu', { items: [{ type: 'submenu', label: 'A', items: [] }] }],
    ['a position off any screen', { items: [item('a')], at: { x: 10, y: 1e9 } }],
    ['a negative position', { items: [item('a')], at: { x: -1, y: 0 } }],
    ['a position that is not a number', { items: [item('a')], at: { x: '10', y: 0 } }],
  ])('refuse a request with %s before showing anything', async (_case, request) => {
    const show = vi.fn<ShowMenu>(() => () => {});
    await expect(new NativeMenus(show).popup(request)).rejects.toMatchObject({ code: 'invalid-request' });
    expect(show).not.toHaveBeenCalled();
  });

  it('accept a menu at its limits', () => {
    const label = 'x'.repeat(NATIVE_MENU_LIMITS.labelChars);
    const items: NativeMenuEntry[] = [
      { type: 'submenu', label, items: many(NATIVE_MENU_LIMITS.items - 2) },
      item('last', label),
    ];
    expect(parseMenuRequest({ items, at: { x: 0, y: 100_000 } }).items).toHaveLength(2);
  });
});
