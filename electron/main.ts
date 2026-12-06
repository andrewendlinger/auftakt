import {
  app,
  BrowserWindow,
  Menu,
  contentTracing,
  dialog,
  ipcMain,
  screen,
  shell,
} from 'electron';
import { enableCompileCache } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { cpus, freemem, homedir, totalmem, release, version as osVersionName } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileStamp, localDay, localStamp } from '../shared/time';
import { buildDockMenu, buildMenu } from './menu';
import { activatePlan } from './activate';
import { backupDirProblem, runStartupBackup } from './backup';
import { WINDOW_MINIMUM, WINDOW_PREFERRED, cascadeBounds, fittedSize } from './cascade';
import { exportFileName, sheetFileName } from './exportName';
import { readSeasonTerms } from './seasonTerms';
import {
  HEALTH_TIMEOUT_MS,
  KEEP_WAITING,
  POLL_FIRST_MS,
  STATUS_LOAD_CAP_MS,
  nextPollDelay,
  statusUrl,
  waitDialog,
  waitLogEntry,
  waitStep,
} from './serverWait';
import { readWindowBounds, usableBounds, writeWindowBounds } from './windowBounds';
import {
  APP_LOG_NAME,
  BOOT_REPORT_MAX_CHARS,
  bootDiagnostics,
  formatConsoleArgs,
  splitConsoleArgs,
  migrateBootLog,
  writeAppLog,
  writeBootReport,
} from './appLog';
import {
  buildDiagnosticsBundle,
  isBundleRef,
  systemLine,
  uniqueBundleName,
  type SystemFacts,
} from './diagnostics';
import { alive, messageBox, messageBoxSync, openDialog, saveDialog } from './dialogs';
import { checkForUpdates, downloadAndInstallUpdate, startSilentStartupCheck } from './updater';

// No `process.setSourceMapsEnabled(true)` here: Node decides on a file's source map while
// compiling it, so it must run in the separate loader `scripts/build.mjs` writes as
// `electron/dist/main.cjs`. Here it would be a no-op that reads like the mechanism.

const isDev = !app.isPackaged;

// Caches V8's compilation of the 3.4 MB server bundle startServer() imports, which otherwise
// compiles on every launch. Best-effort (Node 22.1+, writable userData).
try {
  enableCompileCache(join(app.getPath('userData'), 'v8-cache'));
} catch {
  /* older runtime, or nowhere to write — the bundle just compiles from source */
}

// Taskbar grouping on Windows; without it a packaged build can land under a different button
// than its own shortcut. Must match electron-builder.yml's appId.
if (process.platform === 'win32') app.setAppUserModelId('com.auftakt.app');
// `||`, not `??`: Number('') is 0, and an empty AUFTAKT_PORT must not bind an ephemeral port
// that main never finds (ELP-07).
const PORT = Number(process.env.AUFTAKT_PORT) || 4317;
/**
 * By address, never by name: the server binds 127.0.0.1, but `localhost` resolves ::1 first on
 * Windows, costing a doomed IPv6 attempt per request — a stall behind a dropping firewall, on
 * the path that gates the window.
 *
 * Web storage is per origin, so moving here from `localhost` reset `emoji-picker-react`'s
 * localStorage list (`epr_suggested`) once — accepted; see docs/DECISIONS.md (`epr_suggested`).
 * Anything new in localStorage would be lost the same way if this origin ever changes.
 */
const ORIGIN = `http://127.0.0.1:${PORT}`;
const DEV_URL = process.env.AUFTAKT_DEV_URL ?? 'http://localhost:5317';

/**
 * A window to talk to, if there is still one: the focused window, else any live one. Asked of
 * Electron's registry each time rather than kept in a `mainWindow` slot, which went stale with
 * several windows. Anything that can outlive the windows (the startup chores the quit path
 * waits on) must ask before putting something on screen.
 */
function liveWindow(): BrowserWindow | null {
  return (
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ??
    null
  );
}

