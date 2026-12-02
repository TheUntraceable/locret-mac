import { ContextMenu } from '@base-ui/react/context-menu';
import { Menu } from '@base-ui/react/menu';
import { ChevronRight } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';

export const POPUP_CLASS = 'pop rounded-card border border-border-2 bg-surface p-1 text-base text-fg outline-none';

const ITEM_CLASS =
  'flex h-8 w-full items-center gap-2.5 rounded-[7px] px-2 text-fg outline-none select-none data-disabled:text-faint data-highlighted:bg-surface-3 [&_svg]:shrink-0 [&_svg]:text-muted';

export const MenuRoot = Menu.Root;
export const MenuTrigger = Menu.Trigger;

type FinalFocus = ComponentProps<typeof Menu.Popup>['finalFocus'];

export function MenuContent({
  children,
  side = 'bottom',
  align = 'start',
  className = '',
  finalFocus,
}: {
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  className?: string;
  /** Where focus goes on close; false when the chosen item moves it somewhere itself. */
  finalFocus?: FinalFocus;
}) {
  return (
    <Menu.Portal>
      <Menu.Positioner side={side} align={align} sideOffset={6} collisionPadding={12} className="z-40 outline-none">
        <Menu.Popup finalFocus={finalFocus} className={`${POPUP_CLASS} min-w-48 ${className}`}>
          {children}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  );
}

type ItemProps = ComponentProps<typeof Menu.Item> & { tone?: 'default' | 'danger'; hint?: ReactNode };

export function MenuItem({ tone = 'default', hint, className = '', children, ...props }: ItemProps) {
  return (
    <Menu.Item
      className={`${ITEM_CLASS} ${tone === 'danger' ? 'text-danger-fg [&_svg]:text-danger-fg' : ''} ${className}`}
      {...props}
    >
      {children}
      {hint && <span className="ml-auto pl-4 text-faint text-xs">{hint}</span>}
    </Menu.Item>
  );
}

/** An item that opens a menu of its own beside it; works inside context menus too. */
export function MenuSubmenu({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <Menu.SubmenuRoot>
      <Menu.SubmenuTrigger className={`${ITEM_CLASS} data-popup-open:bg-surface-3`}>
        {label}
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="ml-auto" />
      </Menu.SubmenuTrigger>
      <Menu.Portal>
        <Menu.Positioner
          side="right"
          align="start"
          sideOffset={2}
          alignOffset={-4}
          collisionPadding={12}
          className="z-40 outline-none"
        >
          <Menu.Popup
            className={`${POPUP_CLASS} max-h-[min(360px,var(--available-height))] min-w-44 max-w-64 overflow-y-auto`}
          >
            {children}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
  );
}

export function MenuSeparator() {
  return <Menu.Separator className="mx-2 my-1 h-px bg-border-2" />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pt-1.5 pb-1 font-medium text-faint text-xs">{children}</div>;
}

export function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Menu.Group>
      <Menu.GroupLabel className="px-2 pt-1.5 pb-1 font-medium text-faint text-xs">{label}</Menu.GroupLabel>
      {children}
    </Menu.Group>
  );
}

export const ContextMenuRoot = ContextMenu.Root;
export const ContextMenuTrigger = ContextMenu.Trigger;

export function ContextMenuContent({ children, finalFocus }: { children: ReactNode; finalFocus?: FinalFocus }) {
  return (
    <ContextMenu.Portal>
      <ContextMenu.Positioner className="z-40 outline-none" collisionPadding={12}>
        <ContextMenu.Popup finalFocus={finalFocus} className={`${POPUP_CLASS} min-w-48`}>
          {children}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  );
}
