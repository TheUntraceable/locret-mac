/**
 * The macOS appearance's serif, New York. Chromium will not hand a page the system's own fonts by name
 * (`ui-serif` and "New York" both fall back), so styles.css loads the files: main's app:// handler
 * serves them, and the dev server does in development.
 */
export const SYSTEM_FONTS: ReadonlyMap<string, string> = new Map([
  ['/system-fonts/NewYork.ttf', '/System/Library/Fonts/NewYork.ttf'],
  ['/system-fonts/NewYorkItalic.ttf', '/System/Library/Fonts/NewYorkItalic.ttf'],
]);
