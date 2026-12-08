/**
 * The generation 1 → 2 conversion (core v2, SPEC §3), driven in-process against fixture season
 * files: a season built with the frozen v1 code is converted by the real `initDb`, and every
 * promise the conversion makes is asserted on the file it leaves — rows re-homed, layouts
 * translated, batches stamped, snapshot written, a second open a no-op, a failed or killed
 * conversion leaving the file exactly as it was, and the old open path refusing the result.
 *
 * Standalone rather than a block of check:api: it transforms a file, needs no server, and stays
 * put while check:api is rewritten around the page routes.
 *
 *   npm run check:migrate
 *
 * The parent re-runs this file under the server's tsx so it can import the TypeScript it tests;
 * the crash case runs it once more, as a grandchild that is killed mid-conversion.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCheck, MARKERS } from './lib/check.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(REPO, 'server/node_modules/.bin/tsx');
const SRC = join(REPO, 'server/src');

/* ---------- parent: re-run under tsx ---------- */

if (!process.env.MIGRATE_CHECK_CHILD) {
  const r = spawnSync(TSX, [fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, MIGRATE_CHECK_CHILD: 'gate' },
    cwd: join(REPO, 'server'),
  });
  process.exit(r.status ?? 1);
}

// Computed paths, so the scripts' typecheck does not follow them into the server's TypeScript.
const lib = await import(join(SRC, 'lib/sqlite.ts'));
const db2 = await import(join(SRC, 'db.ts'));
const v1 = await import(join(SRC, 'legacy/v1.ts'));
const conv = await import(join(SRC, 'legacy/convertV2.ts'));

/* ---------- grandchild: die in the middle of a conversion ---------- */

if (process.env.MIGRATE_CHECK_CHILD === 'crash') {
  const file = process.env.MIGRATE_CHECK_FILE ?? '';
  // By default after every table is rebuilt and every row written, before the commit: the worst
  // moment for the file. `snapshot` is the worst moment for the way back.
  const at = process.env.MIGRATE_CHECK_STEP ?? 'converted';
  conv.setConversionHookForTests((step) => {
    if (step === at) process.kill(process.pid, 'SIGKILL');
  });
  const db = lib.openDb(file);
  db2.initDb(db, false, { snapshotPath: db2.preV2SnapshotPath(file) });
  console.log('conversion finished — the kill did not happen');
  process.exit(0);
}

/* ---------- the gate ---------- */

const { check, count } = createCheck(MARKERS.narrow);
const tmp = mkdtempSync(join(tmpdir(), 'auftakt-migrate-'));
const rows = (db, sql, ...p) => db.prepare(sql).all(...p);
const one = (db, sql, ...p) => db.prepare(sql).get(...p);
const n = (db, sql, ...p) => Number(one(db, sql, ...p)?.n ?? NaN);
const bytes = (file) => readFileSync(file);
const sameBytes = (a, b) => Buffer.compare(a, b) === 0;
const json = (v) => JSON.stringify(v);

const FRESH = "datetime('now', 'localtime')";
const OLD_TRASH = '2026-01-10 09:00:00';

/**
 * A generation-1 season exercising every rule of the conversion. Built through the frozen v1
 * open path, so it is the shape the last v1 build wrote; rows by raw SQL with explicit ids.
 */
function buildV1Season(file) {
  const db = lib.openDb(file);
  v1.v1InitDb(db, true);
  const lay = (entries) => JSON.stringify(entries);
  const set = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  const add = db.prepare('INSERT INTO settings (key, value, rev) VALUES (?, ?, 3)');
  set.run('Testfest 2026', 'saison');
  db.exec('UPDATE settings SET rev = 2');
  add.run('event_window_days', '30');
  add.run('labels', json([
    { key: 'dash.artists', label: 'Acts' },
    { key: 'project.kicker', label: 'Produktion' },
    { key: 'artist.projekte', label: 'Produktionen' },
    { key: 'landing.notizen', label: 'Merkzettel' },
    { key: 'dash.festival', label: 'Allgemein' },
    // Headings: two renamed, one „renamed" to its own default word, one renamed on a view that goes.
    { key: 'project.kontakte', label: 'Ansprechpartner' },
    { key: 'artist.termine', label: 'Auftritte' },
    { key: 'artist.kontakte', label: 'Künstler-Kontakte' },
    { key: 'artist.stats', label: 'Zahlen' },
  ]));
  // Übersicht: both Termine lists visible (events first), stats hidden, the root's own text.
  add.run('dashboard_layout', lay([
    { key: 'aufmerksamkeit', width: 'full' },
    { key: 'events', width: 'half' },
    { key: 'termine', width: 'half' },
    { key: 'artists', width: 'full' },
    { key: 'tasks', width: 'full' },
    { key: 'stats', width: 'full', hidden: true },
    { key: 'cs1', width: 'half' },
  ]));
  // Künstler Standard: cs3 („Hospitality", also on artist 2 — but the Künstler template has no text
  // slot); `fakten` is dead.
  add.run('artist_layout', lay([
    { key: 'projekte', width: 'half' },
    { key: 'kontakte', width: 'half' },
    { key: 'cs3', width: 'full' },
    { key: 'aufgaben', width: 'full' },
    { key: 'termine', width: 'full' },
    { key: 'links', width: 'full' },
    { key: 'aufmerksamkeit', width: 'full', hidden: true },
    { key: 'fakten', width: 'full' },
  ]));
  // Projekt Standard: cs6 („Technik", also on project 3) names the Projekt template's text slot.
  add.run('project_layout', lay([
    { key: 'cs6', width: 'full' },
    { key: 'kontakte', width: 'half' },
    { key: 'links', width: 'half' },
    { key: 'termine', width: 'full' },
    { key: 'aufgaben', width: 'full' },
  ]));
  add.run('artist_layout_saved', lay([{ key: 'aufgaben', width: 'full' }]));

  db.exec(`
    INSERT INTO artists (id, name, color, notes, sort_order, layout, task_columns) VALUES
      (1, 'Anna', '#123456', 'Notiz A', 1, NULL, '{"comment":false}'),
      (2, 'Bruno', '#888888', NULL, 0, NULL, NULL),
      (3, 'Clara', '#654321', NULL, 0, ${sq(lay([
        { key: 'aufgaben', width: 'full', hidden: true },
        { key: 'kontakte', width: 'full', hidden: true },
        { key: 'projekte', width: 'half' },
        { key: 'cs99', width: 'half' },
        { key: 'cs6', width: 'half' },
      ]))}, NULL);
    INSERT INTO artists (id, name, sort_order, deleted_at) VALUES (4, 'Dora', 2, '${OLD_TRASH}');
    INSERT INTO projects (id, artist_id, code, name, status, description, color, layout) VALUES
      (1, 1, 'A1', 'Alpha', 'In Progress', 'Beschreibung', NULL, NULL),
      (3, 2, 'B1', 'Beta', NULL, NULL, '#00ff00', ${sq(lay([
        { key: 'cs7', width: 'full' },
        { key: 'kontakte', width: 'half' },
        { key: 'links', width: 'half' },
        { key: 'termine', width: 'full' },
        { key: 'aufgaben', width: 'full' },
      ]))}),
      (5, 3, 'C1', 'Gamma', NULL, NULL, NULL, ${sq(lay([
        { key: 'aufgaben', width: 'half' },
        { key: 'kontakte', width: 'half' },
        { key: 'termine', width: 'half' },
        { key: 'links', width: 'full' },
        { key: 'stats', width: 'half' },
      ]))}),
      (7, 1, 'X', 'Weg', NULL, NULL, NULL, NULL);
    DELETE FROM projects WHERE id = 7;
    INSERT INTO projects (id, artist_id, code, name, deleted_at) VALUES (2, 1, 'A2', 'Papierkorb-Projekt', '${OLD_TRASH}');

    INSERT INTO custom_sections (id, artist_id, project_id, name, type, value, sort_order, deleted_at) VALUES
      (1, NULL, NULL, 'Festival-Notiz', 'text', 'root text', 0, NULL),
      (3, 1, NULL, 'Hospitality', 'text', 'A hospitality', 0, NULL),
      (4, 2, NULL, 'hospitality ', 'text', 'B hospitality', 0, NULL),
      (5, 2, NULL, 'Rider', 'links', NULL, 1, NULL),
      (6, NULL, 1, 'Technik', 'text', 'Alpha Technik', 0, NULL),
      (7, NULL, 3, 'Technik', 'text', 'Beta Technik', 0, NULL),
      (8, NULL, 2, 'Ablauf', 'text', 'trashed project text', 0, NULL),
      (9, NULL, 2, 'Pläne', 'links', NULL, 1, NULL),
      (10, 1, NULL, 'Alte Liste', 'links', NULL, 1, '${OLD_TRASH}'),
      (11, NULL, 1, 'Alte Notiz', 'text', 'gone', 1, '${OLD_TRASH}');

    INSERT INTO custom_columns (id, name, type, scope, artist_id, project_id, key, kind) VALUES
      (50, 'Budget', 'number', 'global', NULL, NULL, NULL, 'custom'),
      (51, 'Nur Anna', 'text', 'artist', 1, NULL, NULL, 'custom');
    INSERT INTO custom_columns (id, name, type, kind, deleted_at) VALUES (52, 'Alt', 'text', 'custom', '${OLD_TRASH}');

    INSERT INTO tasks (id, artist_id, project_id, title, custom_values, parent_id, deleted_at) VALUES
      (10, NULL, 1, 'Alpha Aufgabe', '{"50":12}', NULL, NULL),
      (11, NULL, 1, 'Alpha Unteraufgabe', '{}', 10, NULL),
      (12, 1, NULL, 'Unteraufgabe beim Künstler', '{}', 10, NULL),
      (13, NULL, 1, 'Gelöschte Aufgabe', '{}', NULL, '${OLD_TRASH}'),
      (14, NULL, 1, 'Waise', '{}', 13, NULL),
      (15, 1, NULL, 'Anna Aufgabe', '{}', NULL, NULL),
      (16, 3, NULL, 'Clara Aufgabe', '{}', NULL, NULL),
      (20, NULL, 2, 'Im Papierkorb-Projekt', '{}', NULL, NULL),
      (21, NULL, 2, 'Darunter', '{}', 20, NULL),
      (22, NULL, 2, 'Schon gelöscht', '{}', NULL, '${OLD_TRASH}'),
      (30, NULL, NULL, 'Festival-Aufgabe', '{}', NULL, NULL);
    INSERT INTO events (id, artist_id, project_id, type, title, start_at, end_at, all_day) VALUES
      (10, NULL, 1, 'Auftritt', 'Konzert', '2026-09-01T20:00', '2026-09-01T22:00', 0),
      (11, 1, NULL, 'Anreise', 'Anreise', '2026-08-31', NULL, 1),
      (30, NULL, NULL, 'Termin', 'Saison-Termin', '2026-07-01', NULL, 1);
    INSERT INTO contacts (id, artist_id, project_id, name) VALUES
      (10, NULL, 1, 'Paula Projekt'),
      (11, 3, NULL, 'Clara Kontakt'),
      (20, NULL, 2, 'Im Papierkorb'),
      (30, NULL, NULL, 'Saison-Kontakt');
    INSERT INTO links (id, artist_id, project_id, event_id, task_id, section_id, label, deleted_at) VALUES
      (10, NULL, 1, NULL, NULL, NULL, 'Alpha Link', NULL),
      (11, NULL, NULL, NULL, NULL, 5, 'Rider-PDF', NULL),
      (12, NULL, NULL, NULL, NULL, 5, 'Alter Rider', '${OLD_TRASH}'),
      (13, NULL, NULL, NULL, NULL, 10, 'In alter Liste', NULL),
      (20, NULL, 2, NULL, NULL, NULL, 'Papierkorb-Link', NULL),
      (21, NULL, NULL, NULL, NULL, 9, 'Plan', NULL),
      (30, NULL, NULL, NULL, NULL, NULL, 'Saison-Link', NULL),
      (40, NULL, NULL, NULL, 10, NULL, 'An Aufgabe', NULL),
      (41, NULL, NULL, 10, NULL, NULL, 'An Termin', NULL);
  `);
  db.close();
}

