import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { RequestChannel } from '../../../shared/contract';
import type { Settings } from '../../../shared/types';
import { toast } from '../components/ui/toast';
import { loadSettings } from './settings';
import { expandProject, restoreExpandedProjects, restoreSidebar, toggleSidebar, ui } from './ui';

vi.mock('../components/ui/toast', () => ({ toast: vi.fn() }));

const stored: Settings = {
  autoLockMinutes: 5,
  defaultModelId: null,
  recallEnabled: true,
  sidebarCollapsed: true,
  expandedProjects: ['trip'],
};
const calls: { channel: RequestChannel; request: unknown }[] = [];

function stubMain(knowsSidebar: boolean) {
  vi.stubGlobal('window', {
    locret: {
      invoke: async (channel: RequestChannel, request: unknown) => {
        calls.push({ channel, request });
        if (channel === 'settings:get') return { ok: true, value: stored };
        if (!knowsSidebar)
          return { ok: false, error: { code: 'invalid-request', message: 'Unknown setting sidebarCollapsed' } };
        return { ok: true, value: { ...stored, ...(request as object) } };
      },
      on: () => () => {},
    },
  });
}

beforeEach(() => {
  calls.length = 0;
  restoreSidebar(false);
  restoreExpandedProjects([]);
});

afterEach(() => vi.unstubAllGlobals());

describe('the sidebar’s state', () => {
  test('comes back from main’s settings, which outlive a lock', async () => {
    stubMain(true);
    await loadSettings();
    expect(ui.get().sidebarCollapsed).toBe(true);
  });

  test('is saved to main’s settings when toggled', async () => {
    stubMain(true);
    toggleSidebar();
    expect(ui.get().sidebarCollapsed).toBe(true);
    await vi.waitFor(() =>
      expect(calls).toEqual([{ channel: 'settings:update', request: { sidebarCollapsed: true } }]),
    );
  });

  test('still toggles, quietly, when main does not know the setting', async () => {
    stubMain(false);
    toggleSidebar();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.get().sidebarCollapsed).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('which projects are open in the sidebar', () => {
  test('comes back from main’s settings, which outlive a lock', async () => {
    stubMain(true);
    await loadSettings();
    expect(ui.get().expandedProjects).toEqual(['trip']);
  });

  test('is saved to main’s settings as each project opens and closes', async () => {
    stubMain(true);
    expandProject('trip', true);
    expandProject('course', true);
    expandProject('trip', false);
    expect(ui.get().expandedProjects).toEqual(['course']);
    await vi.waitFor(() =>
      expect(calls).toEqual([
        { channel: 'settings:update', request: { expandedProjects: ['trip'] } },
        { channel: 'settings:update', request: { expandedProjects: ['trip', 'course'] } },
        { channel: 'settings:update', request: { expandedProjects: ['course'] } },
      ]),
    );
  });

  test('saves nothing when nothing changes', () => {
    stubMain(true);
    expandProject('trip', false);
    expect(calls).toEqual([]);
  });

  test('still opens, quietly, when main does not know the setting', async () => {
    stubMain(false);
    expandProject('trip', true);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.get().expandedProjects).toEqual(['trip']);
    expect(toast).not.toHaveBeenCalled();
  });
});
