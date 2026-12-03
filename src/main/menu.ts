import { app, type BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron';
import type { AppCommand } from '../shared/types';
import type { ShowMenu } from './native-menu';

export function popupOn(window: () => BrowserWindow | null): ShowMenu {
  return (template, at, closed) => {
    const target = window();
    if (!target || target.isDestroyed()) return null;
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: target, ...at, callback: closed });
    return () => {
      if (!target.isDestroyed()) menu.closePopup(target);
    };
  };
}

export function installMenu(lock: () => void, command: (command: AppCommand) => void): void {
  const view: MenuItemConstructorOptions[] = app.isPackaged
    ? [{ role: 'togglefullscreen' }]
    : [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }];

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => command('open-settings') },
          { type: 'separator' },
          { label: 'Lock', accelerator: 'CmdOrCtrl+L', click: lock },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'File',
        submenu: [
          { label: 'New Chat', accelerator: 'CmdOrCtrl+N', click: () => command('new-chat') },
          { label: 'Search', accelerator: 'CmdOrCtrl+K', click: () => command('open-search') },
          { type: 'separator' },
          { label: 'Export Vault…', click: () => command('export-vault') },
          { label: 'Import Vault…', click: () => command('import-vault') },
        ],
      },
      { role: 'editMenu' },
      { label: 'View', submenu: view },
      { role: 'windowMenu' },
    ]),
  );
}