/** A string as an SQL literal. */
function sq(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** The same season as the build before WP-R5 left it: no task_columns, no settings.rev, version 0. */
function degradeToGeneration0(file) {
  const db = lib.openDb(file);
  db.exec(`
    ALTER TABLE artists DROP COLUMN task_columns;
    ALTER TABLE projects DROP COLUMN task_columns;
    ALTER TABLE settings DROP COLUMN rev;
    PRAGMA user_version = 0;
  `);
  db.close();
}

function freshFile(name, gen = 1) {
  const file = join(tmp, name);
  buildV1Season(file);
  if (gen === 0) degradeToGeneration0(file);
  return file;
}

/** Open the way getDb() does — the real init path, snapshot beside the file. */
function openV2(file) {
  const db = lib.openDb(file);
  /** @type {any} */
  let report = null;
  try {
    db2.initDb(db, false, { snapshotPath: db2.preV2SnapshotPath(file), onConverted: (r) => (report = r) });
  } catch (err) {
    db.close();
    throw err;
  }
  return { db, report };
}

const layoutOf = (db, pageId) => {
  const r = one(db, 'SELECT p.layout, t.template FROM pages p JOIN page_types t ON t.id = p.type_id WHERE p.id = ?', pageId);
  return JSON.parse(r.layout ?? r.template);
};
const shape = (layout) => layout.map((b) => `${b.key}:${b.kind}@${b.x}/${b.w}`).join(' ');
/** A layout with its Gruppen opened up. */
const flatList = (layout) => layout.flatMap((b) => [b, ...(b.children ?? [])]);

/* ---------- 1. a generation-1 season converts ---------- */

console.log('\n── 1. Generation 1 → 2');
const fileA = freshFile('a.db');
const v1Counts = (() => {
  const db = lib.openDb(fileA, { readonly: true });
  const c = Object.fromEntries(
    ['artists', 'projects', 'custom_sections', 'tasks', 'events', 'contacts', 'links', 'custom_columns'].map((t) => [t, n(db, `SELECT COUNT(*) AS n FROM ${t}`)]),
  );
  c.textSections = n(db, "SELECT COUNT(*) AS n FROM custom_sections WHERE type = 'text'");
  db.close();
  return c;
})();
const { db: A, report: RA } = openV2(fileA);

check('the conversion ran and reported', !!RA);
check('stamped generation 2', n(A, 'SELECT user_version AS n FROM pragma_user_version') === 2);
check('the v1 tables are gone', !rows(A, "SELECT name FROM sqlite_master WHERE name IN ('artists','projects','custom_sections') OR name LIKE 'v1\\_%' ESCAPE '\\'").length);
check('foreign_key_check is clean', rows(A, 'PRAGMA foreign_key_check').length === 0);
check('integrity_check is ok', one(A, 'PRAGMA integrity_check').integrity_check === 'ok');

// Counts per table: nothing lost, nothing invented.
check('pages = root + artists + projects', n(A, 'SELECT COUNT(*) AS n FROM pages') === 1 + v1Counts.artists + v1Counts.projects, `${n(A, 'SELECT COUNT(*) AS n FROM pages')}`);
check('texts = text sections', n(A, 'SELECT COUNT(*) AS n FROM texts') === v1Counts.textSections);
for (const t of ['tasks', 'events', 'contacts', 'links', 'custom_columns']) {
  check(`${t}: every row kept`, n(A, `SELECT COUNT(*) AS n FROM ${t}`) === v1Counts[t]);
}
check('three built-in page types', rows(A, 'SELECT key FROM page_types ORDER BY id').map((r) => r.key).join() === 'festival,kuenstler,projekt');

// Ids (C5): projects keep theirs; root and Künstler continue above the projects' sequence (7).
const page = (origin) => one(A, 'SELECT * FROM pages WHERE origin = ?', origin);
const root = page('season');
check('root id continues above the project sequence', root?.id === 8, `${root?.id}`);
check('root is named after the season, no colour', root?.name === 'Testfest 2026' && root?.color === null);
check('Künstler ids follow in Übersicht order (sort_order, name)',
  [page('artist:2'), page('artist:3'), page('artist:1'), page('artist:4')].map((p) => `${p?.id}/${p?.sort_order}`).join() === '9/0,10/1,11/2,12/3');
check('project pages keep the project id', page('project:1')?.id === 1 && page('project:5')?.id === 5 && page('project:2')?.id === 2);
check('projects hang under their artist page', page('project:1')?.parent_id === 11 && page('project:3')?.parent_id === 9 && page('project:5')?.parent_id === 10);
check('project fields carried (code, status, colour, description → notes)',
  page('project:1')?.code === 'A1' && page('project:1')?.status === 'In Progress' && page('project:1')?.notes === 'Beschreibung' && page('project:3')?.color === '#00ff00');
check('artist fields carried (colour, notes)', page('artist:1')?.color === '#123456' && page('artist:1')?.notes === 'Notiz A');
check('sqlite_sequence never hands out an old id again',
  n(A, "SELECT seq AS n FROM sqlite_sequence WHERE name = 'pages'") >= 12 && n(A, "SELECT seq AS n FROM sqlite_sequence WHERE name = 'custom_columns'") >= 52);

// Every item re-homed.
const homeOf = (t, id) => one(A, `SELECT page_id, bereich_key FROM ${t} WHERE id = ?`, id);
check('season-level rows land on the root', ['tasks', 'events', 'contacts', 'links'].every((t) => homeOf(t, 30)?.page_id === 8));
check('artist rows land on the artist page', homeOf('tasks', 15)?.page_id === 11 && homeOf('events', 11)?.page_id === 11 && homeOf('contacts', 11)?.page_id === 10);
check('project rows land on the project page', homeOf('tasks', 10)?.page_id === 1 && homeOf('contacts', 10)?.page_id === 1 && homeOf('links', 10)?.page_id === 1);
check('a subtask follows its parent\'s page (the artist-level one moves)', homeOf('tasks', 12)?.page_id === 1 && homeOf('tasks', 11)?.page_id === 1);
check('task- and event-attached links land on their host\'s page', homeOf('links', 40)?.page_id === 1 && homeOf('links', 41)?.page_id === 1);
check('custom_values untouched (column ids kept)', one(A, 'SELECT custom_values FROM tasks WHERE id = 10').custom_values === '{"50":12}');

// Bereich keys: a link-list link keeps its list; everything else is stored under its kind's
// primary — never NULL, or adding a list above it would move it.
const KIND = { tasks: 'aufgaben', events: 'termine', contacts: 'kontakte', links: 'links' };
const primaryOf = (t, id) => flatList(layoutOf(A, homeOf(t, id).page_id)).find((b) => b.kind === KIND[t])?.key;
const direct = [['tasks', 10], ['contacts', 10], ['links', 10], ['tasks', 15], ['events', 11], ['contacts', 11], ['tasks', 30], ['contacts', 30], ['links', 30]];
check('direct items are stored under their primary', direct.every(([t, id]) => homeOf(t, id)?.bereich_key != null && homeOf(t, id).bereich_key === primaryOf(t, id)),
  json(direct.map(([t, id]) => `${t}:${id}=${homeOf(t, id)?.bereich_key}/${primaryOf(t, id)}`)));
check('…by the key the page uses', homeOf('tasks', 10)?.bereich_key === 'aufgaben' && homeOf('contacts', 10)?.bereich_key === 'kontakte');
check('subtasks take their parent\'s key; an orphan its primary', [11, 12].every((id) => homeOf('tasks', id)?.bereich_key === homeOf('tasks', 10)?.bereich_key)
  && homeOf('tasks', 14)?.bereich_key === primaryOf('tasks', 14));
check('no live item is left without a key', ['tasks', 'events', 'contacts', 'links'].every((t) => n(A, `SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NULL AND bereich_key IS NULL`) === 0));
check('every live item\'s key names a Bereich of its kind on its page',
  ['tasks', 'events', 'contacts', 'links'].every((t) => rows(A, `SELECT id, page_id, bereich_key FROM ${t} WHERE deleted_at IS NULL`)
    .every((r) => flatList(layoutOf(A, r.page_id)).some((b) => b.key === r.bereich_key && b.kind === KIND[t]))));
check('link-list links are keyed to their list', homeOf('links', 11)?.bereich_key === 'cs5' && homeOf('links', 12)?.bereich_key === 'cs5');
check('root events join the Festival template\'s Termine (Saison-Termine merges into it)',
  homeOf('events', 30)?.bereich_key === primaryOf('events', 30) && homeOf('events', 30)?.bereich_key != null);

/* ---------- 2. layouts: every page onto its type's new template (SPEC §7, Option C) ---------- */

console.log('\n── 2. Layouts');
const typeT = (key) => JSON.parse(one(A, 'SELECT template FROM page_types WHERE key = ?', key).template);
const titlesOf = (layout) => layout.map((b) => b.title ?? '').join('|');
const festival = typeT('festival');
check('Festival template = the new default (Aufmerksamkeit 7 + Dokumente 7 beside Nächste Termine 5, Künstler 12, Aufgaben 12)',
  shape(festival) === 'aufmerksamkeit:aufmerksamkeit@0/7 termine:termine@7/5 links:links@0/7 kuenstler:unterseiten@0/12 aufgaben:aufgaben@0/12', shape(festival));
check('…Nächste Termine at a fixed height, both roll up, the Künstler list all levels',
  festival[1].h === 468 && festival[1].config?.rollup === true && festival[0].config?.rollup === true
    && json(festival[3].config) === json({ rollup: true, typeFilter: ['kuenstler'] }));
check('…titled by the template, not by the old default words', titlesOf(festival) === '|Nächste Termine|Dokumente||Festival-Aufgaben', titlesOf(festival));
check('y is reading order', festival.every((b, i) => b.y === i));

const kT = typeT('kuenstler');
check('Künstler template = Projekte 12, Termine 6 + Kontakte 6 with Dokumente under Kontakte, Aufgaben 12, no text slot',
  shape(kT) === 'projekte:unterseiten@0/12 termine:termine@0/6 kontakte:kontakte@6/6 links:links@6/6 aufgaben:aufgaben@0/12', shape(kT));
check('…renamed headings kept („Produktionen", „Auftritte" on the rolled-up Termine), one set to its own default word dropped („Künstler-Kontakte")',
  titlesOf(kT) === 'Produktionen|Auftritte||Dokumente|' && json(kT[0].config) === json({ typeFilter: ['projekt'] }) && kT[1].config?.rollup === true, titlesOf(kT));
const pT = typeT('projekt');
check('Projekt template = the text slot 12, Termine 6 + Kontakte 6 with Dokumente under Kontakte, Aufgaben 12',
  shape(pT) === 'notiz1:notiz@0/12 termine:termine@0/6 kontakte:kontakte@6/6 links:links@6/6 aufgaben:aufgaben@0/12', shape(pT));
check('…its text slot named after the season\'s recurring text, renamed Kontakte kept',
  titlesOf(pT) === 'Technik||Ansprechpartner|Dokumente|', titlesOf(pT));
check('texts under the recurring name are keyed into the slot',
  one(A, 'SELECT bereich_key FROM texts WHERE id = 6').bereich_key === 'notiz1' && one(A, 'SELECT bereich_key FROM texts WHERE id = 7').bereich_key === 'notiz1');

// Clara and Gamma were arranged by hand (hidden, reordered, half widths, a Statistik); Beta's own
// layout equalled the Standard. All hold nothing the template lacks a Bereich for.
check('pages arranged by hand now follow their template (layout NULL): Clara, Gamma, Beta, Alpha',
  ['artist:3', 'project:5', 'project:3', 'project:1'].every((o) => page(o)?.layout === null),
  json(['artist:3', 'project:5', 'project:3', 'project:1'].map((o) => page(o)?.layout ?? null)));
const clara = layoutOf(A, 10);
check('the contacts Clara hid today show in the template\'s Kontakte', shape(clara) === shape(kT) && homeOf('contacts', 11)?.page_id === 10);

const anna = layoutOf(A, 11);
check('a page with its own text and its own Termine: the template, its Termine in the template\'s, its text below',
  page('artist:1')?.layout !== null && shape(anna) ===
    'projekte:unterseiten@0/12 termine:termine@0/6 kontakte:kontakte@6/6 links:links@6/6 aufgaben:aufgaben@0/12 cs3:notiz@0/12',
  shape(anna));
check('…a recurring Künstler text stays the page\'s own (no slot in that template)', one(A, 'SELECT bereich_key FROM texts WHERE id = 3').bereich_key === 'cs3'
  && one(A, 'SELECT bereich_key FROM texts WHERE id = 4').bereich_key === 'cs4');
check('…the kept Termine keeps its roll-up and its renamed heading, the text its name',
  anna[1].title === 'Auftritte' && anna[1].config?.rollup === true && anna[5].title === 'Hospitality');

const bruno = layoutOf(A, 9);
check('a link list with no unkeyed links beside it takes the template\'s Links slot',
  shape(bruno) === 'projekte:unterseiten@0/12 termine:termine@0/6 kontakte:kontakte@6/6 cs5:links@6/6 aufgaben:aufgaben@0/12 cs4:notiz@0/12', shape(bruno));
check('…titled after the list, its links still keyed to it', bruno[3].title === 'Rider' && homeOf('links', 11)?.bereich_key === 'cs5');
const p2 = layoutOf(A, 2);
check('a link list beside unkeyed links is appended instead (the trashed Projekt, ready for its restore)',
  shape(p2) === `${shape(pT)} cs9:links@0/12`, shape(p2));
check('…its own text, not named like the slot, fills the slot under its own title',
  one(A, 'SELECT bereich_key FROM texts WHERE id = 8').bereich_key === 'notiz1' && p2[0].title === 'Ablauf', json(p2[0]));

const rootLayout = layoutOf(A, 8);
check('the root: the template, its own text, and a Kontakte for its season contacts (half and full as today)',
  shape(rootLayout) === `${shape(festival)} cs1:notiz@0/6 kontakte:kontakte@0/12`, shape(rootLayout));
check('…the old default word dropped from the kept Kontakte, the text keeps its name',
  rootLayout[6].title === undefined && rootLayout[5].title === 'Festival-Notiz');

const C = RA.cutover;
check('report: who follows (Festival · Künstler · Projekt)', json([C.follow.festival, C.follow.kuenstler, C.follow.projekt]) === json([[0, 1], [1, 3], [3, 3]]),
  json([C.follow.festival, C.follow.kuenstler, C.follow.projekt]));
check('report: Bereiche kept below the template per page', json(C.appended) === json({ festival: [2], kuenstler: [1, 0, 1], projekt: [0, 0, 0] }), json(C.appended));
check('report: views that go (Künstler: Aufmerksamkeit — the Termine roll-ups land in the template\'s; Projekt: Statistik)',
  json(C.removed) === json({ festival: {}, kuenstler: { aufmerksamkeit: 1 }, projekt: { statistik: 1 } }), json(C.removed));
check('report: what stays below the template, by kind',
  json(C.appendedKinds) === json({ festival: { notiz: 1, kontakte: 1 }, kuenstler: { notiz: 2 }, projekt: {} }), json(C.appendedKinds));
check('report: one renamed heading lost with its view, one list in a Links slot, one unslotted recurring Künstler name',
  C.renamesLost === 1 && C.listsInSlot.kuenstler === 1 && C.recurringWithoutSlot.kuenstler === 1 && C.slots.projekt === 1 && C.slotTexts === 2, json(C));
check('report: hidden content — root contacts + links, Clara\'s contacts; two now in a template Bereich',
  json(RA.hiddenContent) === json({ bereiche: 3, rows: 3, inTemplate: 2 }), json(RA.hiddenContent));
check('report: dropped entries (hidden · foreign cs · dead cs · fakten)',
  [RA.dropped.hidden, RA.dropped.foreignCs, RA.dropped.deadCs, RA.dropped.fakten].join() === '14,2,1,2',
  [RA.dropped.hidden, RA.dropped.foreignCs, RA.dropped.deadCs, RA.dropped.fakten].join());
check('every live item has a Bereich of its kind', (() => {
  const kind = { tasks: 'aufgaben', events: 'termine', contacts: 'kontakte', links: 'links' };
  return Object.entries(kind).every(([t, k]) =>
    rows(A, `SELECT DISTINCT page_id FROM ${t} WHERE deleted_at IS NULL`).every((r) => layoutOf(A, r.page_id).some((b) => b.kind === k)));
})());

/* ---------- 3. soft deletes → batches ---------- */

console.log('\n── 3. Trash batches');
const batchOf = (t, id) => one(A, `SELECT deleted_at, del_batch FROM ${t} WHERE id = ?`, id);
const batch = (id) => one(A, 'SELECT * FROM trash_batches WHERE id = ?', id);
const p2Page = page('project:2');
check('the trashed project is its own batch root', !!p2Page?.del_batch && batch(p2Page.del_batch)?.root_table === 'pages' && batch(p2Page.del_batch)?.root_id === 2);
check('its live children were re-stamped into its batch (tasks, subtask, contact, link, text, list link)',
  [['tasks', 20], ['tasks', 21], ['contacts', 20], ['links', 20], ['texts', 8], ['links', 21]].every(([t, id]) => batchOf(t, id)?.del_batch === p2Page?.del_batch && batchOf(t, id)?.deleted_at !== null));
check('a batch that took in live rows never expires and keeps its owner\'s date, which its rows take too',
  batch(p2Page?.del_batch)?.expires === 0 && batch(p2Page?.del_batch)?.at === OLD_TRASH && p2Page?.deleted_at === OLD_TRASH && batchOf('tasks', 20)?.deleted_at === OLD_TRASH);
check('an already-trashed child keeps its own batch and date, which expires', batchOf('tasks', 22)?.del_batch !== p2Page?.del_batch && batchOf('tasks', 22)?.deleted_at === OLD_TRASH
  && batch(batchOf('tasks', 22)?.del_batch)?.at === OLD_TRASH && batch(batchOf('tasks', 22)?.del_batch)?.expires === 1);
check('the orphan subtask joins its trashed parent\'s batch', batchOf('tasks', 14)?.del_batch === batchOf('tasks', 13)?.del_batch && batchOf('tasks', 14)?.deleted_at !== null);
const listBatch = batch(batchOf('links', 13)?.del_batch);
check('a trashed link list is a „bereich" batch carrying its Bereich, its live link re-stamped into it',
  listBatch?.root_table === 'bereich' && listBatch?.root_id === 11 && json(JSON.parse(listBatch?.note ?? 'null')) === json({ bereich: { key: 'cs10', kind: 'links', title: 'Alte Liste' } }));
const textBatch = batch(batchOf('texts', 11)?.del_batch);
check('a trashed text section keeps its name in the batch note', textBatch?.root_table === 'texts' && JSON.parse(textBatch?.note ?? 'null')?.bereich?.title === 'Alte Notiz');
check('the trashed artist is a batch; trashed custom column too', !!page('artist:4')?.del_batch && !!batchOf('custom_columns', 52)?.del_batch);
check('no trashed row without a batch', ['pages', 'texts', 'tasks', 'events', 'contacts', 'links'].every((t) => n(A, `SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NOT NULL AND del_batch IS NULL`) === 0));
check('no live row under a trashed page', ['texts', 'tasks', 'events', 'contacts', 'links'].every((t) =>
  n(A, `SELECT COUNT(*) AS n FROM ${t} x JOIN pages p ON p.id = x.page_id WHERE x.deleted_at IS NULL AND p.deleted_at IS NOT NULL`) === 0));

/* ---------- 4. settings, columns, labels ---------- */

console.log('\n── 4. Settings, columns, type names');
const setting = (k) => one(A, 'SELECT value, rev FROM settings WHERE key = ?', k);
check('layout settings removed', ['artist_layout', 'project_layout', 'dashboard_layout', 'artist_layout_saved', 'project_statuses', 'event_window_days'].every((k) => !setting(k)));
check('project_statuses → page_statuses', JSON.parse(setting('page_statuses')?.value ?? '[]').length === 3);
check('labels reduced to landing.*', setting('labels')?.value === json([{ key: 'landing.notizen', label: 'Merkzettel' }]));
check('the settings generation moved past the old one', n(A, 'SELECT MAX(rev) AS n FROM settings') === 4);
const types = Object.fromEntries(rows(A, 'SELECT key, name, plural FROM page_types').map((r) => [r.key, r]));
check('dash.artists → Künstler type name and plural; project.kicker → Projekt name',
  types.kuenstler.name === 'Acts' && types.kuenstler.plural === 'Acts' && types.projekt.name === 'Produktion' && types.projekt.plural === 'Projekte');
check('custom columns lose their scope and get a key', !rows(A, 'PRAGMA table_info(custom_columns)').some((c) => ['scope', 'artist_id', 'project_id'].includes(c.name))
  && rows(A, 'SELECT key FROM custom_columns').every((r) => typeof r.key === 'string' && r.key.length > 0));
check('the report counts the scoped column and the dropped column override', RA.columns.madeSeasonWide === 1 && RA.columns.overridesDropped === 1);

/* ---------- 5. snapshot, second open ---------- */

console.log('\n── 5. Snapshot and idempotence');
A.close();
const snap = db2.preV2SnapshotPath(fileA);
check('the snapshot is written beside the file', existsSync(snap));
{
  const s = lib.openDb(snap, { readonly: true });
  check('the snapshot is the generation-1 file, every row in it',
    n(s, 'SELECT user_version AS n FROM pragma_user_version') === 1 && n(s, 'SELECT COUNT(*) AS n FROM tasks') === v1Counts.tasks && n(s, 'SELECT COUNT(*) AS n FROM artists') === v1Counts.artists);
  s.close();
}
const snapMtime = statSync(snap).mtimeMs;
const afterFirst = bytes(fileA);
{
  const { db, report } = openV2(fileA);
  check('a second open converts nothing', report === null);
  db.close();
}
check('a second open leaves the file byte-identical', sameBytes(afterFirst, bytes(fileA)));
check('a second open does not rewrite the snapshot', statSync(snap).mtimeMs === snapMtime);

/* ---------- 6. generation 0 ---------- */

console.log('\n── 6. Generation 0 (before WP-R5)');
const file0 = freshFile('g0.db', 0);
{
  const raw = lib.openDb(file0, { readonly: true });
  check('fixture is generation 0 without task_columns / settings.rev',
    n(raw, 'SELECT user_version AS n FROM pragma_user_version') === 0 && !rows(raw, 'PRAGMA table_info(settings)').some((c) => c.name === 'rev'));
  raw.close();
}
const { db: Z, report: RZ } = openV2(file0);
check('a generation-0 file converts through the frozen chain', RZ?.generationFound === 0 && n(Z, 'SELECT user_version AS n FROM pragma_user_version') === 2);
{
  const a = lib.openDb(fileA, { readonly: true });
  check('…to the same pages, items, batches and layouts as generation 1',
    ['pages', 'texts', 'tasks', 'events', 'contacts', 'links', 'trash_batches'].every((t) => n(Z, `SELECT COUNT(*) AS n FROM ${t}`) === n(a, `SELECT COUNT(*) AS n FROM ${t}`))
      && shape(layoutOf(Z, 10)) === shape(clara) && one(Z, "SELECT template FROM page_types WHERE key = 'kuenstler'").template === json(kT));
  a.close();
}
Z.close();

/* ---------- 7. a failing conversion changes nothing ---------- */

console.log('\n── 7. Failure and crash');
/** @type {Array<{ label: string, gen: number, step: string, msg?: RegExp, act: (step: string, db: any) => void }>} */
const FAILURES = [
  { label: 'a throw after the rebuild', gen: 1, step: 'converted', act: () => { throw new Error('injected'); } },
  { label: 'a throw inside the v1 chain of a generation-0 file', gen: 0, step: 'v1-chain', act: () => { throw new Error('injected'); } },
  { label: 'a dangling row caught by the verification', gen: 1, step: 'verify', act: (_step, db) => db.exec("INSERT INTO tasks (page_id, title) VALUES (99999, 'x')") },
  // Content never disappears: Anna back on the bare template would lose her text and her event.
  { label: 'a page\'s own text and event left without a Bereich', gen: 1, step: 'verify', msg: /Notizen ohne Bereich/,
    act: (_step, db) => db.exec("UPDATE pages SET layout = NULL WHERE origin = 'artist:1'") },
  // A NULL key shows in the primary today and in whatever Bereich is added above it tomorrow.
  { label: 'an item left without a stored key', gen: 1, step: 'verify', msg: /ohne gespeicherten Bereich/,
    act: (_step, db) => db.exec('UPDATE tasks SET bereich_key = NULL WHERE id = 10') },
  // Bruno's list replaced by a plain Links: his list links would still show, but out of their list.
  { label: 'a link list\'s links left without their list', gen: 1, step: 'verify', msg: /ohne ihren eigenen Bereich/,
    act: (_step, db) => {
      const r = db.prepare("SELECT id, layout FROM pages WHERE origin = 'artist:2'").get();
      db.prepare('UPDATE pages SET layout = ? WHERE id = ?').run(String(r.layout).replace('"cs5"', '"links"'), r.id);
    } },
];
for (const [i, { label, gen, step, msg, act }] of FAILURES.entries()) {
  const file = freshFile(`fail-${i}.db`, gen);
  const before = bytes(file);
  conv.setConversionHookForTests((s, db) => { if (s === step) act(s, db); });
  /** @type {any} */
  let err = null;
  try {
    openV2(file).db.close();
  } catch (e) {
    err = e;
  }
  conv.setConversionHookForTests(null);
  check(`${label}: the open fails with a German message`, err && /unverändert/.test(err.message), err?.message ?? 'no error');
  if (step === 'verify') check(`${label}: the message names the check`, (msg ?? /Fremdschlüssel|Zeilen/).test(err?.message ?? ''), err?.message);
  check(`${label}: the file is byte-identical`, sameBytes(before, bytes(file)));
  const retry = openV2(file);
  check(`${label}: the next open converts it`, retry.report !== null && n(retry.db, 'SELECT user_version AS n FROM pragma_user_version') === 2);
  retry.db.close();
}

{
  // A Gruppe child is a Bereich like any other: items keyed into one pass the verification.
  const file = freshFile('gruppe-key.db');
  conv.setConversionHookForTests((step, db) => {
    if (step !== 'verify') return;
    const r = db.prepare("SELECT p.id, COALESCE(p.layout, t.template) AS l FROM pages p JOIN page_types t ON t.id = p.type_id WHERE p.origin = 'project:1'").get();
    const l = JSON.parse(r.l);
    const [a] = l.splice(l.findIndex((b) => b.kind === 'aufgaben'), 1);
    l.push({ key: 'g1', kind: 'gruppe', x: 0, w: 12, y: 99, children: [{ ...a, x: 0, y: 0 }] });
    db.prepare('UPDATE pages SET layout = ? WHERE id = ?').run(JSON.stringify(l), r.id);
  });
  /** @type {any} */
  let err = null;
  try {
    openV2(file).db.close();
  } catch (e) {
    err = e;
  }
  conv.setConversionHookForTests(null);
  check('items keyed into a Gruppe child pass the verification', err === null, err?.message);
}

{
  const file = freshFile('crash.db');
  const before = bytes(file);
  const r = spawnSync(TSX, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, MIGRATE_CHECK_CHILD: 'crash', MIGRATE_CHECK_FILE: file },
    cwd: join(REPO, 'server'),
    encoding: 'utf8',
  });
  // tsx runs the script in a child of its own and reports that child's SIGKILL as 128 + 9.
  check('a process killed mid-conversion dies by the signal', r.signal === 'SIGKILL' || r.status === 137, `status ${r.status}, signal ${r.signal}, ${r.stdout}${r.stderr}`);
  const raw = lib.openDb(file);
  check('after the kill the file is still generation 1 with its v1 tables',
    n(raw, 'SELECT user_version AS n FROM pragma_user_version') === 1 && n(raw, 'SELECT COUNT(*) AS n FROM artists') === v1Counts.artists
      && !one(raw, "SELECT 1 AS n FROM sqlite_master WHERE name = 'pages'"));
  raw.close();
  check('…and byte-identical once the journal is replayed', sameBytes(before, bytes(file)));
  const retry = openV2(file);
  check('the next open converts it', retry.report !== null && n(retry.db, 'SELECT COUNT(*) AS n FROM pages') === 1 + v1Counts.artists + v1Counts.projects);
  retry.db.close();
}

