import { Menu, type MenuItemConstructorOptions } from 'electron';

export interface MenuHandlers {
  onNewWindow: () => void;
  onExport: () => void;
  onImport: () => void;
  onChooseBackup: () => void;
}

/** One string, because the Datei menu and the Dock menu offer the same action (WP-67). */
const NEW_WINDOW = 'Neues Fenster';

export function buildMenu(h: MenuHandlers): Menu {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? ([{ role: 'appMenu' }] as MenuItemConstructorOptions[]) : []),
    {
      label: 'Datei',
      submenu: [
        { label: NEW_WINDOW, accelerator: 'CmdOrCtrl+N', click: () => h.onNewWindow() },
        { type: 'separator' },
        { label: 'Datenbank exportieren…', click: () => h.onExport() },
        { label: 'Datenbank importieren…', click: () => h.onImport() },
        { type: 'separator' },
        { label: 'Backup-Ordner wählen…', click: () => h.onChooseBackup() },
        { type: 'separator' },
        // Electron's role labels are English on Windows, hence the explicit German.
        ...(isMac
          ? ([{ role: 'close' }] as MenuItemConstructorOptions[])
          : ([
              { role: 'close', label: 'Fenster schließen' },
              { role: 'quit', label: 'Beenden' },
            ] as MenuItemConstructorOptions[])),
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  return Menu.buildFromTemplate(template);
}

/**
 * The Dock icon's context menu (macOS). macOS adds „Alle Fenster anzeigen" and „Beenden" itself,
 * but nothing for a second window (WP-67). No accelerator: a Dock item does not dispatch one.
 */
export function buildDockMenu(h: Pick<MenuHandlers, 'onNewWindow'>): Menu {
  return Menu.buildFromTemplate([{ label: NEW_WINDOW, click: () => h.onNewWindow() }]);
}
