import { useEffect, useLayoutEffect } from 'react';
import { ChatView } from '../chat/ChatView';
import { ConfirmDialog } from '../components/ui/dialog';
import { on } from '../ipc';
import { actionForKey } from '../lib/actions';
import { useStore } from '../lib/store';
import { ModelsScreen } from '../models/ModelsScreen';
import { ProjectView } from '../projects/ProjectView';
import { SettingsScreen } from '../settings/SettingsScreen';
import { discardIncognito, incognito, stayIncognito } from '../state/incognito';
import { generationFor } from '../state/live';
import { replyQueue } from '../state/queue';
import { loadSession, subscribeToMain } from '../state/session';
import { settings, useAppearance } from '../state/settings';
import { leaveScreen, navigate, ui } from '../state/ui';
import { ACTIONS, APP_COMMANDS } from './commands';
import { SearchPalette } from './SearchPalette';
import { Sidebar } from './Sidebar';
import { VaultDialogs } from './VaultDialogs';

// Strict mode mounts twice in development; the session must load once.
let started = false;

function onKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  const action = actionForKey(ACTIONS, event);
  if (action) {
    event.preventDefault();
    action.run();
    return;
  }
  // Popups and fields handle their own Escape; this one is for when nothing in particular has focus.
  const idle = document.activeElement === document.body || document.activeElement === null;
  if (event.key !== 'Escape' || !idle) return;
  const { route } = ui.get();
  if (route.name === 'chat' && route.chatId && generationFor(route.chatId)) void replyQueue.stop(route.chatId);
  else if (route.name !== 'chat') leaveScreen();
}

export default function Shell() {
  const route = useStore(ui, (state) => state.route);
  const collapsed = useStore(ui, (state) => state.sidebarCollapsed);
  // The sidebar's state is a setting, so the layout waits for settings rather than jump once they come.
  const laidOut = useStore(settings, (state) => state.status !== 'loading');
  const appearance = useAppearance();

  // Before the shell's first paint, so it never shows in the wrong appearance. The page reloads on every
  // lock, which takes this off again.
  useLayoutEffect(() => {
    document.documentElement.dataset.appearance = appearance;
  }, [appearance]);

  useEffect(() => {
    const unsubscribe = subscribeToMain();
    const offCommand = on('app:command', (command) => APP_COMMANDS[command]());
    if (!started) {
      started = true;
      void loadSession();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubscribe();
      offCommand();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!laidOut) return null;
  return (
    <div data-shell className="flex h-full">
      {!collapsed && <Sidebar />}
      <main className="@container flex min-w-0 flex-1 flex-col">
        {route.name === 'chat' && <ChatView chatId={route.chatId} projectId={route.projectId ?? null} />}
        {route.name === 'project' && <ProjectView projectId={route.projectId} />}
        {route.name === 'models' && <ModelsScreen />}
        {route.name === 'settings' && <SettingsScreen section={route.section} />}
      </main>
      <SearchPalette />
      <VaultDialogs />
      <LeaveIncognitoDialog />
    </div>
  );
}

function LeaveIncognitoDialog() {
  const leaving = useStore(incognito, (state) => state.leaving);
  return (
    <ConfirmDialog
      open={leaving !== null}
      onOpenChange={(open) => {
        if (!open) stayIncognito();
      }}
      title="Leave this incognito chat?"
      description="It isn’t saved anywhere, so once you leave, it’s gone for good."
      confirmLabel="Leave and delete"
      onConfirm={() => {
        if (!leaving) return;
        discardIncognito();
        navigate(leaving);
      }}
    />
  );
}