/* ---------- 8. versions, both directions ---------- */

console.log('\n── 8. Versions');
{
  const before = bytes(fileA);
  const db = lib.openDb(fileA);
  /** @type {any} */
  let err = null;
  try {
    v1.v1InitDb(db, false);
  } catch (e) {
    err = e;
  }
  db.close();
  check('the v1 open path refuses a converted file', err && /neueren Version/.test(err.message) && /Datenformat 2/.test(err.message), err?.message ?? 'opened');
  check('…and leaves it byte-identical', sameBytes(before, bytes(fileA)));
}
{
  const file = freshFile('future.db');
  const { db } = openV2(file);
  db.exec('PRAGMA user_version = 3');
  db.close();
  const before = bytes(file);
  /** @type {any} */
  let err = null;
  try {
    openV2(file).db.close();
  } catch (e) {
    err = e;
  }
  check('this build refuses generation 3', err && /Datenformat 3, diese App: 2/.test(err.message), err?.message ?? 'opened');
  check('…and leaves it byte-identical', sameBytes(before, bytes(file)));
}
{
  const file = freshFile('lowered.db');
  const first = openV2(file);
  const pages = n(first.db, 'SELECT COUNT(*) AS n FROM pages');
  first.db.exec('PRAGMA user_version = 1');
  first.db.close();
  const again = openV2(file);
  check('a converted file whose stamp was lowered is restamped, not converted twice',
    again.report === null && n(again.db, 'SELECT user_version AS n FROM pragma_user_version') === 2 && n(again.db, 'SELECT COUNT(*) AS n FROM pages') === pages);
  again.db.close();
}
{
  const file = join(tmp, 'fresh.db');
  const db = lib.openDb(file);
  db2.initDb(db, true);
  check('a fresh season is born generation 2 with one root and the default templates',
    n(db, 'SELECT user_version AS n FROM pragma_user_version') === 2 && n(db, 'SELECT COUNT(*) AS n FROM pages') === 1
      && JSON.parse(one(db, "SELECT template FROM page_types WHERE key = 'projekt'").template)[0]?.kind === 'notiz'
      && JSON.parse(one(db, "SELECT template FROM page_types WHERE key = 'projekt'").template)[0]?.title === 'Notizen');
  check('a fresh season writes no snapshot', !existsSync(db2.preV2SnapshotPath(file)));
  db.close();
}

