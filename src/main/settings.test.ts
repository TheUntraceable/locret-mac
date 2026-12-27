import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsStore } from './settings';
import { tempDirs } from './test/helpers';

const tempDir = tempDirs();

describe('settings', () => {
  it('starts from defaults and persists valid updates owner-only', () => {
    const path = join(tempDir(), 'settings.json');
    const store = new SettingsStore(path);
    expect(store.get()).toEqual(DEFAULT_SETTINGS);
    expect(store.update({ autoLockMinutes: null })).toMatchObject({ autoLockMinutes: null });
    expect(new SettingsStore(path).get().autoLockMinutes).toBeNull();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it.each([[{ autoLockMinutes: 7 }], [{ recallEnabled: 'yes' }], [{ unknown: true }], [null], [['autoLockMinutes']]])(
    'rejects %j whole',
    (patch) => {
      const path = join(tempDir(), 'settings.json');
      const store = new SettingsStore(path);
      expect(() => store.update(patch)).toThrow();
      expect(store.get()).toEqual(DEFAULT_SETTINGS);
    },
  );

  it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'])(
    'does not know %s, which every object has, as a setting',
    (key) => {
      const path = join(tempDir(), 'settings.json');
      const store = new SettingsStore(path);
      expect(() => store.update(JSON.parse(`{"${key}":"text"}`))).toThrow(`Unknown setting ${key}`);
      expect(existsSync(path)).toBe(false);
    },
  );

  it('keeps the sidebar collapsed or open across launches, open by default', () => {
    const path = join(tempDir(), 'settings.json');
    expect(new SettingsStore(path).get().sidebarCollapsed).toBe(false);
    new SettingsStore(path).update({ sidebarCollapsed: true });
    expect(new SettingsStore(path).get().sidebarCollapsed).toBe(true);
    expect(() => new SettingsStore(path).update({ sidebarCollapsed: 'yes' })).toThrow();
  });

  it('keeps the appearance across launches, absent until one is chosen', () => {
    const path = join(tempDir(), 'settings.json');
    expect(new SettingsStore(path).get().appearance).toBeUndefined();
    new SettingsStore(path).update({ appearance: 'macos' });
    expect(new SettingsStore(path).get().appearance).toBe('macos');
    expect(() => new SettingsStore(path).update({ appearance: 'light' })).toThrow();
  });

  it('keeps talking over a reply on until it is turned off', () => {
    const path = join(tempDir(), 'settings.json');
    expect(new SettingsStore(path).get().voiceInterrupts).toBeUndefined();
    new SettingsStore(path).update({ voiceInterrupts: false });
    expect(new SettingsStore(path).get().voiceInterrupts).toBe(false);
    expect(() => new SettingsStore(path).update({ voiceInterrupts: 'no' })).toThrow();
  });

  it('keeps the Dynamic Island off until it is turned on', () => {
    const path = join(tempDir(), 'settings.json');
    expect(new SettingsStore(path).get().dynamicIsland).toBeUndefined();
    new SettingsStore(path).update({ dynamicIsland: true });
    expect(new SettingsStore(path).get().dynamicIsland).toBe(true);
    for (const value of ['yes', 1, null]) {
      expect(() => new SettingsStore(path).update({ dynamicIsland: value })).toThrow();
    }
    writeFileSync(path, JSON.stringify({ dynamicIsland: 'on' }));
    expect(new SettingsStore(path).get().dynamicIsland).toBeUndefined();
  });

  it('keeps valid fields from a damaged file', () => {
    const path = join(tempDir(), 'settings.json');
    writeFileSync(path, JSON.stringify({ autoLockMinutes: 15, recallEnabled: 'garbage' }));
    expect(new SettingsStore(path).get()).toEqual({ ...DEFAULT_SETTINGS, autoLockMinutes: 15 });
  });
});
