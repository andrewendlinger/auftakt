import { Router } from 'express';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  BACKUP_KEEP,
  BACKUP_POINTS_DIR,
  PRE_IMPORT_DIR,
  SCHEMA_VERSION,
  backupDirUnavailable,
  backupStamp,
  dataDir,
  fileSchemaVersion,
  getBackupConfig,
  getDb,
  importIntoCurrentSeason,
  registryPath,
  resolveDbPath,
  seasonFiles,
  seasonTerms,
  setBackupDir,
  setBackupPrompted,
  snapshotDb,
  validateImportCandidate,
} from '../db';
import { appVersion, manifestText, readmeText, writeDoc } from '../lib/backupDocs';

/**
 * Dated folders this app writes into the backup folder, newest first. The millisecond group is
 * optional so pre-DBW-09 folders keep matching: an unmatched folder is never pruned.
 */
function datedFolders(dir: string, prefix: string): string[] {
  if (!existsSync(dir)) return [];
  const pattern = new RegExp(`^${prefix}-\\d{4}-\\d{2}-\\d{2}-\\d{2}-\\d{2}-\\d{2}(?:-\\d{3})?$`);
  return readdirSync(dir)
    .filter((f) => pattern.test(f))
    .filter((f) => statSync(join(dir, f)).isDirectory())
    .sort()
    .reverse();
}