/* ---------- 9. the oldest shapes the v1 chain still repairs ---------- */

// The pre-states check:api used to plant one at a time, now all in one file, since the frozen chain
// is reachable only through the conversion: a links table from before link lists (no section_id,
// no notes), no per-entity layout columns, the „exactly one parent" CHECKs from before season-level
// rows, a custom_columns without the artist scope (with the straggler and the mirror row that
// scope's CHECK used to trip on), no images table — on top of generation 0.
console.log('\n── 9. The oldest shapes');
const fileOld = freshFile('oldest.db', 0);
{
  const db = lib.openDb(fileOld);
  // Each table is rebuilt empty in its old shape around one planted row: season-level rows, link
  // lists and scoped columns could not exist in it.
  db.exec(`
    PRAGMA foreign_keys = OFF;
    ALTER TABLE artists DROP COLUMN layout;
    ALTER TABLE projects DROP COLUMN layout;
    DROP TABLE images;
    DROP TABLE contacts;
    CREATE TABLE contacts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id  INTEGER REFERENCES artists(id),
      project_id INTEGER REFERENCES projects(id),
      role       TEXT,
      name       TEXT NOT NULL,
      email      TEXT,
      phone      TEXT,
      notes      TEXT,
      color      TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      deleted_at TEXT,
      CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) = 1)
    );
    INSERT INTO contacts (id, artist_id, name, role, sort_order) VALUES (1, 1, 'Altkontakt', 'Technik', 2);
    DROP TABLE events;
    CREATE TABLE events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id  INTEGER REFERENCES artists(id),
      project_id INTEGER REFERENCES projects(id),
      type       TEXT NOT NULL,
      title      TEXT NOT NULL,
      start_at   TEXT,
      end_at     TEXT,
      all_day    INTEGER NOT NULL DEFAULT 0,
      location   TEXT,
      notes      TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      deleted_at TEXT,
      CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) = 1)
    );
    INSERT INTO events (id, project_id, type, title, start_at, all_day, sort_order) VALUES (1, 1, 'Auftritt', 'Alttermin', '2026-05-01', 1, 4);
    DROP TABLE links;
    CREATE TABLE links (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id  INTEGER REFERENCES artists(id),
      project_id INTEGER REFERENCES projects(id),
      event_id   INTEGER REFERENCES events(id),
      task_id    INTEGER REFERENCES tasks(id),
      label      TEXT NOT NULL,
      url        TEXT,
      color      TEXT,
      category   TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      deleted_at TEXT,
      CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) + (event_id IS NOT NULL) + (task_id IS NOT NULL) = 1)
    );
    INSERT INTO links (id, task_id, label, url, category, sort_order) VALUES (1, 10, 'Altdokument', 'https://e.org/a', 'technik', 3);
    INSERT INTO links (id, artist_id, label, url, sort_order) VALUES (2, 1, 'Künstler-Dokument', 'https://e.org/b', 1);
    DROP TABLE custom_columns;
    CREATE TABLE custom_columns (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      type       TEXT NOT NULL,
      scope      TEXT NOT NULL DEFAULT 'global',
      project_id INTEGER REFERENCES projects(id),
      options    TEXT,
      icon       TEXT,
      key        TEXT,
      kind       TEXT NOT NULL DEFAULT 'custom',
      enabled    INTEGER NOT NULL DEFAULT 1,
      deletable  INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      deleted_at TEXT
    );
    INSERT INTO custom_columns (id, name, type, scope, project_id, icon, sort_order) VALUES
      (901, 'Altspalte', 'text', 'global', NULL, '📎', 7),
      (902, 'Altprojektspalte', 'text', 'project', 1, NULL, 8),
      (903, 'Heimatlose Spalte', 'text', 'project', NULL, NULL, 9),
      (904, 'Spalte mit Fremdeltern', 'text', 'global', 1, NULL, 10);
    -- A value under a legacy column, keyed by its id as task values are.
    UPDATE tasks SET custom_values = '{"901":"alt"}' WHERE id = 10;
  `);
  db.close();
}
/** @type {any} */
let RO = null;
/** @type {any} */
let errOld = null;
try {
  const opened = openV2(fileOld);
  RO = opened.report;
  opened.db.close();
} catch (e) {
  errOld = e;
}
check('a file in the oldest shapes converts', RO?.generationFound === 0 && errOld === null, errOld?.message ?? json(RO?.generationFound));
if (RO) {
  const O = lib.openDb(fileOld, { readonly: true });
  const anna = one(O, "SELECT id FROM pages WHERE origin = 'artist:1'")?.id;
  const contact = one(O, 'SELECT * FROM contacts WHERE id = 1');
  check('the contact from the one-parent table came through on its page', contact?.page_id === anna && contact?.role === 'Technik' && contact?.sort_order === 2, json(contact));
  const event = one(O, 'SELECT * FROM events WHERE id = 1');
  check('…and the event', event?.page_id === 1 && event?.title === 'Alttermin' && event?.all_day === 1 && event?.sort_order === 4, json(event));
  const onTask = one(O, 'SELECT * FROM links WHERE id = 1');
  check('a link from before link lists, on a task, lands on that task\'s page with its fields',
    onTask?.page_id === 1 && onTask?.label === 'Altdokument' && onTask?.category === 'technik' && onTask?.sort_order === 3 && onTask?.notes === null, json(onTask));
  check('…and one on an artist on the artist\'s page', one(O, 'SELECT page_id FROM links WHERE id = 2')?.page_id === anna);
  // Without the column every page reads as never arranged (the Standard); the cut-over puts
  // them on their template all the same…
  const followsOf = (db, origin) => one(db, 'SELECT layout FROM pages WHERE origin = ?', origin)?.layout ?? null;
  check('pages from before per-entity layouts follow their template', followsOf(O, 'artist:3') === null && followsOf(O, 'project:5') === null,
    json([followsOf(O, 'artist:3'), followsOf(O, 'project:5')]));
  // …and the pages that never were arranged come out exactly as from a generation-1 file (Anna
  // not: her Künstler-level event is not in the old events table, so no Termine stays with her).
  {
    const a = lib.openDb(fileA, { readonly: true });
    const same = ['artist:2', 'project:1'].filter((o) => followsOf(O, o) !== followsOf(a, o));
    check('…the same as an unarranged generation-1 page', same.length === 0, json(same));
    a.close();
  }
  const col = (id) => one(O, 'SELECT * FROM custom_columns WHERE id = ?', id);
  check('the legacy columns all come through, season-wide',
    [901, 902, 903, 904].every((id) => col(id)?.deleted_at === null) && col(901)?.icon === '📎' && col(901)?.sort_order === 7,
    json([901, 902, 903, 904].map((id) => col(id)?.name ?? null)));
  check('…with their values', JSON.parse(one(O, 'SELECT custom_values FROM tasks WHERE id = 10')?.custom_values ?? '{}')['901'] === 'alt');
  check('…and the built-ins back beside them', n(O, "SELECT COUNT(*) AS n FROM custom_columns WHERE kind = 'builtin'") > 0);
  check('the images table exists again', n(O, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'images'") === 1);
  check('…and nothing dangles', rows(O, 'PRAGMA foreign_key_check').length === 0);
  O.close();
}

/* ---------- 10. two openers at once ---------- */

// Two windows (or a window and a backup) opening the same v1 season: both decide to convert
// before either holds the lock. The hook runs the winner in the loser's gap.
console.log('\n── 10. Two openers at once');
{
  const file = freshFile('race.db');
  const winner = lib.openDb(file);
  const loser = lib.openDb(file);
  let raced = false;
  /** @type {any} */
  let err = null;
  /** @type {any} */
  let loserReport = null;
  conv.setConversionHookForTests((step) => {
    if (step !== 'pre-lock' || raced) return;
    raced = true;
    db2.initDb(winner, false, { snapshotPath: db2.preV2SnapshotPath(file) });
  });
  try {
    db2.initDb(loser, false, { snapshotPath: db2.preV2SnapshotPath(file), onConverted: (r) => (loserReport = r) });
  } catch (e) {
    err = e;
  }
  conv.setConversionHookForTests(null);
  check('an opener that lost the race returns without converting a second time', raced && err === null && loserReport === null, err?.message ?? json(loserReport?.generationFound));
  check("…and the winner's conversion stands", n(loser, 'SELECT COUNT(*) AS n FROM pages') === 1 + v1Counts.artists + v1Counts.projects
    && n(loser, 'SELECT user_version AS n FROM pragma_user_version') === 2 && rows(loser, 'PRAGMA foreign_key_check').length === 0);
  winner.close();
  loser.close();
}

/* ---------- 11. the way back ---------- */

console.log('\n── 11. The snapshot');
/** Whether a snapshot on disk is the whole generation-1 file it should be. */
const snapshotHolds = (path, artists = v1Counts.artists) => {
  if (!existsSync(path) || existsSync(`${path}-journal`)) return false;
  const s = lib.openDb(path, { readonly: true });
  try {
    return one(s, 'PRAGMA integrity_check')?.integrity_check === 'ok' && n(s, 'SELECT COUNT(*) AS n FROM artists') === artists
      && n(s, 'SELECT COUNT(*) AS n FROM tasks') === v1Counts.tasks;
  } finally {
    s.close();
  }
};
{
  // What an interrupted VACUUM INTO of an earlier build leaves: a cut-off file and its journal.
  const file = freshFile('broken-snapshot.db');
  const snapPath = db2.preV2SnapshotPath(file);
  writeFileSync(snapPath, bytes(file).subarray(0, 4096));
  writeFileSync(`${snapPath}-journal`, Buffer.alloc(512, 7));
  openV2(file).db.close();
  check('a half-written snapshot is not taken for the way back: the conversion writes a whole one in its place', snapshotHolds(snapPath));
}
{
  const file = freshFile('snapshot-crash.db');
  const before = bytes(file);
  const r = spawnSync(TSX, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, MIGRATE_CHECK_CHILD: 'crash', MIGRATE_CHECK_FILE: file, MIGRATE_CHECK_STEP: 'snapshot' },
    cwd: join(REPO, 'server'),
    encoding: 'utf8',
  });
  check('a process killed while writing the snapshot dies by the signal', r.signal === 'SIGKILL' || r.status === 137, `status ${r.status}, signal ${r.signal}, ${r.stdout}${r.stderr}`);
  const raw = lib.openDb(file);
  raw.close();
  check('…leaves the file byte-identical and no snapshot under the real name', sameBytes(before, bytes(file)) && !existsSync(db2.preV2SnapshotPath(file)));
  openV2(file).db.close();
  check('…and the next open writes a whole one and clears the staged copy',
    snapshotHolds(db2.preV2SnapshotPath(file)) && !existsSync(`${db2.preV2SnapshotPath(file)}.tmp`));
}
{
  // A snapshot that does not match its source — a full disk, a bad sector — stops the conversion.
  const file = freshFile('snapshot-bad.db');
  const before = bytes(file);
  conv.setConversionHookForTests((step) => {
    if (step === 'snapshot') writeFileSync(`${db2.preV2SnapshotPath(file)}.tmp`, Buffer.alloc(8192));
  });
  /** @type {any} */
  let err = null;
  try {
    openV2(file).db.close();
  } catch (e) {
    err = e;
  }
  conv.setConversionHookForTests(null);
  check('a snapshot that fails its check stops the conversion', err && /unverändert/.test(err.message), err?.message ?? 'converted');
  check('…the file stays byte-identical, with no snapshot and no staged copy left',
    sameBytes(before, bytes(file)) && !existsSync(db2.preV2SnapshotPath(file)) && !existsSync(`${db2.preV2SnapshotPath(file)}.tmp`));
}
{
  // A v1 file imported over a converted season: the earlier snapshot is its own way back.
  const file = freshFile('reimport.db');
  openV2(file).db.close();
  const snapPath = db2.preV2SnapshotPath(file);
  const first = bytes(snapPath);
  const incoming = freshFile('reimport-incoming.db');
  {
    const db = lib.openDb(incoming);
    db.exec("INSERT INTO artists (name) VALUES ('Mit dem Import')");
    db.close();
  }
  for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
  copyFileSync(incoming, file);
  openV2(file).db.close();
  const dated = readdirSync(tmp).filter((f) => f.startsWith('reimport.db.pre-core-v2-') && f.endsWith('.bak'));
  check('a second conversion of the same season leaves the first snapshot as it was', sameBytes(first, bytes(snapPath)));
  check('…and writes its own, dated, holding the file it converted', dated.length === 1 && snapshotHolds(join(tmp, dated[0] ?? ''), v1Counts.artists + 1), dated.join(', '));
}

