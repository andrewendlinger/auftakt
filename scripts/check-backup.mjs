/**
 * Regression guard for the backup/import path (WP-D): boots the real server against a throwaway
 * data dir and drives /api/backup over HTTP. The Electron half — dialogs, relaunch, the Windows
 * crash — stays in docs/BACKUP-TESTING.md. Standalone by decision (docs/DECISIONS.md „No test
 * framework — REVERSED"): a backup is a directory of real files from a real server, so nothing
 * here is to be ported into Vitest.
 *
 *   npm run check:backup
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCheck } from './lib/check.mjs';
import { fetch, request } from './lib/http.mjs';
import { requireFreePorts } from './lib/ports.mjs';
import { group } from './lib/server.mjs';
import { openDb, pragma } from './lib/sqlite.mjs';
import { waitUntil } from './lib/wait.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PORT = 4319; // not 4317: never collide with a dev server the user has running
const api = (p) => `http://localhost:${PORT}/api/${p}`;

/** Refuse to run when something already holds :4319 (see `lib/ports.mjs`). */
await requireFreePorts(
  [PORT],
  (port) =>
    `FAIL  Port ${port} ist belegt — vermutlich ein übrig gebliebener Server aus einem\n` +
    `      früheren Lauf. Dieser Lauf würde gegen dessen (gelöschtes) Datenverzeichnis\n` +
    `      prüfen und mit „no such table“ scheitern.\n` +
    `      Beenden mit:  lsof -ti tcp:${port} | xargs kill`,
  // Only IPv4: what answers on :4319 is an Express, which binds `127.0.0.1`.
  { hosts: ['127.0.0.1'] },
);

const dataDir = mkdtempSync(join(tmpdir(), 'auftakt-check-'));
const workDir = mkdtempSync(join(tmpdir(), 'auftakt-work-'));
const backupDir = join(workDir, 'backups');
mkdirSync(backupDir, { recursive: true });

const { check, count } = createCheck();

/**
 * `any`, as in `lib/http.mjs`: narrowing would restate the response shapes this script checks.
 * @returns {Promise<{ status: number, body: any }>}
 */
async function post(path, body) {
  return request(api(path), { method: 'POST', body: body ?? {} });
}

// The temp dirs go with the group; `shutdown` waits for it first, since the server re-creates its
// data dir on the next registry write.
const { adopt, shutdown } = group({
  graceMs: 2000,
  cleanup: () => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  },
});

adopt(
  spawn('npm', ['--prefix', 'server', 'run', 'dev'], {
    cwd: root,
    env: { ...process.env, AUFTAKT_DATA_DIR: dataDir, AUFTAKT_PORT: String(PORT) },
    stdio: 'ignore',
    shell: true,
    // Own process group, so the kill can signal the whole tree at once. Windows has no
    // groups — it gets the taskkill branch instead, and `detached` there opens a console window.
    detached: process.platform !== 'win32',
  }),
);

/** Live pages below the root: the root exists in every season, so it proves nothing. */
const CONTENT = 'parent_id IS NOT NULL AND deleted_at IS NULL';

/**
 * Hang one Künstler page under a season's root, through the API.
 * @param {string} name
 * @param {number} [season] pins the request to that season, as a window does
 */
async function plantPage(name, season) {
  const headers = season ? { 'x-auftakt-season': String(season) } : undefined;
  const pages = (await request(api('pages'), { headers })).body;
  const types = (await request(api('types'), { headers })).body;
  const r = await request(api('pages'), {
    method: 'POST',
    headers,
    body: { type_id: types.find((t) => t.key === 'kuenstler').id, parent_id: pages.find((p) => p.parent_id === null).id, name },
  });
  if (!r.ok) throw new Error(`plantPage ${name} → ${r.status} ${JSON.stringify(r.body)}`);
}

