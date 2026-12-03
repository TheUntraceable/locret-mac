import { Check, type LucideIcon } from 'lucide-react';
import { type ComponentProps, type ReactNode, useState } from 'react';
import type { NativeMenuEntry } from '../../../../shared/types';
import { call, errorMessage } from '../../ipc';
import { useAppearance } from '../../state/settings';
import { IconButton } from './button';
import { ICON } from './icon';
import {
  ContextMenuContent,
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuContent,
  MenuItem,
  MenuRoot,
  MenuSeparator,
  MenuSubmenu,
  MenuTrigger,
} from './menu';
import { toast } from './toast';

/**
 * A menu as data, so the same items can be drawn in the page or, in the macOS appearance, shown by
 * the system. An item with `checked` shows a tick in place of its icon.
 */
export type MenuEntry =
  | { label: string; icon?: LucideIcon; checked?: boolean; tone?: 'danger'; onSelect: () => void }
  | { label: string; icon: LucideIcon; submenu: MenuEntry[] }
  | 'separator';

type FinalFocus = ComponentProps<typeof MenuContent>['finalFocus'];

function PageEntries({ entries }: { entries: MenuEntry[] }) {
  return entries.map((entry, index) => {
    // A menu's entries never move about while it is open.
    const key = index;
    if (entry === 'separator') return <MenuSeparator key={key} />;
    if ('submenu' in entry) {
      return (
        <MenuSubmenu
          key={key}
          label={
            <>
              <entry.icon {...ICON} />
              {entry.label}
            </>
          }
        >
          <PageEntries entries={entry.submenu} />
        </MenuSubmenu>
      );
    }
    const Icon = entry.checked === undefined ? entry.icon : Check;
    return (
      <MenuItem key={key} tone={entry.tone} onClick={entry.onSelect}>
        {Icon && <Icon {...ICON} className={entry.checked === false ? 'invisible' : ''} />}
        {entry.checked === undefined ? entry.label : <span className="truncate">{entry.label}</span>}
      </MenuItem>
    );
  });
}

/** Shows the entries as a system menu (at the pointer without `at`) and runs the one chosen. */
async function popupNative(entries: MenuEntry[], at?: { x: number; y: number }): Promise<void> {
  const actions = new Map<string, () => void>();
  const describe = (list: MenuEntry[], prefix: string): NativeMenuEntry[] =>
    list.map((entry, index) => {
      if (entry === 'separator') return { type: 'separator' };
      const id = `${prefix}${index}`;
      if ('submenu' in entry) return { type: 'submenu', label: entry.label, items: describe(entry.submenu, `${id}.`) };
      actions.set(id, entry.onSelect);
      return {
        type: 'item',
        id,
        label: entry.label,
        ...(entry.checked === undefined ? {} : { checked: entry.checked }),
      };
    });
  const items = describe(entries, '');
  try {
    const chosen = await call('menu:popup', at ? { items, at } : { items });
    if (chosen !== null) actions.get(chosen)?.();
  } catch (error) {
    toast('Couldn’t open the menu.', { description: errorMessage(error), tone: 'danger' });
  }
}

/** Right-clicking anywhere in it opens the menu; `className` styles the area, open or not (data-popup-open). */
export function ContextMenuArea({
  entries,
  finalFocus,
  className,
  children,
}: {
  entries: MenuEntry[];
  finalFocus?: FinalFocus;
  className: string;
  children: ReactNode;
}) {
  const native = useAppearance() === 'macos';
  const [open, setOpen] = useState(false);
  if (!native) {
    return (
      <ContextMenuRoot>
        <ContextMenuTrigger className={className}>{children}</ContextMenuTrigger>
        <ContextMenuContent finalFocus={finalFocus}>
          <PageEntries entries={entries} />
        </ContextMenuContent>
      </ContextMenuRoot>
    );
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: as in the page's own context menu, the row's "…" button is the way in without a pointer
    <div
      className={className}
      data-popup-open={open ? '' : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        setOpen(true);
        void popupNative(entries).finally(() => setOpen(false));
      }}
    >
      {children}
    </div>
  );
}

/** An icon button that opens the menu below itself. */
export function MenuButton({
  entries,
  align,
  finalFocus,
  ...button
}: {
  entries: MenuEntry[];
  align?: 'start' | 'end';
  finalFocus?: FinalFocus;
} & ComponentProps<typeof IconButton>) {
  const native = useAppearance() === 'macos';
  const [open, setOpen] = useState(false);
  if (!native) {
    return (
      <MenuRoot>
        <MenuTrigger render={<IconButton {...button} />} />
        <MenuContent align={align} finalFocus={finalFocus}>
          <PageEntries entries={entries} />
        </MenuContent>
      </MenuRoot>
    );
  }
  return (
    <IconButton
      {...button}
      data-popup-open={open ? '' : undefined}
      onClick={(event) => {
        // Where the page's menu would start: under the button, its left edges aligned. A system menu
        // cannot be measured before it opens, so it is never aligned to the right.
        const rect = event.currentTarget.getBoundingClientRect();
        setOpen(true);
        void popupNative(entries, { x: rect.left, y: rect.bottom + 6 }).finally(() => setOpen(false));
      }}
    />
  );
}