/* ---------- 12. the import check ---------- */

// An import replaces the season file before anything converts it: the check has to find out first.
console.log('\n── 12. The import check');
{
  const probes = () => readdirSync(tmpdir()).filter((f) => f.startsWith('auftakt-import-check-')).length;
  const leftBefore = probes();
  const bad = freshFile('import-refused.db');
  {
    // A column the conversion does not know, holding data: it refuses rather than drop it.
    const db = lib.openDb(bad);
    db.exec("ALTER TABLE artists ADD COLUMN geheim TEXT; UPDATE artists SET geheim = 'x' WHERE id = 1;");
    db.close();
  }
  const badBefore = bytes(bad);
  const refused = db2.validateImportCandidate(bad);
  check('a generation-1 file the conversion refuses is refused by the import check', /umstellen/.test(refused ?? '') && /geheim/.test(refused ?? ''), String(refused));
  check('…which leaves the candidate byte-identical', sameBytes(badBefore, bytes(bad)));
  const good = freshFile('import-ok.db');
  const goodBefore = bytes(good);
  check('a convertible generation-1 file passes', db2.validateImportCandidate(good) === null);
  check('…untouched, the rehearsal ran on a copy', sameBytes(goodBefore, bytes(good)) && !existsSync(db2.preV2SnapshotPath(good)));
  check('the rehearsal leaves no temporary directory behind', probes() === leftBefore, `${probes()} vs ${leftBefore}`);
}

