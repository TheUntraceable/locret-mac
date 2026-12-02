import { describe, expect, test } from 'vitest';
import { type Action, actionForKey, filterActions, matchesShortcut, shortcutLabel } from './actions';

const key = (
  k: string,
  mods: Partial<Record<'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing', boolean>>,
) => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  isComposing: false,
  ...mods,
});

const ran: string[] = [];
const action = (id: string, title: string, shortcut?: Action['shortcut'], extra: Partial<Action> = {}): Action => ({
  id,
  title,
  shortcut,
  run: () => ran.push(id),
  ...extra,
});

const actions = [
  action('new-chat', 'New chat', { key: 'n' }),
  action('search', 'Search', { key: 'k' }),
  action('settings', 'Open settings', { key: ',' }),
  action('sidebar', 'Toggle sidebar', { key: 'b' }),
  action('export', 'Export vault…', undefined, { keywords: ['backup'] }),
  action('stop', 'Stop generating', undefined, { inPalette: false }),
];

describe('shortcuts', () => {
  test('⌘N runs new chat', () => {
    expect(actionForKey(actions, key('n', { metaKey: true }))?.id).toBe('new-chat');
  });

  test('a bare key never runs an action, so typing is safe', () => {
    expect(actionForKey(actions, key('n', {}))).toBeUndefined();
  });

  test('extra modifiers do not match', () => {
    expect(matchesShortcut(key('n', { metaKey: true, shiftKey: true }), { key: 'n' })).toBe(false);
    expect(matchesShortcut(key('n', { metaKey: true, altKey: true }), { key: 'n' })).toBe(false);
    expect(matchesShortcut(key('n', { metaKey: true, ctrlKey: true }), { key: 'n' })).toBe(false);
  });

  test('a shift shortcut needs shift', () => {
    expect(matchesShortcut(key('N', { metaKey: true, shiftKey: true }), { key: 'n', shift: true })).toBe(true);
    expect(matchesShortcut(key('n', { metaKey: true }), { key: 'n', shift: true })).toBe(false);
  });

  test('keys typed during IME composition are ignored', () => {
    expect(actionForKey(actions, key('k', { metaKey: true, isComposing: true }))).toBeUndefined();
  });

  test('⌘, opens settings', () => {
    expect(actionForKey(actions, key(',', { metaKey: true }))?.id).toBe('settings');
  });

  test('labels read like the menu bar', () => {
    expect(shortcutLabel({ key: 'n' })).toBe('⌘N');
    expect(shortcutLabel({ key: ',' })).toBe('⌘,');
    expect(shortcutLabel({ key: 'l', shift: true })).toBe('⇧⌘L');
  });
});

describe('filterActions', () => {
  test('an empty query lists every palette action and hides key-only ones', () => {
    expect(filterActions(actions, '').map((a) => a.id)).toEqual([
      'new-chat',
      'search',
      'settings',
      'sidebar',
      'export',
    ]);
  });

  test('matches word starts in any order, and keywords', () => {
    expect(filterActions(actions, 'set op').map((a) => a.id)).toEqual(['settings']);
    expect(filterActions(actions, 'back').map((a) => a.id)).toEqual(['export']);
    expect(filterActions(actions, 'ttings')).toEqual([]);
  });
});
