import { PanelLeft, SquarePen } from 'lucide-react';
import type { ReactNode } from 'react';
import { IconButton } from '../components/ui/button';
import { ICON } from '../components/ui/icon';
import { useStore } from '../lib/store';
import { toggleSidebar, ui } from '../state/ui';
import { newChat } from './commands';

/**
 * The top strip of the main area. It is the window's drag region; with the sidebar hidden it also
 * clears the traffic lights and carries the two controls the sidebar would have offered.
 */
export function HeaderBar({ children }: { children?: ReactNode }) {
  const collapsed = useStore(ui, (state) => state.sidebarCollapsed);
  return (
    <header className={`drag-region flex h-13 shrink-0 items-center gap-1 pr-3 ${collapsed ? 'pl-21' : 'pl-4'}`}>
      {collapsed && (
        <>
          <IconButton label="Show sidebar" shortcut="⌘B" onClick={toggleSidebar}>
            <PanelLeft {...ICON} />
          </IconButton>
          <IconButton label="New chat" shortcut="⌘N" onClick={newChat} className="mr-1">
            <SquarePen {...ICON} />
          </IconButton>
        </>
      )}
      {children}
    </header>
  );
}