/* ---------- 13. nothing v1 kept expires ---------- */

// v1's purge skipped a trashed row anything still pointed at, so it stayed until deleted by hand.
// Converted, it must stay too, however much time passes.
console.log('\n── 13. What v1 kept, stays');
{
  const file = freshFile('expiry.db');
  const { db } = openV2(file);
  // Sixty more days on every clock, then the sweep.
  db.exec("UPDATE trash_batches SET at = datetime(at, '-60 days')");
  for (const t of ['pages', 'texts', 'tasks', 'events', 'contacts', 'links', 'custom_columns']) {
    db.exec(`UPDATE ${t} SET deleted_at = datetime(deleted_at, '-60 days') WHERE deleted_at IS NOT NULL`);
  }
  db2.purgeExpired(db);
  const has = (t, id) => n(db, `SELECT COUNT(*) AS n FROM ${t} WHERE id = ?`, id) === 1;
  const kept = [['pages', 2], ['tasks', 20], ['tasks', 21], ['contacts', 20], ['links', 20], ['texts', 8], ['links', 21], ['tasks', 13], ['tasks', 14]];
  check('a trashed owner with live children, and the children, survive the sweep', kept.every(([t, id]) => has(t, id)),
    json(kept.filter(([t, id]) => !has(t, id))));
  check('…while trash nothing pointed at goes as before', !has('tasks', 22) && !has('links', 12));
  check('…and the sweep leaves nothing dangling', rows(db, 'PRAGMA foreign_key_check').length === 0);
  db.close();
}
{
  // References the conversion does not carry over: a column scoped to a trashed artist (made
  // season-wide) and an empty link list on one (a Bereich, no row). v1 kept both artists.
  const file = freshFile('expiry-refs.db');
  {
    const raw = lib.openDb(file);
    raw.exec(`
      INSERT INTO artists (id, name, deleted_at) VALUES (5, 'Emil', '${OLD_TRASH}'), (6, 'Fritz', '${OLD_TRASH}');
      INSERT INTO custom_columns (id, name, type, scope, artist_id, kind) VALUES (53, 'Nur Dora', 'text', 'artist', 4, 'custom');
      INSERT INTO custom_sections (id, artist_id, name, type) VALUES (12, 5, 'Leere Liste', 'links');
    `);
    raw.close();
  }
  const { db } = openV2(file);
  db.exec("UPDATE trash_batches SET at = datetime(at, '-60 days')");
  db.exec("UPDATE pages SET deleted_at = datetime(deleted_at, '-60 days') WHERE deleted_at IS NOT NULL");
  db2.purgeExpired(db);
  const artistLeft = (id) => n(db, 'SELECT COUNT(*) AS n FROM pages WHERE origin = ?', `artist:${id}`) === 1;
  check('a trashed artist a scoped column pointed at survives the sweep', artistLeft(4));
  check('…and so does one with a live link list on it', artistLeft(5));
  check('…while one nothing pointed at goes', !artistLeft(6));
  db.close();
}

/* ---------- 14. a Projekt without its Künstler ---------- */

console.log('\n── 14. A Projekt without its Künstler');
{
  const file = freshFile('orphan-project.db');
  {
    const raw = lib.openDb(file);
    raw.exec(`PRAGMA foreign_keys = OFF; INSERT INTO projects (id, artist_id, code, name) VALUES (8, 99, 'W', 'Waisenprojekt');`);
    raw.close();
  }
  /** @type {any} */
  let opened = null;
  try {
    opened = openV2(file);
  } catch (e) {
    check('a season with a Projekt whose Künstler is gone converts', false, e.message);
  }
  if (opened) {
    const { db, report } = opened;
    const root = one(db, 'SELECT id FROM pages WHERE parent_id IS NULL').id;
    const lists = flatList(layoutOf(db, root)).filter((b) => b.kind === 'unterseiten');
    check('it hangs off the root', one(db, 'SELECT parent_id FROM pages WHERE id = 8')?.parent_id === root && report?.homedToRoot >= 1);
    check('…and the root lists it, beside its Künstler list', lists.some((b) => b.config?.typeFilter?.includes('projekt'))
      && lists.some((b) => b.config?.typeFilter?.includes('kuenstler')), json(lists.map((b) => b.config?.typeFilter)));
    db.close();
  }
}

/* ---------- 15. the Projekt text slot ---------- */