/**
 * The authoritative scheme allowlist for `shell.openExternal` (X-02). The renderer checks the
 * same set (`client/src/lib/external.ts`), but it is the untrusted side: this one keeps `file:`,
 * `smb:` and custom-protocol handlers out of reach of the bridge and of `window.open`.
 */
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function isAllowedExternalUrl(url: string): boolean {
  try {
    return ALLOWED_EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * True only when `url` really is the app's own origin. Parsed, not prefix-matched:
 * `http://localhost:4317@evil.com` starts with the origin but its host is evil.com (ELP-02).
 */
function isAppOrigin(url: string, appOrigin: string): boolean {
  try {
    return new URL(url).origin === new URL(appOrigin).origin;
  } catch {
    return false;
  }
}

/** Open a URL externally only if its scheme is allowlisted; otherwise refuse + log. */
function openExternalSafely(url: string): void {
  if (isAllowedExternalUrl(url)) {
    void shell.openExternal(url);
  } else {
    console.warn('Blockierter externer Link (nicht unterstütztes Format):', url);
  }
}

/**
 * Everything the machine can say about itself, for the diagnostics bundle (WP-54); the pure
 * formatting lives in `diagnostics.ts`. `gpu` is opt-in because it is the only slow part, and
 * `get-diagnostics` (on every open of the feedback dialog) prints none of it.
 */
async function collectSystemFacts({ gpu: withGpu = true } = {}): Promise<SystemFacts> {
  let gpuDevice = '';
  let gpu: Record<string, string> = {};
  if (withGpu) {
    try {
      // 'complete' carries the driver strings. It goes through the GPU process, which can hang
      // exactly when it is what is broken — hence the 2 s race.
      const info = (await Promise.race([
        app.getGPUInfo('complete'),
        new Promise((r) => setTimeout(() => r(null), 2000)),
      ])) as { gpuDevice?: unknown[]; auxAttributes?: Record<string, unknown> } | null;
      const first = (info?.gpuDevice?.[0] ?? {}) as Record<string, unknown>;
      const hex = (v: unknown) => (typeof v === 'number' ? `0x${v.toString(16)}` : '');
      gpuDevice = [
        String(info?.auxAttributes?.glRenderer ?? ''),
        [hex(first.vendorId), hex(first.deviceId)].filter(Boolean).join(' / '),
        [first.driverVendor, first.driverVersion].filter(Boolean).join(' '),
      ]
        .filter(Boolean)
        .join(' · ');
    } catch {
      /* no GPU process to ask — the feature-status flags below still say something */
    }
    gpu = gpuFeatureStatus();
  }

  return machineFacts(gpu, gpuDevice);
}

/** The GPU feature flags. Synchronous, unlike `getGPUInfo` — no round trip to ask. */
function gpuFeatureStatus(): Record<string, string> {
  const gpu: Record<string, string> = {};
  try {
    for (const [k, v] of Object.entries(app.getGPUFeatureStatus())) gpu[k] = String(v);
  } catch {
    /* no GPU process — the rest of the block still says something */
  }
  return gpu;
}

/**
 * `collectSystemFacts` minus the awaited GPU query (WP-69b), for the crash path, which writes its
 * bundle and exits in one synchronous run — a `.then()` there would never write anything.
 */
function machineFacts(gpu: Record<string, string>, gpuDevice: string): SystemFacts {
  // `screen` throws before `ready`, and the crash path can run that early.
  const displays = (app.isReady() ? screen.getAllDisplays() : []).map((d) => ({
    width: d.size.width,
    height: d.size.height,
    scale: d.scaleFactor,
    rotation: d.rotation,
    colorDepth: d.colorDepth,
    internal: d.internal,
  }));

  return {
    app: app.getVersion(),
    packaged: app.isPackaged,
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
    platform: process.platform,
    arch: process.arch,
    osVersion: process.getSystemVersion(),
    osName: osVersionName(),
    osRelease: release(),
    cpu: cpus()[0]?.model.trim() ?? '',
    cores: cpus().length,
    memTotal: totalmem(),
    memFree: freemem(),
    displays,
    locale: app.getLocale(),
    systemLocale: app.getSystemLocale(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    gpu,
    gpuDevice,
    userData: app.getPath('userData'),
    dataDir: dataDir(),
    home: homedir(),
  };
}

/** What `save-diagnostics` reports back. The name is what the dialog tells them to attach. */
export type DiagnosticsSave = { ok: true; name: string } | { ok: false };

/**
 * Write the diagnostics bundle to the desktop (WP-54) — where the customer can drag it into a
 * mail and later delete it. Opens nothing (WP-66). `ref` is the only renderer value that becomes
 * a filename (`isBundleRef`); `report` is capped like the boot payload, since the renderer is
 * untrusted.
 */
async function saveDiagnostics(ref: unknown, report: unknown): Promise<DiagnosticsSave> {
  try {
    if (!isBundleRef(ref)) return { ok: false };
    const text = typeof report === 'string' ? report.slice(0, BOOT_REPORT_MAX_CHARS) : '';
    return { ok: true, name: writeBundleToDesktop(ref, text, await collectSystemFacts()) };
  } catch {
    // The dialog then composes the mail without the attachment line.
    return { ok: false };
  }
}

/**
 * Read the log, build the bundle, write it to the desktop and return its name; throws whatever
 * the filesystem throws. Synchronous from read to write, so the crash path (WP-69b) can share it.
 */
function writeBundleToDesktop(ref: string, report: string, facts: SystemFacts): string {
  const logFile = join(app.getPath('userData'), APP_LOG_NAME);
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const bundle = buildDiagnosticsBundle({ ref, at: localStamp(), report, facts, log });
  const desktop = app.getPath('desktop');
  const name = uniqueBundleName(ref, (candidate) => existsSync(join(desktop, candidate)));
  writeFileSync(join(desktop, name), bundle, 'utf8');
  return name;
}

/** The data dir holding the season DBs + seasons.json: dev → repo/.data; packaged → userData. */
function dataDir(): string {
  return isDev ? resolve(app.getAppPath(), '.data') : app.getPath('userData');
}

/**
 * POST to the local server; a non-OK response throws its error text. All database-file work is
 * the server's (it owns the SQLite connections); this process only supplies picked paths.
 */
async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${ORIGIN}/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(json.error ?? r.statusText);
  return json;
}

async function startServer(win: BrowserWindow): Promise<void> {
  // Configure the bundled server via env, then import it (it calls app.listen on load).
  process.env.AUFTAKT_DATA_DIR = dataDir();
  process.env.AUFTAKT_PORT = String(PORT);
  process.env.AUFTAKT_CLIENT_DIST = join(app.getAppPath(), 'client', 'dist');
  // Only this process knows the app version (server/package.json carries none); it goes into
  // every restore point's MANIFEST.txt (WP-41).
  process.env.AUFTAKT_APP_VERSION = app.getVersion();
  // The clock starts before the import (WP-72): compiling 3.4 MB, read through a virus scanner,
  // is the slow part. performance.now(), because a first launch is when Windows corrects its clock.
  const startedAt = performance.now();
  const serverEntry = join(app.getAppPath(), 'server', 'dist', 'index.mjs');
  await import(pathToFileURL(serverEntry).href);
  await waitForServer(win, startedAt);
}

/** One health poll. Bounded, so a wedged connection cannot swallow the whole patience. */
async function serverAnswers(): Promise<boolean> {
  try {
    const r = await fetch(`${ORIGIN}/api/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return r.ok;
  } catch {
    return false; // not up yet, refused, or the poll ran out of time — all the same answer
  }
}

/**
 * „Beenden" from the wait dialog. A class, so whenReady can tell a launch the user ended from
 * one that failed and not follow the user's answer with an error dialog.
 */
class StartupAbandoned extends Error {
  constructor() {
    // Not empty: a dialog printing `err.message` must not open on a blank line.
    super('Start vom Benutzer beendet');
  }
}

/**
 * Poll `/api/health` until the bundled server answers (WP-72). Tight polling, because the boot
 * overlay's deadline clock starts with the page. A slow start gets the status page, then a
 * question at `PATIENCE_MS` — never a timeout; `serverWait.ts` holds the numbers and sentences.
 * The fast path shows, navigates and logs nothing.
 */
async function waitForServer(win: BrowserWindow, startedAt: number): Promise<void> {
  const elapsed = () => performance.now() - startedAt;
  let cycleAt = startedAt;
  let delay = POLL_FIRST_MS;
  let announced = false;
  let rounds = 0;

  for (;;) {
    if (await serverAnswers()) {
      // Only a wait somebody watched is worth a line (WP-69).
      if (announced) logMain(waitLogEntry('ready', elapsed(), rounds));
      return;
    }
    switch (waitStep(performance.now() - cycleAt, announced)) {
      case 'announce':
        announced = true;
        logMain(waitLogEntry('slow', elapsed()));
        await showStartupStatus(win);
        break;
      case 'ask': {
        // Polling pauses while the box is open (it cannot be taken back off screen); a server
        // that came up meanwhile is found by the next poll after „Weiter warten".
        const answer = await messageBox(win, waitDialog(rounds));
        if (answer.response !== KEEP_WAITING) {
          logMain(waitLogEntry('quit', elapsed(), rounds));
          throw new StartupAbandoned();
        }
        rounds += 1;
        cycleAt = performance.now();
        logMain(waitLogEntry('again', elapsed(), rounds));
        break;
      }
      case 'poll':
        break;
    }
    await new Promise((r) => setTimeout(r, delay));
    delay = nextPollDelay(delay, announced);
  }
}

/**
 * Put the status page into the window already on screen. A `data:` URL, since the server that
 * would serve a file is what is missing. Main-initiated, so the `will-navigate` guard is not
 * involved, and its opaque origin leaves the boot gate's `auftakt-booted` sessionStorage alone.
 *
 * Awaited, so it is not pending when `loadWindow` starts the app's load — the aborted load's
 * `did-fail-load` would reject the successor with ERR_ABORTED (electron#17526). Bounded by
 * `STATUS_LOAD_CAP_MS`, so the dialog at `PATIENCE_MS` still comes. A failed load is swallowed.
 */
async function showStartupStatus(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return;
  const load = win.loadURL(statusUrl()).catch(() => {});
  await Promise.race([load, new Promise((r) => setTimeout(r, STATUS_LOAD_CAP_MS))]);
}

/**
 * Save the backup folder through post(), so a failed save throws instead of leaving the user
 * believing backups are set up (ELP-04). The folder lives in the registry, so one choice covers
 * every season (WP-39).
 */
async function saveBackupDir(dir: string): Promise<void> {
  await post('backup/dir', { dir });
}

/** Pick a backup folder, refusing one the startup backup could not use (ELP-03). */
async function promptForDirectory(win: BrowserWindow | null): Promise<string | null> {
  const r = await openDialog(win, {
    title: 'Backup-Ordner wählen (z. B. Google Drive)',
    properties: ['openDirectory', 'createDirectory'],
  });
  const dir = r.canceled ? null : (r.filePaths[0] ?? null);
  if (!dir) return null;
  const problem = backupDirProblem(dir);
  if (problem) {
    await messageBox(win, {
      type: 'error',
      message: 'Dieser Ordner kann nicht verwendet werden.',
      detail: problem,
    });
    return null;
  }
  return dir;
}

/**
 * A backup that cannot run gets a dialog, not just a log line (ELP-03). With no window left —
 * the quit path releases the chores after the last window closed — only the log line: a box on
 * an empty desktop after quitting would be killed by QUIT_CHORES_MS before it was read.
 */
async function reportBackupProblem(err: unknown): Promise<void> {
  console.error('Backup übersprungen:', err);
  const win = liveWindow();
  if (!win) return;
  const { singular } = readSeasonTerms(dataDir());
  await messageBox(win, {
    type: 'error',
    message: 'Es wurde kein Backup angelegt.',
    detail: `${(err as Error).message}\n\nEinstellungen → „${singular} & Daten“ → „Backup-Ordner“ prüfen. Ohne funktionierenden Backup-Ordner werden beim Start keine Backups erstellt.`,
  });
}

/**
 * Tell every window (the asking one too — its click awaits nothing) that the registry-wide backup
 * folder changed; each refetches. Never a reload: that would destroy unsaved drafts in windows
 * the user never touched (PR50-05). One of the app's two `webContents.send` channels — see
 * docs/ARCHITECTURE.md „Windows (plural)".
 */
function notifyBackupConfigChanged(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('backup-config-changed');
  }
}

async function chooseBackupDir(win: BrowserWindow | null): Promise<void> {
  // No liveWindow() fallback: it may return a minimized window, and a sheet on it is a picker
  // nobody sees. Unparented is app-modal and visible on macOS.
  const dir = await promptForDirectory(win);
  if (!dir) return;
  try {
    await saveBackupDir(dir);
  } catch (err) {
    // No notify: a refresh would show the old folder as if nothing had happened.
    await messageBox(win, {
      type: 'error',
      message: 'Der Backup-Ordner konnte nicht gespeichert werden.',
      detail: `${(err as Error).message}\n\nEs werden weiterhin keine automatischen Backups angelegt. Bitte erneut versuchen.`,
    });
    return;
  }
  notifyBackupConfigChanged();
}

/** An IPC argument is untrusted: only a positive integer passes, anything else → default. */
function asSeasonId(v: unknown): number | undefined {
  return Number.isInteger(v) && (v as number) > 0 ? (v as number) : undefined;
}

/**
 * The caller's season as the routing middleware's ?season= query leg — main's requests
 * carry no Origin and no header, so without this they resolve the registry default.
 */
function seasonPath(path: string, seasonId?: number): string {
  return seasonId === undefined ? path : `${path}?season=${seasonId}`;
}

/**
 * The season pinned in `win`, for the menu-initiated export/import (the Einstellungen buttons
 * pass their pin through IPC). Undefined — the registry default — when there is no window, no
 * pin, or the peek fails. Callers pass `getFocusedWindow()` only: `liveWindow()`'s fallback could
 * export another window's season under this one's name (PR50-03).
 */
async function windowSeason(win: BrowserWindow | null): Promise<number | undefined> {
  if (!win || win.isDestroyed()) return undefined;
  try {
    // `KEY` in client/src/lib/season.ts. No typecheck spans the two, so grep is the only
    // coupling: rename one alone and import silently replaces the default season (PR50-10).
    const raw: unknown = await win.webContents.executeJavaScript('sessionStorage.getItem("auftakt-season")');
    return asSeasonId(Number(raw));
  } catch {
    return undefined;
  }
}

/**
 * The registry label of `seasonId` (or of the default), for naming dialogs. Timed out, because
 * the export awaits it before its save dialog opens, and the in-process server may be busy with
 * the startup backup's VACUUM INTO. An empty label still gives a working dialog.
 */
async function seasonLabel(seasonId?: number): Promise<string> {
  try {
    const r = await fetch(`${ORIGIN}/api/seasons`, { signal: AbortSignal.timeout(1500) });
    const reg = (await r.json()) as { activeId: number; seasons: Array<{ id: number; label: string }> };
    return reg.seasons.find((s) => s.id === (seasonId ?? reg.activeId))?.label ?? '';
  } catch {
    return '';
  }
}

async function exportDatabase(seasonId: number | undefined, win: BrowserWindow | null): Promise<void> {
  // Named in dialog, filename and confirmation, so a fallback to the default season is visible
  // rather than silent (PR50-03).
  const label = await seasonLabel(seasonId);
  const r = await saveDialog(win, {
    title: label ? `„${label}“ exportieren` : 'Datenbank exportieren',
    defaultPath: exportFileName(label, fileStamp()),
  });
  if (r.canceled || !r.filePath) return;
  try {
    await post(seasonPath('backup/export', seasonId), { path: r.filePath });
    await messageBox(win, {
      message: label ? `„${label}“ wurde exportiert.` : 'Datenbank wurde exportiert.',
      type: 'info',
    });
  } catch (err) {
    await messageBox(win, { type: 'error', message: `Export fehlgeschlagen: ${(err as Error).message}` });
  }
}

/**
 * „Als PDF speichern" on a print sheet (WP-71): renders the asking window with printToPDF and
 * writes it where the save dialog says — `window.print()` offers only a printer list on Windows.
 * See docs/DECISIONS.md „Der Ein-Pager wird gespeichert, nicht gedruckt". `title` is untrusted
 * and only becomes a slugged filename; the directory is the user's choice (X-02).
 *
 * Print media, so the sheet's `@media print` applies — the same Blink path the browser gate's
 * `page.pdf()` asserts on. `pageSize: 'A4'` because the default is Letter. `printBackground`
 * stays false: `print-color-adjust: exact` on `.print-page` carries the colours (SHL-11). Margins
 * come from `@page` in index.css, which wins over options.
 */
async function savePdf(title: unknown, win: BrowserWindow | null): Promise<void> {
  if (!alive(win)) return;
  const r = await saveDialog(win, {
    title: 'Ein-Pager als PDF speichern',
    defaultPath: sheetFileName(typeof title === 'string' ? title : '', localDay()),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  // The window may have closed while its save dialog was open.
  if (r.canceled || !r.filePath || !alive(win)) return;
  try {
    await writeFile(r.filePath, await win.webContents.printToPDF({ pageSize: 'A4' }));
  } catch (err) {
    // Success needs no confirmation (the save dialog named the file); failure must be said.
    await messageBox(win, {
      type: 'error',
      message: `Der Ein-Pager konnte nicht gespeichert werden: ${(err as Error).message}`,
    });
  }
}

/**
 * One import at a time, across every window: a parented dialog is only window-modal (PR50-14),
 * so the other window could start a second destructive import while the first awaits its confirm.
 */
let importPending = false;

async function importDatabase(seasonId: number | undefined, win: BrowserWindow | null): Promise<void> {
  if (importPending) {
    await messageBox(win, {
      type: 'info',
      message: 'Es läuft bereits ein Import.',
      detail: 'Bitte zuerst das offene Import-Fenster abschließen oder abbrechen.',
    });
    return;
  }
  importPending = true;
  try {
    await runImport(seasonId, win);
  } finally {
    // Not on the success path, which never returns here — app.exit(0) ends the process.
    importPending = false;
  }
}

async function runImport(seasonId: number | undefined, win: BrowserWindow | null): Promise<void> {
  const r = await openDialog(win, {
    title: 'Datenbank importieren',
    properties: ['openFile'],
    filters: [{ name: 'SQLite-Datenbank', extensions: ['db', 'sqlite'] }],
  });
  if (r.canceled || !r.filePaths[0]) return;

  // A corrupt or foreign file, or one a newer Auftakt migrated (WP-R5), never reaches the confirm.
  let schema: { file: number; app: number } | undefined;
  try {
    const check = await post<{ ok: boolean; error?: string; schema?: { file: number; app: number } }>(
      'backup/import/check',
      { path: r.filePaths[0] },
    );
    if (!check.ok) {
      await messageBox(win, { type: 'error', message: check.error ?? 'Die Datei kann nicht importiert werden.' });
      return;
    }
    schema = check.schema;
  } catch (err) {
    await messageBox(win, { type: 'error', message: `Prüfung fehlgeschlagen: ${(err as Error).message}` });
    return;
  }

  // With per-window seasons, „die aktuelle Datenbank" no longer says which one.
  const label = await seasonLabel(seasonId);
  const confirm = await messageBox(win, {
    type: 'warning',
    buttons: ['Abbrechen', 'Importieren'],
    defaultId: 1,
    cancelId: 0,
    message: label
      ? `„${label}“ wird zuerst gesichert und dann ersetzt. Fortfahren?`
      : 'Die aktuelle Datenbank wird zuerst gesichert und dann ersetzt. Fortfahren?',
    // Only for an older file: opening it migrates it, one way (WP-R5). Deliberately not claimed:
    // that an older Auftakt cannot open the result — pre-stamp builds open it happily.
    detail:
      schema && schema.file < schema.app
        ? `Die Datei liegt in einem älteren Datenformat vor (Datenformat ${schema.file}, diese App: ${schema.app}). ` +
          'Sie wird beim Öffnen auf das aktuelle Format aktualisiert — dieser Schritt lässt sich nicht rückgängig machen.'
        : undefined,
  });
  if (confirm.response !== 1) return;

  try {
    const { backup } = await post<{ backup: string }>(seasonPath('backup/import', seasonId), { path: r.filePaths[0] });
    await messageBox(win, {
      type: 'info',
      message: 'Import abgeschlossen. Alle Fenster werden geschlossen und die App wird neu gestartet.',
      detail: backup ? `Die bisherige Datenbank wurde gesichert:\n${backup}` : undefined,
    });
    app.relaunch();
    app.exit(0);
  } catch (err) {
    await messageBox(win, {
      type: 'error',
      message: `Import fehlgeschlagen: ${(err as Error).message}`,
      detail: 'Die bisherige Datenbank wurde nicht verändert.',
    });
  }
}

function openWindow(): { win: BrowserWindow; isSecondary: boolean } {
  // Sampled before construction. A secondary window cascades off the focused one and skips the
  // boot gesture (?noboot, see client/index.html).
  const others = BrowserWindow.getAllWindows();
  const isSecondary = others.length > 0;
  let bounds;
  let maximized = false;
  if (isSecondary) {
    // On the monitor the user is working on; the open windows decide the free slot (cascade.ts).
    const src = (BrowserWindow.getFocusedWindow() ?? others[others.length - 1]!).getBounds();
    const taken = others.filter((w) => !w.isDestroyed()).map((w) => w.getBounds());
    bounds = cascadeBounds(src, screen.getDisplayMatching(src).workArea, WINDOW_PREFERRED, WINDOW_MINIMUM, taken);
  } else {
    // The first window reopens where the last launch's first window closed (WP-55), unless
    // that rectangle no longer lands on any screen.
    const restored = usableBounds(
      readWindowBounds(app.getPath('userData')),
      screen.getAllDisplays().map((d) => d.workArea),
      WINDOW_MINIMUM,
    );
    if (restored) {
      bounds = { x: restored.x, y: restored.y, width: restored.width, height: restored.height };
      maximized = restored.maximized;
    } else {
      // Size only: Electron centres it on the primary display.
      bounds = fittedSize(screen.getPrimaryDisplay().workArea, WINDOW_PREFERRED, WINDOW_MINIMUM);
    }
  }

  const win = new BrowserWindow({
    ...bounds,
    minWidth: WINDOW_MINIMUM.width,
    minHeight: WINDOW_MINIMUM.height,
    title: 'Auftakt',
    // Hidden only for this tick, so bounds and maximized state land before the first frame;
    // shown below, before any renderer exists. The background is the boot screen's #f6f6f4, so
    // the empty window already is phase A (docs/DECISIONS.md „The first window shows before the
    // renderer exists — cream is the honest first frame").
    show: false,
    backgroundColor: '#f6f6f4',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Maximized before the first frame, so the renderer never reflows inside the gesture's
  // measured opening frames (WP-61). `maximize()` shows a never-shown window already at maximized
  // geometry, so show() must follow it — the other order plays the zoom on every launch. Never
  // maximize() + hide(): Windows DWM presented that unpainted window for ~250 ms (2026-08-25).
  if (maximized) win.maximize();
  win.show();

  // Only the first window writes: a secondary window's cascaded position would walk the saved
  // rectangle +28/+28 per launch (docs/DECISIONS.md „Only the first window's bounds are
  // remembered"). On `close`, while it can still be measured; getNormalBounds is the rectangle
  // the user chose, un-maximized, so both halves of the state survive.
  if (!isSecondary) {
    win.on('close', () => {
      writeWindowBounds(app.getPath('userData'), {
        ...win.getNormalBounds(),
        maximized: win.isMaximized(),
      });
    });
  }

  // Never a child BrowserWindow (it would not inherit the preload); allowlisted schemes go to
  // the OS through the bridge's guard (X-02 / Q1).
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });
  // The renderer stays on the app origin; anything else goes to the OS, if allowlisted.
  win.webContents.on('will-navigate', (e, url) => {
    const appOrigin = isDev ? DEV_URL : ORIGIN;
    if (!isAppOrigin(url, appOrigin)) {
      e.preventDefault();
      openExternalSafely(url);
    }
  });

  /* Log-only (WP-69b). A dead renderer cannot report its own crash, so main's line is the only
     record of „the window went blank"; `responsive` says whether a hang was waited out. */
  win.webContents.on('render-process-gone', (_e, details) => {
    logMain({
      level: 'error',
      event: 'render-process-gone',
      msg: `${details.reason} · exitCode ${details.exitCode}`,
    });
  });
  win.on('unresponsive', () => logMain({ level: 'warn', event: 'unresponsive' }));
  win.on('responsive', () => logMain({ level: 'info', event: 'responsive' }));

  return { win, isSecondary };
}

/** The load half: everything after the window is on screen. */
async function loadWindow(win: BrowserWindow, isSecondary: boolean): Promise<void> {
  // A failed load gets a dialog rather than a silent cream window (cf. ELP-06). ?noboot sits in
  // the search component, where the boot gate looks and HashRouter does not.
  try {
    const base = isDev ? DEV_URL : ORIGIN;
    await win.loadURL(isSecondary ? `${base}/?noboot=1` : base);
  } catch (err) {
    // Includes the user closing the window mid-load: nobody left to tell.
    if (win.isDestroyed()) return;
    await messageBox(win, {
      type: 'error',
      message: 'Die Oberfläche konnte nicht geladen werden.',
      detail: `${(err as Error).message}\n\nBitte die App erneut öffnen. Bleibt der Fehler bestehen, hilft eine Neuinstallation.`,
    });
  }
}

/**
 * Construct, show and load — every window but the launch's first. The launch calls the two
 * halves itself, with the server start between them, so its window is up before the import.
 */
async function createWindow(): Promise<void> {
  const { win, isSecondary } = openWindow();
  await loadWindow(win, isSecondary);
}

/**
 * Ask for a backup folder once there is data worth protecting (a first launch has none). The
 * prompt counts as shown only once a folder was actually saved, so a cancel or a failed save
 * asks again next launch (ELP-05).
 */
async function ensureBackupDir(): Promise<string> {
  const res = await fetch(`${ORIGIN}/api/backup/status`);
  const status = (await res.json().catch(() => null)) as {
    backupDir: string;
    hasData: boolean;
    prompted: boolean;
    error?: string;
  } | null;
  // A failed status read must throw, never read as „no folder configured": that would skip the
  // backup silently, past `reportBackupProblem` (WP-R5).
  if (!res.ok || !status) {
    throw new Error(status?.error ?? `Backup-Status nicht abrufbar (HTTP ${res.status}).`);
  }
  if (status.backupDir) return status.backupDir;
  if (!status.hasData || status.prompted) return '';
  // No picker on an empty desktop after the user quit; `prompted` stays unset, so the next
  // launch asks.
  const win = liveWindow();
  if (!win) return '';

  // Explain before any picker opens (macOS does not even show its title). „Später" leaves
  // `prompted` unset on purpose, so the next launch asks again (ELP-05).
  const terms = readSeasonTerms(dataDir());
  const intro = await messageBox(win, {
    type: 'info',
    message: 'Automatische Backups einrichten?',
    detail:
      `Auftakt kann bei jedem Start ein Backup aller ${terms.plural} in einem Ordner deiner Wahl anlegen — z. B. in Google Drive oder OneDrive.\n\nDer Ordner lässt sich auch später unter Einstellungen → „${terms.singular} & Daten“ festlegen.`,
    buttons: ['Backup-Ordner wählen…', 'Später'],
    defaultId: 0,
    cancelId: 1,
  });
  if (intro.response !== 0) return '';

  const chosen = await promptForDirectory(win);
  if (!chosen) return '';
  await saveBackupDir(chosen);
  await post('backup/prompted', {});
  // An open Einstellungen panel would otherwise keep showing „(noch nicht gewählt)".
  notifyBackupConfigChanged();
  return chosen;
}

let chores: Promise<unknown> | null = null;

/**
 * Settles once the bundled server answers /api/health; the chores gate on it. Set to the real
 * startServer() promise in whenReady; resolved by default for dev, where the server runs elsewhere.
 */
let serverReady: Promise<void> = Promise.resolve();

/**
 * The startup backup and the update check, held until the boot screen has gone. Not awaited by
 * the window (ELP-08), but not free either: the in-process server's per-season VACUUM INTO runs
 * on this event loop and would starve the boot gesture (dead click-to-skip), and
 * ensureBackupDir may open a modal.
 *
 * Memoized for its four callers — the renderer's signal, the 8 s fallback, a renderer reloading
 * on a season switch, and the last window closing — and returns the promise, because the last
 * one must wait for the backup before quitting.
 */
function runStartupChores(): Promise<unknown> {
  if (chores) return chores;
  if (isDev) return (chores = Promise.resolve());
  chores = (async () => {
    // The last window can close while the server is still importing; a backup POSTed then
    // would fail at once and settle this memoized promise as failed for the launch (PR144-04).
    // QUIT_CHORES_MS still bounds the quit path.
    await serverReady;
    const backupDir = await ensureBackupDir();
    if (backupDir) await runStartupBackup(ORIGIN, backupDir);
  })().catch(reportBackupProblem);

  // Not part of the promise above: nothing, least of all a quit, should wait on it.
  startSilentStartupCheck();
  return chores;
}

/**
 * One Auftakt at a time: a second instance would pass the health check against the first
 * one's server, open a window on its database and later die of EADDRINUSE at unrelated timing.
 * The running instance opens a window via `second-instance` instead. exit(), not quit(): quit is
 * async and would let this module go on to import the server.
 *
 * No dialog — a double-clicked shortcut needs none — but a stderr line, because on macOS's
 * case-insensitive volume dev's `auftakt` and the installed `Auftakt` userData share this lock,
 * and `npm run electron:dev` beside an installed copy would otherwise exit silently.
 */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  console.error(
    'Auftakt läuft bereits — dieser Start wird beendet. ' +
      '(Single-Instance-Lock; im Dev-Modus kollidiert er mit einer installierten Auftakt-App.)',
  );
  app.exit(0);
}

/**
 * Carry a pre-WP-69 `boot-log.jsonl` over to `app-log.jsonl` (see appLog.ts). Before anything
 * that reads or writes the log, and below the single-instance guard, so this process is the
 * only one touching the file.
 */
migrateBootLog(app.getPath('userData'));

/* ---- runtime capture (WP-69b) ---------------------------------------------------------
 *
 * Writes into `app-log.jsonl`, packaged runs only: a dev run has a terminal, a Finder- or
 * NSIS-launched app has no stdio at all.
 */

/** One runtime line from this process; the one place `isDev` is decided for its callers. */
function logMain(entry: Record<string, unknown>): void {
  if (isDev) return;
  writeAppLog(app.getPath('userData'), entry, { app: app.getVersion(), src: 'main' });
}

/**
 * The same for a line from a window (WP-69e). Its only caller is the `log-event` handler, so
 * `src` follows the side of the IPC boundary a line came in on, never what the entry claims. A
 * sibling rather than a parameter on `logMain`, so no call site can pass a source.
 */
function logRenderer(entry: Record<string, unknown>): void {
  if (isDev) return;
  writeAppLog(app.getPath('userData'), entry, { app: app.getVersion(), src: 'renderer' });
}

/**
 * Name, message and stack of a thrown value, trusting neither its type nor its getters: this runs
 * inside handlers whose own failure would cost the report they exist to write.
 */
function errorFields(err: unknown): { msg: string; stack?: string } {
  try {
    if (err instanceof Error) {
      return {
        msg: `${err.name}: ${err.message}`,
        stack: typeof err.stack === 'string' ? err.stack : undefined,
      };
    }
    return { msg: formatConsoleArgs([err]) };
  } catch {
    return { msg: '[unreadable error value]' };
  }
}

/** Guards the tee against re-entering itself — see `installConsoleTee`. */
let teeing = false;

/**
 * Tee `console.error` and `console.warn` into the log. The in-process server, electron-updater
 * and this file all log through here, so nothing else had to change; installed before
 * `startServer()`'s import so a server failing on its first line is captured. Not `console.log`:
 * routine notices would rotate the errors away.
 *
 * The original runs first, in its own try, so a broken stdout cannot cost the line. `teeing`
 * guards against re-entry should anything in the write path ever log; the tee never logs itself.
 */
function installConsoleTee(): void {
  for (const level of ['error', 'warn'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      if (teeing) {
        original(...args);
        return;
      }
      teeing = true;
      try {
        try {
          original(...args);
        } catch {
          /* the console's own formatting can throw (a hostile custom inspect) — the log line
             below is hardened against exactly that input and must still get to run */
        }
        const { msg, stack } = splitConsoleArgs(args);
        logMain(stack === undefined ? { level, event: 'console', msg } : { level, event: 'console', msg, stack });
      } catch {
        /* a console without stdio, an unwritable userData — never the caller's problem */
      } finally {
        teeing = false;
      }
    };
  }
}

/** The „Meldung" of a bundle nobody wrote — it has to say so, where the customer's words go. */
const CRASH_REPORT_TEXT =
  'Automatischer Absturzbericht: Das Programm wurde durch einen unerwarteten Fehler beendet.\n' +
  'Diesen Text hat niemand geschrieben — Auftakt hat die Datei beim Absturz selbst angelegt.\n' +
  'Was unmittelbar davor getan wurde, weiß nur, wer davorsaß: ein Satz dazu in der E-Mail hilft sehr.';

/**
 * `AF-YYMMDDHHMM` in naive local time: the shape `feedbackRef` builds in
 * `client/src/lib/feedbackMail.ts` and `isBundleRef` accepts, spelt again because main cannot
 * import the renderer's bundle.
 */
function crashBundleRef(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `AF-${p(now.getFullYear() % 100)}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}`;
}

/** Set by the first `uncaughtException`. Everything after it only gets its log line. */
let crashHandled = false;

/**
 * Process-level handlers, packaged runs only: they replace Electron's English „A JavaScript error
 * occurred in the main process" box (which a developer wants) and suppress Node's re-throw of
 * unhandled rejections. See docs/DECISIONS.md „One log file, and a crash writes its own bundle".
 */
function installProcessHandlers(): void {
  /* Line, bundle, dialog, exit. The exit is not negotiable: this process owns the in-process
     SQLite server, and WAL makes an immediate exit safe where a zombie holding the lock is not. */
  process.on('uncaughtException', (err) => {
    const { msg, stack } = errorFields(err);
    logMain({ level: 'error', event: 'uncaught-exception', msg, stack });
    // Later ones only get their line; the first one's bundle and dialog are the ones that matter.
    if (crashHandled) return;
    crashHandled = true;

    let bundle = '';
    try {
      bundle = writeBundleToDesktop(crashBundleRef(), CRASH_REPORT_TEXT, machineFacts({}, ''));
    } catch {
      /* no desktop, a full disk — the dialog says so instead of naming a file that is not there */
    }
    try {
      const message = 'Auftakt muss beendet werden.';
      const detail = bundle
        ? 'Es ist ein interner Fehler aufgetreten; das Programm kann nicht weiterlaufen.\n\n' +
          `Ein Fehlerbericht liegt jetzt auf deinem Schreibtisch:\n${bundle}\n\n` +
          'Du kannst diese Datei per E-Mail an auftakt@e-mail.de schicken — sie enthält keine ' +
          'privaten oder vertraulichen Daten. Auftakt lässt sich danach wieder ganz ' +
          'normal öffnen.'
        : 'Es ist ein interner Fehler aufgetreten; das Programm kann nicht weiterlaufen.\n\n' +
          'Ein Fehlerbericht konnte diesmal nicht gespeichert werden. Auftakt lässt sich wieder ' +
          'ganz normal öffnen.';
      // Sync, because the process ends next. `showErrorBox` is the one dialog usable before
      // `ready`, and the one raw `dialog.*` call left outside dialogs.ts (WP-73): its first
      // argument already is the title.
      if (app.isReady()) messageBoxSync({ type: 'error', message, detail });
      else dialog.showErrorBox(message, detail);
    } catch {
      /* no GUI left to put it on — the file on the desktop is the report either way */
    }
    // Outside every try above, deliberately: whatever else failed, this must not.
    app.exit(1);
  });

  // Log only: the listener's existence stops Node re-throwing into the handler above, and a
  // rejected background fetch is no reason to close the app.
  process.on('unhandledRejection', (reason) => {
    const { msg, stack } = errorFields(reason);
    logMain({ level: 'error', event: 'unhandled-rejection', msg, stack });
  });

  // GPU, utility and network processes. Chromium restarts most of them; the line explains the
  // seconds of black window a customer describes.
  app.on('child-process-gone', (_e, details) => {
    logMain({
      level: 'error',
      event: 'child-process-gone',
      msg: `${details.type} · ${details.reason} · exitCode ${details.exitCode}`,
    });
  });
}

if (!isDev) {
  installConsoleTee();
  installProcessHandlers();
}

/**
 * Stops the AUFTAKT_BOOT_TRACE recording and resolves once the file is on disk; null when tracing
 * is off. Memoized, so every caller awaits the same single write.
 */
let stopBootTrace: (() => Promise<void>) | null = null;

/** Set once whenReady has had its turn at creating the first window. See below. */
let startupDone = false;
/** Set once the last window has closed and the quit is only waiting on the chores. */
let quitting = false;
/** A window was asked for (relaunch or Dock click) while startup was still running. */
let windowRequested = false;

app.on('second-instance', () => {
  // A second launch opens a new window — double-clicking the shortcut again is how a Windows
  // user asks for one.
  //
  // It also calls off a pending quit: off macOS, window-all-closed holds the lock for up to
  // QUIT_CHORES_MS, and a relaunch landing then would otherwise see its window torn down.
  // Before startupDone the request is queued, not dropped, and answered once startup ends —
  // whenReady is about to create the first window, and the last window can close (arming the
  // quit) while startup still runs (PR144-02).
  quitting = false;
  if (!startupDone) {
    windowRequested = true;
    return;
  }
  void createWindow();
});

app.whenReady().then(async () => {
  if (!gotLock) return;

  // One line per launch, before anything can fail: crash lines are read against their start
  // (WP-69b).
  logMain({ level: 'info', event: 'app-start' });

  /* Opt-in boot tracing for real cold starts, which no headless check represents.
     AUFTAKT_BOOT_TRACE=1 (or a value in ms; default ~6 s) records from before the window to
     userData/boot-trace-<stamp>.pftrace for ui.perfetto.dev — Perfetto protobuf, the only
     format stopRecording writes since Electron 45. The categories answer „who stole the
     frames": v8.compile (cold code cache), cc/gpu (raster), blink.user_timing (the overlay's
     auftakt:* marks). A traced run attributes a stall; its own overhead means it does not time it. */
  if (process.env.AUFTAKT_BOOT_TRACE) {
    const n = Number(process.env.AUFTAKT_BOOT_TRACE);
    const traceMs = n > 1 ? n : 6000;
    try {
      await contentTracing.startRecording({
        included_categories: [
          'devtools.timeline',
          'disabled-by-default-devtools.timeline',
          'disabled-by-default-devtools.timeline.frame',
          'disabled-by-default-v8.compile',
          'toplevel',
          'v8.execute',
          'blink.user_timing',
          'cc',
          'gpu',
        ],
      });
      /* Memoized, so a caller arriving mid-write awaits the in-flight write: before-quit must
         hold the quit until the several-MB file is on disk, or only a temp file remains. */
      let traceWrite: Promise<void> | null = null;
      stopBootTrace = () =>
        (traceWrite ??= contentTracing
          .stopRecording(join(app.getPath('userData'), `boot-trace-${fileStamp()}.pftrace`))
          .then(
            (path) => console.log('Boot-Trace geschrieben:', path),
            () => {
              /* recording already gone — nothing to write */
            },
          ));
      const stop = stopBootTrace;
      setTimeout(() => void stop(), traceMs);
    } catch {
      /* a trace that cannot start must not stop the app from starting */
    }
  }

  // The menus exist before the server does (see below), and every entry needs it, so a click
  // during startup is a silent no-op rather than an error dialog.
  const whenStarted = (fn: () => void) => () => {
    if (startupDone) fn();
  };
  Menu.setApplicationMenu(
    buildMenu({
      onNewWindow: whenStarted(() => void createWindow()),
      // A menu click has no renderer context: the season is the focused window's, read once.
      onExport: whenStarted(() => {
        const win = BrowserWindow.getFocusedWindow();
        void windowSeason(win).then((id) => exportDatabase(id, win));
      }),
      onImport: whenStarted(() => {
        const win = BrowserWindow.getFocusedWindow();
        void windowSeason(win).then((id) => importDatabase(id, win));
      }),
      onChooseBackup: whenStarted(() => void chooseBackupDir(BrowserWindow.getFocusedWindow())),
    }),
  );
  // Set before the first window, which shows before the server starts: on Windows a window
  // presented before setApplicationMenu wears Electron's English default menu until it swaps.
  // `app.dock` is undefined off macOS, so `?.` is the platform branch (the argument too).
  app.dock?.setMenu(buildDockMenu({ onNewWindow: whenStarted(() => void createWindow()) }));

  // The three-way decision and its reasons live in activatePlan (WP-67, WP-67b); the event's
  // `hasVisibleWindows` argument is deliberately not read. Registered before the first window,
  // which is closable during the whole server start: creating queues until startup ends,
  // restoring works throughout (PR144-03).
  app.on('activate', () => {
    const plan = activatePlan(BrowserWindow.getAllWindows());
    if (plan.create) {
      if (startupDone) void createWindow();
      else windowRequested = true;
    }
    // Which one ends up frontmost is macOS's call.
    for (const w of plan.restore) w.restore();
  });

  // The window first, the server second, so the launch shows a cream window within ~0.4 s
  // instead of seconds of bare desktop (docs/DECISIONS.md „… cream is the honest first frame").
  const { win, isSecondary } = openWindow();

  if (!isDev) {
    try {
      // The chores gate on serverReady too. The window goes in so a slow start can be shown
      // in it (WP-72).
      serverReady = startServer(win);
      await serverReady;
    } catch (err) {
      // The user chose „Beenden" in the wait dialog: exit on their answer, no second dialog.
      if (err instanceof StartupAbandoned) {
        app.exit(1);
        return;
      }
      // A hard failure (unresolvable import, corrupt asar), for which a reinstall really is the
      // advice — slow starts never land here. Logged, since nothing reaches the console tee,
      // and answered, or the cream window would hang unexplained (ELP-06).
      logMain({ level: 'error', event: 'server-start-failed', ...errorFields(err) });
      await messageBox(win, {
        type: 'error',
        message: 'Auftakt konnte nicht gestartet werden.',
        detail: `${(err as Error).message}\n\nBitte die App erneut öffnen. Bleibt der Fehler bestehen, hilft eine Neuinstallation.`,
      });
      app.exit(1);
      return;
    }
  }

  await loadWindow(win, isSecondary);
  startupDone = true;
  // Answer a request queued during startup — unless the first window is still there to
  // absorb it, which would make this a window nobody asked for.
  if (windowRequested && BrowserWindow.getAllWindows().length === 0) void createWindow();

  // The renderer normally releases the chores. A crashed or wedged one must not cost the
  // backup, and its launch still needs a boot line, since its own report died with it.
  if (!isDev)
    setTimeout(() => {
      if (!bootReported)
        writeBootReport(
          app.getPath('userData'),
          { outcome: 'no-report', why: 'fallback-8s' },
          app.getVersion(),
        );
      void runStartupChores();
    }, 8000);
});

/** Longest a quit will wait on the startup chores it just released. */
const QUIT_CHORES_MS = 5000;

app.on('window-all-closed', () => {
  if (process.platform === 'darwin') return;
  // A window closed before the boot settled would quit before the 8 s fallback releases the
  // chores, silently skipping the launch's backup. So release them here and let them settle
  // first (usually already settled), capped so a wedged server cannot block the exit.
  quitting = true;
  let cap: NodeJS.Timeout;
  // finally, not then: reportBackupProblem is async and may throw, rejecting the race, and the
  // quit must happen regardless.
  void Promise.race([
    runStartupChores(),
    new Promise((resolve) => {
      cap = setTimeout(resolve, QUIT_CHORES_MS);
    }),
  ]).finally(() => {
    clearTimeout(cap);
    // Unless a relaunch took the instance back meanwhile (see second-instance).
    if (quitting) app.quit();
  });
});

// Preload bridge → main. React never touches Electron APIs directly.
ipcMain.handle('open-external', (_e, url: string) => openExternalSafely(url));
// The renderer sends its own pin; the dialogs belong to the sender's window (PR50-14).
ipcMain.handle('export-db', (e, seasonId: unknown) =>
  exportDatabase(asSeasonId(seasonId), BrowserWindow.fromWebContents(e.sender)),
);
ipcMain.handle('import-db', (e, seasonId: unknown) =>
  importDatabase(asSeasonId(seasonId), BrowserWindow.fromWebContents(e.sender)),
);
ipcMain.handle('choose-backup-dir', (e) => chooseBackupDir(BrowserWindow.fromWebContents(e.sender)));
// The sender's window is the page rendered and the dialog's parent — never liveWindow() (PR50-03).
ipcMain.handle('save-pdf', (e, title: unknown) =>
  savePdf(title, BrowserWindow.fromWebContents(e.sender)),
);
ipcMain.handle('get-version', () => app.getVersion());
ipcMain.handle('check-updates', (_e, refresh: boolean) => checkForUpdates(refresh));
// The sender's window gets the download progress (WP-60).
ipcMain.handle('install-update', (e) =>
  downloadAndInstallUpdate(BrowserWindow.fromWebContents(e.sender)),
);
// No argument: the path is derived from userData, and the renderer gets finished text (X-02).
ipcMain.handle('get-diagnostics', async () => ({
  ...bootDiagnostics(app.getPath('userData')),
  system: systemLine(await collectSystemFacts({ gpu: false })),
}));
// Takes arguments; see saveDiagnostics for why that is safe.
ipcMain.handle('save-diagnostics', (_e, ref: unknown, report: unknown) =>
  saveDiagnostics(ref, report),
);

/**
 * Lines all windows of one run may add to the log (WP-69e). A re-rendering error or a failing
 * poll repeats hundreds of times a minute; `client/src/lib/logEvent.ts` throttles too, but a
 * wedged renderer cannot be relied on. 200 of the 500 kept lines leaves the rest readable.
 */
const RENDERER_LOG_BUDGET = 200;
/** Accepted renderer lines this run, and — at `RENDERER_LOG_BUDGET + 1` — the mute latch. */
let rendererLines = 0;

/**
 * One line from a window. This handler decides *whether* a line is written, `appLog.ts` what it
 * may hold. A non-object payload is dropped without a marker line: the renderer could send them
 * in a loop.
 */
ipcMain.handle('log-event', (_e, payload: unknown) => {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
  if (rendererLines >= RENDERER_LOG_BUDGET) {
    // Logged once, not per dropped line.
    if (rendererLines === RENDERER_LOG_BUDGET) {
      rendererLines += 1;
      logRenderer({
        level: 'warn',
        event: 'renderer-log-muted',
        msg: `${RENDERER_LOG_BUDGET} renderer lines this run — further ones are dropped until restart`,
      });
    }
    return;
  }
  rendererLines += 1;
  logRenderer(payload as Record<string, unknown>);
});
/** Whether any renderer settle arrived, so the 8 s fallback can log its absence. */
let bootReported = false;
// From the boot overlay's single exit path, not from React. Does not return the chores'
// promise: nobody awaits this reply. Every settle writes a line — a season switch's reload
// logging `skip / warm` is the log proving the reload.
ipcMain.handle('boot-settled', (_e, report: unknown) => {
  bootReported = true;
  if (!isDev) writeBootReport(app.getPath('userData'), report, app.getVersion());
  // The trace's subject is over; 750 ms catches the reveal's last frames and the chores
  // starting, and usually beats the user's quit.
  if (stopBootTrace) {
    const stop = stopBootTrace;
    setTimeout(() => void stop(), 750);
  }
  void runStartupChores();
});

/**
 * A boot abandoned before the overlay settled still gets a log line — the 8 s fallback's timer
 * dies with the process, and macOS never takes window-all-closed. Synchronous, latched by
 * bootReported. before-quit also holds the quit until a trace write lands (nulling the handle
 * first so the re-entrant quit passes), since a multi-MB stopRecording loses to teardown.
 */
function writeAbandonedBootLine() {
  if (bootReported || isDev) return;
  bootReported = true;
  writeBootReport(app.getPath('userData'), { outcome: 'no-report', why: 'quit' }, app.getVersion());
}
app.on('before-quit', (e) => {
  writeAbandonedBootLine();
  if (stopBootTrace) {
    const stop = stopBootTrace;
    stopBootTrace = null;
    e.preventDefault();
    void stop().finally(() => app.quit());
  }
});
// A traced launch runs from a terminal (open -a drops env) and ends in Ctrl-C, which never
// reaches before-quit. Same bookkeeping, explicit exit.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    writeAbandonedBootLine();
    const stop = stopBootTrace;
    stopBootTrace = null;
    if (stop) void stop().finally(() => app.exit(0));
    else app.exit(0);
  });
}
