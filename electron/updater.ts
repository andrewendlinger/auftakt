import { app, type BrowserWindow } from 'electron';
import { autoUpdater, type ProgressInfo } from 'electron-updater';
import { messageBox } from './dialogs';
import { fetchLatestRelease, isNewer, RELEASES_URL, type UpdateStatus } from './updateCheck';

/**
 * Update checks + the Windows in-app updater. macOS cannot auto-update without an Apple
 * Developer ID (Squirrel.Mac rejects the ad-hoc signature), so:
 *  - Windows (packaged): electron-updater against the release's `latest.yml`, the artifact it
 *    would install. Downloads only on request from the Settings card.
 *  - macOS (and dev): GitHub Releases API + tag compare (`updateCheck.ts`); install is manual.
 * Both answer with one UpdateStatus shape.
 */

export type { UpdateStatus };

const canInstall = () => process.platform === 'win32' && app.isPackaged;

let updaterConfigured = false;

function configuredAutoUpdater(): typeof autoUpdater {
  if (!updaterConfigured) {
    updaterConfigured = true;
    autoUpdater.autoDownload = false; // download only on explicit user request
    autoUpdater.autoInstallOnAppQuit = true; // a postponed download still installs on quit
  }
  return autoUpdater;
}

let cached: UpdateStatus | null = null;

/**
 * True while `downloadAndInstallUpdate` runs, because `autoUpdater` is a process-wide singleton
 * and windows are not (WP-60 review). A check mid-download emits `error` on the emitter the
 * download's failure arm listens to (`AppUpdater.js:271`; only the English wording tells the two
 * apart) and rewrites the `updateInfoAndProvider` the download reads. So meanwhile a check answers
 * from the cache, which is set: the install button only exists after a successful check.
 *
 * If the download never settles, this stays `true` for the session — deliberately no timeout
 * (docs/DECISIONS.md „Das Update bleibt stumm …").
 */
let downloadInFlight = false;

async function performCheck(): Promise<UpdateStatus> {
  if (canInstall()) {
    if (downloadInFlight && cached) return cached;
    // Windows: ask electron-updater (reads latest.yml — what it would actually install).
    const result = await configuredAutoUpdater().checkForUpdates();
    const latest = result?.updateInfo.version ?? null;
    return {
      current: app.getVersion(),
      latest,
      url: RELEASES_URL,
      updateAvailable: latest !== null && isNewer(latest, app.getVersion()),
      canInstall: true,
    };
  }
  return { ...(await fetchLatestRelease(app.getVersion())), canInstall: false };
}

/**
 * refresh=false → the silent startup result (null if that check failed or hasn't run);
 * refresh=true → a fresh check that may throw (the Settings card shows the German error).
 */
export async function checkForUpdates(refresh: boolean): Promise<UpdateStatus | null> {
  if (!refresh) return cached;
  cached = await performCheck();
  return cached;
}

/** Fire-and-forget on launch; failures (offline, private repo, rate limit) only log. */
export function startSilentStartupCheck(): void {
  void performCheck()
    .then((status) => {
      cached = status;
    })
    .catch((err) => console.error('Update-Check übersprungen:', err));
}

/**
 * Main → the one window that asked: the download percentage, 0–100 (WP-60; docs/ARCHITECTURE.md
 * „Windows (plural)"). Spelt out again in `electron/preload.ts`, a separate bundle that must not
 * import electron-updater — grep is the coupling, rename both.
 */
const UPDATE_PROGRESS_CHANNEL = 'update-download-progress';

/**
 * Progress to the asking window's taskbar button and update card. The window may close
 * mid-download while the update carries on, so every call re-checks.
 */
function progressReporter(win: BrowserWindow | null) {
  const to = (fn: (w: BrowserWindow) => void) => {
    if (win && !win.isDestroyed()) fn(win);
  };
  return {
    /** Indeterminate until the first `download-progress`: a bar at 0 % reads as „nothing happens". */
    start: () => to((w) => w.setProgressBar(1, { mode: 'indeterminate' })),
    percent: (pct: number) =>
      to((w) => {
        w.setProgressBar(Math.max(0, Math.min(1, pct / 100)));
        w.webContents.send(UPDATE_PROGRESS_CHANNEL, pct);
      }),
    /** -1 removes the taskbar bar; the card leaves its downloading state when the invoke resolves. */
    clear: () => to((w) => w.setProgressBar(-1)),
  };
}

