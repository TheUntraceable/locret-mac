import type { Settings } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore } from '../lib/store';
import type { Loadable } from './models';
import { restoreExpandedProjects, restoreSidebar } from './ui';

export const settings = createStore<Loadable<Settings>>({ status: 'loading' });

export async function loadSettings() {
  try {
    const value = await call('settings:get');
    restoreSidebar(value.sidebarCollapsed ?? false);
    restoreExpandedProjects(value.expandedProjects ?? []);
    settings.set({ status: 'ready', value });
  } catch (error) {
    settings.set({ status: 'error', error: errorMessage(error) });
  }
}

export const setSettings = (value: Settings) => settings.set({ status: 'ready', value });

export async function updateSettings(patch: Partial<Settings>) {
  const before = settings.get();
  if (before.status === 'ready') setSettings({ ...before.value, ...patch });
  try {
    setSettings(await call('settings:update', patch));
  } catch (error) {
    settings.set(before);
    toast('Couldn’t save the setting.', { description: errorMessage(error), tone: 'danger' });
  }
}