// Three names on the live Projekte, each on at least half of them: „Technik" on all three (once
// spelled „technik"), „Ablauf" and „Catering" on two each — Ablauf met first. Only the most
// common joins the template; the others stay on their pages.
console.log('\n── 15. The Projekt text slot');
{
  const file = freshFile('slots.db');
  {
    const raw = lib.openDb(file);
    const lay = (keys) => sq(json([
      ...keys.map((key) => ({ key, width: 'full' })),
      { key: 'kontakte', width: 'half' }, { key: 'links', width: 'half' }, { key: 'termine', width: 'full' }, { key: 'aufgaben', width: 'full' },
    ]));
    raw.exec(`
      INSERT INTO custom_sections (id, artist_id, project_id, name, type, value, sort_order) VALUES
        (20, NULL, 1, 'Ablauf', 'text', 'a', 1),
        (21, NULL, 3, 'Catering', 'text', 'b', 1),
        (22, NULL, 3, 'Ablauf', 'text', 'c', 2),
        (23, NULL, 5, 'Catering', 'text', 'd', 0),
        (24, NULL, 5, 'technik', 'text', 'e', 1),
        (25, NULL, 5, 'Catering', 'text', 'f', 2);
      UPDATE projects SET layout = ${lay(['cs20', 'cs6'])} WHERE id = 1;
      UPDATE projects SET layout = ${lay(['cs21', 'cs22', 'cs7'])} WHERE id = 3;
      UPDATE projects SET layout = ${lay(['cs23', 'cs24', 'cs25'])} WHERE id = 5;
    `);
    raw.close();
  }
  const { db, report } = openV2(file);
  const tpl = JSON.parse(one(db, "SELECT template FROM page_types WHERE key = 'projekt'").template);
  const notes = tpl.filter((b) => b.kind === 'notiz').map((b) => `${b.key}:${b.title}`).join();
  check('only the name on the most pages joins the template, in its most common spelling, though another comes first',
    notes === 'notiz1:Technik', notes);
  check('…as the one text slot, the lists below it', shape(tpl) === 'notiz1:notiz@0/12 termine:termine@0/6 kontakte:kontakte@6/6 links:links@6/6 aufgaben:aufgaben@0/12' && tpl.every((b, i) => b.y === i), shape(tpl));
  const key = (id) => one(db, 'SELECT bereich_key FROM texts WHERE id = ?', id)?.bereich_key;
  const keys = [6, 7, 24].map(key);
  check('every text under that name is keyed into the slot', json(keys) === json(['notiz1', 'notiz1', 'notiz1']), json(keys));
  check('the other names stay on their pages, appended in today\'s order',
    shape(layoutOf(db, 1)) === `${shape(tpl)} cs20:notiz@0/12` && shape(layoutOf(db, 3)) === `${shape(tpl)} cs21:notiz@0/12 cs22:notiz@0/12`
      && shape(layoutOf(db, 5)) === `${shape(tpl)} cs23:notiz@0/12 cs25:notiz@0/12`,
    [1, 3, 5].map((id) => shape(layoutOf(db, id)).split(' ').slice(5).join(' ')).join(' | '));
  check('report: one name made the slot, three texts in it, none filled', report?.cutover.slots.projekt === 1 && report?.cutover.slotTexts === 3
    && report?.cutover.slotsFilled === 0, json(report?.cutover.slots));
  db.close();
}

// Six live Projekte: „Technik" on three (half), „Rider" on two (less), Gamma's only text is a
// Rider, project 11 has a Rider and a „Presse", project 12 no text at all.
console.log('\n── 15b. Who gets the text slot');
{
  const file = freshFile('slot-fill.db');
  {
    const raw = lib.openDb(file);
    raw.exec(`
      INSERT INTO projects (id, artist_id, code, name) VALUES (10, 1, 'A3', 'Delta'), (11, 1, 'A4', 'Epsilon'), (12, 1, 'A5', 'Zeta');
      INSERT INTO custom_sections (id, artist_id, project_id, name, type, value, sort_order) VALUES
        (30, NULL, 10, 'Technik', 'text', 'a', 0),
        (31, NULL, 5, 'Rider', 'text', 'b', 0),
        (32, NULL, 11, 'Rider', 'text', 'c', 0),
        (33, NULL, 11, 'Presse', 'text', 'd', 1);
    `);
    raw.close();
  }
  const { db, report } = openV2(file);
  const tpl = JSON.parse(one(db, "SELECT template FROM page_types WHERE key = 'projekt'").template);
  const notes = tpl.filter((b) => b.kind === 'notiz').map((b) => `${b.key}:${b.title}`).join();
  check('a name on half the Projekt pages names the slot; a pair on fewer does not join the template', notes === 'notiz1:Technik', notes);
  const key = (id) => one(db, 'SELECT bereich_key FROM texts WHERE id = ?', id)?.bereich_key;
  const gamma = layoutOf(db, 5);
  check('a page whose only text has another name puts it in the slot, under its own title',
    key(31) === 'notiz1' && shape(gamma) === shape(tpl) && gamma[0].title === 'Rider', json(gamma[0]));
  const eps = layoutOf(db, 11);
  check('a page with two such texts: the first fills the slot, the second is appended',
    key(32) === 'notiz1' && eps[0].title === 'Rider' && key(33) === 'cs33' && shape(eps) === `${shape(tpl)} cs33:notiz@0/12`, shape(eps));
  const follows = (id) => one(db, 'SELECT layout FROM pages WHERE id = ?', id)?.layout === null;
  check('pages with the slot\'s name, and a page with no text at all, follow the template', [1, 3, 10, 12].every(follows) && !follows(5) && !follows(11));
  const emptySlots = rows(db, "SELECT p.id FROM pages p JOIN page_types t ON t.id = p.type_id AND t.key = 'projekt' WHERE p.deleted_at IS NULL")
    .filter((r) => flatList(layoutOf(db, r.id)).some((b) => b.kind === 'notiz' && !one(db, 'SELECT 1 AS n FROM texts WHERE page_id = ? AND bereich_key = ? AND deleted_at IS NULL', r.id, b.key)))
    .map((r) => r.id);
  check('an empty Notiz only where the page has no text', json(emptySlots) === json([12]), json(emptySlots));
  check('report: one name made a Notiz, three texts in it by name, two by filling',
    report?.cutover.slots.projekt === 1 && report?.cutover.slotTexts === 3 && report?.cutover.slotsFilled === 2, json(report?.cutover));
  db.close();
}

/* ---------- 16. deep subtask trees ---------- */

// The v1 chain lifts every task deeper than one level to its tree's root (SRV-11); generation 2
// holds two levels. A three- and a four-level tree, the third level of the latter trashed, the
// levels on different owners.
console.log('\n── 16. Deep subtask trees');
{
  const file = freshFile('deep.db');
  {
    const raw = lib.openDb(file);
    raw.exec(`
      INSERT INTO tasks (id, artist_id, project_id, title, custom_values, parent_id, deleted_at) VALUES
        (40, NULL, 1, 'Ebene 1', '{}', NULL, NULL),
        (41, NULL, 1, 'Ebene 2', '{}', 40, NULL),
        (42, NULL, 3, 'Ebene 3', '{}', 41, '${OLD_TRASH}'),
        (43, 2, NULL, 'Ebene 4', '{}', 42, NULL),
        (50, 1, NULL, 'Baum 2', '{}', NULL, NULL),
        (51, 1, NULL, 'Ebene 2', '{}', 50, NULL),
        (52, NULL, 5, 'Ebene 3', '{}', 51, NULL);
    `);
    raw.close();
  }
  /** @type {any} */
  let opened = null;
  try {
    opened = openV2(file);
  } catch (e) {
    check('a season with deep subtask trees converts', false, e.message);
  }
  if (opened) {
    const { db } = opened;
    const task = (id) => one(db, 'SELECT * FROM tasks WHERE id = ?', id);
    const ids = [40, 41, 42, 43, 50, 51, 52];
    check('nothing lost: every row there, the trashed one trashed, the rest live',
      ids.every((id) => task(id)) && ids.filter((id) => task(id).deleted_at !== null).join() === '42', json(ids.map((id) => task(id)?.deleted_at ?? null)));
    check('exactly two levels: no subtask of a subtask', n(db, 'SELECT COUNT(*) AS n FROM tasks c JOIN tasks p ON p.id = c.parent_id WHERE p.parent_id IS NOT NULL') === 0);
    check('every deeper task hangs off its tree\'s root', json([41, 42, 43, 51, 52].map((id) => task(id).parent_id)) === json([40, 40, 40, 50, 50]),
      json([41, 42, 43, 51, 52].map((id) => task(id).parent_id)));
    const anna = one(db, "SELECT id FROM pages WHERE origin = 'artist:1'").id;
    check('…on its root\'s page and Bereich key',
      [41, 42, 43].every((id) => task(id).page_id === 1) && [51, 52].every((id) => task(id).page_id === anna)
        && [41, 42, 43, 51, 52].every((id) => task(id).bereich_key === task(task(id).parent_id).bereich_key));
    const b = one(db, 'SELECT * FROM trash_batches WHERE id = ?', task(42).del_batch);
    check('the trashed middle level is its own batch; the level below it, live in v1, stays live',
      b?.root_table === 'tasks' && b?.root_id === 42 && task(42).deleted_at === OLD_TRASH && task(43).deleted_at === null && task(43).del_batch === null);
    db.close();
  }
}

/* ---------- 17. a trashed row on a page without its kind ---------- */

// The one row the conversion cannot key: trashed on a page with no Bereich of its kind — the
// season contact, trashed, on a root whose template has no Kontakte. A restore gives it one, and
// stores its key then — never NULL once it is live.
console.log('\n── 17. A restore keys what the conversion could not');
{
  const file = freshFile('unkeyed-trash.db');
  {
    const raw = lib.openDb(file);
    raw.exec(`UPDATE contacts SET deleted_at = '${OLD_TRASH}' WHERE id = 30`);
    raw.close();
  }
  const { db } = openV2(file);
  const trash = await import(join(SRC, 'lib/trash.ts'));
  const row = () => one(db, 'SELECT page_id, bereich_key, deleted_at, del_batch FROM contacts WHERE id = 30');
  const page = row().page_id;
  check('a trashed contact on a page with no Kontakte stays unkeyed', row().bereich_key === null && !flatList(layoutOf(db, page)).some((b) => b.kind === 'kontakte'), json(row()));
  trash.restoreBatch(db, row().del_batch);
  const back = flatList(layoutOf(db, page)).filter((b) => b.kind === 'kontakte').map((b) => b.key);
  check('…and its restore appends a Kontakte and stores its key', row().deleted_at === null && back.length === 1 && row().bereich_key === back[0], json([row(), back]));
  db.close();
}

/* ---------- 18. a kind the season never used ---------- */

