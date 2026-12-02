import { join } from 'node:path';
import { type BrowserWindow, dialog, type OpenDialogOptions, type SaveDialogOptions } from 'electron';
import type { TransferDialogs } from '../core-handlers';
import { EXPORT_EXTENSION } from './transfer';

const FILTERS = [{ name: 'Locret vault export', extensions: [EXPORT_EXTENSION] }];

export function transferDialogs(window: () => BrowserWindow | null): TransferDialogs {
  // Lets dev runs drive export, import and saving shares with the Mac locked, where a native dialog
  // cannot be answered.
  // Spelled out as import.meta.env.DEV so production builds drop it (scripts/verify-main-bundle.mjs).
  const devPath = import.meta.env.DEV ? process.env.LOCRET_DEV_VAULT_FILE : undefined;
  const devShares = import.meta.env.DEV ? process.env.LOCRET_DEV_SHARE_DIR : undefined;
  return {
    async exportPath(defaultName) {
      if (devPath) return devPath;
      const options: SaveDialogOptions = { defaultPath: defaultName, filters: FILTERS };
      const parent = window();
      const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    async importPath() {
      if (devPath) return devPath;
      const options: OpenDialogOptions = { properties: ['openFile'], filters: FILTERS };
      const parent = window();
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async sharePath(defaultName) {
      if (devShares) return join(devShares, defaultName);
      const options: SaveDialogOptions = { defaultPath: defaultName, filters: [{ name: 'Text', extensions: ['txt'] }] };
      const parent = window();
      const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
      return result.canceled || !result.filePath ? null : result.filePath;
    },
  };
}
