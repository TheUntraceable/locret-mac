import { describe, expect, it } from 'vitest';
import { refusesArguments } from './launch';

describe('the arguments a packaged app starts with', () => {
  it.each([
    [[]],
    [['/Users/someone/notes.txt']],
    [['-psn_0_12345']],
    [['-AppleLanguages', '(en)', '-AppleLocale', 'en_GB']],
    [['-NSDocumentRevisionsDebugMode', 'YES']],
    [['-ApplePersistenceIgnoreState', 'YES', '-NSQuitAlwaysKeepsWindows', 'NO']],
  ])('are fine as macOS gives them: %j', (args) => {
    expect(refusesArguments(args)).toBe(false);
  });

  it.each([
    '--remote-debugging-port=9222',
    '--remote-debugging-pipe',
    '--browser-subprocess-path=/tmp/evil',
    '--gpu-launcher=/tmp/evil',
    '--renderer-cmd-prefix=/tmp/evil',
    '--no-sandbox',
    '--host-resolver-rules=',
    '--js-flags=--expose-gc',
    // One dash, or a space in front, is a switch to Chromium all the same.
    '-gpu-launcher=/tmp/evil',
    ' --gpu-launcher=/tmp/evil',
    '\t-gpu-launcher=/tmp/evil',
    '-psn_0_1 --gpu-launcher=/tmp/evil',
    '-NSFoo=--gpu-launcher',
    '--NSDocumentRevisionsDebugMode',
    '--',
    '-',
  ])('may not hold %j', (arg) => {
    expect(refusesArguments([arg])).toBe(true);
    expect(refusesArguments(['-AppleLanguages', '(en)', arg])).toBe(true);
  });
});
