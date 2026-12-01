import { join } from 'node:path';
import { app } from 'electron';

/**
 * Dev-only and opt-in. `import.meta.env.DEV` is replaced with `false` in production builds, so the
 * software key provider is removed from the packaged bundle rather than merely skipped.
 */
export const INSECURE_DEV_KEY = import.meta.env.DEV && process.env.LOCRET_DEV_SOFTWARE_KEY === '1';

// Anything not packaged gets its own directory, so development never opens the real vault, and a
// software-key vault can never be confused with a Secure Enclave one.
export function dataDirectory(): string {
  const name = app.isPackaged ? 'Locret' : INSECURE_DEV_KEY ? 'Locret-dev-insecure' : 'Locret-dev';
  return join(app.getPath('appData'), name);
}

/**
 * Executables shipped outside the asar: `resources/bin/<tool>/` in the repo, `Contents/Resources/bin/<tool>/`
 * in the app. One directory per tool keeps a binary and its dylibs side by side.
 */
export function bundledBinary(tool: string, executable: string): string {
  const root = app.isPackaged ? join(process.resourcesPath, 'bin') : join(app.getAppPath(), 'resources', 'bin');
  return join(root, tool, executable);
}