/**
 * `downloadUpdate()` alone can stay pending forever: electron-updater reports some failures
 * (differential download, signature, dead connection) only through `error`. So it is raced
 * against `error` and `update-downloaded`. The listeners come off in `finally`, or the singleton
 * would stack them across runs.
 */
function downloadWithProgress(
  updater: typeof autoUpdater,
  onProgress: (pct: number) => void,
): Promise<void> {
  let cleanup = () => {};
  return new Promise<void>((resolve, reject) => {
    const progress = (info: ProgressInfo) => onProgress(info.percent);
    const downloaded = () => resolve();
    const failed = (err: Error) => reject(err);
    cleanup = () => {
      updater.off('download-progress', progress);
      updater.off('update-downloaded', downloaded);
      updater.off('error', failed);
    };
    updater.on('download-progress', progress);
    updater.once('update-downloaded', downloaded);
    updater.on('error', failed);
    updater.downloadUpdate().then(() => resolve(), reject);
  }).finally(() => cleanup());
}

/**
 * Windows only: download the update, then offer the restart; declining installs it on the next
 * quit (autoInstallOnAppQuit). `win` is the invoke's sender, the window the user clicked in.
 */
export async function downloadAndInstallUpdate(win: BrowserWindow | null): Promise<void> {
  if (!canInstall()) return;
  // Another window's card still offers the button; two downloads on the singleton would race.
  if (downloadInFlight) {
    await messageBox(win, {
      type: 'info',
      message: 'Das Update wird bereits heruntergeladen.',
      detail:
        'Ein anderes Auftakt-Fenster lädt gerade dieselbe Version. Sobald der Download fertig ist, fragt Auftakt dort nach dem Neustart.',
    });
    return;
  }
  downloadInFlight = true;
  try {
    await runDownloadAndInstall(win);
  } finally {
    // In `finally` only: latched at `true` (by a throwing dialog, say), every later check would
    // answer from the cache and every install button would do nothing for the session.
    downloadInFlight = false;
  }
}

async function runDownloadAndInstall(win: BrowserWindow | null): Promise<void> {
  const progress = progressReporter(win);
  // configuredAutoUpdater() inside the try too: anything thrown before the download must reach
  // the dialog below, not reject the IPC call into a stuck update card (PGS-16).
  let updater: typeof autoUpdater;
  try {
    updater = configuredAutoUpdater();
    progress.start();
    await updater.checkForUpdates(); // downloadUpdate needs a fresh check result
    await downloadWithProgress(updater, progress.percent);
  } catch (err) {
    progress.clear();
    await messageBox(win, {
      type: 'error',
      message: `Update fehlgeschlagen: ${(err as Error).message}`,
      detail: 'Die aktuelle Version bleibt unverändert. Du kannst die neue Version auch manuell von der Releases-Seite laden.',
    });
    return;
  }
  // The last `download-progress` need not be 100.
  progress.percent(100);
  progress.clear();
  /**
   * The gap no progress bar reaches: `quitAndInstall(true, true)` runs NSIS silently with no
   * window left, while a virus scanner may hold the fresh .exe for a minute or more. So this
   * dialog names the steps and the wait before they happen. `isSilent = false` was rejected
   * (docs/DECISIONS.md „Das Update bleibt stumm …").
   */
  const confirm = await messageBox(win, {
    type: 'info',
    buttons: ['Später', 'Jetzt neu starten'],
    defaultId: 1,
    cancelId: 0,
    message: 'Update heruntergeladen. Jetzt neu starten und installieren?',
    detail:
      'Nach „Jetzt neu starten“ passiert Folgendes:\n' +
      '1. Auftakt schließt sich.\n' +
      '2. Das Update installiert sich still im Hintergrund — ohne weiteres Fenster und ohne Rückfrage.\n' +
      '3. Auftakt startet von selbst neu.\n\n' +
      'Zwischen Schritt 2 und 3 kann es dauern: Virenscanner prüfen die neue Programmdatei zuerst, ' +
      'das kostet auf manchen Rechnern eine Minute oder mehr. Solange ist auf dem Bildschirm nichts ' +
      'zu sehen — das ist normal. Bitte einfach warten, nicht mehrfach klicken und den Rechner nicht ' +
      'ausschalten.\n\n' +
      'Bei „Später“ wird das Update beim nächsten Beenden der App installiert. Deine Daten bleiben ' +
      'in beiden Fällen erhalten.',
  });
  if (confirm.response === 1) updater.quitAndInstall(true, true);
}
