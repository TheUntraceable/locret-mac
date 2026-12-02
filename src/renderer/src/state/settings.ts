import type { Settings } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { createStore } from '../lib/store';
import type { Loadable } from './models';

export const settings = createStore<Loadable<Settings>>({ status: 'loading' });

export async function loadSettings() {
  try {
    settings.set({ status: 'ready', value: await call('settings:get') });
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
