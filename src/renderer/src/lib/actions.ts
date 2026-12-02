export interface Shortcut {
  /** `KeyboardEvent.key`, compared case-insensitively. */
  key: string;
  shift?: boolean;
}

export interface Action {
  id: string;
  title: string;
  /** Other words the palette should find it by. */
  keywords?: string[];
  /** Always with ⌘: a bare key would fire while typing in the composer. */
  shortcut?: Shortcut;
  /** Shown in the palette; actions only reachable by a key (stop) are left out. */
  inPalette?: boolean;
  run(): void;
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing'>;

export function matchesShortcut(event: KeyLike, shortcut: Shortcut): boolean {
  if (event.isComposing || !event.metaKey || event.ctrlKey || event.altKey) return false;
  if (Boolean(shortcut.shift) !== event.shiftKey) return false;
  return event.key.toLowerCase() === shortcut.key.toLowerCase();
}

export function actionForKey(actions: readonly Action[], event: KeyLike): Action | undefined {
  return actions.find((action) => action.shortcut && matchesShortcut(event, action.shortcut));
}

const KEY_LABELS: Record<string, string> = { ',': ',', escape: 'Esc', enter: '↵' };

export function shortcutLabel(shortcut: Shortcut): string {
  const key = KEY_LABELS[shortcut.key.toLowerCase()] ?? shortcut.key.toUpperCase();
  return `${shortcut.shift ? '⇧' : ''}⌘${key}`;
}

/** Every word typed must start a word of the title or keywords, in any order. */
export function filterActions(actions: readonly Action[], query: string): Action[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const listed = actions.filter((action) => action.inPalette !== false);
  if (words.length === 0) return listed;
  return listed.filter((action) => {
    const haystack = [action.title, ...(action.keywords ?? [])]
      .join(' ')
      .toLowerCase()
      .split(/[\s,.…]+/);
    return words.every((word) => haystack.some((candidate) => candidate.startsWith(word)));
  });
}