/** Count rows in a snapshot on disk — the whole point is that copies are not empty. */
function rows(path, table, where = '') {
  const db = openDb(path, { readonly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`).get().n;
  } finally {
    db.close();
  }
}

await waitUntil(() => fetch(api('health')).then((r) => r.ok), {
  timeoutMs: 30_000,
  intervalMs: 250,
  onTimeout: () => 'Server kam nicht hoch',
});
console.log('\nBackup & Import\n');

// --- fixtures: two seasons, both with data, the active one's last write via the API ---
await post('backup/dir', { dir: backupDir });
await plantPage('Aktive Saison Künstlerin');
// Through the server's own connection, so it sits in the WAL when the backup runs.
const MARKER = [{ value: 'wal', label: 'Aktive Saison', color: '#e2e8f0' }];
await request(api('settings'), { method: 'PATCH', body: { link_categories: MARKER } });
const second = (await post('seasons', { label: 'Zweite Saison' })).body;
await plantPage('Zweite Saison Künstler', second.id);

// A hand-installed announcement (WP-63): it lives only in `seasons.json`, written by no route, so
// its survival in backups is asserted here. Written directly, the way the real one is.
{
  const reg = JSON.parse(readFileSync(join(dataDir, 'seasons.json'), 'utf8'));
  reg.announcements = [{ id: 'testfest', title: 'Testfest', body: 'Eine Zeile.', date: '03-14' }];
  reg.announcementsSeen = { version: '0.0.1', ids: { testfest: '2027-03-14' } };
  writeFileSync(join(dataDir, 'seasons.json'), JSON.stringify(reg, null, 2));
}

// --- [1a] a backup covers every season, and the copies are not empty ---
const backup = await post('backup', { dir: backupDir });
const point = backup.body.dir;
check('backup writes a dated restore point', existsSync(point ?? ''), point);
check('restore point holds seasons.json', existsSync(join(point, 'seasons.json')));

const seasons = /** @type {any} */ (await (await fetch(api('seasons'))).json()).seasons;
check('restore point holds every season', seasons.every((s) => existsSync(join(point, s.file))), `${seasons.length} Saisons`);
for (const s of seasons) {
  const n = rows(join(point, s.file), 'pages', CONTENT);
  check(`  ${s.file} contains rows`, n > 0, `${n} pages`);
}
{
  const n = rows(join(point, 'auftakt.db'), 'settings', `key = 'link_categories' AND value = '${JSON.stringify(MARKER)}'`);
  check('  the active season\'s last API write is in its copy (WAL captured)', n === 1, `${n}`);
}

// The registry copy must be the registry, not just a file of that name: the landing content,
// season terms and announcements (WP-63) are only as safe as this copy.
{
  const copied = JSON.parse(readFileSync(join(point, 'seasons.json'), 'utf8'));
  check(
    'the copied registry carries the announcements',
    copied.announcements?.[0]?.id === 'testfest',
    JSON.stringify(copied.announcements),
  );
  check(
    '…and what has already been seen, so a restore does not replay it',
    copied.announcementsSeen?.ids?.testfest === '2027-03-14' && copied.announcementsSeen?.version === '0.0.1',
    JSON.stringify(copied.announcementsSeen),
  );
}

// --- [1c] the folder explains itself: sub-folders, README, MANIFEST (WP-41) ---
// These files are the deliverable. The CRLF/BOM assertions are load-bearing: without them Notepad
// shows the customer's README as one line of mojibake.
check(
  'restore points live under backups/',
  (point ?? '').startsWith(join(backupDir, 'backups') + sep),
  point,
);

/**
 * Read a file the app wrote for the customer, asserting the Windows encoding it needs. Existence
 * first, so a missing file is one red line, not an ENOENT that takes the rest down.
 */
function windowsDoc(name, path) {
  if (!existsSync(path)) {
    check(`${name} exists`, false, path);
    return '';
  }
  const raw = readFileSync(path);
  check(`${name} exists`, raw.length > 0, path);
  check(`  ${name} starts with a UTF-8 BOM`, raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf);
  const text = raw.toString('utf8');
  check(`  ${name} uses CRLF line endings`, text.includes('\r\n') && !/[^\r]\n/.test(text));
  check(`  ${name} survived the umlauts`, text.includes('ä') || text.includes('ö') || text.includes('ü'));
  return text;
}

const readme = windowsDoc('README.txt', join(backupDir, 'README.txt'));
check('README explains the restore (data dir + the -wal trap)', /%APPDATA%/.test(readme) && /-wal/.test(readme));
check('README does not mention flat backups it has none of', !readme.includes('auftakt-<Zeitstempel>.db'));
// WP-70 (F8): nothing has imported yet, so the README must not name a pre-import/ folder. The
// premise is asserted too, so this cannot pass because the fixture changed.
check(
  'README does not name a pre-import folder it has none of',
  !existsSync(join(backupDir, 'pre-import')) && !readme.includes('pre-import'),
);
// Step 5 names the data directory outright (WP-68). Only this platform's rendering is reachable
// here; the other is in client/src/lib/backupDocs.test.ts.
check('README names this machine’s data directory', readme.includes(dataDir), dataDir);

const manifest = windowsDoc('MANIFEST.txt', join(point, 'MANIFEST.txt'));
// The manifest's point: the season NAME, which file names cannot carry. Compared as strings — a
// label may contain regex metacharacters.
for (const s of seasons) {
  const line = manifest.split('\r\n').find((l) => l.includes(s.file));
  check(`  MANIFEST names ${s.file} → „${s.label}“`, (line ?? '').includes(`=  ${s.label}`), line);
}
check('MANIFEST names the app version', /App-Version: \S+/.test(manifest));

// --- [1d] a vanished backup folder is refused, not silently recreated (WP-65) ---
// A `mkdir -p` here recreated a renamed or unplugged folder empty, so the startup backup's error
// dialog never fired („es kam nie eine Warnung").
{
  const ghostRoot = join(workDir, 'weg');
  const ghost = join(ghostRoot, 'auftakt-backups');
  const missing = await post('backup', { dir: ghost });
  check('a vanished backup folder is refused', missing.status >= 400, `${missing.status} ${missing.body.error ?? ''}`);
  check('the refusal names the folder', (missing.body.error ?? '').includes(ghost), missing.body.error);
  check('a vanished backup folder is NOT recreated (the old bug)', !existsSync(ghostRoot), ghostRoot);

  // The trap: the picker can create the folder, so the first backup goes into an empty one. Only
  // the *configured* folder's existence may be checked.
  const fresh = join(workDir, 'frisch-gewaehlt');
  mkdirSync(fresh);
  const first = await post('backup', { dir: fresh });
  check(
    'a first backup into a brand-new empty folder still runs',
    first.status === 200 && existsSync(first.body.dir ?? ''),
    first.body.error ?? first.body.dir,
  );

  // A file where the folder is expected: the message names the cause, not a raw EEXIST.
  const notADir = join(workDir, 'kein-ordner');
  writeFileSync(notADir, 'not a folder');
  const refused = await post('backup', { dir: notADir });
  check(
    'a file in place of the backup folder is refused',
    refused.status >= 400 && /Datei/.test(refused.body.error ?? ''),
    `${refused.status} ${refused.body.error ?? ''}`,
  );
}

// --- [1b] the backup folder is season-independent (WP-39) ---
// It lived in the active season's settings, so switching season silently turned backups off.
// Switching must change nothing about the folder.
{
  await post('backup/prompted'); // what Electron does once the first-run prompt was answered
  await post(`seasons/${second.id}/activate`);
  const status = /** @type {any} */ (await (await fetch(api('backup/status'))).json());
  check('a season switch keeps the backup folder', status.backupDir === backupDir, status.backupDir);
  check('a season switch keeps the prompt answered', status.prompted === true);
  const fromOtherSeason = await post('backup', {}); // no dir in the body: the server must find it
  check(
    'a backup still runs from the other season',
    fromOtherSeason.status === 200 && existsSync(fromOtherSeason.body.dir ?? ''),
    fromOtherSeason.body.error ?? fromOtherSeason.body.dir,
  );
  await post('seasons/1/activate');
}

// --- import validation: nothing is destroyed by a bad file ---
const junk = join(workDir, 'not-a-db.db');
mkdirSync(dirname(junk), { recursive: true });
await import('node:fs').then((fs) => fs.writeFileSync(junk, 'this is not sqlite'));
const junkCheck = await post('backup/import/check', { path: junk });
check('a non-SQLite file is rejected', junkCheck.body.ok === false, junkCheck.body.error);

const foreign = join(workDir, 'foreign.db');
{
  const db = openDb(foreign);
  db.exec('CREATE TABLE something_else (id INTEGER PRIMARY KEY)');
  db.close();
}
const foreignCheck = await post('backup/import/check', { path: foreign });
check('a non-Auftakt SQLite file is rejected', foreignCheck.body.ok === false, foreignCheck.body.error);

const before = rows(join(dataDir, seasons.find((s) => s.id === 1).file), 'pages', CONTENT);
const rejected = await post('backup/import', { path: foreign });
check('rejected import returns an error', rejected.status === 400, rejected.body.error);
check(
  'rejected import leaves the database untouched',
  rows(join(dataDir, seasons.find((s) => s.id === 1).file), 'pages', CONTENT) === before,
);

// --- [2a] a real import replaces the data instead of corrupting it ---
// Larger than the live DB on purpose: that shape left a stale WAL replaying over the import
// ("database disk image is malformed").
const incoming = join(workDir, 'incoming.db');
{
  const db = openDb(incoming);
  // sqlite_sequence is maintained by SQLite itself and cannot be created by hand.
  const schema = openDb(join(dataDir, seasons[0].file), { readonly: true })
    .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.sql)
    .join(';\n');
  db.exec(schema);
  // The page types and the root come from the live season; the 2000 pages hang under that root.
  db.prepare('ATTACH DATABASE ? AS live').run(join(dataDir, seasons[0].file));
  db.exec('INSERT INTO page_types SELECT * FROM live.page_types; INSERT INTO pages SELECT * FROM live.pages WHERE parent_id IS NULL;');
  db.exec('DETACH DATABASE live');
  const ins = db.prepare(
    `INSERT INTO pages (type_id, parent_id, name, notes)
     VALUES ((SELECT id FROM page_types WHERE key = 'kuenstler'), (SELECT id FROM pages WHERE parent_id IS NULL), ?, ?)`,
  );
  // One transaction, not 2000 commits with an fsync each: on a slow CI disk those took 6.5 s.
  db.exec('BEGIN');
  for (let i = 0; i < 2000; i++) ins.run(`Importiert ${i}`, 'x'.repeat(300));
  db.exec('COMMIT');
  // One long-expired page in the trash (see [2c]); marked rather than added, so 2000 still holds.
  const batch = db.prepare(
    `INSERT INTO trash_batches (at, root_table, root_id) VALUES (datetime('now', 'localtime', '-60 days'), 'pages', 0)`,
  ).run().lastInsertRowid;
  db.prepare(
    `UPDATE pages SET deleted_at = datetime('now', 'localtime', '-60 days'), del_batch = ? WHERE name = ?`,
  ).run(batch, 'Importiert 0');
  db.close();
}

const imported = await post('backup/import', { path: incoming });
check('import succeeds', imported.status === 200, imported.body.error ?? '');
check('pre-import backup was written', existsSync(imported.body.backup ?? ''), imported.body.backup);
check(
  'pre-import backup is NOT empty (the old bug)',
  existsSync(imported.body.backup) && rows(imported.body.backup, 'pages', CONTENT) === before,
  existsSync(imported.body.backup ?? '') ? `${rows(imported.body.backup, 'pages', CONTENT)} pages` : 'fehlt',
);

const activePath = join(dataDir, seasons.find((s) => s.id === 1).file);
check('no stale -wal survives the import', !existsSync(`${activePath}-wal`));
check('no stale -shm survives the import', !existsSync(`${activePath}-shm`));

// The decisive one: reopen exactly as getDb() would on the next launch.
try {
  const db = openDb(activePath);
  const integrity = pragma(db, 'integrity_check')[0].integrity_check;
  const n = db.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id IS NOT NULL').get().n;
  db.close();
  check('reopens cleanly after import', integrity === 'ok', integrity);
  check('reopened database holds the IMPORTED rows', n === 2000, `${n} pages`);
} catch (err) {
  check('reopens cleanly after import', false, err.message);
}

check(
  'pre-import backup lands under pre-import/ in the backup folder',
  (imported.body.backup ?? '').startsWith(join(backupDir, 'pre-import') + sep),
  imported.body.backup,
);

// A pre-import folder is a restore point, so it carries what the README promises one carries
// (WP-68). Asserted on the folder the import reported, not a rebuilt path.
{
  const preDir = dirname(imported.body.backup ?? '');
  check('a pre-import folder carries seasons.json', existsSync(join(preDir, 'seasons.json')));
  const manifest = join(preDir, 'MANIFEST.txt');
  check('a pre-import folder carries MANIFEST.txt', existsSync(manifest));
  if (existsSync(manifest)) {
    const text = readFileSync(manifest, 'utf8');
    // The label, and exactly one season: an import replaces exactly one.
    const dbLines = text.split('\r\n').filter((l) => /\.db\s+=\s+/.test(l));
    check('…naming the one database the import replaced', dbLines.length === 1, dbLines.join(' | '));
    check(
      '…with the season label, not just the file name',
      dbLines.length === 1 && /=\s+\S/.test(dbLines[0]),
      dbLines[0],
    );
    check('…and the registry line, since seasons.json is in there', /seasons\.json\s+=/.test(text));
  }
}

// --- [2c] the first request after an import must not purge the imported trash ---
// getDb() purges expired trash on a season's first request-context open (PR50-07), and the import
// evicts the pooled handle — so the next request purged the rows a user imports an old backup to
// recover. skipPurgeOnOpen disarms exactly that one open.
await fetch(api('settings')); // the first request-context open of the imported file
check(
  'an import survives the first request with its trash intact',
  rows(activePath, 'pages', 'deleted_at IS NOT NULL') === 1,
  `${rows(activePath, 'pages', 'deleted_at IS NOT NULL')} im Papierkorb`,
);

// --- [2b] a failing copy must not destroy the live database (DBW-04) ---
// A copy dying halfway (ENOSPC/EIO/EACCES) must leave the live file intact. A read-only data dir
// makes the staged copy fail at exactly that point.
if (process.platform === 'win32' || process.getuid?.() === 0) {
  console.log('  ..   failing-copy case skipped (needs POSIX permissions as a non-root user)');
} else {
  // The folder lives in the registry (WP-39), which an import does not touch — asserted rather
  // than re-set. It doubles as the request that leaves an open connection before the chmod.
  const survived = /** @type {any} */ (await (await fetch(api('backup/status'))).json()).backupDir;
  check('an import leaves the backup folder configured', survived === backupDir, survived);
  // Likewise the announcement state (WP-63), or an import would replay every dismissed one.
  const feed = /** @type {any} */ (await (await fetch(api('announcements'))).json());
  check('an import leaves the announcement state alone', feed.version === '0.0.1', String(feed.version));
  const intact = rows(activePath, 'pages');
  chmodSync(dataDir, 0o500);
  let failed;
  try {
    failed = await post('backup/import', { path: incoming });
  } finally {
    chmodSync(dataDir, 0o700);
  }
  check('a failing copy reports an error', failed.status === 400, failed.body.error);
  const after = rows(activePath, 'pages');
  check('a failing copy leaves the database intact', after === intact, `${after} pages`);
  check('a failing copy leaves no staged file behind', !existsSync(`${activePath}.import-tmp`));
  try {
    const db = openDb(activePath);
    const integrity = pragma(db, 'integrity_check')[0].integrity_check;
    db.close();
    check('database still reopens after a failing import', integrity === 'ok', integrity);
  } catch (err) {
    check('database still reopens after a failing import', false, err.message);
  }
}

// --- [2d] an import must not resurrect a vanished backup folder (WP-65) ---
// The other door: the pre-import copy went through the same mkdir -p and recreated the folder
// the startup backup had just refused. It falls back to the data dir instead.
{
  const ghost = join(workDir, 'weg-beim-import');
  mkdirSync(ghost);
  await post('backup/dir', { dir: ghost }); // configured while it existed…
  rmSync(ghost, { recursive: true, force: true }); // …and renamed away while the app was closed
  const rescued = await post('backup/import', { path: incoming });
  check('an import still runs with the backup folder gone', rescued.status === 200, rescued.body.error ?? '');
  check('…and does not recreate it (the old bug)', !existsSync(ghost), ghost);
  check(
    '…while the safety copy lands beside the database',
    (rescued.body.backup ?? '').startsWith(`${activePath}.pre-import-`) && rescued.body.backup.endsWith('.bak'),
    rescued.body.backup,
  );
  check(
    '…and holds the data it is supposed to rescue',
    existsSync(rescued.body.backup ?? '') && rows(rescued.body.backup, 'pages', CONTENT) > 0,
    existsSync(rescued.body.backup ?? '') ? `${rows(rescued.body.backup, 'pages', CONTENT)} pages` : 'fehlt',
  );
  await post('backup/dir', { dir: backupDir }); // back to the real folder for what follows
}

// --- pruning keeps the newest KEEP restore points and drops the oldest, and the old flat
//     layout is migrated into the sub-folders on the way (WP-41) ---
// Fixtures at the TOP level, the pre-WP-41 shape, so this doubles as the migration test: one pool
// of 30 per kind must come out, in the sub-folder.
const folders = (prefix, dir = backupDir) =>
  existsSync(dir)
    ? readdirSync(dir).filter((f) => f.startsWith(`${prefix}-`) && statSync(join(dir, f)).isDirectory())
    : [];
const points = () => folders('auftakt', join(backupDir, 'backups'));
for (let d = 1; d <= 33; d++) mkdirSync(join(backupDir, `auftakt-2020-01-${String(d).padStart(2, '0')}-00-00-00`));
// Pre-import snapshots were never pruned at all, so the folder grew with every import (DBW-12).
for (let d = 1; d <= 33; d++) mkdirSync(join(backupDir, `pre-import-2020-01-${String(d).padStart(2, '0')}-00-00-00`));
// The newest fixture survives the 30-cap, so it is the one whose contents must come along.
writeFileSync(join(backupDir, 'auftakt-2020-01-33-00-00-00', 'seasons.json'), '{"seasons":[]}');
const legacy = join(backupDir, 'auftakt-2019-01-01-00-00-00.db');
await import('node:fs').then((fs) => fs.writeFileSync(legacy, 'legacy flat backup'));

// A renamed „Saison" must reach README and MANIFEST too (WP-68); renamed before this run, since
// the README is rewritten on every one.
await fetch(api('seasons/terms'), {
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ season: 'Festival', seasonPlural: 'Festivals' }),
});

const renamedRun = await post('backup', { dir: backupDir });
{
  const renamed = readFileSync(join(backupDir, 'README.txt'), 'utf8');
  check(
    'the README uses the word the user picked for a season',
    renamed.includes('je Festival') && !/Saison/.test(renamed),
    renamed.match(/.*Saison.*/)?.[0],
  );
  const renamedManifest = readFileSync(join(renamedRun.body.dir, 'MANIFEST.txt'), 'utf8');
  check(
    '…and so does the MANIFEST',
    renamedManifest.includes('Diese Festivals sind gesichert:'),
    // Index 5, not 4: 0 title, 1 rule, 2 blank, 3 App-Version, 4 blank,
    // 5 „Diese … sind gesichert:".
    renamedManifest.split('\r\n')[5],
  );
}

const preImport = folders('pre-import', join(backupDir, 'pre-import'));
check('pruning caps pre-import snapshots at 30', preImport.length === 30, `${preImport.length} übrig`);
check('pruning drops the oldest pre-import snapshot first', !preImport.includes('pre-import-2020-01-01-00-00-00'));
const kept = points();
check('pruning caps restore points at 30', kept.length === 30, `${kept.length} übrig`);
check('pruning drops the oldest first', !kept.includes('auftakt-2020-01-01-00-00-00'));
check('pruning keeps the newest', kept.includes(kept.slice().sort().reverse()[0]));
check('legacy flat backups are left alone', existsSync(legacy));
check(
  'the old top level keeps no dated folders',
  folders('auftakt').length === 0 && folders('pre-import').length === 0,
  readdirSync(backupDir).join(', '),
);
check(
  'a migrated restore point arrives with its contents',
  existsSync(join(backupDir, 'backups', 'auftakt-2020-01-33-00-00-00', 'seasons.json')),
);
// The other half of the F8 pair: by now there is a flat backup and a pre-import/ folder, so both
// conditionals must switch on.
{
  const rewritten = readFileSync(join(backupDir, 'README.txt'), 'utf8');
  check('the README explains the flat backups once they exist', rewritten.includes('auftakt-<Zeitstempel>.db'));
  check(
    'the README names the pre-import folder once it exists',
    existsSync(join(backupDir, 'pre-import')) && rewritten.includes('pre-import'),
  );
}

/* ---------- the WP-39 adoption migration, without a server ---------- */

/**
 * Run a snippet against `server/src/db.ts` in its own data dir, no server: the states worth testing
 * are ones only an older build could produce. A .mts file, since `tsx -e` rejects top-level await.
 */
function runAgainstDb(body) {
  const dir = mkdtempSync(join(tmpdir(), 'auftakt-adopt-'));
  const scriptPath = join(dir, 'adopt.mts');
  const importPath = join(root, 'server/src/db.ts');
  writeFileSync(
    scriptPath,
    `process.env.AUFTAKT_DATA_DIR = ${JSON.stringify(dir)};\n` +
      `const db = await import(${JSON.stringify(importPath)});\n` +
      `const { getDb, closeDb, setSetting, createSeason, activateSeason, adoptLegacyBackupConfig, getBackupConfig, setBackupDir } = db;\n` +
      `${body}\n`,
  );
  const out = spawnSync(join(root, 'server/node_modules/.bin/tsx'), [scriptPath], {
    encoding: 'utf8',
    env: process.env,
    cwd: join(root, 'server'),
  });
  const line = (out.stdout || '').split('\n').find((l) => l.startsWith('@@'));
  rmSync(dir, { recursive: true, force: true });
  return line ? JSON.parse(line.slice(2)) : { harnessError: (out.stderr || out.stdout || '').slice(-400) };
}

// The state a real installation was found in: folder set under season 1, then a second season
// active with first_run_done from a pre-ELP-05 build — no folder, no prompt, no backup.
{
  const r = runAgainstDb(`
    setSetting(getDb(), 'backup_dir', '/tmp/kunden-backups');
    closeDb();
    const s = createSeason('Allgemein');
    activateSeason(s.id);
    setSetting(getDb(), 'first_run_done', '1');   // pre-ELP-05: marked without a folder saved
    closeDb();
    const broken = getBackupConfig();
    adoptLegacyBackupConfig();
    const repaired = getBackupConfig();
    setBackupDir('/tmp/spaeter-geaendert');       // a later user choice must survive
    adoptLegacyBackupConfig();
    const stable = getBackupConfig();
    console.log('@@' + JSON.stringify({ broken, repaired, stable }));
  `);
  if (r.harnessError) {
    check('adoption harness ran', false, r.harnessError);
  } else {
    check('before adoption the folder is invisible', r.broken.dir === '', r.broken.dir);
    check(
      'adoption lifts the folder out of the inactive season',
      r.repaired.dir === '/tmp/kunden-backups',
      r.repaired.dir,
    );
    check('adoption marks the prompt as answered', r.repaired.prompted === true);
    check('adoption does not re-run over a later choice', r.stable.dir === '/tmp/spaeter-geaendert', r.stable.dir);
  }
}

// The other half: prompted, but no folder anywhere. The flag is re-derived from what was adopted,
// or the prompt would stay dead.
{
  const r = runAgainstDb(`
    setSetting(getDb(), 'first_run_done', '1');   // marked, but nothing was ever saved
    closeDb();
    adoptLegacyBackupConfig();
    console.log('@@' + JSON.stringify({ cfg: getBackupConfig() }));
  `);
  if (r.harnessError) {
    check('dead-prompt harness ran', false, r.harnessError);
  } else {
    check('a prompt marked without a folder is reset', r.cfg.prompted === false && r.cfg.dir === '', JSON.stringify(r.cfg));
  }
}

console.log(`\n${count.failures === 0 ? 'alles ok' : `${count.failures} fehlgeschlagen`}\n`);
await shutdown(count.failures === 0 ? 0 : 1);
