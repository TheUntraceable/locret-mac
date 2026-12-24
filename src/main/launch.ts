/**
 * What macOS itself may put on a command line: a process serial number from old launchers, and defaults for
 * Cocoa ("-AppleLanguages (en)", "-NSDocumentRevisionsDebugMode YES"). Chromium reads a single dash as a switch
 * too, but none of its switches is spelled like these.
 */
const FROM_MACOS = /^-(?:psn_\d+_\d+|(?:NS|Apple)[A-Z]\w*)$/;

/**
 * Whether a packaged app must not run with these arguments (the executable's path left out). Someone at the
 * keyboard could start the app with a switch that opens a debugging port, or runs a program of theirs in place of
 * Chromium's own (`--browser-subprocess-path`, `--gpu-launcher`), and read chats once the owner unlocks. There are
 * too many such switches to list, and Locret takes none.
 */
export function refusesArguments(args: readonly string[]): boolean {
  // Chromium trims an argument before it looks for the dash.
  return args.map((arg) => arg.trim()).some((arg) => arg.startsWith('-') && !FROM_MACOS.test(arg));
}
