import { contextBridge, ipcRenderer } from 'electron';

// The only surface React sees of Electron. Every argument crossing it is untrusted; main validates.
contextBridge.exposeInMainWorld('auftakt', {
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  // The window's season pin, so export/import target this window's season, not the default.
  exportDatabase: (seasonId?: number) => ipcRenderer.invoke('export-db', seasonId),
  importDatabase: (seasonId?: number) => ipcRenderer.invoke('import-db', seasonId),
  chooseBackupDir: () => ipcRenderer.invoke('choose-backup-dir'),
  // „Als PDF speichern" (WP-71): main printToPDFs this window; the title only becomes a filename.
  savePdf: (title: string) => ipcRenderer.invoke('save-pdf', title),
  getVersion: () => ipcRenderer.invoke('get-version'),
  checkForUpdates: (refresh: boolean) => ipcRenderer.invoke('check-updates', refresh),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  // No argument: main derives the log path, so the renderer cannot point it at a file (WP-54).
  getDiagnostics: () => ipcRenderer.invoke('get-diagnostics'),
  // Writes log + machine details to the desktop, since a `mailto:` cannot attach. `ref` only
  // picks a file *name*; main picks the directory.
  saveDiagnostics: (ref: string, report: string) =>
    ipcRenderer.invoke('save-diagnostics', ref, report),
  // invoke rather than send, to keep one idiom. The argument is the boot report (client/index.html).
  bootSettled: (report?: unknown) => ipcRenderer.invoke('boot-settled', report),
  // One runtime line into `app-log.jsonl` (WP-69e); main validates, budgets and caps it. The
  // reply is caught: a rejection here would reach the `unhandledrejection` listener calling this.
  logEvent: (payload: unknown) => {
    ipcRenderer.invoke('log-event', payload).catch(() => {});
  },
  /**
   * Main → every window: the registry-wide backup folder changed. A pure signal; the renderer
   * refetches. The listener is wrapped so the renderer never gets the `IpcRendererEvent` and its
   * `sender`.
   */
  onBackupConfigChanged: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on('backup-config-changed', listener);
    return () => ipcRenderer.off('backup-config-changed', listener);
  },
  /**
   * Main → the window that called `installUpdate()`: download percent, 0–100 (WP-60). It carries
   * a value because electron-updater's progress exists only in main. Wrapped like the one above.
   */
  onUpdateProgress: (cb: (percent: number) => void) => {
    const listener = (_event: unknown, percent: number) => cb(percent);
    ipcRenderer.on('update-download-progress', listener);
    return () => ipcRenderer.off('update-download-progress', listener);
  },
  // Static value, not IPC — the Settings card picks platform-specific install copy.
  platform: process.platform,
});