// The same season without a single event, not even a trashed one — a handbook season. Its
// templates leave Termine out, and what is left re-packs so no half row stays blank.
console.log('\n── 18. A kind the season never used');
const grid = await import(join(REPO, 'client/src/lib/gridLayout.ts'));
{
  const fileW = freshFile('with-events.db');
  const file = freshFile('no-events.db');
  {
    const raw = lib.openDb(file);
    raw.exec('DELETE FROM links WHERE event_id IS NOT NULL; DELETE FROM events;');
    raw.close();
  }
  const { db: W, report: RW } = openV2(fileW);
  const { db, report } = openV2(file);
  const tpl = (d, key) => JSON.parse(one(d, 'SELECT template FROM page_types WHERE key = ?', key).template);
  const [f, k, p] = ['festival', 'kuenstler', 'projekt'].map((key) => tpl(db, key));
  check('no template keeps a Termine, the roll-ups included', [f, k, p].every((t) => !flatList(t).some((b) => b.kind === 'termine')), [f, k, p].map(shape).join(' | '));
  check('Festival: Aufmerksamkeit 7 and Dokumente 5 in the row Nächste Termine left, Künstler 12, Aufgaben 12',
    shape(f) === 'aufmerksamkeit:aufmerksamkeit@0/7 links:links@7/5 kuenstler:unterseiten@0/12 aufgaben:aufgaben@0/12', shape(f));
  check('Künstler: Projekte 12, Kontakte 6 + Dokumente 6 side by side, Aufgaben 12',
    shape(k) === 'projekte:unterseiten@0/12 kontakte:kontakte@0/6 links:links@6/6 aufgaben:aufgaben@0/12', shape(k));
  check('Projekt: the text slot 12, Kontakte 6 + Dokumente 6 side by side, Aufgaben 12',
    shape(p) === 'notiz1:notiz@0/12 kontakte:kontakte@0/6 links:links@6/6 aufgaben:aufgaben@0/12', shape(p));
  check('y is reading order', [f, k, p].every((t) => t.every((b, i) => b.y === i)));
  // Only place and width move: titles, roll-ups, filters and fixed heights stay the full templates'.
  const asIn = (t, key) => t.every((b) => {
    const { x: _x, w: _w, y: _y, ...rest } = b;
    const { x: _fx, w: _fw, y: _fy, ...full } = tpl(W, key).find((o) => o.key === b.key) ?? {};
    return json(rest) === json(full);
  });
  check('…every other field as in the templates of the same season with its events', asIn(f, 'festival') && asIn(k, 'kuenstler') && asIn(p, 'projekt'));

  // The grid's own flow, at several heights: nothing overlaps, ranks() reads back y, the pairs share a row.
  const HEIGHTS = [() => 200, (i) => (i % 2 ? 120 : 360), (i) => (i % 2 ? 360 : 90)];
  const flowed = (t, hOf) => grid.flow(t.map((b, i) => ({ id: b.key, x: b.x, w: b.w, key: b.y, h: b.h ?? hOf(i) })));
  const sound = (t) => HEIGHTS.every((hOf) => {
    const placed = flowed(t, hOf);
    const rank = grid.ranks(placed);
    const apart = placed.every((a, i) => placed.slice(i + 1).every((b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.top + a.h <= b.top || b.top + b.h <= a.top));
    return apart && t.every((b) => rank.get(b.key) === b.y);
  });
  check('flowed by the grid: no overlap, and ranks() equals y', [f, k, p].every(sound));
  const beside = (t, a, b) => HEIGHTS.every((hOf) => {
    const placed = flowed(t, hOf);
    const [pa, pb] = [a, b].map((key) => placed.find((x) => x.id === key));
    return pa.top === pb.top && pa.x + pa.w === pb.x;
  });
  check('…Aufmerksamkeit | Dokumente and Kontakte | Dokumente share a row',
    beside(f, 'aufmerksamkeit', 'links') && beside(k, 'kontakte', 'links') && beside(p, 'kontakte', 'links'));

  const ids = rows(db, 'SELECT id FROM pages ORDER BY id').map((r) => r.id);
  check('no page shows a Termine, trashed pages included', ids.every((id) => !flatList(layoutOf(db, id)).some((b) => b.kind === 'termine')));
  const followers = (d) => rows(d, 'SELECT id FROM pages WHERE layout IS NULL ORDER BY id').map((r) => r.id).join();
  check('the pages that follow their template with events follow it without them — none gets an own layout from this',
    followers(db) === followers(W) && followers(db) !== '', `${followers(db)} / ${followers(W)}`);
  const keys = (l) => flatList(l).filter((b) => b.kind !== 'termine').map((b) => `${b.key}:${b.kind}`).join(' ');
  check('every page keeps the same Bereiche but its Termine', ids.every((id) => keys(layoutOf(db, id)) === keys(layoutOf(W, id))),
    json(ids.filter((id) => keys(layoutOf(db, id)) !== keys(layoutOf(W, id)))));
  check('a page with its own layout has it on the re-packed template, a link list in the Links slot included',
    shape(layoutOf(db, 11)) === `${shape(k)} cs3:notiz@0/12`
      && shape(layoutOf(db, 9)) === 'projekte:unterseiten@0/12 kontakte:kontakte@0/6 cs5:links@6/6 aufgaben:aufgaben@0/12 cs4:notiz@0/12',
    `${shape(layoutOf(db, 11))} | ${shape(layoutOf(db, 9))}`);
  check('report: Termine left out, one template Bereich per type',
    json(report?.cutover.omitted) === json({ kinds: ['termine'], bereiche: { festival: 1, kuenstler: 1, projekt: 1 } }), json(report?.cutover.omitted));
  check('…and nothing left out of the season with its events',
    json(RW?.cutover.omitted) === json({ kinds: [], bereiche: { festival: 0, kuenstler: 0, projekt: 0 } }), json(RW?.cutover.omitted));
  W.close();
  db.close();
}

// One event, and that one trashed: the season has used Termine, so they stay — and the restore
// finds the Bereich its key names.
{
  const file = freshFile('one-trashed-event.db');
  {
    const raw = lib.openDb(file);
    raw.exec(`DELETE FROM links WHERE event_id IS NOT NULL; DELETE FROM events;
      INSERT INTO events (id, project_id, type, title, start_at, all_day, deleted_at) VALUES (60, 1, 'Termin', 'Abgesagt', '2026-09-02', 1, '${OLD_TRASH}');`);
    raw.close();
  }
  const { db, report } = openV2(file);
  const trash = await import(join(SRC, 'lib/trash.ts'));
  const tpl = (key) => JSON.parse(one(db, 'SELECT template FROM page_types WHERE key = ?', key).template);
  check('a season whose only event is trashed keeps the full templates, Termine included',
    shape(tpl('festival')) === shape(festival) && shape(tpl('kuenstler')) === shape(kT) && shape(tpl('projekt')) === shape(pT)
      && json(report?.cutover.omitted.kinds) === '[]',
    [tpl('festival'), tpl('kuenstler'), tpl('projekt')].map(shape).join(' | '));
  const ev = () => one(db, 'SELECT page_id, bereich_key, deleted_at, del_batch FROM events WHERE id = 60');
  check('…the trashed event keyed to its page\'s Termine', ev().page_id === 1 && ev().bereich_key === 'termine' && ev().deleted_at === OLD_TRASH, json(ev()));
  trash.restoreBatch(db, ev().del_batch);
  check('…and restored, it is live under that key, in its page\'s Termine, the page still on its template',
    ev().deleted_at === null && ev().bereich_key === 'termine' && flatList(layoutOf(db, 1)).some((b) => b.key === 'termine' && b.kind === 'termine')
      && one(db, 'SELECT layout FROM pages WHERE id = 1').layout === null,
    json(ev()));
  db.close();
}

// No item row of any kind, trashed ones included: a season created and never filled says nothing
// yet about what it is for, so it keeps the full templates like a fresh one. One trashed row of a
// single kind is enough to count as used, and then the other three kinds go.
{
  const noItems = 'PRAGMA foreign_keys = OFF; DELETE FROM links; DELETE FROM events; DELETE FROM contacts; DELETE FROM tasks;';
  const fileE = freshFile('never-filled.db');
  const fileT = freshFile('one-trashed-task.db');
  for (const [f, sql] of [[fileE, noItems], [fileT, `${noItems} INSERT INTO tasks (id, project_id, title, custom_values, deleted_at) VALUES (70, 1, 'Verworfen', '{}', '${OLD_TRASH}');`]]) {
    const raw = lib.openDb(f);
    raw.exec(sql);
    raw.close();
  }
  const { db: E, report: RE } = openV2(fileE);
  const { db: T, report: RT } = openV2(fileT);
  const tpl = (d, key) => one(d, 'SELECT template FROM page_types WHERE key = ?', key).template;
  check('a season never filled keeps the full templates, exactly as the season with all its items',
    tpl(E, 'festival') === json(festival) && tpl(E, 'kuenstler') === json(kT) && tpl(E, 'projekt') === json(pT),
    ['festival', 'kuenstler', 'projekt'].map((k) => shape(JSON.parse(tpl(E, k)))).join(' | '));
  check('…and reports nothing omitted', json(RE?.cutover.omitted) === json({ kinds: [], bereiche: { festival: 0, kuenstler: 0, projekt: 0 } }),
    json(RE?.cutover.omitted));
  const shapes = ['festival', 'kuenstler', 'projekt'].map((k) => shape(JSON.parse(tpl(T, k))));
  check('one trashed task is a season that has used Aufgaben: Termine, Kontakte and Dokumente go, Aufgaben stays',
    json(RT?.cutover.omitted.kinds) === json(['termine', 'kontakte', 'links']) && json(shapes) === json([
      'aufmerksamkeit:aufmerksamkeit@0/7 kuenstler:unterseiten@0/12 aufgaben:aufgaben@0/12',
      'projekte:unterseiten@0/12 aufgaben:aufgaben@0/12',
      'notiz1:notiz@0/12 aufgaben:aufgaben@0/12',
    ]),
    `${json(RT?.cutover.omitted.kinds)} ${shapes.join(' | ')}`);
  E.close();
  T.close();
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count.failures ? `✗ ${count.failures} von ${count.checks} Prüfungen fehlgeschlagen` : `✓ alle ${count.checks} Prüfungen ok`}`);
process.exit(count.failures ? 1 : 0);