/** Drop everything past the newest BACKUP_KEEP folders with this prefix. */
function pruneDatedFolders(dir: string, prefix: string): void {
  for (const stale of datedFolders(dir, prefix).slice(BACKUP_KEEP)) {
    try {
      rmSync(join(dir, stale), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Move dated folders an older version wrote at the top level down into their sub-folder (WP-41).
 * Self-detecting rather than marker-gated (docs/ARCHITECTURE.md): a folder at the old level *is*
 * the signal. A rename, best-effort per folder — a sync client may hold a handle, so whatever
 * fails stays put and the next launch tries again. Without it, existing folders would sit at the
 * top level for good, out of pruning's reach.
 */
function migrateDatedFolders(backupDir: string, prefix: string, into: string): void {
  // The whole body: this runs after the restore point is written, so a throw (mkdirSync's
  // EPERM/EBUSY, datedFolders' statSync racing the sync client) would report a valid backup as
  // "no backup was written".
  try {
    const stale = datedFolders(backupDir, prefix);
    if (!stale.length) return;
    mkdirSync(into, { recursive: true });
    for (const name of stale) {
      try {
        renameSync(join(backupDir, name), join(into, name));
      } catch {
        /* locked, or a name already down there — leave it and retry next run */
      }
    }
  } catch {
    /* see above — the next run tries again */
  }
}

/**
 * Write one dated restore point holding every season plus the registry, and keep the backup
 * folder explaining itself:
 *
 *   <backupDir>/README.txt
 *   <backupDir>/backups/auftakt-<stamp>/{MANIFEST.txt, seasons.json, auftakt.db, season-2.db, …}
 *   <backupDir>/pre-import/pre-import-<stamp>/<file>.db   (written by the import, pruned here)
 *
 * Every season, each via VACUUM INTO so the copy holds the rows in the WAL. **Inside a restore
 * point everything stays flat with seasons.json's file names** — a restore is a hand copy
 * (docs/BACKUP-TESTING.md case 7). Legacy flat `auftakt-<stamp>.db` files are real backups and
 * already capped, so they are left alone; the README explains them.
 */
export function runBackup(backupDir: string): { dir: string; files: string[] } {
  // In the run, before the `mkdirSync` below, so no second caller can skip it. The route turns
  // the throw into the 500-with-message a read-only folder produces, the shape
  // `reportBackupProblem` surfaces (docs/BACKUP-TESTING.md case 3). The rule lives in db.ts
  // because the import's pre-import copy applies it too.
  const unavailable = backupDirUnavailable(backupDir);
  if (unavailable) throw new Error(unavailable);

  const at = new Date();
  const pointsDir = join(backupDir, BACKUP_POINTS_DIR);
  const preImportDir = join(backupDir, PRE_IMPORT_DIR);
  const target = join(pointsDir, `auftakt-${backupStamp(at)}`);
  mkdirSync(target, { recursive: true });

  const files: string[] = [];
  const labels: Array<{ file: string; label: string }> = [];
  for (const season of seasonFiles()) {
    if (!existsSync(season.path)) continue; // registered but never opened
    snapshotDb(season.path, join(target, season.file));
    files.push(season.file);
    labels.push({ file: season.file, label: season.label });
  }
  const registry = registryPath();
  let registryFile: string | null = null;
  if (existsSync(registry)) {
    registryFile = basename(registry);
    copyFileSync(registry, join(target, registryFile));
    files.push(registryFile);
  }
  // Named from what was actually written: a manifest line for a missing file sends the reader
  // looking for it.
  writeDoc(
    join(target, 'MANIFEST.txt'),
    manifestText({ at, version: appVersion(), seasons: labels, registryFile, terms: seasonTerms() }),
  );

  // Before pruning, or the migrated folders would not be counted and an installation could
  // end up holding 30 in each place.
  migrateDatedFolders(backupDir, 'auftakt', pointsDir);
  migrateDatedFolders(backupDir, 'pre-import', preImportDir);

  pruneDatedFolders(pointsDir, 'auftakt');
  // Pre-import snapshots, pruned on their own count (DBW-12) so heavy importing cannot evict
  // the dated restore points.
  pruneDatedFolders(preImportDir, 'pre-import');

  // Written for the machine it runs on (WP-68): step 1 differs per platform, and the reader
  // should not have to pick a branch first. The other platform follows at the end.
  writeDoc(
    join(backupDir, 'README.txt'),
    readmeText({
      platform: process.platform === 'win32' ? 'windows' : 'mac',
      dataDir: dataDir(),
      terms: seasonTerms(),
      keep: BACKUP_KEEP,
      pointsDir: BACKUP_POINTS_DIR,
      preImportDir: PRE_IMPORT_DIR,
      // Asked, after the migrate/prune above: only an import creates it, and a README naming a
      // missing folder was WP-70 F8. An import does not rewrite the README, so a new folder is
      // named from the next start; its own MANIFEST.txt explains it until then.
      hasPreImportFolder: existsSync(preImportDir),
      hasLegacyFlatFiles: hasLegacyFlatBackups(backupDir),
    }),
  );
  return { dir: target, files };
}

/**
 * Flat `auftakt-<stamp>.db` files from versions before the dated folders — decides whether the
 * README's paragraph on them is written. Matched on the dated shape, not `auftakt-*.db`, so an
 * export saved here (`auftakt-<label>-<stamp>.db`, electron/exportName.ts) is not called a
 * leftover; its label-less fallback is indistinguishable, so the paragraph names both origins.
 */
function hasLegacyFlatBackups(backupDir: string): boolean {
  try {
    return readdirSync(backupDir).some((f) => /^auftakt-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(?:-\d{3})?\.db$/.test(f));
  } catch {
    return false;
  }
}

/**
 * True once the request's season holds anything worth backing up. **A season this build cannot
 * open answers `true`** (WP-R5): `getDb()` throws for a newer build's file, and a 500 here reads
 * to the main process as „no backup folder", silently skipping the startup backup for *every*
 * season (`ensureBackupDir` returns '', nothing reaches `reportBackupProblem`) — the WP-39 failure
 * mode. An unreadable file is no evidence of nothing to protect, and `runBackup` snapshots it raw.
 */
function hasData(): boolean {
  let db;
  try {
    db = getDb();
  } catch {
    return true;
  }
  // The root page exists in every season, so it says nothing about content.
  if (db.prepare('SELECT 1 FROM pages WHERE parent_id IS NOT NULL AND deleted_at IS NULL LIMIT 1').get()) return true;
  return !!db.prepare('SELECT 1 FROM tasks WHERE deleted_at IS NULL LIMIT 1').get();
}

export const backupRouter = Router();

/**
 * What Electron needs to decide whether to prompt for a backup folder on startup. `prompted` is
 * set only after a choice was saved, so a cancelled prompt comes back next launch (ELP-05). Both
 * come from the registry, not the active season (WP-39); `hasData` stays per-season on purpose.
 */
backupRouter.get('/status', (_req, res) => {
  const cfg = getBackupConfig();
  res.json({ backupDir: cfg.dir, hasData: hasData(), prompted: cfg.prompted });
});

backupRouter.post('/prompted', (_req, res) => {
  setBackupPrompted();
  res.json({ ok: true });
});

/**
 * Save the backup folder. Privileged: the main process hands this host path to mkdir/copy/rm, so
 * only a trusted no-Origin local caller may set it — a browser renderer, XSS included, always
 * carries an Origin it cannot forge away.
 */
backupRouter.post('/dir', (req, res) => {
  if (req.headers.origin !== undefined) return res.status(403).json({ error: 'Forbidden' });
  const dir = String((req.body as { dir?: unknown })?.dir ?? '').trim();
  if (!dir) return res.status(400).json({ error: 'Kein Backup-Ordner angegeben.' });
  setBackupDir(dir);
  res.json({ ok: true, dir });
});

backupRouter.post('/', (req, res) => {
  const dir = String((req.body as { dir?: unknown })?.dir ?? getBackupConfig().dir).trim();
  if (!dir) return res.status(400).json({ error: 'Kein Backup-Ordner konfiguriert.' });
  try {
    res.json(runBackup(dir));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/** Export the request's season as a single consistent file (never a raw file copy). */
backupRouter.post('/export', (req, res) => {
  const path = String((req.body as { path?: unknown })?.path ?? '').trim();
  if (!path) return res.status(400).json({ error: 'Kein Zielpfad angegeben.' });
  try {
    snapshotDb(resolveDbPath(), path);
    res.json({ ok: true, path });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Validate a candidate without touching anything — lets the UI warn before confirming. `schema`
 * lets the dialog name the file's and this build's generation (WP-R5): importing an older file
 * migrates it, partly lossily, and the confirmation is the last moment to say so.
 */
backupRouter.post('/import/check', (req, res) => {
  const path = String((req.body as { path?: unknown })?.path ?? '').trim();
  if (!path) return res.status(400).json({ error: 'Keine Datei angegeben.' });
  const problem = validateImportCandidate(path);
  res.json({
    ok: !problem,
    error: problem ?? undefined,
    schema: { file: fileSchemaVersion(path), app: SCHEMA_VERSION },
  });
});

backupRouter.post('/import', (req, res) => {
  const path = String((req.body as { path?: unknown })?.path ?? '').trim();
  if (!path) return res.status(400).json({ error: 'Keine Datei angegeben.' });
  try {
    const backupDir = getBackupConfig().dir;
    res.json(importIntoCurrentSeason(path, backupDir));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});
