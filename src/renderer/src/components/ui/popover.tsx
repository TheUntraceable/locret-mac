import { Popover } from '@base-ui/react/popover';
import type { ReactNode } from 'react';
import { POPUP_CLASS } from './menu';

export const PopoverRoot = Popover.Root;
export const PopoverTrigger = Popover.Trigger;
export const PopoverTitle = Popover.Title;
export const PopoverClose = Popover.Close;

export function PopoverContent({
  children,
  side = 'bottom',
  align = 'start',
  className = '',
  label,
}: {
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  className?: string;
  /** For popovers without a visible title. */
  label?: string;
}) {
  return (
    <Popover.Portal>
      <Popover.Positioner side={side} align={align} sideOffset={8} collisionPadding={12} className="z-40">
        <Popover.Popup aria-label={label} className={`${POPUP_CLASS} p-0 ${className}`}>
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
}
