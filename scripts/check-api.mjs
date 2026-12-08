/**
 * Regression guard for the server's data invariants: boots the real server against a throwaway
 * data dir and drives the API over HTTP. Standalone by decision (docs/DECISIONS.md „No test
 * framework — REVERSED"): the value is a real server, sqlite file and HTTP round trip, so nothing
 * here is to be ported into Vitest. Every assertion is a *server* invariant the 2026-07 review
 * found broken at least once.
 *
 *   npm run check:api
 *
 * The purge cases need a restart (the sweep runs at startup), so the server boots twice around a
 * direct sqlite backdating step — on `tsx index.ts`, not `npm run dev`, whose `tsx watch`
 * supervisor would answer the second boot's health check from the first process.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCheck, MARKERS } from './lib/check.mjs';
import { fetch, request } from './lib/http.mjs';
import { requireFreePorts } from './lib/ports.mjs';
import { tailLog } from './lib/server.mjs';
import { openDb, pragma } from './lib/sqlite.mjs';
import { waitUntil } from './lib/wait.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(REPO, 'server', 'package.json'));
// The .xlsx is read back with the same ExcelJS the route writes with, from server/node_modules.
const ExcelJS = require('exceljs');

const PORT = 4323; // not 4317/4319/4321: dev server, check:backup and check:dates own those
const API = `http://localhost:${PORT}/api`;

const { check, count } = createCheck(MARKERS.narrow);

/** Refuse to run when something already holds the port (see `lib/ports.mjs`). */
await requireFreePorts(
  [PORT],
  (port) =>
    `FAIL  Port ${port} ist belegt — vermutlich ein übrig gebliebener Server aus einem\n` +
    `      früheren Lauf. Beenden mit:  lsof -ti tcp:${port} | xargs kill`,
  { hosts: ['127.0.0.1'] },
);

const dataDir = mkdtempSync(join(tmpdir(), 'auftakt-check-api-'));

/** @type {import('node:child_process').ChildProcess | null} */
let server = null;
const serverLog = tailLog();

// No process group: `tsx` is spawned directly, not through a shell, so the pid is the server.
// `reset()` is for the purge cases' stop/start.
function startServer() {
  serverLog.reset();
  server = spawn(join(REPO, 'server/node_modules/.bin/tsx'), [join(REPO, 'server/src/index.ts')], {
    env: { ...process.env, AUFTAKT_DATA_DIR: dataDir, AUFTAKT_PORT: String(PORT) },
    cwd: join(REPO, 'server'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverLog.attach(server);
  return waitUntil(() => fetch(`${API}/health`).then((r) => r.ok), {
    timeoutMs: 20_000,
    intervalMs: 150,
    onTimeout: () => `Server-Start Zeitüberschreitung\n${serverLog.read().slice(-600)}`,
  });
}

async function stopServer() {
  if (!server) return;
  // A const, because the module-level `let` is not narrowed inside the callback below.
  const running = server;
  const dead = new Promise((res) => running.once('exit', res));
  running.kill();
  await dead;
  server = null;
}

/**
 * Raw request: status and parsed body, never throws on a non-2xx. `body` is `any`, as in
 * `lib/http.mjs`.
 * @returns {Promise<{ status: number, body: any }>}
 */
async function req(method, path, body, headers = {}) {
  return request(API + path, { method, body, headers, empty: null });
}

/**
 * …and the same, asserting success, for fixture setup where a failure is not the point.
 * @returns {Promise<any>}
 */
async function ok(method, path, body, headers) {
  const r = await req(method, path, body, headers);
  if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

const seasonFile = (name) => join(dataDir, name);

/**
 * The export's sheet „Aufgaben" as rows of cell texts, header first.
 * @returns {Promise<string[][]>}
 */
async function sheetOf(query) {
  const res = await fetch(`${API}/export/tasks.xlsx${query}`);
  const wb = new ExcelJS.Workbook();
  // ExcelJS's types predate the generic `Buffer`.
  await wb.xlsx.load(/** @type {any} */ (Buffer.from(await res.arrayBuffer())));
  // No such sheet is the export broken outright: stop with the reason.
  const sheet = wb.getWorksheet('Aufgaben');
  if (!sheet) throw new Error(`Die .xlsx zu „${query}“ hat kein Blatt „Aufgaben“ (HTTP ${res.status})`);
  /** @type {string[][]} */
  const rows = [];
  sheet.eachRow((row) => {
    const cells = [];
    for (let c = 1; c <= sheet.columnCount; c++) cells.push(String(row.getCell(c).value ?? ''));
    rows.push(cells);
  });
  return rows;
}

/**
 * Replace a season file with a generation-1 one, written by the frozen v1 open path under the
 * server's tsx — the shape the last v1 build left. Only for a file no running server holds open.
 * @param {string} file
 * @param {string} saison
 * @param {string} artist
 */
function buildV1Season(file, saison, artist) {
  for (const sfx of ['', '-wal', '-shm']) rmSync(file + sfx, { force: true });
  const script = join(dataDir, 'v1-build.mts');
  writeFileSync(
    script,
    `const lib = await import(${JSON.stringify(join(REPO, 'server/src/lib/sqlite.ts'))});
     const v1 = await import(${JSON.stringify(join(REPO, 'server/src/legacy/v1.ts'))});
     const db = lib.openDb(${JSON.stringify(file)});
     v1.v1InitDb(db, true);
     db.prepare("UPDATE settings SET value = ? WHERE key = 'saison'").run(${JSON.stringify(saison)});
     db.prepare('INSERT INTO artists (name) VALUES (?)').run(${JSON.stringify(artist)});
     db.close();`,
  );
  const out = spawnSync(join(REPO, 'server/node_modules/.bin/tsx'), [script], { encoding: 'utf8', cwd: join(REPO, 'server') });
  if (out.status !== 0) throw new Error(`Die Saison der Generation 1 ließ sich nicht bauen:\n${out.stderr}`);
}

/**
 * Carried across the stop/start boundary, where the purge and the on-disk checks run.
 * @type {string | null}
 */
let copyTarget = null;
/** @type {string | null} */
let projectCopyTarget = null;
/** @type {string | null} */
let seasonScopeCopy = null;
/** @type {string | null} */
let seasonScopeBare = null;
/**
 * Row ids the purge section plants before the restart and asserts on after it. A bag, because it
 * is filled in two statements and inference from the first would reject the second.
 * @type {Record<string, number>}
 */
let purge = {};
/**
 * The non-default-season sweep (PR50-07): planted on disk before the restart, asserted around the
 * second boot.
 * @type {{ seasonId: number, file: string, pageId: number }}
 */
let sweep = { seasonId: 0, file: '', pageId: 0 };

function cleanup() {
  rmSync(dataDir, { recursive: true, force: true });
}
process.on('exit', cleanup);

try {
  await startServer();

  // The page tree every section builds on: the root (the season itself) and the built-in types.
  const ROOT = (await ok('GET', '/pages')).find((p) => p.parent_id === null).id;
  /** @type {Record<string, number>} */
  const TYPE = Object.fromEntries((await ok('GET', '/types')).map((t) => [t.key, t.id]));
  /** A Künstler page on the Übersicht — what most sections used an artist for. */
  const artistPage = (name, extra = {}) => ok('POST', '/pages', { type_id: TYPE.kuenstler, parent_id: ROOT, name, ...extra });
  /** A Projekt page under `parent`. */
  const projectPage = (parent, name, extra = {}) => ok('POST', '/pages', { type_id: TYPE.projekt, parent_id: parent, name, ...extra });

  // ------------------------------------------------------------------ writable allowlist
  // A column absent from `writable` is dropped silently — 200, value gone (CCL-24) — so assert
  // the drop. `createOnly` columns are the other half: set on create, refused when a PATCH moves them.
  console.log('\n== writable allowlist (CCL-24)');
  {
    const a = await ok('POST', '/pages', {
      type_id: TYPE.kuenstler,
      parent_id: ROOT,
      name: 'Allowlist',
      deleted_at: '2020-01-01 00:00:00',
      created_at: '1999-01-01 00:00:00',
      origin: 'artist:1',
      id: 9999,
    });
    check('an unlisted deleted_at is dropped on create', a.deleted_at === null, String(a.deleted_at));
    check('an unlisted created_at is dropped on create', !a.created_at.startsWith('1999'), a.created_at);
    check('an unlisted id is dropped on create', a.id !== 9999, String(a.id));
    check('an unlisted origin is dropped on create', a.origin === null, String(a.origin));

    const before = (await ok('GET', `/pages/${a.id}`)).created_at;
    const patched = await ok('PATCH', `/pages/${a.id}`, { name: 'Allowlist 2', created_at: '1999-01-01 00:00:00' });
    check('an unlisted created_at is dropped on patch', patched.created_at === before, patched.created_at);
    check('the listed column on the same payload still writes', patched.name === 'Allowlist 2', patched.name);

    const other = await artistPage('Allowlist-Ziel');
    const moved = await req('PATCH', `/pages/${a.id}`, { parent_id: other.id });
    check('a PATCH moving a create-only parent_id is refused', moved.status === 400, String(moved.status));
    const whole = await req('PATCH', `/pages/${a.id}`, { parent_id: ROOT, type_id: TYPE.kuenstler, name: 'Allowlist 3' });
    check('…while one carrying the stored values passes (a whole-row form patch)', whole.status === 200 && whole.body.name === 'Allowlist 3', `${whole.status} ${whole.body?.name}`);
    const task = await ok('POST', '/tasks', { page_id: a.id, title: 'bleibt' });
    const rehome = await req('PATCH', `/tasks/${task.id}`, { page_id: other.id });
    check("an item's page_id is not patchable — the transfer moves items", rehome.status === 400, String(rehome.status));
    const noPage = await req('POST', '/contacts', { name: 'ohne Seite' });
    check('an item create without page_id is refused', noPage.status === 400, String(noPage.status));
    const deadPage = await req('POST', '/contacts', { name: 'tote Seite', page_id: 999999 });
    check('…and so is one naming a page that does not exist', deadPage.status === 400, String(deadPage.status));
  }

  // ------------------------------------------------- a page's own layout (WP-25, SPEC §1)
  // Validated on every write; an arrangement canonically equal to the type's template is stored
  // as NULL, the „follows the template" sentinel, so „Zurück zur Vorlage" and an edit that
  // happens to restore it read the same.
  console.log('\n== a page carries its own layout, NULL while it equals the template (WP-25)');
  {
    const page = await artistPage('Anordnung');
    check('a fresh page follows its template', page.layout === null, String(page.layout));
    const template = JSON.parse((await ok('GET', `/types/${TYPE.kuenstler}`)).template);
    const own = template.map((b) => (b.key === 'kontakte' ? { ...b, w: 3 } : b));

    const set = await ok('PATCH', `/pages/${page.id}`, { layout: own });
    check('an arrangement of its own is stored as JSON text', JSON.parse(set.layout ?? '[]').find((b) => b.key === 'kontakte')?.w === 3, String(set.layout));
    const read = await ok('GET', `/pages/${page.id}`);
    check('…and reads back unparsed', read.layout === set.layout, String(read.layout));

    // Same content, keys in another order and as JSON text: equal by what the user sees.
    const shuffled = JSON.stringify(template.map((b) => Object.fromEntries(Object.entries(b).reverse())));
    const back = await ok('PATCH', `/pages/${page.id}`, { layout: shuffled });
    check('a layout equal to the template is stored as NULL', back.layout === null, String(back.layout));
    await ok('PATCH', `/pages/${page.id}`, { layout: own });
    const cleared = await ok('PATCH', `/pages/${page.id}`, { layout: null });
    check('null puts it back on the template', cleared.layout === null, String(cleared.layout));

    for (const [what, layout] of [
      ['an unknown kind', [{ key: 'x', kind: 'quatsch', x: 0, w: 4, y: 0 }]],
      ['a Bereich past the grid', [{ key: 'x', kind: 'aufgaben', x: 6, w: 8, y: 0 }]],
      ['a Bereich narrower than its kind allows', [{ key: 'x', kind: 'aufgaben', x: 0, w: 2, y: 0 }]],
      ['a key used twice', [{ key: 'x', kind: 'aufgaben', x: 0, w: 6, y: 0 }, { key: 'x', kind: 'termine', x: 6, w: 6, y: 1 }]],
      ['a key repeated inside a Gruppe', [{ key: 'g', kind: 'gruppe', x: 0, w: 6, y: 0, children: [{ key: 'g', kind: 'notiz', x: 0, w: 4, y: 0 }] }]],
      ['a Gruppe inside a Gruppe', [{ key: 'g', kind: 'gruppe', x: 0, w: 6, y: 0, children: [{ key: 'h', kind: 'gruppe', x: 0, w: 4, y: 0 }] }]],
      ['a fixed height below the minimum', [{ key: 'x', kind: 'aufgaben', x: 0, w: 6, y: 0, h: 20 }]],
      ['text that is not JSON', '[{'],
      ['something that is not a list', { key: 'x' }],
    ]) {
      const r = await req('PATCH', `/pages/${page.id}`, { layout });
      check(`${what} is refused`, r.status === 400, `${r.status} ${JSON.stringify(r.body)}`);
    }
    const unchanged = await ok('GET', `/pages/${page.id}`);
    check('…and none of them was stored', unchanged.layout === null, String(unchanged.layout));
    const badTemplate = await req('PATCH', `/types/${TYPE.kuenstler}`, { template: [{ key: 'x', kind: 'quatsch', x: 0, w: 4, y: 0 }] });
    check('a template is validated the same way', badTemplate.status === 400, String(badTemplate.status));
  }

  // ------------------------------------------------------------------ colour validation (CCL-12)
  // Keyed off `writable.includes('color')` in the factory, so this covers every table at once.
  console.log('\n== colours are validated on write (CCL-12)');
  {
    const bad = await req('POST', '/pages', { type_id: TYPE.kuenstler, parent_id: ROOT, name: 'Farbe', color: 'rot' });
    check('a non-hex colour is refused on create', bad.status === 400, String(bad.status));
    check('…with a German message', /Hex-Wert/.test(bad.body?.error ?? ''), bad.body?.error);

    const a = await artistPage('Farbe', { color: '#4f46e5' });
    check('a #rrggbb colour is accepted', a.color === '#4f46e5', a.color);

    const short = await req('PATCH', `/pages/${a.id}`, { color: '#abc' });
    check('a #rgb shorthand is accepted (hexToRgb expands it)', short.status === 200, String(short.status));

    const cleared = await ok('PATCH', `/pages/${a.id}`, { color: '' });
    check('an empty colour still clears', cleared.color === '', JSON.stringify(cleared.color));

    const badPatch = await req('PATCH', `/pages/${a.id}`, { color: 'javascript:alert(1)' });
    check('a non-hex colour is refused on patch too', badPatch.status === 400, String(badPatch.status));

    // Every other table that makes `color` writable goes through the same factory gate.
    const ty = await req('POST', '/types', { name: 'Typ', plural: 'Typen', color: 'blau' });
    check('the same guard covers page types', ty.status === 400, String(ty.status));
    const t = await req('POST', '/tasks', { title: 'T', page_id: a.id, color: 'grün' });
    check('…and tasks', t.status === 400, String(t.status));
    const l = await req('POST', '/links', { page_id: a.id, label: 'L', url: 'https://e.com', color: 'x' });
    check('…and links', l.status === 400, String(l.status));
    const c = await req('POST', '/contacts', { page_id: a.id, name: 'K', color: 'x' });
    check('…and contacts', c.status === 400, String(c.status));
  }

  // ------------------------------------------------------------------ list filters (SRV-09)
  // An invalid filter must not fail *open* (every row), and a repeated param must not 500.
  console.log('\n== list filter params (SRV-09)');
  {
    const page = await artistPage('Filter');
    await ok('POST', '/contacts', { page_id: page.id, name: 'Kontakt A' });
    const scoped = await ok('GET', `/contacts?page_id=${page.id}`);
    check('a valid filter narrows the list', scoped.length === 1, `${scoped.length} rows`);

    // The array case is the one that reaches the guard; Express 5's `simple` parser turns a
    // nested `?f[x]=` into a literal key that matches no filter.
    const repeated = await req('GET', '/contacts?page_id=1&page_id=2');
    check('a repeated filter param is a 400, not a 500', repeated.status === 400, String(repeated.status));

    const bogus = await req('GET', '/contacts?page_id=nonsense');
    check('an unparseable filter value is a 400, it does not fail open', bogus.status === 400, String(bogus.status));
    const nobody = await ok('GET', '/contacts?page_id=999999');
    check('a page that does not exist lists nothing', nobody.length === 0, `${nobody.length} rows`);

    const empty = await ok('GET', '/contacts?page_id=');
    check('an empty filter means "no filter", not "match 0" (SDL-09)', empty.length >= 1, `${empty.length} rows`);
  }

  // ------------------------------------------------ /reorder follows the allowlist (WP-35)
  //
  // `crud.ts` mounts it wherever `sort_order` is client-writable — a coupling typecheck cannot
  // see, so dropping `sort_order` from `writable` would silently 404 the drag handles.
  console.log('\n== /reorder is mounted wherever sort_order is writable (WP-35)');
  {
    const page = await artistPage('Sortierbar');
    const made = [];
    for (const name of ['Erster', 'Zweiter', 'Dritter']) {
      made.push(await ok('POST', '/contacts', { page_id: page.id, name }));
    }
    const ids = made.map((c) => c.id).reverse();
    await ok('POST', '/contacts/reorder', { ids });
    const rows = await ok('GET', `/contacts?page_id=${page.id}`);
    check(
      'a contact reorder is persisted and renumbers to 0..n-1',
      JSON.stringify(rows.map((c) => c.id)) === JSON.stringify(ids) && rows.every((c, i) => c.sort_order === i),
      rows.map((c) => `${c.name}:${c.sort_order}`).join(', '),
    );

    // Page types are a whole-list drag in Einstellungen.
    const others = (await ok('GET', '/types')).map((t) => t.id);
    const flipped = [...others].reverse();
    await ok('POST', '/types/reorder', { ids: flipped });
    const listed = (await ok('GET', '/types')).map((t) => t.id);
    check('a page-type reorder is persisted', JSON.stringify(listed) === JSON.stringify(flipped), listed.join(','));
    await ok('POST', '/types/reorder', { ids: others });

    // Pages have no `sort_order` on the allowlist: their order is the tree's, moved by /move.
    const pageReorder = await req('POST', '/pages/reorder', { ids: [page.id] });
    check('pages have no /reorder — /move places them', pageReorder.status === 404, String(pageReorder.status));

    // The 409 arm: a stale id must roll the whole batch back, or two rows share an ordinal. The
    // batch *permutes* the rows, or „nothing moved" would pass with the rollback deleted.
    const staleIds = [...ids].reverse();
    const stale = await req('POST', '/contacts/reorder', { ids: [...staleIds, 999999] });
    check('a stale id rolls the whole batch back', stale.status === 409, String(stale.status));
    const unchanged = await ok('GET', `/contacts?page_id=${page.id}`);
    check(
      '…and the rows it did reach kept their old order',
      JSON.stringify(unchanged.map((c) => c.id)) === JSON.stringify(ids),
      unchanged.map((c) => c.id).join(','),
    );
  }

  // ------------------------------------------------- the dashboard's event columns (WP-33)
  //
  // `upcomingEvents` lists its own columns instead of `e.*`: the overview refetches after every
  // write and never renders `notes`. The query returns `unknown[]`, so `e.*` would still compile.
  // Here, not in check:dates, whose per-zone count is documented (docs/ARCHITECTURE.md).
  console.log('\n== the dashboard ships no event notes (WP-33)');
  {
    const artist = await artistPage('Dashboard');
    await ok('POST', '/events', {
      page_id: artist.id,
      type: 'Auftritt',
      title: 'Termin mit Notiz',
      start_at: '2099-09-01',
      all_day: 1,
      notes: '<p>lange Notiz</p>',
    });
    const dash = await ok('GET', '/dashboard?below=1');
    const row = dash.upcoming.find((e) => e.title === 'Termin mit Notiz');
    check('the event is on the dashboard', row != null, JSON.stringify(dash.upcoming.map((e) => e.title)));
    // `in`, not `== null`: a selected-but-NULL column is still shipped.
    check('no upcoming row carries notes', !dash.upcoming.some((e) => 'notes' in e), JSON.stringify(Object.keys(row ?? {})));
    // The other half — what the Termine Bereich renders: a dropped column is a blank cell.
    const want = ['id', 'page_id', 'bereich_key', 'type', 'title', 'start_at', 'end_at', 'all_day', 'location'];
    const missing = want.filter((k) => !(k in (row ?? {})));
    check('every column the page renders is there', missing.length === 0, missing.join(', '));
  }

  // ------------------------------------------------------------------ settings (SDL-06)
  console.log('\n== settings validation (SDL-06)');
  {
    const scalar = await req('PATCH', '/settings', { task_sort: 'nonsense' });
    check('a scalar task_sort is refused', scalar.status === 400, String(scalar.status));

    const list = await req('PATCH', '/settings', { task_sort: [] });
    check('an array task_sort is accepted', list.status === 200, String(list.status));

    const unknown = await ok('PATCH', '/settings', { luftschloss: 'x' });
    check('an unlisted settings key is dropped', unknown.luftschloss === undefined);

    const settings = await ok('GET', '/settings');
    check('the retention constants ride on the response (PGS-24)', settings.purge_after_days === 30 && settings.archive_after_days === 30);
    const readonly = await ok('PATCH', '/settings', { purge_after_days: 1 });
    check('…and are read-only by construction', readonly.purge_after_days === 30, String(readonly.purge_after_days));

    // Generation 2 keeps one arrangement per page type, its template: the layout keys are unlisted,
    // and a stale client writing one stores nothing.
    const retired = await ok('PATCH', '/settings', { artist_layout_saved: [], project_layout: [] });
    check('a retired layout key is dropped like any unlisted one', retired.artist_layout_saved === undefined && retired.project_layout === undefined, JSON.stringify([retired.artist_layout_saved, retired.project_layout]));
  }

  // --------------------------------------------------------------- announcements (WP-63)
  // Hand-installed into `seasons.json`, written by nothing, so two invariants make it safe: silent
  // without a payload, and unreachable through `settings`, which takes arbitrary keys — per-season
  // storage would forget dismissals on the next switch (WP-39 one key over).
  console.log('\n== announcements are registry-only and inert without a payload (WP-63)');
  {
    const registry = join(dataDir, 'seasons.json');
    /** Hand-install into the registry, the way the one real payload is installed. */
    const install = (announcements) => {
      const reg = JSON.parse(readFileSync(registry, 'utf8'));
      if (announcements === undefined) delete reg.announcements;
      else reg.announcements = announcements;
      writeFileSync(registry, JSON.stringify(reg, null, 2));
    };
    const pad = (n) => String(n).padStart(2, '0');
    const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const today = day(new Date());
    const inTwoMonths = new Date();
    inTwoMonths.setDate(inTwoMonths.getDate() + 60);

    const fresh = await ok('GET', '/announcements');
    check('an installation with no payload has nothing to announce', fresh.dated.length === 0, JSON.stringify(fresh.dated));
    check('…and no start has recorded a version yet', fresh.version === null, String(fresh.version));

    // The allowlist drops silently (CCL-24): assert the drop, and that it did not reach the registry.
    const dropped = await ok('PATCH', '/settings', {
      announcements: [{ id: 'via-settings', title: 'Nein', body: 'Nein', date: today.slice(5) }],
      announcementsSeen: { version: '9.9.9' },
    });
    check('an announcements key is dropped by PATCH /settings', dropped.announcements === undefined);
    check('…and so is the seen marker', dropped.announcementsSeen === undefined);
    const untouched = await ok('GET', '/announcements');
    check('…and neither reached the registry', untouched.version === null && untouched.dated.length === 0, JSON.stringify(untouched));

    // The first-start marker keeps „Was ist neu" quiet on a fresh install.
    const marked = await ok('POST', '/announcements/seen', { version: '0.0.1' });
    check('a version can be marked seen', marked.version === '0.0.1', String(marked.version));
    check('…and it survives a re-read', (await ok('GET', '/announcements')).version === '0.0.1');
    const badVersion = await req('POST', '/announcements/seen', { version: '' });
    check('an empty version is refused', badVersion.status === 400, String(badVersion.status));

    // A neutral payload dated today, beside three rejects a hand-edited file really produces.
    install([
      { id: 'testfest', title: 'Testfest', body: 'Eine Zeile.\n\nGrüße', date: today.slice(5), celebrate: true, version: '9.9.9' },
      { id: 'spaeter', title: 'Später', body: 'Noch nicht.', date: day(inTwoMonths).slice(5) },
      { id: 'kaputt', title: 'Kaputt', body: 'x', date: 'irgendwann' },
      // A day February lacks: `Date.UTC(y, 1, 31)` rolls to 3 March, a day the payload never named.
      { id: 'unmoeglich', title: 'Unmöglich', body: 'x', date: '02-31' },
      'gar kein Objekt',
    ]);
    const due = await ok('GET', '/announcements');
    check('a payload dated today is due', due.dated.map((a) => a.id).join(',') === 'testfest', JSON.stringify(due.dated.map((a) => a.id)));
    check('…and carries its celebrate flag', due.dated[0]?.celebrate === true);
    // A *stored* announcement is a dated one: with a `version` it would confirm as a version, its
    // id never stamped, and come back on every start.
    check('…but never a version, whatever the file says', due.dated[0]?.version === undefined, JSON.stringify(due.dated[0]?.version));
    // A wrong shape in the hand-edited file drops out silently, never takes the route down.
    check('a malformed entry drops out instead of throwing', due.dated.length === 1);

    // The day is stamped server-side, never sent, or a client could make one repeat every start.
    const confirmed = await ok('POST', '/announcements/seen', { id: 'testfest' });
    check('confirming a dated announcement takes it out of the feed', confirmed.dated.length === 0, JSON.stringify(confirmed.dated));
    const storedDay = JSON.parse(readFileSync(registry, 'utf8')).announcementsSeen?.ids?.testfest;
    check('…and the day it was seen is stamped by the server', storedDay === today, String(storedDay));
    const badId = await req('POST', '/announcements/seen', { id: 42 });
    check('a non-string id is refused', badId.status === 400, String(badId.status));

    // „Seen" is keyed by id, so only an id seasons.json carries is accepted, in its own spelling;
    // an unknown one is a 404 and stores nothing.
    const unknown = await req('POST', '/announcements/seen', { id: 'gibt-es-nicht' });
    check('an id no stored announcement carries is refused', unknown.status === 404, String(unknown.status));
    const polluting = await req('POST', '/announcements/seen', { id: '__proto__' });
    check('…and so is one that is not an ASCII slug', polluting.status === 404, String(polluting.status));
    const ids = JSON.parse(readFileSync(registry, 'utf8')).announcementsSeen?.ids ?? {};
    check(
      '…neither of them reaches the registry',
      Object.keys(ids).join(',') === 'testfest' && !Object.hasOwn(ids, '__proto__'),
      Object.keys(ids).join(','),
    );

    install(undefined);
    check('removing the key makes the feature inert again', (await ok('GET', '/announcements')).dated.length === 0);
  }

  // ------------------------------------------------------------- landing conflicts (WP-53)
  // The two-window lost update: two reads of one generation, two writes computed from it. The
  // assertion that matters is that the refused write left the blob untouched.
  console.log('\n== a landing write built on a superseded read is refused (WP-53)');
  {
    const fresh = await ok('GET', '/landing');
    check('a landing that has never been written is generation 0', fresh.rev === 0, String(fresh.rev));

    // The in-process path — demo.ts and the seeders have no generation to name, and must not
    // need one.
    const unconditional = await ok('PATCH', '/landing', { documents: [{ label: 'Ohne rev', url: null }] });
    check('a patch without a rev still writes', unconditional.documents.length === 1);
    check('…and bumps the generation anyway', unconditional.rev === 1, String(unconditional.rev));

    const bad = await req('PATCH', '/landing', { notes: 'x', rev: 'nonsense' });
    check('a non-numeric rev is refused', bad.status === 400, String(bad.status));

    // Two windows read the same generation.
    const windowA = await ok('GET', '/landing');
    const windowB = await ok('GET', '/landing');
    check('both windows read the same generation', windowA.rev === windowB.rev, `${windowA.rev} / ${windowB.rev}`);

    // B gets there first: it adds a document, computed from what it read.
    const afterB = await ok('PATCH', '/landing', {
      documents: [...windowB.documents, { label: 'Von B', url: null }],
      rev: windowB.rev,
    });
    check('the first writer wins normally', afterB.documents.some((d) => d.label === 'Von B'));

    // A writes the array *it* read — the old bug, which silently erased „Von B".
    const refused = await req('PATCH', '/landing', {
      documents: [...windowA.documents, { label: 'Von A', url: null }],
      rev: windowA.rev,
    });
    check('a write from the superseded generation is refused', refused.status === 409, String(refused.status));
    check('…and the 409 carries the content it lost to, so the client need not re-GET', refused.body?.landing?.rev === afterB.rev, JSON.stringify(refused.body?.landing?.rev));

    const afterRefusal = await ok('GET', '/landing');
    check('…and nothing was written', afterRefusal.rev === afterB.rev, `${afterRefusal.rev} / ${afterB.rev}`);
    check("…so the other window's document is still there", afterRefusal.documents.some((d) => d.label === 'Von B'));
    check('…and the refused one is not', !afterRefusal.documents.some((d) => d.label === 'Von A'));

    // The retry onto what the 409 handed back: both windows' work survives, nobody is asked.
    const retried = await ok('PATCH', '/landing', {
      documents: [...refused.body.landing.documents, { label: 'Von A', url: null }],
      rev: refused.body.landing.rev,
    });
    check('a retry at the current generation is accepted', retried.rev === afterB.rev + 1, String(retried.rev));
    check('…and both windows kept their document', ['Von A', 'Von B'].every((l) => retried.documents.some((d) => d.label === l)), JSON.stringify(retried.documents.map((d) => d.label)));

    // One generation for the whole blob: a deliberate false conflict on an untouched key, which
    // the client answers with one extra round trip (useLanding().update).
    const staleNotes = await req('PATCH', '/landing', { notes: 'Notiz', rev: windowA.rev });
    check('a stale write is refused even for a key nobody else touched', staleNotes.status === 409, String(staleNotes.status));

    // …while the per-key merge itself is unchanged: writing one key leaves the others alone.
    const notesOnly = await ok('PATCH', '/landing', { notes: 'Notiz', rev: retried.rev });
    check('a notes write leaves the documents alone', notesOnly.documents.length === retried.documents.length, String(notesOnly.documents.length));
  }

  // ------------------------------------------------------------ settings conflicts (WP-R5)
  // The same lost update on the key/value `settings` table, which has a generation since WP-R5.
  console.log('\n== a settings write built on a superseded read is refused (WP-R5)');
  {
    // The in-process path and single-field editors have no generation to name, and need none.
    const unconditional = await ok('PATCH', '/settings', { labels: [{ key: 'aufgaben', label: 'Ohne rev' }] });
    check('a patch without a rev still writes', unconditional.labels?.[0]?.label === 'Ohne rev', JSON.stringify(unconditional.labels));
    check('the settings response carries a generation', Number.isInteger(unconditional.rev), String(unconditional.rev));
    // `rev` is a precondition, never a value: stored as a row, it would shadow the real generation.
    const revOnly = await ok('PATCH', '/settings', { rev: unconditional.rev });
    check('a rev is a precondition, not a stored setting', revOnly.rev === unconditional.rev, `${unconditional.rev} → ${revOnly.rev}`);

    const bad = await req('PATCH', '/settings', { labels: [], rev: 'nonsense' });
    check('a non-numeric rev is refused', bad.status === 400, String(bad.status));

    const windowA = await ok('GET', '/settings');
    const windowB = await ok('GET', '/settings');
    check('both windows read the same generation', windowA.rev === windowB.rev, `${windowA.rev} / ${windowB.rev}`);

    const afterB = await ok('PATCH', '/settings', {
      labels: [...windowB.labels, { key: 'termine', label: 'Von B' }],
      rev: windowB.rev,
    });
    check('the first writer wins normally', afterB.labels.some((l) => l.label === 'Von B'));
    check('…and the write moved the generation', afterB.rev > windowB.rev, `${windowB.rev} → ${afterB.rev}`);

    const refused = await req('PATCH', '/settings', {
      labels: [...windowA.labels, { key: 'kontakte', label: 'Von A' }],
      rev: windowA.rev,
    });
    check('a write from the superseded generation is refused', refused.status === 409, String(refused.status));
    check('…and the 409 carries the settings it lost to, so the client need not re-GET', refused.body?.settings?.rev === afterB.rev, JSON.stringify(refused.body?.settings?.rev));

    const afterRefusal = await ok('GET', '/settings');
    check('…and nothing was written', afterRefusal.rev === afterB.rev, `${afterRefusal.rev} / ${afterB.rev}`);
    check("…so the other window's heading is still there", afterRefusal.labels.some((l) => l.label === 'Von B'));
    check('…and the refused one is not', !afterRefusal.labels.some((l) => l.label === 'Von A'));

    // The retry a client runs on the 409: re-apply the *intent* to what came back with it.
    const retried = await ok('PATCH', '/settings', {
      labels: [...refused.body.settings.labels, { key: 'kontakte', label: 'Von A' }],
      rev: refused.body.settings.rev,
    });
    check('a retry at the current generation is accepted', retried.rev === afterB.rev + 1, String(retried.rev));
    check('…and both windows kept their heading', ['Von A', 'Von B'].every((l) => retried.labels.some((r) => r.label === l)), JSON.stringify(retried.labels));

    // One generation for the whole blob, as on the landing — deliberately.
    const staleOther = await req('PATCH', '/settings', { task_stats: [], rev: windowA.rev });
    check('a stale write is refused even for a key nobody else touched', staleOther.status === 409, String(staleOther.status));

    // Several keys in one patch are ONE generation, not one per key.
    const multi = await ok('PATCH', '/settings', { task_stats: [], link_categories: [], rev: retried.rev });
    check('a multi-key patch bumps the generation once', multi.rev === retried.rev + 1, `${retried.rev} → ${multi.rev}`);

    // An empty patch (all dropped by the allowlist) must not move the generation.
    const noop = await ok('PATCH', '/settings', { luftschloss: 'x', rev: multi.rev });
    check('a patch with nothing writable leaves the generation alone', noop.rev === multi.rev, `${multi.rev} → ${noop.rev}`);
  }

  // ------------------------------------------------------------------ task tree (SRV-11)
  // Two levels, and a subtask lives on its parent's page in its parent's Bereich (SPEC §1).
  console.log('\n== task parent_id rules (SRV-11, FIX-10)');
  {
    const page = await artistPage('Baum');
    const other = await artistPage('Baum-Nachbar');
    const root = await ok('POST', '/tasks', { title: 'Wurzel', page_id: page.id });
    const child = await ok('POST', '/tasks', { title: 'Kind', parent_id: root.id });
    check('a first-level subtask is accepted', child.parent_id === root.id, String(child.parent_id));
    check("…and lands on its parent's page without naming it", child.page_id === page.id, String(child.page_id));

    const third = await req('POST', '/tasks', { title: 'Enkel', page_id: page.id, parent_id: child.id });
    check('a third level is refused', third.status === 400, String(third.status));

    const self = await req('PATCH', `/tasks/${root.id}`, { parent_id: root.id });
    check('self-reference is refused', self.status === 400, String(self.status));

    const cycle = await req('PATCH', `/tasks/${root.id}`, { parent_id: child.id });
    check('a cycle is refused', cycle.status === 400, String(cycle.status));

    const elsewhere = await req('POST', '/tasks', { title: 'Fremd', page_id: other.id, parent_id: root.id });
    check("a subtask on another page than its parent's is refused", elsewhere.status === 400, String(elsewhere.status));

    const loner = await ok('POST', '/tasks', { title: 'Allein', page_id: page.id });
    const demote = await req('PATCH', `/tasks/${root.id}`, { parent_id: loner.id });
    check('a task with subtasks cannot become a subtask', demote.status === 400, String(demote.status));
  }

  // ------------------------------------------------------------- delete/restore (SRV-13, FIX-08)
  console.log('\n== delete & restore semantics (SRV-13, FIX-08)');
  {
    const page = await artistPage('Papierkorb');
    const first = await ok('DELETE', `/pages/${page.id}`);
    check('a delete reports that it removed the row', first.deleted === true && Number.isInteger(first.batch), JSON.stringify(first));

    const second = await ok('DELETE', `/pages/${page.id}`);
    check('a repeat delete answers {deleted:false}, not 404', second.deleted === false, JSON.stringify(second));

    const restored = await ok('POST', `/pages/${page.id}/restore`);
    check('restore brings the row back', restored.deleted_at === null);

    const missing = await req('POST', '/pages/999999/restore');
    check('restoring a row that no longer exists is a 404', missing.status === 404, String(missing.status));

    const contact = await ok('POST', '/contacts', { page_id: page.id, name: 'Einzeln' });
    const gone = await ok('DELETE', `/contacts/${contact.id}`);
    check('an item delete opens a batch of its own too', gone.deleted === true && Number.isInteger(gone.batch), JSON.stringify(gone));
    const back = await ok('POST', `/contacts/${contact.id}/restore`);
    check('…and its restore brings it back', back.deleted_at === null, String(back.deleted_at));
  }

  // --------------------------------------------------------------- delete preview (WP-34)
  // The numbers behind „Löschen" on a page: what a soft delete takes out of sight, so rows
  // already in the Papierkorb do not count.
  console.log('\n== delete preview counts live descendants only (WP-34)');
  {
    const artist = await artistPage('Vorschau');
    const keep = await projectPage(artist.id, 'Bleibt');
    const gone = await projectPage(artist.id, 'Schon weg');
    await ok('POST', '/tasks', { title: 'Aufgabe am Künstler', page_id: artist.id });
    await ok('POST', '/tasks', { title: 'Aufgabe am Projekt', page_id: keep.id });
    await ok('POST', '/contacts', { page_id: keep.id, name: 'Kontakt am Projekt' });
    await ok('POST', '/events', { page_id: gone.id, type: 'Auftritt', title: 'Termin am toten Projekt', start_at: '2026-09-03', all_day: 1 });

    const full = await ok('GET', `/pages/${artist.id}/dependents`);
    check('the page counts both subpages while both are live', full.byType.page === 2, JSON.stringify(full.byType));
    check('…by page type too', full.pageTypes.projekt === 2, JSON.stringify(full.pageTypes));

    await ok('DELETE', `/pages/${gone.id}`);
    const live = await ok('GET', `/pages/${artist.id}/dependents`);
    check('a trashed subpage drops out of the count', live.byType.page === 1, JSON.stringify(live.byType));
    check('…and so does the event on it', live.byType.event === undefined, JSON.stringify(live.byType));
    check('tasks are counted on the subpage as well as on the page', live.byType.task === 2, JSON.stringify(live.byType));
    check("a subpage's contact reaches the count", live.byType.contact === 1, JSON.stringify(live.byType));
    check('total agrees with the parts', live.total === Object.values(live.byType).reduce((a, b) => a + b, 0), JSON.stringify(live));

    const proj = await ok('GET', `/pages/${keep.id}/dependents`);
    check('a subpage counts its own rows', proj.byType.task === 1 && proj.byType.contact === 1, JSON.stringify(proj.byType));
    check('…and never counts upwards', proj.byType.page === undefined, JSON.stringify(proj.byType));

    const trashed = await req('GET', `/pages/${gone.id}/dependents`);
    check('a preview of an already-trashed page is a 404', trashed.status === 404, String(trashed.status));
    const nobody = await req('GET', '/pages/999999/dependents');
    check('a preview of a page that never existed is a 404', nobody.status === 404, String(nobody.status));
  }

  // ------------------------------------------- search: pages, items, Notizen, never the trash
  // Every hit type is filtered on its own `deleted_at` alone, which is enough only because a page
  // delete stamps its subtree and rows as one batch (C4): a hit under a trashed page was the dead
  // end SHL-07 closed, and a project under a trashed artist the one WP-34 found.
  console.log('\n== search finds pages, items and Notizen, and nothing in the Papierkorb (SPEC §5, WP-34)');
  {
    const artist = await artistPage('Suchbar');
    const project = await projectPage(artist.id, 'Suchprojekt', { code: 'SUCH1', notes: 'Wolkenkratzer' });
    await ok('POST', '/tasks', { page_id: project.id, title: 'Zebra füttern' });
    await ok('POST', '/events', { page_id: project.id, type: 'Termin', title: 'Probe', location: 'Zebrahaus', start_at: '2099-01-02', all_day: 1 });
    await ok('POST', '/contacts', { page_id: artist.id, name: 'Frau Zebra' });
    await ok('POST', '/links', { page_id: project.id, label: 'Plan', url: 'https://example.com/zebra' });
    const notiz = JSON.parse((await ok('GET', '/types')).find((t) => t.key === 'projekt').template).find((b) => b.kind === 'notiz');
    await ok('POST', '/texts', { page_id: project.id, bereich_key: notiz.key, body: '<p>Zebrastreifen malen</p>' });

    const code = await ok('GET', '/search?q=SUCH1');
    check('a page is found by its code', code.pages.some((p) => p.id === project.id && p.type_id === TYPE.projekt), JSON.stringify(code.pages));
    const notes = await ok('GET', '/search?q=Wolkenkratz');
    check('…and by its notes', notes.pages.some((p) => p.id === project.id), JSON.stringify(notes.pages));
    const zebra = await ok('GET', '/search?q=zebra');
    const got = (k) => zebra[k].map((r) => r.page_id);
    check(
      'every item kind is searched, each hit naming its page',
      JSON.stringify([got('tasks'), got('events'), got('contacts'), got('links')]) ===
        JSON.stringify([[project.id], [project.id], [artist.id], [project.id]]),
      JSON.stringify([got('tasks'), got('events'), got('contacts'), got('links')]),
    );
    const text = zebra.texts.find((t) => t.page_id === project.id);
    check('a Notiz is found by its text, under its heading', text?.bereich_key === notiz.key && text?.title === notiz.title, JSON.stringify(zebra.texts));
    const miss = await ok('GET', '/search?q=Zebrx');
    check('a miss finds nothing in any group', Object.values(miss).every((g) => g.length === 0), JSON.stringify(miss));
    const short = await ok('GET', '/search?q=Z');
    check('one character searches nothing', Object.values(short).every((g) => g.length === 0), JSON.stringify(short));
    await ok('POST', '/tasks', { page_id: project.id, title: 'Rabatt 100% sicher' });
    await ok('POST', '/tasks', { page_id: project.id, title: 'Rabatt 1000 sicher' });
    const pct = (await ok('GET', `/search?q=${encodeURIComponent('0% s')}`)).tasks.map((t) => t.title);
    check('a % in the query matches only itself (SRV-12)', JSON.stringify(pct) === JSON.stringify(['Rabatt 100% sicher']), pct.join(', '));

    await ok('DELETE', `/pages/${artist.id}`);
    const after = await ok('GET', '/search?q=zebra');
    check('nothing under a trashed page is found', Object.values(after).every((g) => g.length === 0), JSON.stringify(after));
    const page = await ok('GET', '/search?q=SUCH1');
    check('…nor the subpage itself (WP-34)', page.pages.length === 0, JSON.stringify(page.pages));
  }

  // ------------------------------------------- a page delete takes its subtree (WP-34, C4)
  // One batch over the live subtree and every live row on it: a row with deleted_at IS NULL has
  // live pages above it, so no read needs a parent-liveness join, and one restore brings it back.
  console.log('\n== a page delete takes its subpages and their rows as one batch (WP-34, C4)');
  {
    const artist = await artistPage('Verwaist');
    const project = await projectPage(artist.id, 'Waise');
    const task = await ok('POST', '/tasks', { title: 'Waisen-Aufgabe', page_id: project.id });
    await ok('POST', '/tasks', { title: 'Waisen-Unteraufgabe', parent_id: task.id });
    const earlier = await ok('POST', '/contacts', { page_id: project.id, name: 'schon vorher weg' });
    await ok('DELETE', `/contacts/${earlier.id}`);
    const listed = async () => (await ok('GET', '/pages')).some((p) => p.id === project.id);
    check('the subpage is in the tree while its parent is live', await listed());

    const del = await ok('DELETE', `/pages/${artist.id}`);
    check('and drops out of the tree once the parent is trashed', !(await listed()));
    const page = await req('GET', `/pages/${project.id}`);
    check('…its own page is a 404, not a half-rendered one', page.status === 404, String(page.status));
    const tasks = await ok('GET', `/tasks?page_id=${project.id}`);
    check('…and its rows left every list', tasks.length === 0, JSON.stringify(tasks));
    const entry = (await ok('GET', '/deleted')).find((b) => b.id === del.batch);
    check(
      'the Papierkorb shows the whole delete as one entry',
      entry?.counts.page === 2 && entry?.counts.task === 2 && entry?.root.label === 'Verwaist',
      JSON.stringify(entry),
    );

    // Any member's restore is the batch's restore.
    await ok('POST', `/pages/${project.id}/restore`);
    check('restoring a member brings the whole batch back', await listed());
    check('…with the page reachable again', (await req('GET', `/pages/${artist.id}`)).status === 200);
    check('…and its rows', (await ok('GET', `/tasks?page_id=${project.id}`)).length === 2);
    const contacts = await ok('GET', `/contacts?page_id=${project.id}`);
    check('a row trashed before the page stays in the Papierkorb', contacts.length === 0, JSON.stringify(contacts));
    check('…and the batch left the Papierkorb', !(await ok('GET', '/deleted')).some((b) => b.id === del.batch));
  }

  // ------------------------------------- the season card counts what the season shows (WP-34)
  console.log('\n== the season card drops a Künstler and its Projekte together (WP-34)');
  {
    const seasonId = (await ok('GET', '/seasons')).activeId;
    const stats = async () => (await ok('GET', '/seasons/stats'))[seasonId];
    const artist = await artistPage('Kennzahl');
    await projectPage(artist.id, 'Zählt mit');

    const before = await stats();
    await ok('DELETE', `/pages/${artist.id}`);
    const after = await stats();
    check('the Künstler leaves the count', after.artists === before.artists - 1, `${before.artists} → ${after.artists}`);
    check('…and its Projekt leaves with it', after.projects === before.projects - 1, `${before.projects} → ${after.projects}`);
  }

  // ------------------------------------------------------- the baseline order (WP-32, was TTU-11)
  // With no sort rule in effect the client keeps the API's order (`sortTasks` short-circuits), so
  // the ORDER BY may rank by nothing the user cannot see — not priority, whose column ships
  // hidden. Renamed options prove priority is ignored by name too.
  console.log('\n== the baseline order is the manual order (WP-32, was TTU-11)');
  {
    const page = await artistPage('Reihenfolge');
    const cols = await ok('GET', '/custom-columns');
    const priority = cols.find((c) => c.key === 'priority');
    const status = cols.find((c) => c.key === 'status');
    const doneValue = JSON.parse(status.options).find((o) => o.done).value;
    const renamed = [
      { value: 'A-dringend', label: 'A dringend' },
      { value: 'B-normal', label: 'B normal' },
      { value: 'C-später', label: 'C später' },
    ];
    await ok('PATCH', `/custom-columns/${priority.id}`, { options: JSON.stringify(renamed) });
    await ok('PATCH', '/settings', { task_sort: [] });

    // Created in priority order; each create leads its list, so the expected answer is the reverse.
    const made = [];
    for (const p of ['A-dringend', 'B-normal', 'C-später']) {
      made.push(await ok('POST', '/tasks', { title: `Prio ${p}`, page_id: page.id, priority: p }));
    }
    const prios = (await ok('GET', `/tasks?page_id=${page.id}`)).map((t) => t.priority);
    check(
      'priority no longer orders the list — the newest task is first',
      JSON.stringify(prios) === JSON.stringify(['C-später', 'B-normal', 'A-dringend']),
      prios.join(' < '),
    );

    const newest = made[made.length - 1];
    await ok('PATCH', `/tasks/${newest.id}`, { status: doneValue });
    const afterDone = await ok('GET', `/tasks?page_id=${page.id}`);
    check(
      '…and a done task still sinks to the bottom',
      afterDone[afterDone.length - 1].id === newest.id,
      afterDone.map((t) => t.title).join(' < '),
    );
  }

  // ------------------------------------------------------------ a new task lands on top (WP-32)
  // A new task tied at sort_order 0 with every never-dragged sibling and the id tiebreak put it
  // last; the transform stamps it below its page's minimum.
  console.log('\n== a new task lands on top (WP-32)');
  {
    const artist = await artistPage('Obenauf');
    const project = await projectPage(artist.id, 'Obenauf-Projekt');
    const titles = () => ok('GET', `/tasks?page_id=${project.id}`).then((ts) => ts.map((t) => t.title));

    const first = await ok('POST', '/tasks', { title: 'A', page_id: project.id });
    check('the first task of an empty list gets 0', first.sort_order === 0, String(first.sort_order));

    const second = await ok('POST', '/tasks', { title: 'B', page_id: project.id });
    const third = await ok('POST', '/tasks', { title: 'C', page_id: project.id });
    check(
      'each further task takes the lowest ordinal',
      third.sort_order < second.sort_order && second.sort_order < first.sort_order,
      [first, second, third].map((t) => t.sort_order).join(' > '),
    );
    check('…so the list comes back newest-first', JSON.stringify(await titles()) === JSON.stringify(['C', 'B', 'A']), (await titles()).join(' < '));

    const explicit = await ok('POST', '/tasks', { title: 'D', page_id: project.id, sort_order: 99 });
    check('a client-sent sort_order is not overwritten', explicit.sort_order === 99, String(explicit.sort_order));

    // node:sqlite refuses to read an INTEGER beyond 2^53, so one stored would turn every list
    // holding the row into a 500. As text it is the same: SQLite stores "1e18" as an INTEGER.
    const huge = await req('PATCH', `/tasks/${explicit.id}`, { sort_order: 2 ** 60 });
    const hugeText = await req('PATCH', `/tasks/${explicit.id}`, { sort_order: '1e18' });
    const row = await req('GET', `/tasks/${explicit.id}`);
    const list = await req('GET', `/tasks?page_id=${project.id}`);
    check(
      'an integer beyond 2^53 is refused, as a number or as text, and the row stays readable',
      huge.status === 400 && hugeText.status === 400 && row.body?.sort_order === 99 && list.status === 200,
      `${huge.status} / ${hugeText.status} / row ${row.status} ${row.body?.sort_order} / list ${list.status}`,
    );

    // The scope is the page: another page's ordinals must not drag this one down.
    const elsewhere = await ok('POST', '/tasks', { title: 'woanders', page_id: artist.id });
    check('a task on another page starts at 0', elsewhere.sort_order === 0, String(elsewhere.sort_order));

    // A trashed row keeps its ordinal and gets it back on restore, so it has to count.
    await ok('DELETE', `/tasks/${third.id}`);
    const afterDelete = await ok('POST', '/tasks', { title: 'E', page_id: project.id });
    await ok('POST', `/tasks/${third.id}/restore`);
    check(
      'a soft-deleted sibling still counts, so a restore cannot tie the new task',
      afterDelete.sort_order < third.sort_order,
      `${afterDelete.sort_order} vs restored ${third.sort_order}`,
    );

    // Same for an archived one: erledigt_am + the done status is the pair acceptsErledigtAm takes.
    const cols = await ok('GET', '/custom-columns');
    const doneValue = JSON.parse(cols.find((c) => c.key === 'status').options).find((o) => o.done).value;
    const aged = await ok('POST', '/tasks', { title: 'archiviert', page_id: project.id });
    await ok('PATCH', `/tasks/${aged.id}`, { status: doneValue, erledigt_am: '2020-01-01 12:00:00' });
    const afterArchive = await ok('POST', '/tasks', { title: 'F', page_id: project.id });
    check('an archived sibling still counts', afterArchive.sort_order < aged.sort_order, `${afterArchive.sort_order} vs archived ${aged.sort_order}`);

    const kid1 = await ok('POST', '/tasks', { title: 'Kind 1', parent_id: first.id });
    const kid2 = await ok('POST', '/tasks', { title: 'Kind 2', parent_id: first.id });
    check('a new subtask leads its siblings', kid2.sort_order < kid1.sort_order, `${kid2.sort_order} < ${kid1.sort_order}`);

    // A drag renumbers a group back to 0..n-1, which is what keeps the negatives from mattering.
    const ids = (await ok('GET', `/tasks?page_id=${project.id}`)).filter((t) => !t.parent_id).map((t) => t.id);
    await ok('POST', '/tasks/reorder', { ids });
    const tops = (await ok('GET', `/tasks?page_id=${project.id}`)).filter((t) => !t.parent_id);
    check(
      'a reorder renumbers the group to 0..n-1',
      tops.every((t, i) => t.sort_order === i) && JSON.stringify(tops.map((t) => t.id)) === JSON.stringify(ids),
      tops.map((t) => t.sort_order).join(','),
    );

    const bare = await ok('POST', '/tasks', { title: 'ohne Priorität', page_id: project.id });
    check('a create without priority takes the column default', bare.priority === 'mittel', String(bare.priority));
  }

  // ----------------------------------------------- a move re-places the task (WP-32 follow-up)
  // An ordinal means nothing outside its own page (the destination is 0..n-1, the source counts
  // down from 0), so a moved task leads its new list; the undo token puts the exact slot back.
  console.log('\n== a move places the task, and undo puts the slot back (WP-32)');
  {
    const artist = await artistPage('Umzug');
    const from = await projectPage(artist.id, 'Quelle');
    const to = await projectPage(artist.id, 'Ziel');
    const a = await ok('POST', '/tasks', { title: 'Ziel A', page_id: to.id });
    const b = await ok('POST', '/tasks', { title: 'Ziel B', page_id: to.id });
    await ok('POST', '/tasks/reorder', { ids: [a.id, b.id] });

    await ok('POST', '/tasks', { title: 'Quelle 1', page_id: from.id });
    const traveller = await ok('POST', '/tasks', { title: 'Reisende', page_id: from.id });
    check('the traveller carries a negative ordinal', traveller.sort_order < 0, String(traveller.sort_order));

    const moved = await ok('POST', '/transfer', { what: { kind: 'task', id: traveller.id }, to: { page_id: to.id }, mode: 'move' });
    const order = (await ok('GET', `/tasks?page_id=${to.id}`)).map((t) => t.title);
    check('a moved task lands at the head of its destination', order[0] === 'Reisende', order.join(' < '));

    await ok('POST', `/transfer/${moved.token}/undo`);
    const back = (await ok('GET', `/tasks?page_id=${from.id}`)).find((t) => t.id === traveller.id);
    check('undo restores the exact ordinal on the old page', back?.sort_order === traveller.sort_order, String(back?.sort_order));
  }

  // ------------------------------------------- readers that are not the task table (WP-32)
  // Archiv, .xlsx and the print sheets span several pages, where a per-page ordinal would
  // interleave them by position-within-their-own-page.
  console.log('\n== ?order=due orders by deadline, not by the per-list ordinal (WP-32)');
  {
    const artist = await artistPage('Fristen');
    const p1 = await projectPage(artist.id, 'Früh');
    const p2 = await projectPage(artist.id, 'Spät');
    await ok('POST', '/tasks', { title: 'in sechs Monaten', page_id: p1.id, due_date: '2027-02-01' });
    await ok('POST', '/tasks', { title: 'morgen', page_id: p2.id, due_date: '2026-08-11' });

    const byDue = (await ok('GET', `/tasks?page_id=${artist.id}&below=1&order=due`)).map((t) => t.title);
    check('order=due puts the nearer deadline first', byDue[0] === 'morgen', byDue.join(' < '));

    const undated = await ok('POST', '/tasks', { title: 'ohne Datum', page_id: p1.id });
    const withNull = (await ok('GET', `/tasks?page_id=${artist.id}&below=1&order=due`)).map((t) => t.title);
    check('…and a task without a deadline sorts last', withNull[withNull.length - 1] === 'ohne Datum', withNull.join(' < '));
    check('the undated task still led its own list on create', undated.sort_order < 0, String(undated.sort_order));

    const bogus = await req('GET', `/tasks?order=erfunden`);
    check('an unknown order is a 400, not a silent fallback', bogus.status === 400, String(bogus.status));
  }

  // ================================================================ the page tree (SPEC §1/§2)

  // ------------------------------------------------- one root, no cycles, ordered siblings
  console.log('\n== the page tree: one root, no cycles, siblings in order (SPEC §1)');
  {
    const a = await artistPage('Baum A');
    const p1 = await projectPage(a.id, 'Baum P1');
    const p2 = await projectPage(a.id, 'Baum P2');
    const deep = await projectPage(p1.id, 'Baum tief');
    check('a new page lands last among its siblings', p1.sort_order === 0 && p2.sort_order === 1, `${p1.sort_order} / ${p2.sort_order}`);

    const rootDelete = await req('DELETE', `/pages/${ROOT}`);
    check('the root cannot be deleted', rootDelete.status === 409, String(rootDelete.status));
    const rootMove = await req('POST', `/pages/${ROOT}/move`, { parent_id: a.id });
    check('the root cannot be moved', rootMove.status === 409, String(rootMove.status));
    const secondRoot = await req('POST', '/pages', { type_id: TYPE.festival, parent_id: null, name: 'Zweite Wurzel' });
    check('a second root cannot be created', secondRoot.status === 400, String(secondRoot.status));
    const ownChild = await req('POST', `/pages/${a.id}/move`, { parent_id: deep.id });
    check('a page cannot go below its own descendant', ownChild.status === 409, String(ownChild.status));
    const itself = await req('POST', `/pages/${a.id}/move`, { parent_id: a.id });
    check('…nor below itself', itself.status === 409, String(itself.status));

    const siblings = async () =>
      (await ok('GET', '/pages')).filter((p) => p.parent_id === a.id).sort((x, y) => x.sort_order - y.sort_order).map((p) => [p.id, p.sort_order]);
    const moved = await ok('POST', `/pages/${p2.id}/move`, { parent_id: a.id, index: 0 });
    check('a reorder renumbers the siblings 0..n-1', JSON.stringify(await siblings()) === JSON.stringify([[p2.id, 0], [p1.id, 1]]), JSON.stringify(await siblings()));
    check('…and answers the old place as `before`', moved.before.parent_id === a.id && moved.before.index === 1, JSON.stringify(moved.before));
    await ok('POST', `/pages/${p2.id}/move`, moved.before);
    check('posting `before` back is the undo', JSON.stringify(await siblings()) === JSON.stringify([[p1.id, 0], [p2.id, 1]]), JSON.stringify(await siblings()));

    const reparent = await ok('POST', `/pages/${deep.id}/move`, { parent_id: a.id, index: 1 });
    check('a re-parent lands at the index asked for', JSON.stringify((await siblings()).map(([id]) => id)) === JSON.stringify([p1.id, deep.id, p2.id]), JSON.stringify(await siblings()));
    check('…and remembers where it came from', reparent.before.parent_id === p1.id, JSON.stringify(reparent.before));
    await ok('DELETE', `/pages/${p2.id}`);
    const toTrashed = await req('POST', `/pages/${deep.id}/move`, { parent_id: p2.id });
    check('a move under a trashed page is refused', toTrashed.status === 400, String(toTrashed.status));
    const underTrashed = await req('POST', '/pages', { type_id: TYPE.projekt, parent_id: p2.id, name: 'unter Papierkorb' });
    check('…and so is a create', underTrashed.status === 400, String(underTrashed.status));

    // The Übersicht is reached only through its own lists, so a page placed on it must be listed
    // there — a Projekt directly under the root gets a Projekte list (convertV2's `verify`).
    const loose = await ok('POST', '/pages', { type_id: TYPE.projekt, parent_id: ROOT, name: 'Lose' });
    const rootLayout = JSON.parse((await ok('GET', `/pages/${ROOT}`)).layout ?? (await ok('GET', `/types/${TYPE.festival}`)).template);
    check(
      'a page of a type the root does not list gets a list there',
      rootLayout.some((b) => b.kind === 'unterseiten' && b.config?.typeFilter?.includes('projekt')),
      JSON.stringify(rootLayout.map((b) => b.key)),
    );
    const dropList = rootLayout.filter((b) => !(b.kind === 'unterseiten' && b.config?.typeFilter?.includes('projekt')));
    const hide = await req('PATCH', `/pages/${ROOT}`, { layout: dropList });
    check('…and a root layout that would drop it again is refused', hide.status === 409, `${hide.status} ${hide.body?.error}`);
    await ok('DELETE', `/pages/${loose.id}`);
  }

  // ------------------------------------------------------------------ references (page_refs)
  console.log('\n== „erscheint auch hier": references follow canReference (SPEC §1)');
  {
    const x = await artistPage('Ref X');
    const y = await artistPage('Ref Y');
    const xp = await projectPage(x.id, 'Ref XP');
    const refsOf = async (id) => (await ok('GET', '/pages')).find((p) => p.id === id)?.refs ?? [];

    const added = await req('POST', `/pages/${xp.id}/refs`, { under_id: y.id });
    check('a page can also be shown under another', added.status === 201 && (await refsOf(xp.id)).includes(y.id), `${added.status} ${JSON.stringify(await refsOf(xp.id))}`);
    for (const [what, page, under] of [
      ['a second reference to the same place', xp.id, y.id],
      ['a reference under its own parent', xp.id, x.id],
      ['a reference under itself', xp.id, xp.id],
      ['a reference under its own descendant', x.id, xp.id],
      ['a reference of the root', ROOT, y.id],
    ]) {
      const r = await req('POST', `/pages/${page}/refs`, { under_id: under });
      check(`${what} is refused`, r.status === 409, `${r.status} ${r.body?.error}`);
    }
    const loop = await req('POST', `/pages/${y.id}/refs`, { under_id: xp.id });
    check('a loop through references is allowed (roll-ups guard it)', loop.status === 201, String(loop.status));

    const move = await ok('POST', `/pages/${xp.id}/move`, { parent_id: y.id });
    check('moving a page under a page it is referenced by drops that reference', !(await refsOf(xp.id)).includes(y.id), JSON.stringify(await refsOf(xp.id)));
    check('…and the one that now shows its new parent below itself', !(await refsOf(y.id)).includes(xp.id), JSON.stringify(await refsOf(y.id)));
    const carried = [{ page_id: y.id, under_id: xp.id }, { page_id: xp.id, under_id: y.id }];
    check('…and `before` carries both', JSON.stringify(move.before.refs) === JSON.stringify(carried), JSON.stringify(move.before));
    await ok('POST', `/pages/${xp.id}/move`, move.before);
    check('…so the undo brings them back', (await refsOf(xp.id)).includes(y.id) && (await refsOf(y.id)).includes(xp.id), JSON.stringify([await refsOf(xp.id), await refsOf(y.id)]));
    await ok('DELETE', `/pages/${y.id}/refs/${xp.id}`);

    // A page shown also under a sibling, which then moves below it, would sit below itself.
    const sib = await artistPage('Ref Geschwister');
    const sibKid = await projectPage(sib.id, 'Ref Geschwister-Kind');
    await ok('POST', `/pages/${sib.id}/refs`, { under_id: x.id });
    const pm = await ok('POST', '/transfer', { what: { kind: 'page', id: x.id }, to: { page_id: sibKid.id }, mode: 'move' });
    check('a move that would show a page below itself drops that reference', !(await refsOf(sib.id)).includes(x.id), JSON.stringify(await refsOf(sib.id)));
    await ok('POST', `/transfer/${pm.token}/undo`);
    check('…and the undo of the move brings it back', (await refsOf(sib.id)).includes(x.id) && (await ok('GET', `/pages/${x.id}`)).parent_id === ROOT, JSON.stringify(await refsOf(sib.id)));
    await ok('DELETE', `/pages/${sib.id}/refs/${x.id}`);
    const over = await artistPage('Ref Oben');
    const holder = await artistPage('Ref Halter');
    const held = await projectPage(holder.id, 'Ref Halter-Kind');
    await ok('POST', `/pages/${over.id}/refs`, { under_id: held.id });
    const heldGone = await ok('DELETE', `/pages/${held.id}`);
    await ok('POST', `/pages/${holder.id}/move`, { parent_id: over.id });
    await ok('POST', `/trash/${heldGone.batch}/restore`);
    check('…also one to a trashed page, which its restore would bring back as a loop', !(await refsOf(over.id)).includes(held.id), JSON.stringify(await refsOf(over.id)));

    await ok('DELETE', `/pages/${y.id}`);
    check('a reference is hidden while one end is trashed', !(await refsOf(xp.id)).includes(y.id), JSON.stringify(await refsOf(xp.id)));
    await ok('POST', `/pages/${y.id}/restore`);
    check('…and back with it', (await refsOf(xp.id)).includes(y.id), JSON.stringify(await refsOf(xp.id)));
    const removed = await ok('DELETE', `/pages/${xp.id}/refs/${y.id}`);
    check('a reference can be removed', removed.deleted === true && !(await refsOf(xp.id)).includes(y.id), JSON.stringify(removed));
  }

  // ------------------------------------------------------- roll-ups follow references (SPEC §9 R)
  // Decided with Andre: „inkl. Unterseiten" / ?below=1 takes the subtree *and* the pages shown
  // also under any page in it, each once, through any loop of references.
  console.log('\n== a roll-up spans the subtree and referenced pages, each once (SPEC §1)');
  {
    const top = await artistPage('Rollup');
    const kid = await projectPage(top.id, 'Rollup-Kind');
    const far = await artistPage('Rollup-Fern');
    const farKid = await projectPage(far.id, 'Rollup-Fern-Kind');
    const stranger = await artistPage('Rollup-Fremd');
    for (const p of [top, kid, far, farKid, stranger]) await ok('POST', '/tasks', { title: `T ${p.name}`, page_id: p.id });
    await ok('POST', `/pages/${far.id}/refs`, { under_id: kid.id });
    await ok('POST', `/pages/${top.id}/refs`, { under_id: farKid.id }); // closes a loop back to the top

    const below = await ok('GET', `/tasks?page_id=${top.id}&below=1`);
    const titles = below.map((t) => t.title).sort();
    check(
      'the roll-up takes the subtree and the referenced subtree',
      JSON.stringify(titles) === JSON.stringify(['T Rollup', 'T Rollup-Fern', 'T Rollup-Fern-Kind', 'T Rollup-Kind']),
      titles.join(', '),
    );
    check('…each row once, through the loop', new Set(below.map((t) => t.id)).size === below.length, `${below.length} rows`);
    const own = await ok('GET', `/tasks?page_id=${top.id}`);
    check('without below=1 a page lists its own rows only', own.length === 1, `${own.length} rows`);
    await ok('POST', '/contacts', { page_id: farKid.id, name: 'Fern-Kontakt' });
    const contacts = await ok('GET', `/contacts?page_id=${top.id}&below=1`);
    check('every item list rolls up the same way', contacts.some((c) => c.name === 'Fern-Kontakt'), JSON.stringify(contacts.map((c) => c.name)));
    await ok('DELETE', `/pages/${far.id}`);
    const afterTrash = (await ok('GET', `/tasks?page_id=${top.id}&below=1`)).map((t) => t.title).sort();
    check('a trashed referenced page leaves the roll-up with its subtree', JSON.stringify(afterTrash) === JSON.stringify(['T Rollup', 'T Rollup-Kind']), afterTrash.join(', '));
  }

  // ------------------------------------------------ the overview rolls up the same way (SPEC §5)
  // Statistik, Aufmerksamkeit, „Nächste Termine" and the Unterseiten cards all count over a roll-up
  // scope: the subtree plus referenced pages, each once through a loop, every task whatever its key.
  console.log('\n== the overview counts over the roll-up scope, each page once (SPEC §1, §5)');
  {
    const pad = (n) => String(n).padStart(2, '0');
    const dayFrom = (n) => {
      const d = new Date(Date.now() + n * 86400000);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    };
    const cols = await ok('GET', '/custom-columns');
    const doneValue = JSON.parse(cols.find((c) => c.key === 'status').options).find((o) => o.done).value;
    const top = await artistPage('Ueberblick');
    const kid = await projectPage(top.id, 'Ueberblick-Kind');
    const leaf = await projectPage(kid.id, 'Ueberblick-Blatt');
    const far = await artistPage('Ueberblick-Fern');
    const farKid = await projectPage(far.id, 'Ueberblick-Fern-Kind');
    const stranger = await artistPage('Ueberblick-Fremd');
    await ok('POST', `/pages/${far.id}/refs`, { under_id: kid.id });
    await ok('POST', `/pages/${top.id}/refs`, { under_id: farKid.id }); // the loop back to the top
    // A second Aufgaben Bereich on the top page: its task still counts.
    const second = { key: 'zweite', kind: 'aufgaben', x: 0, w: 8, y: 9 };
    const template = JSON.parse((await ok('GET', '/types')).find((t) => t.key === 'kuenstler').template);
    await ok('PATCH', `/pages/${top.id}`, { layout: [...template, second] });

    await ok('POST', '/tasks', { page_id: top.id, bereich_key: 'zweite', title: 'UB ueberfaellig', due_date: dayFrom(-2) });
    await ok('POST', '/tasks', { page_id: kid.id, title: 'UB bald', due_date: dayFrom(3) });
    await ok('POST', '/tasks', { page_id: far.id, title: 'UB fertig', status: doneValue, due_date: dayFrom(-5) });
    await ok('POST', '/tasks', { page_id: farKid.id, title: 'UB ohne Datum' });
    await ok('POST', '/tasks', { page_id: leaf.id, title: 'UB Blatt' });
    await ok('POST', '/tasks', { page_id: stranger.id, title: 'UB fremd', due_date: dayFrom(-1) });
    const ev = (page, title, start_at) => ok('POST', '/events', { page_id: page.id, type: 'Termin', title, start_at, all_day: 1 });
    await ev(top, 'UB Termin oben', dayFrom(5));
    await ev(farKid, 'UB Termin fern', dayFrom(6));
    await ev(kid, 'UB Termin vorbei', dayFrom(-4));
    await ev(stranger, 'UB Termin fremd', dayFrom(7));

    await ok('PATCH', `/pages/${farKid.id}`, { notes: `**Erste** Zeile\n${'x'.repeat(2000)}` });
    const dash = await ok('GET', `/dashboard?page_id=${top.id}&below=1`);
    const want = [top.id, kid.id, leaf.id, far.id, farKid.id].sort((a, b) => a - b);
    check('the scope is the subtree and the referenced subtree', JSON.stringify([...dash.scope].sort((a, b) => a - b)) === JSON.stringify(want), JSON.stringify(dash.scope));
    check('…each page once, through the loop', new Set(dash.scope).size === dash.scope.length, JSON.stringify(dash.scope));
    const st = dash.stats;
    check(
      'Statistik counts every task in scope once, whatever its Bereich',
      st.total === 5 && st.done === 1 && st.offen === 4 && st.ueberfaellig === 1 && st.baldfaellig === 1 && st.pct === 20,
      JSON.stringify(st),
    );
    const att = dash.attention.map((t) => t.title);
    check('Aufmerksamkeit lists the overdue then the due-soon task', JSON.stringify(att) === JSON.stringify(['UB ueberfaellig', 'UB bald']), att.join(', '));
    const up = dash.upcoming.map((e) => e.title);
    check(
      '„Nächste Termine" rolls up through the reference, past and foreign events left out',
      JSON.stringify(up) === JSON.stringify(['UB Termin oben', 'UB Termin fern']),
      up.join(', '),
    );
    const cardIds = Object.keys(dash.cards).map(Number).sort((a, b) => a - b);
    check('a card for every page in scope but the page itself', JSON.stringify(cardIds) === JSON.stringify(want.filter((id) => id !== top.id)), JSON.stringify(cardIds));
    check('a card counts its own roll-up', dash.cards[leaf.id]?.total === 1 && dash.cards[leaf.id]?.children === 0, JSON.stringify(dash.cards[leaf.id]));
    // The preview's source, raw: the start of the notes only — the whole text stays out (WP-33).
    const head = dash.cards[farKid.id]?.notes_head;
    check(
      'a card carries the start of its page’s notes, and no more — and says so',
      typeof head === 'string' && head.startsWith('**Erste** Zeile\nxx') && head.length === 600 && dash.cards[farKid.id]?.notes_cut === true,
      `${head?.length} · cut ${dash.cards[farKid.id]?.notes_cut}`,
    );
    check(
      '…and null for a page without notes, not cut',
      dash.cards[kid.id]?.notes_head === null && dash.cards[kid.id]?.notes_cut === false,
      JSON.stringify(dash.cards[kid.id]),
    );
    // Every page on the loop reaches every other, so each card holds the whole loop — once.
    check('…and a loop does not inflate it', dash.cards[far.id]?.total === 5 && dash.cards[far.id]?.children === 1, JSON.stringify(dash.cards[far.id]));

    const own = await ok('GET', `/dashboard?page_id=${top.id}`);
    check('without below=1 the overview is the page alone', JSON.stringify(own.scope) === JSON.stringify([top.id]) && own.stats.total === 1, JSON.stringify(own.stats));
    check('…but its cards still cover what its Unterseiten can show', Object.keys(own.cards).length === 4, JSON.stringify(Object.keys(own.cards)));

    const rootEvent = await ok('POST', '/events', { page_id: ROOT, type: 'Termin', title: 'UB Festival-Termin', start_at: dayFrom(1), all_day: 1 });
    const home = await ok('GET', '/dashboard');
    check('no page_id is the root', home.page_id === ROOT, String(home.page_id));
    check('…and lists the root’s own events', home.upcoming.some((e) => e.id === rootEvent.id), JSON.stringify(home.upcoming.map((e) => e.title)));
    const season = await ok('GET', '/dashboard?below=1');
    const seasonUp = season.upcoming.map((e) => e.title);
    check('the root’s roll-up holds its own and every page’s events', ['UB Festival-Termin', 'UB Termin oben', 'UB Termin fremd'].every((t) => seasonUp.includes(t)), seasonUp.join(', '));

    await ok('DELETE', `/pages/${far.id}`);
    const after = await ok('GET', `/dashboard?page_id=${top.id}&below=1`);
    check('a trashed referenced page leaves the overview with its subtree', after.stats.total === 3 && !after.upcoming.some((e) => e.title === 'UB Termin fern'), JSON.stringify(after.stats));
    const gone = await req('GET', `/dashboard?page_id=${far.id}`);
    check('the overview of a trashed page is a 404', gone.status === 404, String(gone.status));
  }

  // ------------------------------------------------- the .xlsx export over pages (SPEC §5 Export)
  // One column per page type on the path below the root, code else name — today's „Künstler" and
  // „Projekt" for today's shapes — and `below=1` takes the same roll-up as every list.
  console.log('\n== the .xlsx export names each task’s path and rolls up with below=1 (SPEC §5)');
  {
    const types = await ok('GET', '/types');
    const nameOf = (key) => types.find((t) => t.key === key).name;
    const artist = await artistPage('Export-Kuenstler');
    const project = await projectPage(artist.id, 'Export-Projekt', { code: 'EXP1' });
    const plain = await projectPage(artist.id, 'Ohne Code');
    const far = await artistPage('Export-Fern');
    const farKid = await projectPage(far.id, 'Export-Fern-Projekt', { code: 'EXF' });
    const stranger = await artistPage('Export-Fremd');
    await ok('POST', `/pages/${far.id}/refs`, { under_id: project.id });
    await ok('POST', `/pages/${artist.id}/refs`, { under_id: farKid.id }); // a loop back
    await ok('POST', '/tasks', { page_id: artist.id, title: 'X Kuenstleraufgabe', due_date: '2099-03-01' });
    await ok('POST', '/tasks', { page_id: project.id, title: 'X Projektaufgabe', due_date: '2099-01-01' });
    await ok('POST', '/tasks', { page_id: plain.id, title: 'X ohne Code', due_date: '2099-02-01' });
    await ok('POST', '/tasks', { page_id: farKid.id, title: 'X Fern' });
    await ok('POST', '/tasks', { page_id: stranger.id, title: 'X fremd' });
    await ok('POST', '/custom-columns', { name: 'Export-Spalte', type: 'text' });
    await ok('POST', '/custom-columns', { name: 'Export-versteckt', type: 'text', enabled: 0 });

    // A user type gets a column once the season has a live page of it — on every sheet.
    const userType = await ok('POST', '/types', { name: 'Export-Typ', plural: 'Export-Typen', color: '#336699', sort_order: 9 });
    const userPage = await ok('POST', '/pages', { type_id: userType.id, parent_id: far.id, name: 'Export-Buehne' });
    /** The page columns a sheet of this season must carry: Künstler, Projekt, every type with live pages. */
    const seasonColumns = async () => {
      const live = await ok('GET', '/pages');
      return (await ok('GET', '/types'))
        .filter((t) => t.key === 'kuenstler' || t.key === 'projekt' || live.some((p) => p.type_id === t.id && p.parent_id !== null))
        .sort((x, y) => x.sort_order - y.sort_order || x.id - y.id)
        .map((t) => t.name);
    };
    const columns = await seasonColumns();
    const [head, ...rows] = await sheetOf(`?page_id=${artist.id}&below=1`);
    check(
      'a column per page type of the season, in type order, after Aufgabe',
      JSON.stringify(head.slice(0, columns.length + 2)) === JSON.stringify(['Aufgabe', ...columns, 'Priorität']) && columns.includes('Export-Typ'),
      head.join(', '),
    );
    check('an enabled column is in the sheet, a hidden one is not', head.includes('Export-Spalte') && !head.includes('Export-versteckt'), head.join(', '));
    const titles = rows.map((r) => r[0]);
    check(
      'below=1 takes the subtree and the referenced subtree, each task once, by deadline',
      JSON.stringify(titles) === JSON.stringify(['X Projektaufgabe', 'X ohne Code', 'X Kuenstleraufgabe', 'X Fern']),
      titles.join(', '),
    );
    const at = (name) => head.indexOf(name);
    const byTitle = Object.fromEntries(rows.map((r) => [r[0], [r[at(nameOf('kuenstler'))], r[at(nameOf('projekt'))]]]));
    check(
      'each cell is the page on the path, code else name',
      JSON.stringify([byTitle['X Projektaufgabe'], byTitle['X ohne Code'], byTitle['X Kuenstleraufgabe'], byTitle['X Fern']]) ===
        JSON.stringify([['Export-Kuenstler', 'EXP1'], ['Export-Kuenstler', 'Ohne Code'], ['Export-Kuenstler', ''], ['Export-Fern', 'EXF']]),
      JSON.stringify(byTitle),
    );
    const [ownHead, ...ownRows] = await sheetOf(`?page_id=${artist.id}`);
    const own = ownRows.map((r) => r[0]);
    check('without below=1 the sheet is the page’s own tasks', JSON.stringify(own) === JSON.stringify(['X Kuenstleraufgabe']), own.join(', '));
    check('…with the same columns as every other sheet of the season', JSON.stringify(ownHead) === JSON.stringify(head), ownHead.join(', '));
    await ok('DELETE', `/pages/${userPage.id}`);
    const noUser = (await sheetOf(`?page_id=${artist.id}`))[0];
    check('a user type without live pages has no column', !noUser.includes('Export-Typ'), noUser.join(', '));
    const season = (await sheetOf('')).slice(1).map((r) => r[0]);
    check('no page_id is the whole season', ['X fremd', 'X Fern', 'X Projektaufgabe'].every((t) => season.includes(t)), `${season.length} rows`);
    await ok('DELETE', `/pages/${stranger.id}`);
    const trashed = await fetch(`${API}/export/tasks.xlsx?page_id=${stranger.id}`);
    const missing = await fetch(`${API}/export/tasks.xlsx?page_id=999999`);
    check('the sheet of a trashed or missing page is a 404', trashed.status === 404 && missing.status === 404, `${trashed.status} ${missing.status}`);
  }

  // ------------------------------------------------------------ the Ein-Pager's data (SPEC Q2)
  // The page's Bereiche in layout order with what each shows; „mit Unterseiten" (on by default
  // where pages lie below) adds every page of the roll-up scope as its own sheet, each once.
  console.log('\n== the Ein-Pager prints the page as laid out, with or without its Unterseiten (SPEC Q2)');
  {
    const artist = await artistPage('Druck');
    const p1 = await projectPage(artist.id, 'Druck-P1', { code: 'DP1' });
    const p1a = await projectPage(p1.id, 'Druck-P1a');
    const p2 = await projectPage(artist.id, 'Druck-P2');
    const far = await artistPage('Druck-Fern');
    await ok('POST', `/pages/${far.id}/refs`, { under_id: p2.id });
    await ok('POST', `/pages/${artist.id}/refs`, { under_id: far.id }); // a loop back to the top
    const template = JSON.parse((await ok('GET', '/types')).find((t) => t.key === 'kuenstler').template);
    const layout = [
      ...template.map((b) => (b.kind === 'aufgaben' ? { ...b, config: { rollup: true } } : b)),
      { key: 'a2', kind: 'aufgaben', x: 0, w: 8, y: 5, title: 'Zweite Liste' },
      { key: 'g1', kind: 'gruppe', x: 0, w: 12, y: 6, children: [{ key: 'n1', kind: 'notiz', x: 0, w: 6, y: 0, title: 'Ablauf' }] },
    ];
    await ok('PATCH', `/pages/${artist.id}`, { layout });
    await ok('POST', '/texts', { page_id: artist.id, bereich_key: 'n1', body: '<p>Soundcheck 16 Uhr</p>' });
    const projektNotiz = JSON.parse((await ok('GET', '/types')).find((t) => t.key === 'projekt').template).find((b) => b.kind === 'notiz');
    await ok('POST', '/texts', { page_id: p1.id, bereich_key: projektNotiz.key, body: '<p>P1-Notiz</p>' });
    await ok('POST', '/tasks', { page_id: artist.id, title: 'D Kuenstler', due_date: '2099-04-01' });
    await ok('POST', '/tasks', { page_id: artist.id, bereich_key: 'a2', title: 'D Zweite' });
    await ok('POST', '/tasks', { page_id: p1.id, title: 'D P1', due_date: '2099-01-01' });
    await ok('POST', '/tasks', { page_id: p1a.id, title: 'D P1a', due_date: '2099-02-01' });
    await ok('POST', '/tasks', { page_id: p2.id, title: 'D P2', due_date: '2099-03-01' });
    await ok('POST', '/tasks', { page_id: far.id, title: 'D Fern' });
    await ok('POST', '/contacts', { page_id: artist.id, name: 'K Kuenstler' });
    await ok('POST', '/contacts', { page_id: p1.id, name: 'K P1' });
    await ok('POST', '/events', { page_id: p1.id, type: 'Termin', title: 'T P1', start_at: '2099-05-01', all_day: 1 });

    const bereich = (sheet, key) => sheet.bereiche.flatMap((b) => [b, ...(b.children ?? [])]).find((b) => b.key === key);
    const titles = (b) => (b?.rows ?? []).map((r) => r.title ?? r.name);

    const withSub = await ok('GET', `/print/${artist.id}`);
    check('„mit Unterseiten" is on by default where pages lie below', withSub.unterseiten === true && withSub.has_unterseiten === true, JSON.stringify([withSub.unterseiten, withSub.has_unterseiten]));
    const order = withSub.sheets.map((s) => [s.page.id, s.depth]);
    check(
      'every page below is a sheet, depth-first, each once through the loop',
      JSON.stringify(order) === JSON.stringify([[artist.id, 0], [p1.id, 1], [p1a.id, 2], [p2.id, 1], [far.id, 2]]),
      JSON.stringify(order),
    );
    const top = withSub.sheets[0];
    check(
      'the Bereiche come in layout order, the Gruppe with its children',
      JSON.stringify(top.bereiche.map((b) => b.key)) === JSON.stringify([...template.map((b) => b.key), 'a2', 'g1']) &&
        JSON.stringify(bereich(top, 'g1').children.map((b) => b.key)) === JSON.stringify(['n1']),
      JSON.stringify(top.bereiche.map((b) => b.key)),
    );
    check('a Notiz in a Gruppe carries its text', bereich(top, 'n1')?.body === '<p>Soundcheck 16 Uhr</p>', JSON.stringify(bereich(top, 'n1')));
    const aufgaben = template.find((b) => b.kind === 'aufgaben').key;
    check(
      'with the Unterseiten printed, a roll-up Bereich holds its own rows only',
      JSON.stringify(titles(bereich(top, aufgaben))) === JSON.stringify(['D Kuenstler']) && bereich(top, aufgaben).rollup === false,
      JSON.stringify(titles(bereich(top, aufgaben))),
    );
    check('a keyed row prints in its own Bereich', JSON.stringify(titles(bereich(top, 'a2'))) === JSON.stringify(['D Zweite']), JSON.stringify(titles(bereich(top, 'a2'))));
    const projekte = top.bereiche.find((b) => b.kind === 'unterseiten');
    check(
      'the Unterseiten Bereich lists its pages with their counts',
      JSON.stringify(titles(projekte)) === JSON.stringify(['Druck-P1', 'Druck-P2']) && projekte.rows[0].total === 2 && projekte.rows[0].children === 1,
      JSON.stringify(projekte.rows),
    );
    const p1Sheet = withSub.sheets[1];
    check('a sub-page sheet carries its Notiz and its Termine', bereich(p1Sheet, projektNotiz.key)?.body === '<p>P1-Notiz</p>' && JSON.stringify(titles(p1Sheet.bereiche.find((b) => b.kind === 'termine'))) === JSON.stringify(['T P1']), JSON.stringify(p1Sheet.bereiche.map((b) => b.key)));
    check('a sheet carries the page’s notes field', 'notes' in p1Sheet.page, JSON.stringify(Object.keys(p1Sheet.page)));

    const alone = await ok('GET', `/print/${artist.id}?unterseiten=0`);
    check('without Unterseiten it is one sheet', alone.unterseiten === false && alone.sheets.length === 1, String(alone.sheets.length));
    const rolled = bereich(alone.sheets[0], aufgaben);
    check(
      '…where a roll-up Bereich takes every task below, keyed or not, each once, by deadline',
      rolled.rollup === true && JSON.stringify(titles(rolled)) === JSON.stringify(['D P1', 'D P1a', 'D P2', 'D Kuenstler', 'D Fern']),
      JSON.stringify(titles(rolled)),
    );
    const kontakte = alone.sheets[0].bereiche.find((b) => b.kind === 'kontakte');
    check('…and a Bereich without roll-up only its own', JSON.stringify(titles(kontakte)) === JSON.stringify(['K Kuenstler']), JSON.stringify(titles(kontakte)));

    const leaf = await ok('GET', `/print/${p1a.id}`);
    check('a page with nothing below prints alone by default', leaf.unterseiten === false && leaf.has_unterseiten === false && leaf.sheets.length === 1, JSON.stringify([leaf.unterseiten, leaf.sheets.length]));
    await ok('DELETE', `/pages/${p2.id}`);
    const after = await ok('GET', `/print/${artist.id}`);
    check('a trashed sub-page leaves the print with what it showed', JSON.stringify(after.sheets.map((s) => s.page.id)) === JSON.stringify([artist.id, p1.id, p1a.id]), JSON.stringify(after.sheets.map((s) => s.page.id)));
    const gone = await req('GET', `/print/${p2.id}`);
    check('the print of a trashed page is a 404', gone.status === 404, String(gone.status));
  }

  // ------------------------------------------------ a reference never pulls a page from its home
  // The walk behind print and the scope order puts a page under its home parent whenever that is
  // in scope, and at its first reference position only when it is not.
  console.log('\n== the reading order keeps a page at home while its home is in scope');
  {
    const a = await artistPage('Heim');
    const k1 = await projectPage(a.id, 'Heim-K1');
    const k1c = await projectPage(k1.id, 'Heim-K1c');
    const k2 = await projectPage(a.id, 'Heim-K2');
    const pp = await projectPage(k2.id, 'Heim-P');
    const q = await projectPage(pp.id, 'Heim-Q');
    await ok('POST', `/pages/${pp.id}/refs`, { under_id: k1.id });
    const sheets = (await ok('GET', `/print/${a.id}`)).sheets.map((x) => [x.page.id, x.depth]);
    check(
      'a page shown also under an earlier sibling prints under its home, with its subtree',
      JSON.stringify(sheets) === JSON.stringify([[a.id, 0], [k1.id, 1], [k1c.id, 2], [k2.id, 1], [pp.id, 2], [q.id, 3]]),
      JSON.stringify(sheets),
    );
    const scope = (await ok('GET', `/dashboard?page_id=${a.id}&below=1`)).scope;
    check('…and the scope follows the same order', JSON.stringify(scope) === JSON.stringify([a.id, k1.id, k1c.id, k2.id, pp.id, q.id]), JSON.stringify(scope));
    const fromRef = (await ok('GET', `/print/${k1.id}`)).sheets.map((x) => [x.page.id, x.depth]);
    check(
      'with its home out of scope it prints at the reference',
      JSON.stringify(fromRef) === JSON.stringify([[k1.id, 0], [k1c.id, 1], [pp.id, 1], [q.id, 2]]),
      JSON.stringify(fromRef),
    );

    // A home reached only through its own page's references: the page takes the reference position.
    const x = await artistPage('Heim-X');
    const g = await projectPage(x.id, 'Heim-g');
    const r = await projectPage(g.id, 'Heim-r');
    const sPage = await artistPage('Heim-s');
    const b = await artistPage('Heim-B');
    await ok('POST', `/pages/${r.id}/refs`, { under_id: b.id });
    await ok('POST', `/pages/${sPage.id}/refs`, { under_id: r.id });
    await ok('POST', `/pages/${g.id}/refs`, { under_id: sPage.id });
    const ring = (await ok('GET', `/print/${b.id}`)).sheets.map((y) => [y.page.id, y.depth]);
    check(
      'a home reachable only through its own page still prints, each page once',
      JSON.stringify(ring) === JSON.stringify([[b.id, 0], [r.id, 1], [sPage.id, 2], [g.id, 3]]),
      JSON.stringify(ring),
    );
  }

  // ------------------------------------------------------------ the Papierkorb by batch (C4)
  console.log('\n== the Papierkorb restores and purges by batch (SPEC §1 trash_batches)');
  {
    const artist = await artistPage('Stapel');
    const project = await projectPage(artist.id, 'Stapel-Projekt');
    await ok('POST', '/tasks', { title: 'Stapel-Aufgabe', page_id: project.id });
    const lone = await ok('DELETE', `/pages/${project.id}`);
    const whole = await ok('DELETE', `/pages/${artist.id}`);
    const refused = await req('POST', `/trash/${lone.batch}/restore`);
    check('a batch under a trashed page is refused', refused.status === 409, String(refused.status));
    check('…naming the page to restore first', /Stapel/.test(refused.body?.error ?? ''), refused.body?.error);
    const entry = (await ok('GET', '/deleted')).find((b) => b.id === lone.batch);
    check('the Papierkorb says which page it waits for', entry?.blocked_by?.id === artist.id, JSON.stringify(entry?.blocked_by));
    check('a batch shows when it goes', typeof entry?.purge_at === 'string' && entry.purge_at > entry.at, `${entry?.at} → ${entry?.purge_at}`);

    await ok('POST', `/trash/${whole.batch}/restore`);
    check('the later batch comes back without the earlier one', (await req('GET', `/pages/${project.id}`)).status === 404);
    const back = await ok('POST', `/trash/${lone.batch}/restore`);
    check('…which restores once its page is back', back.restored.page === 1 && back.restored.task === 1, JSON.stringify(back.restored));
    const unknown = await req('POST', '/trash/999999/restore');
    check('an unknown batch is a 404', unknown.status === 404, String(unknown.status));

    // An orphan subtask keeps its trashed parent from the sweep (SDL-01): no promise of a date.
    const parent = await ok('POST', '/tasks', { title: 'Eltern', page_id: artist.id });
    await ok('POST', '/tasks', { title: 'bleibt lebendig', parent_id: parent.id });
    const single = await ok('DELETE', `/tasks/${parent.id}`);
    const parked = (await ok('GET', '/deleted')).find((b) => b.id === single.batch);
    check('a batch a live row still references shows no purge date', parked?.purge_at === null, JSON.stringify(parked));
    check('…and „Endgültig löschen" names what it takes with it', parked?.destroys.task === 2, JSON.stringify(parked?.destroys));
    // One text per Notiz: one trashed while a newer one took its place comes back beside it.
    const noted = await projectPage(artist.id, 'Notiz-Wechsel');
    const older = await ok('POST', '/texts', { page_id: noted.id, bereich_key: 'notiz1', body: '<p>alt</p>' });
    const olderGone = await ok('DELETE', `/texts/${older.id}`);
    await ok('POST', '/texts', { page_id: noted.id, bereich_key: 'notiz1', body: '<p>neu</p>' });
    const beside = await req('POST', `/trash/${olderGone.batch}/restore`);
    const notes = JSON.parse((await ok('GET', `/pages/${noted.id}`)).layout ?? '[]').filter((b) => b.kind === 'notiz');
    const textOf = async (key) => (await ok('GET', `/texts?page_id=${noted.id}`)).find((t) => t.bereich_key === key)?.body;
    const slotTitle = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template).find((b) => b.key === 'notiz1').title;
    check('a text whose Notiz has a newer one comes back in a Notiz of its own', beside.status === 200 && beside.body.bereich?.key !== 'notiz1' && (await textOf(beside.body.bereich?.key)) === '<p>alt</p>', `${beside.status} ${JSON.stringify(beside.body)}`);
    check('…titled like the one it left, which keeps the newer text', notes.find((b) => b.key === beside.body.bereich?.key)?.title === slotTitle && (await textOf('notiz1')) === '<p>neu</p>', JSON.stringify(notes));
    const removedNote = await ok('DELETE', `/pages/${noted.id}/bereiche/notiz1`, { entries: 'delete' });
    const layoutNow = JSON.parse((await ok('GET', `/pages/${noted.id}`)).layout ?? '[]');
    await ok('PATCH', `/pages/${noted.id}`, { layout: [...layoutNow, { key: 'notiz1', kind: 'notiz', x: 0, w: 7, y: 20 }] });
    await ok('POST', '/texts', { page_id: noted.id, bereich_key: 'notiz1', body: '<p>neuer</p>' });
    const backBeside = await req('POST', `/trash/${removedNote.batch}/restore`);
    check('…the same for a removed Notiz whose key a new one took', backBeside.status === 200 && backBeside.body.bereich?.key !== 'notiz1' && (await textOf(backBeside.body.bereich?.key)) === '<p>neu</p>' && (await textOf('notiz1')) === '<p>neuer</p>', `${backBeside.status} ${JSON.stringify(backBeside.body)}`);

    const purged = await ok('DELETE', `/trash/${single.batch}`);
    check('a purge destroys the batch and what still references it', purged.removed.task === 2, JSON.stringify(purged));
    check('…gone from every list', (await ok('GET', `/tasks?page_id=${artist.id}`)).every((t) => t.title !== 'bleibt lebendig'));
    check('…and from the Papierkorb', !(await ok('GET', '/deleted')).some((b) => b.id === single.batch));

    // Purging a page takes what was trashed on it before, in batches of its own: the confirmation
    // has to be able to say so before, and the answer after.
    const tenant = await projectPage(artist.id, 'Stapel-Mieter');
    const earlier = await ok('DELETE', `/contacts/${(await ok('POST', '/contacts', { page_id: tenant.id, name: 'vorher gelöscht' })).id}`);
    await ok('POST', '/contacts', { page_id: tenant.id, name: 'mit der Seite' });
    const tenantGone = await ok('DELETE', `/pages/${tenant.id}`);
    const tenantEntry = (await ok('GET', '/deleted')).find((b) => b.id === tenantGone.batch);
    check('a page batch counts its own rows to restore…', tenantEntry?.counts.contact === 1, JSON.stringify(tenantEntry?.counts));
    check('…and every row on the page to destroy, older batches included', tenantEntry?.destroys.contact === 2, JSON.stringify(tenantEntry?.destroys));
    const tenantPurged = await ok('DELETE', `/trash/${tenantGone.batch}`);
    check('the purge answers the same count', tenantPurged.removed.contact === 2 && tenantPurged.removed.page === 1, JSON.stringify(tenantPurged));
    check('…and the older batch it emptied leaves the Papierkorb', !(await ok('GET', '/deleted')).some((b) => b.id === earlier.batch));
  }

  // -------------------------------------------------------- layouts never hide content (SPEC §1)
  console.log('\n== a layout write that would hide content is refused (SPEC §1)');
  {
    const page = await artistPage('Verdeckt');
    await ok('POST', '/contacts', { page_id: page.id, name: 'sichtbar' });
    const template = JSON.parse((await ok('GET', `/types/${TYPE.kuenstler}`)).template);
    const noContacts = template.filter((b) => b.kind !== 'kontakte');
    const hidden = await req('PATCH', `/pages/${page.id}`, { layout: noContacts });
    check('dropping the last Bereich of a kind that holds items is refused', hidden.status === 409, String(hidden.status));
    check('…saying what it would hide', /Kontakte/.test(hidden.body?.error ?? ''), hidden.body?.error);
    const empty = await artistPage('Leer');
    const fine = await req('PATCH', `/pages/${empty.id}`, { layout: noContacts });
    check('…while a page with nothing of that kind takes it', fine.status === 200, String(fine.status));

    const project = await projectPage(page.id, 'Notizbuch');
    const noNote = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template).filter((b) => b.kind !== 'notiz');
    const blank = await ok('POST', '/texts', { page_id: project.id, bereich_key: 'notiz1', body: '' });
    const blankOk = await req('PATCH', `/pages/${project.id}`, { layout: noNote });
    check('a blank Notiz hides nothing', blankOk.status === 200, `${blankOk.status} ${blankOk.body?.error}`);
    await ok('PATCH', `/pages/${project.id}`, { layout: null });
    await ok('PATCH', `/texts/${blank.id}`, { body: '<p>Technik</p>' });
    const noteHidden = await req('PATCH', `/pages/${project.id}`, { layout: noNote });
    check('…one with text does', noteHidden.status === 409, String(noteHidden.status));
    const twice = await req('POST', '/texts', { page_id: project.id, bereich_key: 'notiz1', body: 'zweiter' });
    check('a Notiz holds one text', twice.status === 409, String(twice.status));
    const nowhere = await req('POST', '/texts', { page_id: project.id, bereich_key: 'aufgaben', body: 'x' });
    check('a text needs a Notiz of that key on the page', nowhere.status === 409, String(nowhere.status));
    const rekey = await req('PATCH', `/texts/${blank.id}`, { bereich_key: 'anderswo' });
    check("a text's key is fixed", rekey.status === 400, String(rekey.status));

    // An item created on a page lacking its kind gets a Bereich rather than landing invisible.
    const event = await ok('POST', '/events', { page_id: empty.id, type: 'Termin', title: 'braucht Platz' });
    const grown = JSON.parse((await ok('GET', `/pages/${empty.id}`)).layout ?? '[]');
    check('a created item gets a Bereich when its page has none', event.id && grown.some((b) => b.kind === 'termine'), JSON.stringify(grown.map((b) => b.key)));
  }

  // ------------------------------------------------- the template rule and adoption (SPEC §1)
  console.log('\n== a template edit never hides content; „Als Vorlage" collapses equal pages (SPEC §1)');
  {
    const bereich = (key, kind, x, w, y) => ({ key, kind, x, w, y });
    const start = [bereich('aufgaben', 'aufgaben', 0, 8, 0), bereich('k1', 'kontakte', 8, 4, 1), bereich('k2', 'kontakte', 8, 4, 2)];
    const type = await ok('POST', '/types', { name: 'Bühne', plural: 'Bühnen', color: '#336699', template: start });
    check('a user type gets a random key and is not built-in', /^t[0-9a-f]{10}$/.test(type.key) && type.builtin === 0, `${type.key} ${type.builtin}`);
    const stage = (name) => ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name });
    const full = await stage('Bühne voll');
    const bare = await stage('Bühne leer');
    await ok('POST', '/contacts', { page_id: full.id, name: 'in k1' });
    const rootLayout = JSON.parse((await ok('GET', `/pages/${ROOT}`)).layout ?? '[]');
    check('the root lists the new type', rootLayout.some((b) => b.kind === 'unterseiten' && b.config?.typeFilter?.includes(type.key)), JSON.stringify(rootLayout.map((b) => b.key)));

    const oneLeft = await ok('PATCH', `/types/${type.id}`, { template: start.filter((b) => b.key !== 'k1') });
    check('dropping a non-last Bereich of a kind freezes nobody — its items fall to the primary', oneLeft.frozen.length === 0, JSON.stringify(oneLeft.frozen));
    const noneLeft = await ok('PATCH', `/types/${type.id}`, { template: [start[0]] });
    check('dropping the last one freezes the page it would hide items on', JSON.stringify(noneLeft.frozen) === JSON.stringify([full.id]), JSON.stringify(noneLeft.frozen));
    const frozen = await ok('GET', `/pages/${full.id}`);
    check('…to the template it was showing', JSON.parse(frozen.layout ?? '[]').some((b) => b.key === 'k2'), String(frozen.layout));
    check('…and a page with nothing to hide keeps following', (await ok('GET', `/pages/${bare.id}`)).layout === null);

    const used = await req('DELETE', `/types/${type.id}`);
    check('a type in use cannot be deleted', used.status === 409, String(used.status));
    const builtin = await req('DELETE', `/types/${TYPE.projekt}`);
    check('…nor a built-in one', builtin.status === 409, String(builtin.status));

    // „Als Vorlage für alle Bühnen" from the frozen page: its arrangement becomes the template,
    // and every page now equal to it follows again.
    const adopted = await ok('POST', `/types/${type.id}/adopt`, { page_id: full.id });
    check('adoption makes the page layout the template', JSON.parse(adopted.type.template).some((b) => b.key === 'k2'), adopted.type.template);
    check('…and the page follows it again', (await ok('GET', `/pages/${full.id}`)).layout === null);
    const oldKeys = JSON.parse(adopted.before.template).map((b) => b.key).join();
    check('…answering what it changed as `before`', oldKeys === 'aufgaben' && adopted.before.pages.some((p) => p.id === full.id), JSON.stringify(adopted.before));
    await ok('POST', `/transfer/${adopted.token}/undo`);
    check('its token undoes it', (await ok('GET', `/types/${type.id}`)).template === adopted.before.template && (await ok('GET', `/pages/${full.id}`)).layout === frozen.layout);
    const wrongType = await req('POST', `/types/${type.id}/adopt`, { page_id: ROOT });
    check('a page of another type cannot be adopted', wrongType.status === 400, String(wrongType.status));

    // Undoing an adoption writes the old template back: a follower with content only the adopted
    // template shows — one following it all along, or made since — keeps that one as its own.
    const plain = [bereich('notiz1', 'notiz', 0, 12, 0)];
    const withLinks = [...plain, bereich('links', 'links', 0, 6, 1)];
    const lean = await ok('POST', '/types', { name: 'Schlicht', plural: 'Schlichte', color: '#556677', template: plain });
    const leanPage = (name) => ok('POST', '/pages', { type_id: lean.id, parent_id: ROOT, name });
    const model = await leanPage('Schlicht-Vorbild');
    const follower = await leanPage('Schlicht-Folger');
    await ok('PATCH', `/pages/${model.id}`, { layout: withLinks });
    const adoptLinks = await ok('POST', `/types/${lean.id}/adopt`, { page_id: model.id });
    const later = await leanPage('Schlicht-danach');
    await ok('POST', '/links', { page_id: follower.id, label: 'am Folger', url: 'https://e.org/f' });
    await ok('POST', '/links', { page_id: later.id, label: 'am Späteren', url: 'https://e.org/s' });
    const undoAdopt = await req('POST', `/transfer/${adoptLinks.token}/undo`);
    check('an adoption undoes though followers have content only it shows', undoAdopt.status === 200, `${undoAdopt.status} ${JSON.stringify(undoAdopt.body)}`);
    const showsLinks = async (id) => JSON.parse((await ok('GET', `/pages/${id}`)).layout ?? '[]').some((b) => b.kind === 'links');
    check('…the old template is back', !JSON.parse((await ok('GET', `/types/${lean.id}`)).template).some((b) => b.kind === 'links'));
    check('…and a follower holding links keeps the adopted template as its own layout', await showsLinks(follower.id));
    check('…a page made since the adoption too', await showsLinks(later.id));
  }

  // A template edit is journalled as an adoption is: one token puts the template back and lets the
  // pages it froze follow again — all of it, or nothing once a frozen page was arranged since.
  console.log('\n== a template edit answers an undo token: template and freezes together, or nothing');
  {
    const bereich = (key, kind, x, w, y) => ({ key, kind, x, w, y });
    const start = [bereich('aufgaben', 'aufgaben', 0, 8, 0), bereich('kontakte', 'kontakte', 8, 4, 0)];
    const type = await ok('POST', '/types', { name: 'Podium', plural: 'Podien', color: '#884422', template: start });
    const podium = (name) => ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name });
    const held = await podium('Podium mit Kontakt');
    const bare = await podium('Podium leer');
    await ok('POST', '/contacts', { page_id: held.id, name: 'hält den Bereich' });
    const template = async () => (await ok('GET', `/types/${type.id}`)).template;
    const original = await template();
    const layoutOf = async (id) => (await ok('GET', `/pages/${id}`)).layout;

    const edit = await ok('PATCH', `/types/${type.id}`, { template: [start[0]] });
    check('a template edit answers the frozen pages and a token', JSON.stringify(edit.frozen) === JSON.stringify([held.id]) && /^[0-9a-f]{32}$/.test(edit.token ?? ''), JSON.stringify([edit.frozen, edit.token]));
    const undone = await req('POST', `/transfer/${edit.token}/undo`);
    check('its token undoes it', undone.status === 200, `${undone.status} ${JSON.stringify(undone.body)}`);
    check('…the template is back', (await template()) === original);
    check('…and the page it froze follows again, the other one still does', (await layoutOf(held.id)) === null && (await layoutOf(bare.id)) === null);
    const reused = await req('POST', `/transfer/${edit.token}/undo`);
    check('a template token undoes once', reused.status === 404, String(reused.status));

    const again = await ok('PATCH', `/types/${type.id}`, { template: [start[0]] });
    const edited = await template();
    const frozen = JSON.parse(await layoutOf(held.id));
    await ok('PATCH', `/pages/${held.id}`, { layout: frozen.map((b) => (b.key === 'aufgaben' ? { ...b, w: 7 } : b)) });
    const arranged = await layoutOf(held.id);
    const refused = await req('POST', `/transfer/${again.token}/undo`);
    check('an undo after a frozen page was arranged is refused', refused.status === 409, String(refused.status));
    check('…as a whole: template and arrangement stay', (await template()) === edited && (await layoutOf(held.id)) === arranged);
  }

  // A template that drops a list re-keys its followers' entries to the primary they now show in —
  // left stale, the next list moved above the primary would take them. Journalled with the edit,
  // so its token puts template and keys back together, or nothing.
  console.log('\n== a template that drops a list re-keys its entries; its undo puts both back');
  {
    const L = (key, y) => ({ key, kind: 'links', x: 0, w: 12, y });
    const type = await ok('POST', '/types', { name: 'Ablage', plural: 'Ablagen', color: '#446688', template: [L('links', 0), L('l2', 1), L('l3', 2)] });
    const original = (await ok('GET', `/types/${type.id}`)).template;
    const links = [];
    for (const name of ['Ablage-1', 'Ablage-2']) {
      const page = await ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name });
      links.push(await ok('POST', '/links', { page_id: page.id, label: `in l2 auf ${name}`, url: 'https://e.org/l2', bereich_key: 'l2' }));
    }
    const keys = async () => Promise.all(links.map(async (l) => (await ok('GET', `/links/${l.id}`)).bereich_key));

    const dropped = await ok('PATCH', `/types/${type.id}`, { template: [L('links', 0), L('l3', 2)] });
    check('dropping a list freezes nobody', dropped.frozen.length === 0, JSON.stringify(dropped.frozen));
    check('…and re-keys its entries to the primary they now show in', (await keys()).every((k) => k === 'links'), JSON.stringify(await keys()));
    const reordered = await ok('PATCH', `/types/${type.id}`, { template: [L('l3', 0), L('links', 1)] });
    check('a list then moved above the primary leaves them where they are', (await keys()).every((k) => k === 'links'), JSON.stringify(await keys()));
    await ok('POST', `/transfer/${reordered.token}/undo`);
    const undone = await req('POST', `/transfer/${dropped.token}/undo`);
    check('undoing the drop puts the template back', undone.status === 200 && (await ok('GET', `/types/${type.id}`)).template === original, `${undone.status} ${JSON.stringify(undone.body)}`);
    check('…and the keys', (await keys()).every((k) => k === 'l2'), JSON.stringify(await keys()));

    const again = await ok('PATCH', `/types/${type.id}`, { template: [L('links', 0), L('l3', 2)] });
    const edited = (await ok('GET', `/types/${type.id}`)).template;
    await ok('PATCH', `/links/${links[0].id}`, { bereich_key: 'l3' });
    const refused = await req('POST', `/transfer/${again.token}/undo`);
    check('an undo after a re-keyed entry moved on is refused', refused.status === 409, String(refused.status));
    check('…as a whole: template and keys stay', (await ok('GET', `/types/${type.id}`)).template === edited && JSON.stringify(await keys()) === JSON.stringify(['l3', 'links']), JSON.stringify(await keys()));

    // „Als Vorlage" writes the template too.
    const model = await ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name: 'Ablage-Vorbild' });
    await ok('PATCH', `/pages/${model.id}`, { layout: [L('links', 0)] });
    const adopted = await ok('POST', `/types/${type.id}/adopt`, { page_id: model.id });
    check('an adoption that drops a list re-keys its entries as well', (await keys()).every((k) => k === 'links'), JSON.stringify(await keys()));
    await ok('POST', `/transfer/${adopted.token}/undo`);
    check('…and its undo puts them back', JSON.stringify(await keys()) === JSON.stringify(['l3', 'links']), JSON.stringify(await keys()));
  }

  // The re-keying above reaches live rows only: a trashed entry keeps the dropped list's key. Its
  // restore pins it to the primary it comes back into, or the next list above that would take it.
  console.log('\n== an entry restored after its list left the template is pinned to the primary');
  {
    const L = (key, y) => ({ key, kind: 'links', x: 0, w: 12, y });
    const type = await ok('POST', '/types', { name: 'Fundus', plural: 'Fundi', color: '#668844', template: [L('links', 0), L('l2', 1)] });
    const page = await ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name: 'Fundus-1' });
    const link = await ok('POST', '/links', { page_id: page.id, label: 'in l2, im Papierkorb', url: 'https://e.org/fundus', bereich_key: 'l2' });
    await ok('DELETE', `/links/${link.id}`);
    await ok('PATCH', `/types/${type.id}`, { template: [L('links', 0)] });
    await ok('POST', `/links/${link.id}/restore`);
    const back = (await ok('GET', `/links/${link.id}`)).bereich_key;
    check('a restored entry whose list the template dropped is keyed to the primary', back === 'links', String(back));
    await ok('PATCH', `/types/${type.id}`, { template: [L('l3', 0), L('links', 1)] });
    const after = (await ok('GET', `/links/${link.id}`)).bereich_key;
    check('…so a list then moved above the primary leaves it where it is', after === 'links', String(after));
  }

  // A delete's own Rückgängig follows the Papierkorb's rule: the Bereich removal leaves the page an
  // own layout, so a template drop meanwhile goes past it, and the undo's return to the template
  // brings the entry back under the dropped list's key.
  console.log('\n== an entry an undo brings back after its list left the template is pinned too');
  {
    const L = (key, y) => ({ key, kind: 'links', x: 0, w: 12, y });
    const type = await ok('POST', '/types', { name: 'Kiste', plural: 'Kisten', color: '#884466', template: [L('links', 0), L('l2', 1)] });
    const page = await ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name: 'Kiste-1' });
    const link = await ok('POST', '/links', { page_id: page.id, label: 'in l2, mit der Liste gelöscht', url: 'https://e.org/kiste', bereich_key: 'l2' });
    const removed = await ok('DELETE', `/pages/${page.id}/bereiche/l2`, { entries: 'delete' });
    await ok('PATCH', `/types/${type.id}`, { template: [L('links', 0)] });
    const undone = await req('POST', `/transfer/${removed.token}/undo`);
    const back = (await ok('GET', `/links/${link.id}`)).bereich_key;
    check('an undo that brings back an entry whose list the template dropped keys it to the primary', undone.status === 200 && back === 'links', `${undone.status} ${back}`);
    await ok('PATCH', `/types/${type.id}`, { template: [L('l3', 0), L('links', 1)] });
    const after = (await ok('GET', `/links/${link.id}`)).bereich_key;
    check('…so a list then moved above the primary leaves it where it is', after === 'links', String(after));
  }

  // ------------------------------------------------------------- bereich_key placement (SPEC §1)
  console.log('\n== bereich_key: subtasks follow, PATCH moves between Bereiche (SPEC §1)');
  {
    const page = await artistPage('Zwei Listen');
    const template = JSON.parse((await ok('GET', `/types/${TYPE.kuenstler}`)).template);
    const layout = [...template, { key: 'a2', kind: 'aufgaben', x: 0, w: 8, y: 9, title: 'Zweite Liste' }];
    await ok('PATCH', `/pages/${page.id}`, { layout });
    const task = await ok('POST', '/tasks', { title: 'Eltern', page_id: page.id });
    check('a new task without a key is stored under the primary Bereich, never NULL', task.bereich_key === 'aufgaben', String(task.bereich_key));
    const nulled = await ok('POST', '/contacts', { page_id: page.id, name: 'Schlüssel null', bereich_key: null });
    check('…as is an item sent with key null', nulled.bereich_key === 'kontakte', String(nulled.bereich_key));
    const sub = await ok('POST', '/tasks', { title: 'Kind', parent_id: task.id, bereich_key: 'a2' });
    check("a subtask takes its parent's Bereich, whatever it asks for", sub.bereich_key === 'aufgaben', String(sub.bereich_key));
    const trashedSub = await ok('POST', '/tasks', { title: 'Kind im Papierkorb', parent_id: task.id });
    await ok('DELETE', `/tasks/${trashedSub.id}`);

    const moved = await ok('PATCH', `/tasks/${task.id}`, { bereich_key: 'a2' });
    check('a PATCH moves a task between Bereiche of its page', moved.bereich_key === 'a2', String(moved.bereich_key));
    check('…and its subtasks follow', (await ok('GET', `/tasks/${sub.id}`)).bereich_key === 'a2');
    const db = openDb(seasonFile('auftakt.db'), { readonly: true });
    const trashedKey = db.prepare('SELECT bereich_key FROM tasks WHERE id = ?').get(trashedSub.id)?.bereich_key;
    db.close();
    check('…trashed ones too, so a restore brings them back beside it', trashedKey === 'a2', String(trashedKey));
    const subMove = await req('PATCH', `/tasks/${sub.id}`, { bereich_key: 'aufgaben' });
    check('a subtask on its own is refused', subMove.status === 400, String(subMove.status));
    const subSame = await req('PATCH', `/tasks/${sub.id}`, { bereich_key: 'a2', title: 'Kind 2' });
    check("…while one carrying its parent's key passes", subSame.status === 200, String(subSame.status));
    const unknown = await ok('PATCH', `/tasks/${task.id}`, { bereich_key: 'gibt-es-nicht' });
    check('a key the layout lacks is accepted — it shows in the primary', unknown.bereich_key === 'gibt-es-nicht', String(unknown.bereich_key));
    const bad = await req('PATCH', `/tasks/${task.id}`, { bereich_key: 'kein gültiger Schlüssel' });
    check('a key no Bereich could have is refused', bad.status === 400, String(bad.status));

    const promoted = await ok('PATCH', `/tasks/${sub.id}`, { parent_id: null, bereich_key: 'aufgaben' });
    check('a promoted subtask may change its Bereich in the same PATCH', promoted.parent_id === null && promoted.bereich_key === 'aufgaben', JSON.stringify([promoted.parent_id, promoted.bereich_key]));
    const demoted = await ok('PATCH', `/tasks/${sub.id}`, { parent_id: task.id });
    check("a task made a subtask takes its parent's key", demoted.bereich_key === 'gibt-es-nicht', String(demoted.bereich_key));
    const cleared = await ok('PATCH', `/tasks/${task.id}`, { bereich_key: null });
    check('a key PATCHed to null is stored as the primary', cleared.bereich_key === 'aufgaben', String(cleared.bereich_key));
    check('…and its subtasks follow', (await ok('GET', `/tasks/${sub.id}`)).bereich_key === 'aufgaben');
  }

  // Moving a list never moves what is in it: an entry of the primary is stored by its key, so a
  // list moved above it — on the page, or added at the top of a template — does not take it over.
  console.log('\n== moving a list never moves its entries: keys are stored, never NULL');
  {
    const page = await artistPage('Zwei Linklisten');
    const template = JSON.parse((await ok('GET', `/types/${TYPE.kuenstler}`)).template);
    const first = template.find((b) => b.kind === 'links');
    await ok('PATCH', `/pages/${page.id}`, { layout: [...template, { key: 'l2', kind: 'links', x: 0, w: 6, y: 50, title: 'Zweite' }] });
    const inPrimary = await ok('POST', '/links', { page_id: page.id, label: 'erste Liste', url: 'https://e.org/1' });
    const inSecond = await ok('POST', '/links', { page_id: page.id, label: 'zweite Liste', url: 'https://e.org/2', bereich_key: 'l2' });
    const swapped = [
      ...template.map((b) => (b.key === first.key ? { ...b, y: 50 } : b)),
      { key: 'l2', kind: 'links', x: first.x, w: first.w, y: first.y, title: 'Zweite' },
    ];
    const after = JSON.parse((await ok('PATCH', `/pages/${page.id}`, { layout: swapped })).layout);
    const flat = after.flatMap((b) => [b, ...(b.children ?? [])]).sort((a, b) => a.y - b.y || a.x - b.x);
    check('the second list now reads first', flat.find((b) => b.kind === 'links')?.key === 'l2', JSON.stringify(flat.map((b) => b.key)));
    const keyOf = async (id) => (await ok('GET', `/links/${id}`)).bereich_key;
    check('…and every link stays in its own list', (await keyOf(inPrimary.id)) === first.key && (await keyOf(inSecond.id)) === 'l2',
      JSON.stringify([await keyOf(inPrimary.id), await keyOf(inSecond.id)]));

    const base = [{ key: 'aufgaben', kind: 'aufgaben', x: 0, w: 8, y: 0 }, { key: 'kontakte', kind: 'kontakte', x: 8, w: 4, y: 0 }];
    const type = await ok('POST', '/types', { name: 'Oben', plural: 'Obens', color: '#225588', template: base });
    const followers = [];
    for (const name of ['Oben-1', 'Oben-2']) {
      const p = await ok('POST', '/pages', { type_id: type.id, parent_id: ROOT, name });
      followers.push({ page: p, task: await ok('POST', '/tasks', { title: `auf ${name}`, page_id: p.id }) });
    }
    const top = [{ key: 'neu', kind: 'aufgaben', x: 0, w: 12, y: 0, title: 'Neu oben' }, ...base.map((b) => ({ ...b, y: b.y + 1 }))];
    const edited = await ok('PATCH', `/types/${type.id}`, { template: top });
    check('a new Aufgaben at the top of a template freezes nobody', edited.frozen.length === 0, JSON.stringify(edited.frozen));
    let stayed = true;
    for (const f of followers) {
      stayed &&= (await ok('GET', `/pages/${f.page.id}`)).layout === null && (await ok('GET', `/tasks/${f.task.id}`)).bereich_key === 'aufgaben';
    }
    check("…and every follower's tasks stay in the list they were in", stayed);
  }

  // ---------------------------------------------------- removing a Bereich with entries (SPEC §1)
  console.log('\n== removing a Bereich with entries: move or delete, one undo (SPEC §1)');
  {
    const page = await artistPage('Ausräumen');
    const template = JSON.parse((await ok('GET', `/types/${TYPE.kuenstler}`)).template);
    await ok('PATCH', `/pages/${page.id}`, { layout: [...template, { key: 'a2', kind: 'aufgaben', x: 0, w: 8, y: 9 }] });
    const t1 = await ok('POST', '/tasks', { title: 'in a2', page_id: page.id, bereich_key: 'a2' });
    const t1sub = await ok('POST', '/tasks', { title: 'in a2, Kind', parent_id: t1.id });
    await ok('POST', '/tasks', { title: 'im Primären', page_id: page.id });
    const keys = async () => JSON.parse((await ok('GET', `/pages/${page.id}`)).layout ?? '[]').map((b) => b.key);

    const ask = await req('DELETE', `/pages/${page.id}/bereiche/a2`, {});
    check('a Bereich with entries needs to be told what happens to them', ask.status === 400, String(ask.status));
    const badTarget = await req('DELETE', `/pages/${page.id}/bereiche/a2`, { entries: 'move', to: 'kontakte' });
    check('a move target of another kind is refused', badTarget.status === 400, String(badTarget.status));
    const moved = await ok('DELETE', `/pages/${page.id}/bereiche/a2`, { entries: 'move' });
    check('„move" re-keys its entries to the primary', (await ok('GET', `/tasks/${t1.id}`)).bereich_key === 'aufgaben', JSON.stringify(moved));
    check('…subtasks included', (await ok('GET', `/tasks/${t1sub.id}`)).bereich_key === 'aufgaben');
    check('…and the Bereich is gone', !(await keys()).includes('a2'), JSON.stringify(await keys()));
    await ok('POST', `/transfer/${moved.token}/undo`);
    check('one undo puts Bereich and keys back', (await keys()).includes('a2') && (await ok('GET', `/tasks/${t1.id}`)).bereich_key === 'a2');

    await ok('POST', '/contacts', { page_id: page.id, name: 'letzter seiner Art' });
    const last = await req('DELETE', `/pages/${page.id}/bereiche/kontakte`, { entries: 'move' });
    check('the last Bereich of a kind cannot hand its entries on', last.status === 409, String(last.status));
    const y = JSON.parse((await ok('GET', `/pages/${page.id}`)).layout).find((b) => b.key === 'kontakte').y;
    const deleted = await ok('DELETE', `/pages/${page.id}/bereiche/kontakte`, { entries: 'delete' });
    check('„delete" trashes them in one batch with the removal', Number.isInteger(deleted.batch) && (await ok('GET', `/contacts?page_id=${page.id}`)).length === 0, JSON.stringify(deleted));
    const entry = (await ok('GET', '/deleted')).find((b) => b.id === deleted.batch);
    check('…which the Papierkorb lists as the Bereich', entry?.root.table === 'bereich' && entry?.counts.contact === 1, JSON.stringify(entry));
    const restored = await ok('POST', `/trash/${deleted.batch}/restore`);
    const back = JSON.parse((await ok('GET', `/pages/${page.id}`)).layout).find((b) => b.key === restored.bereich?.key);
    check('a restore puts the Bereich back where it stood', back?.kind === 'kontakte' && back?.y === y, JSON.stringify(back));
    check('…with its entries', (await ok('GET', `/contacts?page_id=${page.id}`)).length === 1);

    const empty = await ok('DELETE', `/pages/${page.id}/bereiche/links`, {});
    check('an empty Bereich goes without a batch', empty.batch === null && !(await keys()).includes('links'), JSON.stringify(empty));

    const doomed = await artistPage('Ausräumen-weg');
    const lost = await ok('POST', '/contacts', { page_id: doomed.id, name: 'mit dem Bereich weg' });
    const removal = await ok('DELETE', `/pages/${doomed.id}/bereiche/kontakte`, { entries: 'delete' });
    await ok('DELETE', `/pages/${doomed.id}`);
    const late = await req('POST', `/transfer/${removal.token}/undo`);
    check('undoing a removal once its page is in the Papierkorb is refused', late.status === 409, String(late.status));
    check('…so its entries stay trashed', (await req('GET', `/contacts/${lost.id}`)).status === 404);
  }

  // ------------------------------------------------------- transfer within the season (SPEC §2)
  console.log('\n== transfer: items, Bereiche and pages move or copy, with a journalled undo (SPEC §2)');
  {
    const src = await artistPage('Transfer-Quelle');
    const dst = await artistPage('Transfer-Ziel');
    // The Künstler template has a Termine; the target's own layout drops it, so the move must create one.
    const kTemplate = JSON.parse((await ok('GET', `/types/${TYPE.kuenstler}`)).template);
    await ok('PATCH', `/pages/${dst.id}`, { layout: kTemplate.filter((b) => b.kind !== 'termine') });
    const dstLayout = (await ok('GET', `/pages/${dst.id}`)).layout;
    const event = await ok('POST', '/events', { page_id: src.id, type: 'Termin', title: 'reist' });
    const moved = await ok('POST', '/transfer', { what: { kind: 'event', id: event.id }, to: { page_id: dst.id }, mode: 'move' });
    const there = await ok('GET', `/events/${event.id}`);
    check('an item moves to the target page, into its primary Bereich — stored by key', there.page_id === dst.id && there.bereich_key === 'termine', JSON.stringify([there.page_id, there.bereich_key]));
    check('…which is created when the page has none', moved.created_bereich === 'termine', JSON.stringify(moved));
    await ok('POST', `/transfer/${moved.token}/undo`);
    check('undo puts it back and takes the Bereich away again', (await ok('GET', `/events/${event.id}`)).page_id === src.id && !!dstLayout && (await ok('GET', `/pages/${dst.id}`)).layout === dstLayout);
    const reused = await req('POST', `/transfer/${moved.token}/undo`);
    check('a token undoes once', reused.status === 404, String(reused.status));

    const again = await ok('POST', '/transfer', { what: { kind: 'event', id: event.id }, to: { page_id: dst.id }, mode: 'move' });
    await ok('PATCH', `/events/${event.id}`, { title: 'umbenannt' });
    const unrelated = await req('POST', `/transfer/${again.token}/undo`);
    check('an edit the transfer did not write does not block its undo', unrelated.status === 200, `${unrelated.status} ${unrelated.body?.error}`);
    // Keyed apart from the target's primary, so the move writes the key and the undo would write it back.
    await ok('PATCH', `/events/${event.id}`, { bereich_key: 'termine-quelle' });
    const third = await ok('POST', '/transfer', { what: { kind: 'event', id: event.id }, to: { page_id: dst.id }, mode: 'move' });
    await ok('PATCH', `/events/${event.id}`, { bereich_key: 'anderswo' });
    const stale = await req('POST', `/transfer/${third.token}/undo`);
    check('an undo that would overwrite a column changed since is refused', stale.status === 409, String(stale.status));
    check('…and leaves it as it is', (await ok('GET', `/events/${event.id}`)).bereich_key === 'anderswo');

    // Rows an undo would bring back onto a page trashed since would be live and on no page anyone sees.
    const left = await artistPage('Transfer-verlassen');
    const tenant = await ok('POST', '/contacts', { page_id: left.id, name: 'zieht aus' });
    const out = await ok('POST', '/transfer', { what: { kind: 'contact', id: tenant.id }, to: { page_id: dst.id }, mode: 'move' });
    await ok('DELETE', `/pages/${left.id}`);
    const ontoTrashed = await req('POST', `/transfer/${out.token}/undo`);
    check('an undo back onto a page trashed since is refused', ontoTrashed.status === 409, String(ontoTrashed.status));
    check('…and the row stays where it went', (await ok('GET', `/contacts/${tenant.id}`)).page_id === dst.id);
    const leftToo = await artistPage('Transfer-verlassen-2');
    await ok('POST', '/contacts', { page_id: leftToo.id, name: 'zieht mit dem Bereich aus' });
    const bOut = await ok('POST', '/transfer', { what: { kind: 'bereich', page_id: leftToo.id, key: 'kontakte' }, to: { page_id: dst.id }, mode: 'move' });
    await ok('DELETE', `/pages/${leftToo.id}`);
    const bBack = await req('POST', `/transfer/${bOut.token}/undo`);
    check('…the same for a Bereich moved off it', bBack.status === 409, String(bBack.status));

    const parent = await ok('POST', '/tasks', { title: 'mit Kind', page_id: src.id });
    const child = await ok('POST', '/tasks', { title: 'Kind', parent_id: parent.id });
    await ok('POST', '/transfer', { what: { kind: 'task', id: parent.id }, to: { page_id: dst.id }, mode: 'move' });
    check('a task takes its subtasks along', (await ok('GET', `/tasks/${child.id}`)).page_id === dst.id);
    const alone = await ok('POST', '/tasks', { title: 'Kind allein', parent_id: parent.id });
    await ok('POST', '/transfer', { what: { kind: 'task', id: alone.id }, to: { page_id: src.id }, mode: 'move' });
    const promoted = await ok('GET', `/tasks/${alone.id}`);
    check('a subtask moved on its own becomes a task', promoted.parent_id === null && promoted.page_id === src.id, JSON.stringify([promoted.parent_id, promoted.page_id]));

    // An undo keeps the task rules a PATCH is held to: subtasks follow their task back, and a
    // subtask goes back only under a task that is still a task, on the page it left.
    const home = await artistPage('Aufgaben-Heimat');
    const away = await artistPage('Aufgaben-Fremde');
    const aside = await artistPage('Aufgaben-Abseits');
    const lead = await ok('POST', '/tasks', { title: 'zieht um', page_id: home.id });
    const leadMove = await ok('POST', '/transfer', { what: { kind: 'task', id: lead.id }, to: { page_id: away.id }, mode: 'move' });
    const born = await ok('POST', '/tasks', { title: 'dort dazugekommen', parent_id: lead.id });
    await ok('POST', `/transfer/${leadMove.token}/undo`);
    check('an undone task move takes subtasks added since along', (await ok('GET', `/tasks/${born.id}`)).page_id === home.id, JSON.stringify(await ok('GET', `/tasks/${born.id}`)));
    const elder = await ok('POST', '/tasks', { title: 'Eltern', page_id: home.id });
    const solo = await ok('POST', '/tasks', { title: 'geht allein', parent_id: elder.id });
    const adopter = await ok('POST', '/tasks', { title: 'nimmt die Eltern auf', page_id: home.id });
    const soloMove = await ok('POST', '/transfer', { what: { kind: 'task', id: solo.id }, to: { page_id: away.id }, mode: 'move' });
    await ok('PATCH', `/tasks/${elder.id}`, { parent_id: adopter.id });
    const deeper = await req('POST', `/transfer/${soloMove.token}/undo`);
    check('an undo that would make a third level is refused', deeper.status === 409, String(deeper.status));
    check('…and leaves the subtask a task where it went', (await ok('GET', `/tasks/${solo.id}`)).parent_id === null);
    await ok('PATCH', `/tasks/${elder.id}`, { parent_id: null });
    const solo2 = await ok('POST', '/tasks', { title: 'geht auch allein', parent_id: elder.id });
    const solo2Move = await ok('POST', '/transfer', { what: { kind: 'task', id: solo2.id }, to: { page_id: away.id }, mode: 'move' });
    await ok('POST', '/transfer', { what: { kind: 'task', id: elder.id }, to: { page_id: aside.id }, mode: 'move' });
    const astray = await req('POST', `/transfer/${solo2Move.token}/undo`);
    check('an undo that would put a subtask on another page than its task is refused', astray.status === 409, String(astray.status));

    const samePage = await req('POST', '/transfer', { what: { kind: 'task', id: parent.id }, to: { page_id: dst.id }, mode: 'move' });
    check('a move onto its own page is refused — Bereiche change by PATCH', samePage.status === 400, String(samePage.status));

    const copied = await ok('POST', '/transfer', { what: { kind: 'task', id: parent.id }, to: { page_id: src.id }, mode: 'copy' });
    const copy = await ok('GET', `/tasks/${copied.id}`);
    check('a copy gets a fresh id on the target and leaves the original', copied.id !== parent.id && copy.page_id === src.id && (await ok('GET', `/tasks/${parent.id}`)).page_id === dst.id);
    check('…with its subtasks', (await ok('GET', `/tasks?page_id=${src.id}`)).some((t) => t.parent_id === copied.id));
    const otherSeason = await req('POST', '/transfer', { what: { kind: 'task', id: parent.id }, to: { page_id: src.id, season: 999 }, mode: 'copy' });
    check('a transfer into a season that does not exist is refused', otherSeason.status === 400, String(otherSeason.status));

    // A Bereich travels as itself: its key kept, renamed where the target already uses it.
    const p1 = await projectPage(src.id, 'Notiz-Quelle');
    const p2 = await projectPage(dst.id, 'Notiz-Ziel');
    await ok('POST', '/texts', { page_id: p1.id, bereich_key: 'notiz1', body: '<p>reist mit</p>' });
    const bm = await ok('POST', '/transfer', { what: { kind: 'bereich', page_id: p1.id, key: 'notiz1' }, to: { page_id: p2.id }, mode: 'move' });
    check('a Bereich whose key the target uses is renamed', bm.key !== 'notiz1' && bm.key.startsWith('notiz1'), JSON.stringify(bm));
    const text = (await ok('GET', `/texts?page_id=${p2.id}`)).find((t) => t.bereich_key === bm.key);
    check('…and its text follows under the new key', text?.body === '<p>reist mit</p>', JSON.stringify(text));
    check('…leaving the source without it', !JSON.parse((await ok('GET', `/pages/${p1.id}`)).layout ?? '[]').some((b) => b.key === 'notiz1'));

    const cols = await ok('GET', '/custom-columns');
    const doneValue = JSON.parse(cols.find((c) => c.key === 'status').options).find((o) => o.done).value;
    await ok('POST', '/tasks', { title: 'offen', page_id: p1.id, status: 'active', due_date: '2026-10-01' });
    await ok('POST', '/tasks', { title: 'fertig', page_id: p1.id, status: doneValue });
    const bc = await ok('POST', '/transfer', { what: { kind: 'bereich', page_id: p1.id, key: 'aufgaben' }, to: { page_id: p2.id }, mode: 'copy' });
    const copiedTasks = (await ok('GET', `/tasks?page_id=${p2.id}&scope=all`)).filter((t) => t.bereich_key === bc.key);
    check('a Bereich copy takes open tasks only', copiedTasks.map((t) => t.title).join() === 'offen', copiedTasks.map((t) => t.title).join());
    check('…fresh: first status, no due date', copiedTasks[0]?.status === 'new' && copiedTasks[0]?.due_date === null, JSON.stringify(copiedTasks[0]));
    check('…and is never merged into the target’s own', bc.key !== 'aufgaben', String(bc.key));

    // Pages: a move re-parents, a copy duplicates the subtree.
    const tree = await artistPage('Kopiervorlage');
    const leaf = await projectPage(tree.id, 'Blatt');
    const side = await projectPage(tree.id, 'Seitenblatt');
    await ok('POST', `/pages/${side.id}/refs`, { under_id: leaf.id });
    await ok('POST', '/contacts', { page_id: leaf.id, name: 'kommt mit' });
    await ok('POST', '/events', { page_id: leaf.id, type: 'Termin', title: 'bleibt hier' });
    await ok('POST', '/tasks', { page_id: leaf.id, title: 'nur mit openTasks' });
    const pc = await ok('POST', '/transfer', { what: { kind: 'page', id: tree.id }, to: { page_id: dst.id }, mode: 'copy' });
    const pages = await ok('GET', '/pages');
    const copyRoot = pages.find((p) => p.id === pc.id);
    const copyLeaf = pages.find((p) => p.parent_id === pc.id && p.name === 'Blatt');
    const copySide = pages.find((p) => p.parent_id === pc.id && p.name === 'Seitenblatt');
    check('a page copy lands under the target with fresh ids', copyRoot?.parent_id === dst.id && copyLeaf && copyLeaf.id !== leaf.id);
    check('…and no origin', copyRoot?.origin === null, String(copyRoot?.origin));
    check('…references inside the copy are copied too', copySide?.refs.includes(copyLeaf?.id), JSON.stringify(copySide?.refs));
    check('…contacts come, Termine never, tasks only when asked', (await ok('GET', `/contacts?page_id=${copyLeaf.id}`)).length === 1 && (await ok('GET', `/events?page_id=${copyLeaf.id}`)).length === 0 && (await ok('GET', `/tasks?page_id=${copyLeaf.id}`)).length === 0);
    await ok('POST', '/tasks', { page_id: copyLeaf.id, title: 'neu auf der Kopie' });
    const blocked = await req('POST', `/transfer/${pc.token}/undo`);
    check('undoing a copy that has grown since is refused', blocked.status === 409, String(blocked.status));
    const intoSelf = await req('POST', '/transfer', { what: { kind: 'page', id: tree.id }, to: { page_id: leaf.id }, mode: 'copy' });
    check('a page cannot be copied into itself', intoSelf.status === 409, String(intoSelf.status));
    const rootCopy = await req('POST', '/transfer', { what: { kind: 'page', id: ROOT }, to: { page_id: dst.id }, mode: 'copy' });
    check('…nor the root', rootCopy.status === 409, String(rootCopy.status));

    const pm = await ok('POST', '/transfer', { what: { kind: 'page', id: leaf.id }, to: { page_id: dst.id }, mode: 'move' });
    check('a page move re-parents it', (await ok('GET', `/pages/${leaf.id}`)).parent_id === dst.id);
    await ok('POST', `/transfer/${pm.token}/undo`);
    check('…and its undo puts it back', (await ok('GET', `/pages/${leaf.id}`)).parent_id === tree.id);
    const cyc = await req('POST', '/transfer', { what: { kind: 'page', id: tree.id }, to: { page_id: leaf.id }, mode: 'move' });
    check('a page move into its own subtree is refused', cyc.status === 409, String(cyc.status));
  }

  // ------------------------------------------------------- invariants over everything above
  console.log('\n== the tree invariants hold over everything the sections above wrote');
  {
    const db = openDb(seasonFile('auftakt.db'), { readonly: true });
    const strays = db
      .prepare(
        `SELECT s.id FROM tasks s JOIN tasks p ON p.id = s.parent_id
          WHERE s.page_id <> p.page_id OR s.bereich_key IS NOT p.bereich_key`,
      )
      .all();
    check("every subtask carries its parent's page_id and bereich_key", strays.length === 0, JSON.stringify(strays));
    const deep = db.prepare('SELECT s.id FROM tasks s JOIN tasks p ON p.id = s.parent_id WHERE p.parent_id IS NOT NULL').all();
    check('no task is deeper than two levels', deep.length === 0, JSON.stringify(deep));
    const reachable = db
      .prepare(
        `WITH RECURSIVE r(id) AS (SELECT id FROM pages WHERE parent_id IS NULL
           UNION SELECT p.id FROM pages p JOIN r ON p.parent_id = r.id WHERE p.deleted_at IS NULL)
         SELECT COUNT(*) AS n FROM r`,
      )
      .get().n;
    const live = db.prepare('SELECT COUNT(*) AS n FROM pages WHERE deleted_at IS NULL').get().n;
    check('every live page is reachable from the root through live pages', reachable === live, `${reachable} / ${live}`);
    const orphans = ['texts', 'tasks', 'events', 'contacts', 'links'].flatMap((t) =>
      db.prepare(`SELECT '${t}' AS t, r.id FROM ${t} r JOIN pages p ON p.id = r.page_id WHERE r.deleted_at IS NULL AND p.deleted_at IS NOT NULL`).all(),
    );
    check('no live row sits on a trashed page', orphans.length === 0, JSON.stringify(orphans));

    /** A page's Bereiche, Gruppe children included: its own layout, else its type's template. */
    const flatOf = (page) => {
      const raw = page.layout ?? db.prepare('SELECT template FROM page_types WHERE id = ?').get(page.type_id).template;
      return JSON.parse(raw).flatMap((b) => [b, ...(b.children ?? [])]);
    };
    const rootPage = db.prepare('SELECT * FROM pages WHERE parent_id IS NULL').get();
    const rootLists = flatOf(rootPage).filter((b) => b.kind === 'unterseiten');
    const unlisted = db
      .prepare(
        `SELECT DISTINCT t.key FROM pages p JOIN page_types t ON t.id = p.type_id
          WHERE p.parent_id = ? AND p.deleted_at IS NULL`,
      )
      .all(rootPage.id)
      .map((r) => r.key)
      .filter((key) => !rootLists.some((b) => !b.config?.typeFilter || b.config.typeFilter.includes(key)));
    check('every live child of the root is listed by a root Unterseiten Bereich', unlisted.length === 0, JSON.stringify(unlisted));
    const KIND_OF = { tasks: 'aufgaben', events: 'termine', contacts: 'kontakte', links: 'links' };
    const unseen = [];
    for (const page of db.prepare('SELECT * FROM pages WHERE deleted_at IS NULL').all()) {
      const flat = flatOf(page);
      for (const [t, kind] of Object.entries(KIND_OF)) {
        const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE page_id = ? AND deleted_at IS NULL`).get(page.id).n;
        if (n && !flat.some((b) => b.kind === kind)) unseen.push(`${page.name}: ${n} ${t}`);
      }
      const texts = db
        .prepare(`SELECT bereich_key FROM texts WHERE page_id = ? AND deleted_at IS NULL AND TRIM(COALESCE(body, '')) <> ''`)
        .all(page.id);
      for (const { bereich_key } of texts) {
        if (!flat.some((b) => b.kind === 'notiz' && b.key === bereich_key)) unseen.push(`${page.name}: text ${bereich_key}`);
      }
    }
    check('every live item and text has a Bereich to show it', unseen.length === 0, JSON.stringify(unseen));
    check('no foreign key dangles', db.prepare('PRAGMA foreign_key_check').all().length === 0);
    db.close();
  }

  // ------------------------------------------------------------------ season copy (DBW-06)
  // „Neue Saison" copies picked pages (SPEC §4). A page picked without its parent goes directly
  // under the new root — never under nothing (DBW-06's dangling row, in page form). Asserted on
  // disk after the shutdown.
  console.log('\n== Neue Saison copies the picked pages and leaves no dangling rows (SPEC §4, DBW-06)');
  {
    const artist = await artistPage('Kopie');
    const project = await projectPage(artist.id, 'Projekt', { code: 'K1' });
    await ok('POST', '/events', { page_id: artist.id, type: 'Auftritt', title: 'Termin am Künstler', start_at: '2026-09-01', all_day: 1 });
    await ok('POST', '/events', { page_id: project.id, type: 'Auftritt', title: 'Termin am Projekt', start_at: '2026-09-02', all_day: 1 });
    // Arranged before the copy: `layout` holds no user *content*, which makes it easy to forget (WP-25).
    const template = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template);
    await ok('PATCH', `/pages/${project.id}`, { layout: template.filter((b) => b.kind !== 'links') });
    // A trashed page cannot be picked: its batch took the page below it too (C4).
    const trashedArtist = await artistPage('Kopie-Papierkorb');
    const waif = await projectPage(trashedArtist.id, 'Kopie-Waise', { code: 'W1' });
    await ok('DELETE', `/pages/${trashedArtist.id}`);

    const season = await ok('POST', '/seasons', { label: 'Kopie ohne Künstler', setup_from: 1, pages_from: { season: 1, page_ids: [project.id, waif.id] } });
    check('the copy reported no error', season.copyError === undefined, String(season.copyError));
    check('…and says how many pages came', season.pages === 1, JSON.stringify(season));
    copyTarget = seasonFile(season.file);

    // A second copy, this one *with* the artist, so the project lands under it.
    const withArtist = await ok('POST', '/seasons', { label: 'Kopie mit Künstler', setup_from: 1, pages_from: { season: 1, page_ids: [artist.id, project.id] } });
    check('the second copy reported no error', withArtist.copyError === undefined, String(withArtist.copyError));
    projectCopyTarget = seasonFile(withArtist.file);
  }

  // ------------------------------------------- season copy, season-level rows (WP-47)
  // The season's own rows live on the root page; a new season starts with a fresh root named
  // after it. What the setup carries is the settings (SPEC §4 „setup ="). Asserted on disk after
  // the shutdown.
  console.log('\n== Neue Saison starts a fresh root and takes the setup only when asked (WP-47)');
  {
    await ok('POST', '/contacts', { page_id: ROOT, name: 'Saison-Kontakt' });
    await ok('POST', '/links', { page_id: ROOT, label: 'Saison-Dokument', url: 'https://e.org/saison' });
    await ok('PATCH', '/settings', { link_categories: [{ value: 'vertrag', label: 'Vertrag', color: '#e2e8f0' }] });

    const withSetup = await ok('POST', '/seasons', { label: 'Kopie Saison-Ebene', setup_from: 1 });
    check('the with-setup copy reported no error', withSetup.copyError === undefined, String(withSetup.copyError));
    seasonScopeCopy = seasonFile(withSetup.file);

    const bare = await ok('POST', '/seasons', { label: 'Kopie ohne Einrichtung', period: '1.–3. Mai' });
    check('a season without setup_from starts from the built-in setup', bare.copyError === undefined && bare.period === '1.–3. Mai', JSON.stringify(bare));
    seasonScopeBare = seasonFile(bare.file);
    const refused = await req('POST', '/seasons', { label: 'Kopie von nirgends', setup_from: 999 });
    check('an unknown setup_from is refused before the season exists', refused.status === 400 && !(await ok('GET', '/seasons')).seasons.some((x) => x.label === 'Kopie von nirgends'), String(refused.status));
  }

  // ------------------------------------------------- Neue Saison: setup and per-kind options
  // SPEC §4: the setup comes from a chosen season, picked pages with what is ticked — open tasks
  // only when asked and then fresh (first open status, no due date), done tasks never, Termine
  // never. Values of a custom column follow it to the column's copy.
  console.log('\n== Neue Saison takes the setup and the ticked kinds of the picked pages (SPEC §4)');
  {
    const location = await ok('POST', '/types', { name: 'Location', plural: 'Locations', color: '#0ea5e9' });
    const budget = await ok('POST', '/custom-columns', { name: 'Budget', type: 'select', options: [{ value: 'hoch', label: 'Hoch', color: '#fee2e2' }] });
    const halle = await ok('POST', '/pages', { type_id: location.id, parent_id: ROOT, name: 'Setup-Halle' });
    const project = await projectPage((await artistPage('Setup-Künstler')).id, 'Setup-Projekt');
    await ok('POST', '/texts', { page_id: project.id, bereich_key: 'notiz1', body: '<p>reist mit</p>' });
    await ok('POST', '/contacts', { page_id: project.id, name: 'bleibt hier' });
    await ok('POST', '/links', { page_id: project.id, label: 'Setup-Link', url: 'https://e.org/setup' });
    await ok('POST', '/events', { page_id: project.id, type: 'Termin', title: 'Setup-Termin', start_at: '2026-09-03', all_day: 1 });
    const open = await ok('POST', '/tasks', { page_id: project.id, title: 'offen', status: 'active', due_date: '2026-09-20', custom_values: { [budget.id]: 'hoch' } });
    await ok('POST', '/tasks', { parent_id: open.id, title: 'offenes Kind' });
    await ok('POST', '/tasks', { page_id: project.id, title: 'erledigt', status: 'done' });

    const made = await ok('POST', '/seasons', {
      label: 'Setup-Saison',
      period: 'Juni 2027',
      setup_from: 1,
      pages_from: { season: 1, page_ids: [project.id, halle.id], include: { openTasks: true, contacts: false } },
    });
    const H = { 'x-auftakt-season': String(made.id) };
    check('the season with setup and pages copied without error', made.copyError === undefined && made.pages === 2, JSON.stringify(made));
    check('…and keeps the period it was given', made.period === 'Juni 2027', String(made.period));
    const types = await ok('GET', '/types', undefined, H);
    check('a user type comes with the setup, under the same key', types.some((t) => t.key === location.key && t.name === 'Location'), JSON.stringify(types.map((t) => t.key)));
    const columns = await ok('GET', '/custom-columns', undefined, H);
    const budgetThere = columns.find((c) => c.key === budget.key);
    check('a custom column comes with the setup, under the same key', !!budgetThere, JSON.stringify(columns.map((c) => c.key)));
    const pages = await ok('GET', '/pages', undefined, H);
    const root = pages.find((p) => p.parent_id === null);
    check('the new root is named after the season', root?.name === 'Setup-Saison', String(root?.name));
    const projectThere = pages.find((p) => p.name === 'Setup-Projekt');
    const halleThere = pages.find((p) => p.name === 'Setup-Halle');
    check('picked pages without their parent land under the new root', projectThere?.parent_id === root.id && halleThere?.parent_id === root.id);
    check('…a page of a user type keeps its type', types.find((t) => t.id === halleThere?.type_id)?.key === location.key);
    const tasks = await ok('GET', `/tasks?page_id=${projectThere.id}`, undefined, H);
    const openThere = tasks.find((t) => t.title === 'offen');
    check('open tasks come when ticked, fresh: first open status, no due date', openThere?.status === 'new' && openThere?.due_date === null, JSON.stringify(openThere));
    check('…with their open subtasks', tasks.some((t) => t.title === 'offenes Kind' && t.parent_id === openThere?.id));
    check('done tasks never come', !tasks.some((t) => t.title === 'erledigt'));
    const values = typeof openThere?.custom_values === 'string' ? JSON.parse(openThere.custom_values) : (openThere?.custom_values ?? {});
    check('a custom value follows its column to the copy’s id', values[String(budgetThere?.id)] === 'hoch', JSON.stringify(values));
    check('texts and links come (on by default)', (await ok('GET', `/texts?page_id=${projectThere.id}`, undefined, H)).length === 1 && (await ok('GET', `/links?page_id=${projectThere.id}`, undefined, H)).length === 1);
    check('contacts stay when unticked', (await ok('GET', `/contacts?page_id=${projectThere.id}`, undefined, H)).length === 0);
    check('Termine stay in their season', (await ok('GET', '/events', undefined, H)).length === 0);
    const unknownPage = await req('POST', '/seasons', { label: 'Kopie von Luft', pages_from: { season: 1, page_ids: 'alle' } });
    check('a malformed pages_from is refused before the season exists', unknownPage.status === 400, String(unknownPage.status));
  }

  // --------------------------------------------------------- transfer into another season
  // SPEC §2 `to.season`: types by key, then name, created when missing; custom columns likewise,
  // values remapped; a copy is fresh, a move keeps everything and leaves a `moved-out` batch
  // behind. One token undoes both files, from either season's window, or neither.
  console.log('\n== transfer into another season: copy or move, matched by key, undone in both files (SPEC §2)');
  {
    const T = await ok('POST', '/seasons', { label: 'Transfer-Zielsaison' });
    const H = { 'x-auftakt-season': String(T.id) };
    const targetFile = seasonFile(T.file);
    // The target's Künstler type went by another name; the transfer still finds it by its key.
    const tTypes = await ok('GET', '/types', undefined, H);
    const tArtistType = tTypes.find((t) => t.key === 'kuenstler');
    await ok('PATCH', `/types/${tArtistType.id}`, { name: 'Act', plural: 'Acts' }, H);
    // A type of the same name but its own key: matched by name, so nothing is created for it.
    const stage = await ok('POST', '/types', { name: 'Bühne', plural: 'Bühnen', color: '#a3e635' });
    const tStage = await ok('POST', '/types', { name: 'Bühne', plural: 'Bühnen', color: '#a3e635' }, H);
    const club = await ok('POST', '/types', { name: 'Club', plural: 'Clubs', color: '#f472b6' });
    // A column of the same name and type but its own key and id, missing the source's option.
    await ok('POST', '/custom-columns', { name: 'Platzhalter', type: 'text' }, H);
    const tBudget = await ok('POST', '/custom-columns', { name: 'Budget', type: 'select', options: [{ value: 'tief', label: 'Tief', color: '#e2e8f0' }] }, H);
    const budget = (await ok('GET', '/custom-columns')).find((c) => c.name === 'Budget');

    const artist = await artistPage('Reise-Künstler');
    const project = await projectPage(artist.id, 'Reise-Projekt');
    await ok('POST', '/texts', { page_id: project.id, bereich_key: 'notiz1', body: '<p>Reisetext</p>' });
    await ok('POST', '/contacts', { page_id: project.id, name: 'Reise-Kontakt' });
    await ok('POST', '/events', { page_id: project.id, type: 'Termin', title: 'Reise-Termin', start_at: '2026-09-05', all_day: 1 });
    const open = await ok('POST', '/tasks', { page_id: project.id, title: 'Reise-Aufgabe', status: 'active', due_date: '2026-09-21', custom_values: { [budget.id]: 'hoch' } });
    await ok('POST', '/tasks', { parent_id: open.id, title: 'Reise-Kind' });
    await ok('POST', '/tasks', { page_id: project.id, title: 'Reise-erledigt', status: 'done' });
    const sourceBefore = (await ok('GET', '/pages')).length;

    // 1. A page copy, undone from the target's window.
    const copied = await req('POST', '/transfer', { what: { kind: 'page', id: artist.id }, to: { season: T.id }, mode: 'copy', include: { openTasks: true } });
    check('a page copies into another season (201)', copied.status === 201 && /^[0-9a-f]{32}$/.test(copied.body?.token ?? ''), `${copied.status} ${JSON.stringify(copied.body)}`);
    check('…creating no type for a Künstler renamed in the target: matched by key', copied.body?.created_types?.length === 0, JSON.stringify(copied.body?.created_types));
    check('…and no column for a Budget the target has under another key: matched by name', copied.body?.created_columns?.length === 0, JSON.stringify(copied.body?.created_columns));
    let there = await ok('GET', '/pages', undefined, H);
    const artistThere = there.find((p) => p.id === copied.body.id);
    const projectThere = there.find((p) => p.parent_id === artistThere?.id);
    check('the copy is a Künstler of the target, under its root', artistThere?.type_id === tArtistType.id && there.find((p) => p.id === artistThere.parent_id)?.parent_id === null);
    check('…with its subpage', projectThere?.name === 'Reise-Projekt');
    const tasksThere = await ok('GET', `/tasks?page_id=${projectThere?.id}`, undefined, H);
    const openThere = tasksThere.find((t) => t.title === 'Reise-Aufgabe');
    check('a copied task is fresh: first open status, no due date', openThere?.status === 'new' && openThere?.due_date === null, JSON.stringify(openThere));
    check('…with its subtask, and without the done one', tasksThere.some((t) => t.title === 'Reise-Kind') && !tasksThere.some((t) => t.title === 'Reise-erledigt'));
    const values = typeof openThere?.custom_values === 'string' ? JSON.parse(openThere.custom_values) : (openThere?.custom_values ?? {});
    check('its custom value sits under the target column’s id', values[String(tBudget.id)] === 'hoch' && tBudget.id !== budget.id, JSON.stringify(values));
    const tBudgetNow = (await ok('GET', '/custom-columns', undefined, H)).find((c) => c.id === tBudget.id);
    const tBudgetOptions = typeof tBudgetNow.options === 'string' ? JSON.parse(tBudgetNow.options) : tBudgetNow.options;
    check('…whose options gained the value it lacked', tBudgetOptions.some((o) => o.value === 'hoch' && o.label === 'Hoch'), JSON.stringify(tBudgetOptions));
    check('a copy leaves the source as it was', (await ok('GET', '/pages')).length === sourceBefore && (await ok('GET', `/tasks/${open.id}`)).status === 'active');
    const undoCopy = await req('POST', `/transfer/${copied.body.token}/undo`, undefined, H);
    check('the copy undoes from the target season’s window', undoCopy.status === 200, `${undoCopy.status} ${JSON.stringify(undoCopy.body)}`);
    there = await ok('GET', '/pages', undefined, H);
    check('…and the copied pages are gone there', !there.some((p) => p.name === 'Reise-Künstler' || p.name === 'Reise-Projekt'));

    // 2. A page move with a type the target lacks, undone from the source's window.
    const venue = await ok('POST', '/pages', { type_id: club.id, parent_id: ROOT, name: 'Reise-Club' });
    const onStage = await ok('POST', '/pages', { type_id: stage.id, parent_id: venue.id, name: 'Reise-Bühne' });
    const venueEvent = await ok('POST', '/events', { page_id: venue.id, type: 'Termin', title: 'Club-Termin', start_at: '2026-09-06', all_day: 1 });
    const venueTask = await ok('POST', '/tasks', { page_id: onStage.id, title: 'Bühnen-Aufgabe', status: 'active', due_date: '2026-09-22' });
    const moved = await req('POST', '/transfer', { what: { kind: 'page', id: venue.id }, to: { season: T.id }, mode: 'move' });
    check('a page moves into another season (201)', moved.status === 201, `${moved.status} ${JSON.stringify(moved.body)}`);
    let tTypesNow = await ok('GET', '/types', undefined, H);
    check('…creating the type the target lacks, under the same key', moved.body?.created_types?.length === 1 && tTypesNow.some((t) => t.id === moved.body.created_types[0] && t.key === club.key), JSON.stringify(moved.body?.created_types));
    there = await ok('GET', '/pages', undefined, H);
    const stageThere = there.find((p) => p.name === 'Reise-Bühne');
    check('…matching a type of the same name by its name', stageThere?.type_id === tStage.id, JSON.stringify(stageThere));
    const movedTask = (await ok('GET', `/tasks?page_id=${stageThere?.id}`, undefined, H))[0];
    check('a move keeps a task’s status and due date', movedTask?.status === 'active' && movedTask?.due_date === '2026-09-22', JSON.stringify(movedTask));
    check('…and takes the Termine along', (await ok('GET', '/events', undefined, H)).some((e) => e.title === 'Club-Termin'));
    const tRoot = there.find((p) => p.parent_id === null);
    const tRootLists = JSON.parse(tRoot.layout ?? (tTypesNow.find((t) => t.id === tRoot.type_id).template))
      .filter((b) => b.kind === 'unterseiten')
      .some((b) => !b.config?.typeFilter || b.config.typeFilter.includes(club.key));
    check('…and the target root lists the new type', tRootLists);
    check('the moved page left the source', (await req('GET', `/pages/${venue.id}`)).status === 404 && (await req('GET', `/events/${venueEvent.id}`)).status === 404);
    const batch = (await ok('GET', '/deleted')).find((b) => b.reason === 'moved-out' && b.note?.moved_to?.page_id === tRoot.id && b.counts?.page === 2);
    check('…as one moved-out batch in the Papierkorb', !!batch, JSON.stringify((await ok('GET', '/deleted')).map((b) => [b.reason, b.note, b.counts])));
    check('…whose note names the target season', batch?.note?.moved_to?.season === T.id && batch?.note?.moved_to?.label === 'Transfer-Zielsaison', JSON.stringify(batch?.note));
    // Against a batch deleted by hand: a moved-out batch is kept just as long, and expires.
    const sdb = openDb(seasonFile('auftakt.db'), { readonly: true });
    const stored = batch ? sdb.prepare('SELECT reason, expires FROM trash_batches WHERE id = ?').get(batch.id) : undefined;
    sdb.close();
    const plain = (await ok('GET', '/deleted')).find((b) => b.reason === 'delete' && b.purge_at);
    const span = (b) => Date.parse(b.purge_at.replace(' ', 'T')) - Date.parse(b.at.replace(' ', 'T'));
    check(
      '…stored as moved-out, expiring after the same 30 days as a deleted batch',
      stored?.reason === 'moved-out' && stored?.expires === 1 && !!plain && span(batch) === span(plain) && Math.round(span(batch) / 86_400_000) === 30,
      JSON.stringify([stored, batch && span(batch), plain && span(plain)]),
    );
    const undoMove = await req('POST', `/transfer/${moved.body.token}/undo`);
    check('the move undoes from the source season’s window', undoMove.status === 200, `${undoMove.status} ${JSON.stringify(undoMove.body)}`);
    check('…the page is back in the source with its rows', (await ok('GET', `/pages/${venue.id}`)).deleted_at === null && (await ok('GET', `/tasks/${venueTask.id}`)).deleted_at === null);
    check('…the moved-out batch is gone', !(await ok('GET', '/deleted')).some((b) => b.id === batch?.id));
    there = await ok('GET', '/pages', undefined, H);
    tTypesNow = await ok('GET', '/types', undefined, H);
    check('…and the target holds neither the pages nor the created type', !there.some((p) => p.name === 'Reise-Club') && !tTypesNow.some((t) => t.key === club.key));

    // 3. A Bereich move; its undo refused once the target side changed — nothing changes anywhere.
    const tProject = await ok('POST', '/pages', { type_id: tTypes.find((t) => t.key === 'projekt').id, parent_id: tRoot.id, name: 'Ziel-Projekt' }, H);
    const contactsKey = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template).find((b) => b.kind === 'kontakte').key;
    const bereichMove = await req('POST', '/transfer', { what: { kind: 'bereich', page_id: project.id, key: contactsKey }, to: { season: T.id, page_id: tProject.id }, mode: 'move' });
    check('a Bereich moves into another season', bereichMove.status === 201 && typeof bereichMove.body?.created_bereich === 'string', `${bereichMove.status} ${JSON.stringify(bereichMove.body)}`);
    const contactThere = (await ok('GET', `/contacts?page_id=${tProject.id}`, undefined, H)).find((c) => c.name === 'Reise-Kontakt');
    check('…its rows land in the new Bereich there', !!contactThere && contactThere.bereich_key === bereichMove.body?.created_bereich, JSON.stringify(contactThere));
    const sourceLayout = JSON.parse((await ok('GET', `/pages/${project.id}`)).layout ?? '[]');
    check('…and leave the source page’s layout', !sourceLayout.some((b) => b.key === contactsKey), JSON.stringify(sourceLayout.map((b) => b.key)));
    const bereichBatch = (await ok('GET', '/deleted')).find((b) => b.reason === 'moved-out' && b.note?.bereich?.key === contactsKey);
    check('…the batch note carries the Bereich and the target', bereichBatch?.note?.page_id === project.id && bereichBatch?.note?.moved_to?.page_id === tProject.id, JSON.stringify(bereichBatch?.note));
    await ok('PATCH', `/contacts/${contactThere.id}`, { name: 'Reise-Kontakt, dort bearbeitet' }, H);
    const stale = await req('POST', `/transfer/${bereichMove.body.token}/undo`);
    check('an undo whose target side changed since is refused (409)', stale.status === 409, `${stale.status} ${JSON.stringify(stale.body)}`);
    check('…leaving the target as it was', (await ok('GET', `/contacts/${contactThere.id}`, undefined, H)).name === 'Reise-Kontakt, dort bearbeitet');
    check('…and the source too: rows still in the Papierkorb, Bereich still gone', (await ok('GET', '/deleted')).some((b) => b.id === bereichBatch?.id) && !JSON.parse((await ok('GET', `/pages/${project.id}`)).layout ?? '[]').some((b) => b.key === contactsKey));
    const fromTarget = await req('POST', `/transfer/${bereichMove.body.token}/undo`, undefined, H);
    check('…from the target’s window just the same', fromTarget.status === 409, String(fromTarget.status));

    // 4. Items: a move to the target's root, a done task copied by hand.
    const event = await ok('POST', '/events', { page_id: project.id, type: 'Termin', title: 'Einzel-Termin', start_at: '2026-09-07', all_day: 1 });
    const itemMove = await req('POST', '/transfer', { what: { kind: 'event', id: event.id }, to: { season: T.id }, mode: 'move' });
    const eventThere = (await ok('GET', '/events', undefined, H)).find((e) => e.title === 'Einzel-Termin');
    check('an item without a target page lands on the target season’s root', itemMove.status === 201 && eventThere?.page_id === tRoot.id, `${itemMove.status} ${JSON.stringify(eventThere)}`);
    check('…and its undo needs both files back', (await req('POST', `/transfer/${itemMove.body.token}/undo`, undefined, H)).status === 200 && (await ok('GET', `/events/${event.id}`)).deleted_at === null && !(await ok('GET', '/events', undefined, H)).some((e) => e.title === 'Einzel-Termin'));
    const done = (await ok('GET', `/tasks?page_id=${project.id}&scope=all`)).find((t) => t.title === 'Reise-erledigt');
    const doneCopy = await req('POST', '/transfer', { what: { kind: 'task', id: done.id }, to: { season: T.id, page_id: tProject.id }, mode: 'copy' });
    const doneThere = (await ok('GET', `/tasks?page_id=${tProject.id}`, undefined, H)).find((t) => t.id === doneCopy.body?.id);
    check('a done task picked by hand copies across, fresh', doneThere?.status === 'new' && doneThere?.erledigt_am === null, JSON.stringify(doneThere));
    const missing = await req('POST', '/transfer', { what: { kind: 'task', id: done.id }, to: { season: T.id, page_id: 99_999 }, mode: 'copy' });
    check('a target page the other season does not have is refused', missing.status === 400, String(missing.status));

    // 5. The read side over what crossed: the target's reading order, its roll-ups, print and
    // export, and the source's Papierkorb. Reading order is `treeIndex().walk`, which the print
    // sheets follow page for page.
    const walkOf = async (id, headers) => (await ok('GET', `/print/${id}?unterseiten=1`, undefined, headers)).sheets.map((sh) => `${sh.depth}:${sh.page.name}`);
    const lese1 = await artistPage('Lese-1');
    const lese1a = await projectPage(lese1.id, 'Lese-1a');
    const lese2 = await artistPage('Lese-2');
    const lese2a = await projectPage(lese2.id, 'Lese-2a');
    const reading = await ok('POST', '/seasons', { label: 'Lese-Saison', pages_from: { season: 1, page_ids: [lese2a.id, lese2.id, lese1a.id] } });
    const R = { 'x-auftakt-season': String(reading.id) };
    const readingRoot = (await ok('GET', '/pages', undefined, R)).find((p) => p.parent_id === null);
    const readingWalk = (await walkOf(readingRoot.id, R)).slice(1);
    check('Neue Saison keeps the reading order of the picked pages, re-homed ones included', JSON.stringify(readingWalk) === JSON.stringify(['1:Lese-1a', '1:Lese-2', '2:Lese-2a']), readingWalk.join(', '));

    const wander = await artistPage('Wander-Künstler');
    const w1 = await projectPage(wander.id, 'Wander-1');
    const w2 = await projectPage(wander.id, 'Wander-2');
    const w1Task = await ok('POST', '/tasks', { page_id: w1.id, title: 'Wander-Aufgabe', status: 'active', due_date: '2026-09-23', custom_values: { [budget.id]: 'hoch' } });
    const wanderMove = await ok('POST', '/transfer', { what: { kind: 'page', id: wander.id }, to: { season: T.id, page_id: tRoot.id, index: 0 }, mode: 'move' });
    const targetWalk = await walkOf(tRoot.id, H);
    check('a page moved in at index 0 leads the target’s reading order, its subtree in order', JSON.stringify(targetWalk.slice(1, 4)) === JSON.stringify(['1:Wander-Künstler', '2:Wander-1', '2:Wander-2']), targetWalk.join(', '));
    const rolled = await ok('GET', `/tasks?page_id=${wanderMove.id}&below=1`, undefined, H);
    check('…and its tasks are in the moved page’s roll-up there', rolled.some((t) => t.title === 'Wander-Aufgabe'), JSON.stringify(rolled.map((t) => t.title)));
    const tail = await ok('POST', '/transfer', { what: { kind: 'page', id: lese1.id }, to: { season: T.id, page_id: tRoot.id }, mode: 'copy' });
    const tailWalk = (await walkOf(tRoot.id, H)).filter((x) => x.startsWith('1:'));
    check('a page copied in without an index lands last among the target’s pages', tailWalk.at(-1) === '1:Lese-1' && tail.id > 0, tailWalk.join(', '));

    const [exportHead, ...exportRows] = await sheetOf(`?season=${T.id}&page_id=${wanderMove.id}&below=1`);
    const exported = exportRows.find((r) => r[0] === 'Wander-Aufgabe');
    const col = (name) => exportHead.indexOf(name);
    check('the target’s export carries a moved task with its page path', !!exported && exported[col('Act')] === 'Wander-Künstler' && exported[col('Projekt')] === 'Wander-1', `${exportHead.join(', ')} | ${exported?.join(', ')}`);
    check('…and its custom value in the target’s column', !!exported && exported[col('Budget')] === 'hoch', exported?.join(', '));
    const clubAgain = await ok('POST', '/pages', { type_id: club.id, parent_id: ROOT, name: 'Export-Club' });
    await ok('POST', '/transfer', { what: { kind: 'page', id: clubAgain.id }, to: { season: T.id }, mode: 'move' });
    const clubHead = (await sheetOf(`?season=${T.id}`))[0];
    check('a type created by a transfer is a page column of the target’s export', clubHead.includes('Club'), clubHead.join(', '));

    const listed = (await ok('GET', '/deleted')).find((b) => b.reason === 'moved-out' && b.root.table === 'pages' && b.root.id === wander.id);
    check('the Papierkorb names a moved-out page by its name and type', listed?.root.label === 'Wander-Künstler' && listed?.root.page_type === 'kuenstler' && listed?.counts.page === 3 && listed?.counts.task === 1, JSON.stringify(listed));
    check('…and its note the season it went to', listed?.note?.moved_to?.label === 'Transfer-Zielsaison' && listed?.purge_at !== null, JSON.stringify(listed?.note));
    const bereichListed = (await ok('GET', '/deleted')).find((b) => b.id === bereichBatch?.id);
    check('a moved-out Bereich is listed with its page', bereichListed?.root.table === 'bereich' && bereichListed?.root.page?.id === project.id, JSON.stringify(bereichListed?.root));
    // Restoring a moved-out batch by hand is allowed: the content is then in both seasons — a
    // duplicate, never a loss.
    const restored = await req('POST', `/trash/${listed?.id}/restore`);
    check('a moved-out batch restores from the Papierkorb', restored.status === 200 && (await ok('GET', `/tasks/${w1Task.id}`)).deleted_at === null, `${restored.status} ${JSON.stringify(restored.body)}`);
    check('…and the target keeps its copy', (await ok('GET', '/pages', undefined, H)).some((p) => p.id === wanderMove.id));
    const afterRestore = await req('POST', `/transfer/${wanderMove.token}/undo`);
    check('…after which the move’s undo is refused (409)', afterRestore.status === 409, String(afterRestore.status));

    const tdb = openDb(targetFile, { readonly: true });
    check('no foreign key dangles in the target season', tdb.prepare('PRAGMA foreign_key_check').all().length === 0);
    tdb.close();
  }

  // ------------------------------------------- cross-season undo: what a later change still uses
  // A transfer's undo takes away what the transfer made in the target — a page type, a Bereich on
  // the page it landed under — only while nothing made since uses it, and is never refused for it.
  console.log('\n== a cross-season undo keeps the type and Bereich something since still uses (M3-C1 review)');
  {
    const U = await ok('POST', '/seasons', { label: 'Undo-Ziel' });
    const UH = { 'x-auftakt-season': String(U.id) };
    /** Whether the target root has an Unterseiten Bereich listing `key`. */
    const rootLists = async (key) => {
      const root = (await ok('GET', '/pages', undefined, UH)).find((p) => p.parent_id === null);
      const layout = root.layout ? JSON.parse(root.layout) : JSON.parse((await ok('GET', `/types/${root.type_id}`, undefined, UH)).template);
      return layout.some((b) => b.kind === 'unterseiten' && (!b.config?.typeFilter || b.config.typeFilter.includes(key)));
    };

    const kino = await ok('POST', '/types', { name: 'Kino', plural: 'Kinos', color: '#7c3aed' });
    const a = await ok('POST', '/pages', { type_id: kino.id, parent_id: ROOT, name: 'Kino A' });
    const b = await ok('POST', '/pages', { type_id: kino.id, parent_id: ROOT, name: 'Kino B' });
    const first = await ok('POST', '/transfer', { what: { kind: 'page', id: a.id }, to: { season: U.id }, mode: 'move' });
    const second = await ok('POST', '/transfer', { what: { kind: 'page', id: b.id }, to: { season: U.id }, mode: 'move' });
    check('the first move creates the type, the second finds it', first.created_types.length === 1 && second.created_types.length === 0, JSON.stringify([first.created_types, second.created_types]));
    const undoFirst = await req('POST', `/transfer/${first.token}/undo`);
    check('the first move undoes though a later move uses its type', undoFirst.status === 200, `${undoFirst.status} ${JSON.stringify(undoFirst.body)}`);
    const there = await ok('GET', '/pages', undefined, UH);
    check('…taking its own page back, leaving the later one', !there.some((p) => p.name === 'Kino A') && there.some((p) => p.name === 'Kino B') && (await ok('GET', `/pages/${a.id}`)).deleted_at === null);
    check('…keeping the type the later page uses', (await ok('GET', '/types', undefined, UH)).some((t) => t.key === kino.key));
    check('…and the root list that shows it', await rootLists(kino.key));

    const bar = await ok('POST', '/types', { name: 'Bar', plural: 'Bars', color: '#0891b2' });
    const d = await ok('POST', '/pages', { type_id: bar.id, parent_id: ROOT, name: 'Bar D' });
    const third = await ok('POST', '/transfer', { what: { kind: 'page', id: d.id }, to: { season: U.id }, mode: 'move' });
    const uRoot = (await ok('GET', '/pages', undefined, UH)).find((p) => p.parent_id === null);
    await ok('POST', '/pages', { type_id: third.created_types[0], parent_id: uRoot.id, name: 'Bar von Hand' }, UH);
    const undoThird = await req('POST', `/transfer/${third.token}/undo`, undefined, UH);
    check('a move undoes though a page made by hand since uses the type it created', undoThird.status === 200, `${undoThird.status} ${JSON.stringify(undoThird.body)}`);
    check('…keeping the type and its list for that page', (await ok('GET', '/types', undefined, UH)).some((t) => t.key === bar.key) && (await rootLists(bar.key)));
    check('…and the moved page is back in the source', (await ok('GET', `/pages/${d.id}`)).deleted_at === null);

    const kiosk = await ok('POST', '/types', { name: 'Kiosk', plural: 'Kioske', color: '#ca8a04' });
    const e = await ok('POST', '/pages', { type_id: kiosk.id, parent_id: ROOT, name: 'Kiosk E' });
    const fourth = await ok('POST', '/transfer', { what: { kind: 'page', id: e.id }, to: { season: U.id }, mode: 'move' });
    await ok('POST', `/transfer/${fourth.token}/undo`);
    check('a type nothing uses any more goes with the undo, and its list with it', !(await ok('GET', '/types', undefined, UH)).some((t) => t.key === kiosk.key) && !(await rootLists(kiosk.key)));
  }

  // ------------------------------------------- cross-season keys: the target's Bereiche
  // A page following its template arrives on the target's, which may key its Bereiche otherwise:
  // what it carries is stored under the Bereich it shows in there, never a key nothing names.
  console.log('\n== rows carried into another season are keyed to the Bereich they show in there');
  {
    const K = await ok('POST', '/seasons', { label: 'Schlüssel-Ziel' });
    const KH = { 'x-auftakt-season': String(K.id) };
    const only = (key) => [{ key, kind: 'aufgaben', x: 0, w: 12, y: 0 }];
    const box = await ok('POST', '/types', { name: 'Kiste', plural: 'Kisten', color: '#65a30d', template: only('a-quelle') });
    await ok('POST', '/types', { name: 'Kiste', plural: 'Kisten', color: '#65a30d', template: only('a-ziel') }, KH);
    const page = await ok('POST', '/pages', { type_id: box.id, parent_id: ROOT, name: 'Kiste A' });
    const task = await ok('POST', '/tasks', { page_id: page.id, title: 'in der Kiste' });
    await ok('POST', '/tasks', { parent_id: task.id, title: 'darunter' });
    const copied = await ok('POST', '/transfer', { what: { kind: 'page', id: page.id }, to: { season: K.id }, mode: 'copy', include: { openTasks: true } });
    const keys = async () => (await ok('GET', `/tasks?page_id=${copied.id}`, undefined, KH)).map((t) => t.bereich_key);
    const carried = await keys();
    check("a carried page's tasks take the target template's key, subtasks included",
      carried.length === 2 && carried.every((k) => k === 'a-ziel') && (await ok('GET', `/pages/${copied.id}`, undefined, KH)).layout === null, JSON.stringify(carried));
    const loose = await ok('POST', '/tasks', { page_id: page.id, title: 'einzeln' });
    const moved = await ok('POST', '/transfer', { what: { kind: 'task', id: loose.id }, to: { season: K.id, page_id: copied.id }, mode: 'move' });
    const after = await keys();
    check('an item moved over without a key lands in the primary there, stored by key', after.length === 3 && after.every((k) => k === 'a-ziel'), JSON.stringify(after));
    const undone = [await req('POST', `/transfer/${moved.token}/undo`), await req('POST', `/transfer/${copied.token}/undo`)].map((r) => r.status);
    check('…and both still undo: the journal holds the keys as stored', undone.join() === '200,200', JSON.stringify(undone));
  }

  // ------------------------------------------- cross-season type filters (M3-C1 review)
  // Unterseiten lists name types by key. Across seasons a key can be dead in the target — held by
  // a type in its Papierkorb, so the arriving type gets a fresh one — or name a type no carried
  // page has, which comes along for the list's sake.
  console.log('\n== type filters follow the target’s live types across seasons (M3-C1 review)');
  {
    const club = await ok('POST', '/types', { name: 'Club3', plural: 'Club3s', color: '#be123c' });
    const W = await ok('POST', '/seasons', { label: 'Filter-Ziel', setup_from: 1 });
    const WH = { 'x-auftakt-season': String(W.id) };
    const wClub = (await ok('GET', '/types', undefined, WH)).find((t) => t.key === club.key);
    await ok('DELETE', `/types/${wClub.id}`, undefined, WH);
    const saal = await ok('POST', '/types', { name: 'Saal3', plural: 'Saal3s', color: '#4d7c0f' });
    const lists = (...keys) => [{ key: 'clubs', kind: 'unterseiten', x: 0, w: 12, y: 0, title: 'Clubs', config: { typeFilter: keys } }];
    const halle = await ok('POST', '/types', { name: 'Halle3', plural: 'Halle3s', color: '#1d4ed8', template: lists(club.key, saal.key) });
    const v = await ok('POST', '/pages', { type_id: halle.id, parent_id: ROOT, name: 'Filter-V' });
    await ok('PATCH', `/pages/${v.id}`, { layout: [...lists(club.key), { key: 'notiz1', kind: 'notiz', x: 0, w: 12, y: 1 }] });
    await ok('POST', '/pages', { type_id: club.id, parent_id: v.id, name: 'Filter-C' });

    const copied = await ok('POST', '/transfer', { what: { kind: 'page', id: v.id }, to: { season: W.id }, mode: 'copy' });
    const wTypes = await ok('GET', '/types', undefined, WH);
    const fresh = wTypes.find((t) => t.name === 'Club3' && t.deleted_at === null);
    check('a type whose key a trashed target type holds arrives under a fresh key', !!fresh && fresh.key !== club.key, JSON.stringify(fresh));
    const filterOf = (layout) => JSON.parse(layout).find((b) => b.kind === 'unterseiten')?.config?.typeFilter;
    const vThere = await ok('GET', `/pages/${copied.id}`, undefined, WH);
    check('the copied page’s own list follows its subpage to that key', JSON.stringify(filterOf(vThere.layout)) === JSON.stringify([fresh?.key]), String(vThere.layout));
    const halleThere = wTypes.find((t) => t.key === halle.key);
    check('a created type’s template does too, and a type it lists comes along', JSON.stringify(filterOf(halleThere?.template ?? '[]')) === JSON.stringify([fresh?.key, saal.key]) && wTypes.some((t) => t.key === saal.key), String(halleThere?.template));
  }

  // ------------------------------------------- done ⇔ erledigt_am across seasons (M3-C1 review)
  // A done task is done in the target too, whatever the target calls its done status; and after
  // the mapping, a move squares `erledigt_am` with what the status became there.
  console.log('\n== a moved task is done there exactly when it carries erledigt_am (M3-C1 review)');
  {
    const statusOptions = async (season, options) => {
      const H = { 'x-auftakt-season': String(season.id) };
      const status = (await ok('GET', '/custom-columns', undefined, H)).find((c) => c.key === 'status');
      await ok('PATCH', `/custom-columns/${status.id}`, { options }, H);
      return H;
    };
    const home = await artistPage('Status-Quelle');
    const doneTask = await ok('POST', '/tasks', { page_id: home.id, title: 'erledigt, reist', status: 'done' });
    const stamped = (await ok('GET', `/tasks/${doneTask.id}`)).erledigt_am;

    // The target lists the source's done value, but as an open status; its done status is another.
    const X1 = await ok('POST', '/seasons', { label: 'Status-Ziel 1' });
    const H1 = await statusOptions(X1, [
      { value: 'new', label: 'Not Started', color: '#e2e8f0' },
      { value: 'done', label: 'Abgegeben', color: '#fef9c3' },
      { value: 'fertig', label: 'Fertig', color: '#dcfce7', done: true },
    ]);
    const m1 = await ok('POST', '/transfer', { what: { kind: 'task', id: doneTask.id }, to: { season: X1.id }, mode: 'move' });
    const there1 = await ok('GET', `/tasks/${m1.id}`, undefined, H1);
    check('a done task moves onto the target’s done status, not onto its value there', there1.status === 'fertig' && there1.erledigt_am === stamped, JSON.stringify([there1.status, there1.erledigt_am, stamped]));

    // The target's done status carries the label of the source's open one.
    const openTask = await ok('POST', '/tasks', { page_id: home.id, title: 'in Arbeit, reist', status: 'active' });
    const X2 = await ok('POST', '/seasons', { label: 'Status-Ziel 2' });
    const H2 = await statusOptions(X2, [
      { value: 'new', label: 'Not Started', color: '#e2e8f0' },
      { value: 'zu', label: 'In Progress', color: '#dcfce7', done: true },
    ]);
    const m2 = await ok('POST', '/transfer', { what: { kind: 'task', id: openTask.id }, to: { season: X2.id }, mode: 'move' });
    const there2 = await ok('GET', `/tasks/${m2.id}`, undefined, H2);
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    check('a task that becomes done there by its label is stamped done', there2.status === 'zu' && typeof there2.erledigt_am === 'string' && there2.erledigt_am.slice(0, 10) === today, JSON.stringify([there2.status, there2.erledigt_am]));
  }

  // ------------------------------------------- references on a re-homed copy (M3-C1 review)
  // A page picked without its parent lands under its nearest picked ancestor — which may be the
  // very page it was also shown under. That reference would show it twice there: it stays behind.
  console.log('\n== Neue Saison drops a reference the re-homing made redundant (M3-C1 review)');
  {
    const x = await artistPage('Ref-X');
    const p = await projectPage(x.id, 'Ref-P');
    const a = await projectPage(p.id, 'Ref-A');
    await ok('POST', `/pages/${a.id}/refs`, { under_id: x.id });
    const made = await ok('POST', '/seasons', { label: 'Ref-Saison', pages_from: { season: 1, page_ids: [x.id, a.id] } });
    const db = openDb(seasonFile(made.file), { readonly: true });
    const aThere = db.prepare("SELECT id, parent_id FROM pages WHERE name = 'Ref-A'").get();
    const xThere = db.prepare("SELECT id FROM pages WHERE name = 'Ref-X'").get();
    const refs = db.prepare('SELECT page_id, under_id FROM page_refs').all();
    db.close();
    check('the page lands under its picked ancestor', aThere?.parent_id === xThere?.id, JSON.stringify([aThere, xThere]));
    check('…and is not also shown there by a reference', refs.length === 0, JSON.stringify(refs));
  }

  // ------------------------------------------- a trashed column's values on a move (M3-C1 review)
  // A moved task keeps everything, values of a column in the Papierkorb too: where the target has
  // no live column for them, the column arrives in the target's Papierkorb, purged when the
  // source's would be, and restoring it there brings the values back. A copy leaves them behind.
  console.log('\n== a move carries the values of a trashed column into the target’s Papierkorb (M3-C1 review)');
  {
    const home = await artistPage('Altspalten-Quelle');
    const column = await ok('POST', '/custom-columns', { name: 'Altspalte', type: 'text' });
    const task = await ok('POST', '/tasks', { page_id: home.id, title: 'mit Altwert', custom_values: { [column.id]: 'alter Wert' } });
    const copyTask = await ok('POST', '/tasks', { page_id: home.id, title: 'mit Altwert, kopiert', custom_values: { [column.id]: 'kopierter Wert' } });
    const undoTask = await ok('POST', '/tasks', { page_id: home.id, title: 'mit Altwert, zurück', custom_values: { [column.id]: 'zurück' } });
    const trashed = await ok('DELETE', `/custom-columns/${column.id}`);
    const sourceBatch = (await ok('GET', '/deleted')).find((b) => b.id === trashed.batch);

    const Y = await ok('POST', '/seasons', { label: 'Altspalten-Ziel' });
    const YH = { 'x-auftakt-season': String(Y.id) };
    const moved = await ok('POST', '/transfer', { what: { kind: 'task', id: task.id }, to: { season: Y.id }, mode: 'move' });
    const inBin = (await ok('GET', '/deleted', undefined, YH)).find((b) => b.root.table === 'custom_columns' && b.root.label === 'Altspalte');
    check('the column arrives in the target’s Papierkorb', !!inBin && !(await ok('GET', '/custom-columns', undefined, YH)).some((c) => c.name === 'Altspalte'), JSON.stringify(inBin));
    check('…purged when the source’s would be', !!inBin && inBin.purge_at === sourceBatch?.purge_at, `${inBin?.purge_at} / ${sourceBatch?.purge_at}`);
    await ok('POST', `/trash/${inBin.id}/restore`, undefined, YH);
    const revived = (await ok('GET', '/custom-columns', undefined, YH)).find((c) => c.name === 'Altspalte');
    const movedThere = await ok('GET', `/tasks/${moved.id}`, undefined, YH);
    const values = typeof movedThere.custom_values === 'string' ? JSON.parse(movedThere.custom_values) : movedThere.custom_values;
    check('…and restoring it there brings the value back', !!revived && values[String(revived.id)] === 'alter Wert', JSON.stringify([revived?.id, values]));

    const Z = await ok('POST', '/seasons', { label: 'Altspalten-Kopie' });
    const ZH = { 'x-auftakt-season': String(Z.id) };
    await ok('POST', '/transfer', { what: { kind: 'task', id: copyTask.id }, to: { season: Z.id }, mode: 'copy' });
    check('a copy leaves a trashed column’s values behind', !(await ok('GET', '/deleted', undefined, ZH)).some((b) => b.root.table === 'custom_columns'));
    const undone = await ok('POST', '/transfer', { what: { kind: 'task', id: undoTask.id }, to: { season: Z.id }, mode: 'move' });
    check('…a move into the same season brings it', (await ok('GET', '/deleted', undefined, ZH)).some((b) => b.root.table === 'custom_columns' && b.root.label === 'Altspalte'));
    await ok('POST', `/transfer/${undone.token}/undo`);
    const zdb = openDb(seasonFile(Z.file), { readonly: true });
    const left = zdb.prepare("SELECT COUNT(*) AS n FROM custom_columns WHERE name = 'Altspalte'").get().n;
    const batches = zdb.prepare("SELECT COUNT(*) AS n FROM trash_batches WHERE root_table = 'custom_columns'").get().n;
    zdb.close();
    check('…and its undo takes the column and its batch away again', left === 0 && batches === 0, JSON.stringify([left, batches]));
  }

  // ------------------------------------------- the two-file undo's edges (M3-C1 review)
  // Both files or neither: a source side that refuses after the target side has applied rolls the
  // target back too. A token undoes once, in either window; without the other season, never.
  console.log('\n== a cross-season undo changes both files or neither (M3-C1 review)');
  {
    const Q = await ok('POST', '/seasons', { label: 'Beide-oder-keine' });
    const QH = { 'x-auftakt-season': String(Q.id) };
    const parent = await artistPage('Rollback-Eltern');
    const child = await projectPage(parent.id, 'Rollback-Kind');
    const childTask = await ok('POST', '/tasks', { page_id: child.id, title: 'Rollback-Aufgabe' });
    const moved = await ok('POST', '/transfer', { what: { kind: 'page', id: child.id }, to: { season: Q.id }, mode: 'move' });
    const movedOut = (await ok('GET', '/deleted')).find((b) => b.reason === 'moved-out' && b.root.id === child.id);
    // The page the source side would bring the child back under goes to the Papierkorb.
    const parentGone = await ok('DELETE', `/pages/${parent.id}`);
    const refused = await req('POST', `/transfer/${moved.token}/undo`, undefined, QH);
    check('an undo whose source side refuses after the target side applied is refused (409)', refused.status === 409, `${refused.status} ${JSON.stringify(refused.body)}`);
    const stillThere = await ok('GET', `/tasks?page_id=${moved.id}`, undefined, QH);
    const pageThere = await req('GET', `/pages/${moved.id}`, undefined, QH);
    check('…the target keeps what the transfer brought: its side rolled back', pageThere.status === 200 && stillThere.some((t) => t.title === 'Rollback-Aufgabe'), String(pageThere.status));
    check('…the source keeps the moved-out batch', (await ok('GET', '/deleted')).some((b) => b.id === movedOut?.id) && (await req('GET', `/tasks/${childTask.id}`)).status === 404);
    await ok('POST', `/trash/${parentGone.batch}/restore`);
    const retried = await req('POST', `/transfer/${moved.token}/undo`, undefined, QH);
    check('…and the same token undoes once the source parent is back', retried.status === 200 && (await ok('GET', `/tasks/${childTask.id}`)).deleted_at === null, `${retried.status} ${JSON.stringify(retried.body)}`);
    const again = await req('POST', `/transfer/${moved.token}/undo`);
    const againThere = await req('POST', `/transfer/${moved.token}/undo`, undefined, QH);
    check('a cross-season token undoes once, in either window (404)', again.status === 404 && againThere.status === 404, `${again.status} / ${againThere.status}`);

    const orphan = await artistPage('Verwaist');
    const sent = await ok('POST', '/transfer', { what: { kind: 'page', id: orphan.id }, to: { season: Q.id }, mode: 'move' });
    await ok('DELETE', `/seasons/${Q.id}`);
    const gone = await req('POST', `/transfer/${sent.token}/undo`);
    check('an undo whose other season was deleted is refused (409)', gone.status === 409, `${gone.status} ${JSON.stringify(gone.body)}`);
    check('…and leaves the source as it was', (await ok('GET', '/deleted')).some((b) => b.reason === 'moved-out' && b.root.id === orphan.id) && (await req('GET', `/pages/${orphan.id}`)).status === 404);
  }

  // ------------------------------------------- a move whose source side fails (M3-C1 review)
  // The target commits first; if the source then fails, the content is in both seasons and the
  // answer says so (201, `sourceError`, no token) rather than failing — a retry would make a
  // second copy. Forced by a trigger planted in the source file, not by anything in the server.
  console.log('\n== a move whose source side fails answers with sourceError (M3-C1 review)');
  {
    const F = await ok('POST', '/seasons', { label: 'Halb-verschoben' });
    const FH = { 'x-auftakt-season': String(F.id) };
    const half = await artistPage('Halb-Seite');
    const plant = openDb(seasonFile('auftakt.db'));
    plant.exec(`CREATE TRIGGER force_moved_out_failure BEFORE INSERT ON trash_batches WHEN NEW.reason = 'moved-out'
                BEGIN SELECT RAISE(ABORT, 'erzwungener Fehler'); END`);
    plant.close();
    const r = await req('POST', '/transfer', { what: { kind: 'page', id: half.id }, to: { season: F.id }, mode: 'move' });
    const unplant = openDb(seasonFile('auftakt.db'));
    unplant.exec('DROP TRIGGER force_moved_out_failure');
    unplant.close();
    check('a move whose source side fails still answers 201, with sourceError and no token', r.status === 201 && /erzwungener Fehler/.test(r.body?.sourceError ?? '') && r.body?.token === null, `${r.status} ${JSON.stringify(r.body)}`);
    check('…the target has the page', (await ok('GET', '/pages', undefined, FH)).some((p) => p.id === r.body?.id && p.name === 'Halb-Seite'));
    check('…and the source still has it, live', (await ok('GET', `/pages/${half.id}`)).deleted_at === null && !(await ok('GET', '/deleted')).some((b) => b.reason === 'moved-out' && b.root.id === half.id));
  }

  // ------------------------------------------- an undo's untrash repairs visibility (full review)
  // What an undo brings back from the Papierkorb must have somewhere to show, as with a restore:
  // a row whose Bereich was removed since gets one, a page whose list on its parent went too gets
  // that back.
  console.log('\n== an undo brings rows and pages back visible, as a restore does (full review)');
  {
    const V = await ok('POST', '/seasons', { label: 'Sichtbar-Ziel' });
    const shows = async (pageId, test) => {
      const page = await ok('GET', `/pages/${pageId}`);
      const layout = JSON.parse(page.layout ?? (await ok('GET', `/types/${page.type_id}`)).template);
      return layout.flatMap((b) => [b, ...(b.children ?? [])]).some(test);
    };
    const holder = await projectPage((await artistPage('Sichtbar-Künstler')).id, 'Sichtbar-Projekt');
    const contact = await ok('POST', '/contacts', { page_id: holder.id, name: 'Sichtbar-Kontakt' });
    const movedContact = await ok('POST', '/transfer', { what: { kind: 'contact', id: contact.id }, to: { season: V.id }, mode: 'move' });
    const template = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template);
    await ok('PATCH', `/pages/${holder.id}`, { layout: template.filter((b) => b.kind !== 'kontakte') });
    const undoContact = await req('POST', `/transfer/${movedContact.token}/undo`);
    check('a contact comes back by undo after its emptied Bereich was removed', undoContact.status === 200 && (await ok('GET', `/contacts/${contact.id}`)).deleted_at === null, `${undoContact.status} ${JSON.stringify(undoContact.body)}`);
    check('…with a Kontakte Bereich to show it', await shows(holder.id, (b) => b.kind === 'kontakte'));

    const zelt = await ok('POST', '/types', { name: 'Zelt', plural: 'Zelte', color: '#9a3412' });
    const tent = await ok('POST', '/pages', { type_id: zelt.id, parent_id: ROOT, name: 'Sichtbar-Zelt' });
    const movedTent = await ok('POST', '/transfer', { what: { kind: 'page', id: tent.id }, to: { season: V.id }, mode: 'move' });
    const rootLayout = JSON.parse((await ok('GET', `/pages/${ROOT}`)).layout ?? '[]');
    const tentList = rootLayout.find((b) => b.kind === 'unterseiten' && b.config?.typeFilter?.includes(zelt.key));
    await ok('DELETE', `/pages/${ROOT}/bereiche/${tentList.key}`, { entries: 'delete' });
    const undoTent = await req('POST', `/transfer/${movedTent.token}/undo`);
    check('a page comes back by undo after its emptied list on the root was removed', undoTent.status === 200 && (await ok('GET', `/pages/${tent.id}`)).deleted_at === null, `${undoTent.status} ${JSON.stringify(undoTent.body)}`);
    check('…and the root lists it again', await shows(ROOT, (b) => b.kind === 'unterseiten' && (!b.config?.typeFilter || b.config.typeFilter.includes(zelt.key))));
  }

  // ------------------------------------------- a Bereich move the source refuses (full review)
  // A Bereich leaving the source must leave nothing there unseen — refused before the target is
  // written, exactly as within one season.
  console.log('\n== a cross-season Bereich move the source cannot spare is refused up front (full review)');
  {
    const K = await ok('POST', '/seasons', { label: 'Bereich-Weigerung' });
    const KH = { 'x-auftakt-season': String(K.id) };
    const effective = async (id, headers) => {
      const page = await ok('GET', `/pages/${id}`, undefined, headers);
      return JSON.parse(page.layout ?? (await ok('GET', `/types/${page.type_id}`, undefined, headers)).template);
    };
    const kRoot = (await ok('GET', '/pages', undefined, KH)).find((p) => p.parent_id === null);
    const keysBefore = (await effective(kRoot.id, KH)).map((b) => b.key).join();
    const list = (await effective(ROOT)).find((b) => b.kind === 'unterseiten' && b.config?.typeFilter?.includes('kuenstler'));
    const refused = await req('POST', '/transfer', { what: { kind: 'bereich', page_id: ROOT, key: list.key }, to: { season: K.id }, mode: 'move' });
    check('moving the root’s only Künstler list away is refused (409)', refused.status === 409, `${refused.status} ${JSON.stringify(refused.body)}`);
    check('…before the target is written', (await effective(kRoot.id, KH)).map((b) => b.key).join() === keysBefore);
    check('…and the source keeps it', (await effective(ROOT)).some((b) => b.key === list.key));
  }

  // ------------------------------------------- a list of a type nobody carried (full review)
  // An Unterseiten list keeps meaning the same types across seasons: a type it lists that the
  // target lacks is created there — never a filter emptied into „every type".
  console.log('\n== a carried list keeps its type filter, creating the type it lists (full review)');
  {
    const ort = await ok('POST', '/types', { name: 'Ort', plural: 'Orte', color: '#123456' });
    const holder = await projectPage((await artistPage('Orte-Künstler')).id, 'Orte-Projekt');
    const template = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template);
    const ortList = { key: 'orte', kind: 'unterseiten', x: 0, w: 12, y: 99, title: 'Orte', config: { typeFilter: [ort.key] } };
    await ok('PATCH', `/pages/${holder.id}`, { layout: [...template, ortList] });
    const filterIn = (layout, key) => JSON.parse(layout ?? '[]').find((b) => b.key === key)?.config?.typeFilter;

    const O = await ok('POST', '/seasons', { label: 'Orte-Ziel' });
    const OH = { 'x-auftakt-season': String(O.id) };
    const oRoot = (await ok('GET', '/pages', undefined, OH)).find((p) => p.parent_id === null);
    const copied = await ok('POST', '/transfer', { what: { kind: 'bereich', page_id: holder.id, key: 'orte' }, to: { season: O.id, page_id: oRoot.id }, mode: 'copy' });
    const there = filterIn((await ok('GET', `/pages/${oRoot.id}`, undefined, OH)).layout, copied.key);
    check('a copied list keeps filtering on its type', JSON.stringify(there) === JSON.stringify([ort.key]), JSON.stringify(there));
    check('…which the target gets', copied.created_types.length === 1 && (await ok('GET', '/types', undefined, OH)).some((t) => t.key === ort.key), JSON.stringify(copied.created_types));
    await ok('POST', `/transfer/${copied.token}/undo`);
    check('…and loses again with the undo while nothing uses it', !(await ok('GET', '/types', undefined, OH)).some((t) => t.key === ort.key));

    const fresh = await ok('POST', '/seasons', { label: 'Orte-Saison', pages_from: { season: 1, page_ids: [holder.id] } });
    const FH = { 'x-auftakt-season': String(fresh.id) };
    const copiedPage = (await ok('GET', '/pages', undefined, FH)).find((p) => p.name === 'Orte-Projekt');
    check('Neue Saison without the setup keeps a picked page’s list on a type it did not pick', JSON.stringify(filterIn(copiedPage?.layout, 'orte')) === JSON.stringify([ort.key]) && (await ok('GET', '/types', undefined, FH)).some((t) => t.key === ort.key), String(copiedPage?.layout));
  }

  // ------------------------------------------- Bereich batches outlived by their page (full review)
  // A Bereich batch restores onto its page. Purging the page takes the batch's rows with it — and
  // then the batch, which could only come back as an empty entry pointing nowhere. The shapes the
  // conversion writes (a links list rooted at its page, a Notiz rooted at its text, kept forever)
  // are planted on disk.
  console.log('\n== purging a page takes the Bereich batches only it could restore (full review)');
  {
    const G = await ok('POST', '/seasons', { label: 'Geister-Ziel' });
    const host = await projectPage((await artistPage('Geist-Künstler')).id, 'Geist-Projekt');
    const template = JSON.parse((await ok('GET', `/types/${TYPE.projekt}`)).template);
    await ok('PATCH', `/pages/${host.id}`, { layout: [...template, { key: 'k2', kind: 'kontakte', x: 0, w: 4, y: 50 }, { key: 'k3', kind: 'kontakte', x: 4, w: 4, y: 50 }] });
    await ok('POST', '/contacts', { page_id: host.id, name: 'Geist-C2', bereich_key: 'k2' });
    const removed = await ok('DELETE', `/pages/${host.id}/bereiche/k2`, { entries: 'delete' });
    await ok('POST', '/transfer', { what: { kind: 'bereich', page_id: host.id, key: 'k3' }, to: { season: G.id }, mode: 'move' });
    const emptyOut = (await ok('GET', '/deleted')).find((b) => b.reason === 'moved-out' && b.note?.bereich?.key === 'k3');

    const plant = openDb(seasonFile('auftakt.db'));
    const at = '2026-01-10 09:00:00';
    const listBatch = Number(
      plant
        .prepare("INSERT INTO trash_batches (at, root_table, root_id, reason, note, expires, created_at, updated_at) VALUES (?, 'bereich', ?, 'delete', ?, 0, ?, ?)")
        .run(at, host.id, JSON.stringify({ bereich: { key: 'cs901', kind: 'links', title: 'Alte Links' } }), at, at).lastInsertRowid,
    );
    plant.prepare("INSERT INTO links (page_id, bereich_key, label, url, deleted_at, del_batch) VALUES (?, 'cs901', 'Alt-Link', 'https://e.org/alt', ?, ?)").run(host.id, at, listBatch);
    const text = Number(plant.prepare("INSERT INTO texts (page_id, bereich_key, body, deleted_at) VALUES (?, 'cs902', '<p>alt</p>', ?)").run(host.id, at).lastInsertRowid);
    const textBatch = Number(
      plant
        .prepare("INSERT INTO trash_batches (at, root_table, root_id, reason, note, expires, created_at, updated_at) VALUES (?, 'texts', ?, 'delete', ?, 0, ?, ?)")
        .run(at, text, JSON.stringify({ bereich: { key: 'cs902', kind: 'notiz', title: 'Alte Notiz' } }), at, at).lastInsertRowid,
    );
    plant.prepare('UPDATE texts SET del_batch = ? WHERE id = ?').run(textBatch, text);
    plant.close();
    const ghosts = [removed.batch, emptyOut?.id, listBatch, textBatch];
    check('the Papierkorb lists the four Bereich batches of the page', ghosts.every((id) => (id ? true : false)) && (await ok('GET', '/deleted')).filter((b) => ghosts.includes(b.id)).length === 4, JSON.stringify(ghosts));

    const pageBatch = (await ok('DELETE', `/pages/${host.id}`)).batch;
    await ok('DELETE', `/trash/${pageBatch}`);
    const left = (await ok('GET', '/deleted')).filter((b) => ghosts.includes(b.id));
    check('purging the page leaves none of them behind as an empty entry', left.length === 0, JSON.stringify(left));
    const disk = openDb(seasonFile('auftakt.db'), { readonly: true });
    const rows = disk.prepare(`SELECT id FROM trash_batches WHERE id IN (${ghosts.map(Number).join(',')})`).all();
    disk.close();
    check('…nor on disk', rows.length === 0, JSON.stringify(rows));
  }

  // ------------------------------------------- built-in task columns stay (full review)
  // The done rule rests on the Status column: a built-in column is never trashed by hand.
  console.log('\n== a built-in task column cannot be deleted (full review)');
  {
    const columns = await ok('GET', '/custom-columns');
    for (const key of ['status', 'priority']) {
      const col = columns.find((c) => c.key === key);
      const r = await req('DELETE', `/custom-columns/${col.id}`);
      check(`deleting the built-in „${col.name}" column is refused (409)`, r.status === 409, `${r.status} ${JSON.stringify(r.body)}`);
      check('…and it stays', (await ok('GET', `/custom-columns/${col.id}`)).deleted_at === null);
    }
    const own = await ok('POST', '/custom-columns', { name: 'Wegwerfspalte', type: 'text' });
    check('a custom column still can be', (await req('DELETE', `/custom-columns/${own.id}`)).status === 200);
  }

  // ------------------------------------------- moving the done flag clears no date (full review)
  // erledigt_am belongs to the done status, but a settings change never clears one: the tasks the
  // flag reaches are stamped unless they carry a date, the ones it leaves keep theirs — meaningless
  // while they are open — so the flag's way back finds the real completion dates again.
  console.log('\n== moving the done flag stamps the new done tasks and clears no date (full review)');
  {
    const S = await ok('POST', '/seasons', { label: 'Status-Wechsel' });
    const SH = { 'x-auftakt-season': String(S.id) };
    const sRoot = (await ok('GET', '/pages', undefined, SH)).find((p) => p.parent_id === null);
    const kType = (await ok('GET', '/types', undefined, SH)).find((t) => t.key === 'kuenstler');
    const page = await ok('POST', '/pages', { type_id: kType.id, parent_id: sRoot.id, name: 'Status-Seite' }, SH);
    const AGED = '2020-01-01 12:00:00';
    /** A task completed at `stamp`, through the `{status, erledigt_am}` pair — the one door that takes a date. */
    const doneAt = async (title, stamp) => {
      const t = await ok('POST', '/tasks', { page_id: page.id, title, status: 'done' }, SH);
      return ok('PATCH', `/tasks/${t.id}`, { status: 'done', erledigt_am: stamp }, SH);
    };
    const aged = await doneAt('längst erledigt', AGED);
    const young = await ok('GET', `/tasks/${(await ok('POST', '/tasks', { page_id: page.id, title: 'eben erledigt', status: 'done' }, SH)).id}`, undefined, SH);
    const nowDone = await ok('POST', '/tasks', { page_id: page.id, title: 'wird erledigt', status: 'active' }, SH);
    const reDone = await doneAt('wieder erledigt', AGED);
    const traveller = await doneAt('erledigt, reist', AGED);
    const stampOf = async (id) => (await ok('GET', `/tasks/${id}`, undefined, SH)).erledigt_am;
    const archived = async () => (await ok('GET', `/tasks?page_id=${page.id}&scope=archive`, undefined, SH)).map((t) => t.id);
    check(
      'the fixture starts consistent',
      (await stampOf(aged.id)) === AGED && !!young.erledigt_am && (await stampOf(nowDone.id)) === null && (await archived()).includes(aged.id),
    );
    const status = (await ok('GET', '/custom-columns', undefined, SH)).find((c) => c.key === 'status');
    const options = JSON.parse(status.options);
    const flagOn = (value) =>
      ok('PATCH', `/custom-columns/${status.id}`, { options: options.map(({ done: _done, ...o }) => (o.value === value ? { ...o, done: true } : o)) }, SH);
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    await flagOn('active');
    check('a task whose status became the done one is stamped', (await stampOf(nowDone.id))?.slice(0, 10) === today, String(await stampOf(nowDone.id)));
    const leftAged = await stampOf(aged.id);
    const leftYoung = await stampOf(young.id);
    check('…and those whose status stopped being it keep their dates', leftAged === AGED && leftYoung === young.erledigt_am, `${leftAged} / ${leftYoung}`);
    check('…while the archive lets go of its row all the same', (await archived()).length === 0, JSON.stringify(await archived()));

    // Every reader takes the stamp of an open task for what it is: no completion date.
    const [head, ...rows] = await sheetOf(`?season=${S.id}&page_id=${page.id}`);
    const doneCell = (title) => rows.find((r) => r[0] === title)?.[head.indexOf('Erledigt am')];
    check(
      'an open task carrying a stamp exports an empty „Erledigt am“',
      doneCell('längst erledigt') === '' && doneCell('eben erledigt') === '' && doneCell('wird erledigt') === today.split('-').reverse().join('.'),
      JSON.stringify([head, ...rows].map((r) => [r[0], r[head.indexOf('Erledigt am')]])),
    );
    const seasonCopy = await ok('POST', '/seasons', { label: 'Status-Kopie', pages_from: { season: S.id, page_ids: [page.id], include: { openTasks: true } } });
    const CH = { 'x-auftakt-season': String(seasonCopy.id) };
    const copiedPage = (await ok('GET', '/pages', undefined, CH)).find((p) => p.name === 'Status-Seite');
    const copiedTitles = (await ok('GET', `/tasks?page_id=${copiedPage?.id}`, undefined, CH)).map((t) => t.title);
    check('…a new season’s copy takes it as the open task it is', copiedTitles.includes('längst erledigt'), JSON.stringify(copiedTitles));
    const pageCopy = await ok('POST', '/transfer', { what: { kind: 'page', id: page.id }, to: { page_id: sRoot.id }, mode: 'copy', include: { openTasks: true } }, SH);
    const pageCopyTitles = (await ok('GET', `/tasks?page_id=${pageCopy.id}`, undefined, SH)).map((t) => t.title);
    check('…and so does a page copy in its own season', pageCopyTitles.includes('längst erledigt'), JSON.stringify(pageCopyTitles));
    await ok('PATCH', `/tasks/${reDone.id}`, { status: 'active' }, SH);
    const reStamp = await stampOf(reDone.id);
    check(
      '…completing it by hand stamps today, not the stale date',
      reStamp?.slice(0, 10) === today && !(await archived()).includes(reDone.id),
      `${reStamp}, Archiv ${JSON.stringify(await archived())}`,
    );
    const X = await ok('POST', '/seasons', { label: 'Status-Ankunft' });
    const XH = { 'x-auftakt-season': String(X.id) };
    const moved = await ok('POST', '/transfer', { what: { kind: 'task', id: traveller.id }, to: { season: X.id }, mode: 'move' }, SH);
    const arrived = await ok('GET', `/tasks/${moved.id}`, undefined, XH);
    check(
      '…and a move that makes it done there stamps today as well',
      arrived.status === 'done' && arrived.erledigt_am?.slice(0, 10) === today,
      JSON.stringify([arrived.status, arrived.erledigt_am]),
    );

    await flagOn('done');
    const backAged = await stampOf(aged.id);
    const backYoung = await stampOf(young.id);
    check('the flag’s way back finds the real completion dates, not today', backAged === AGED && backYoung === young.erledigt_am, `${backAged} / ${backYoung}`);
    check('…and the archive its row', (await archived()).join() === String(aged.id), JSON.stringify(await archived()));
  }

  // ----------------------------------------------------------- per-window season routing
  // A window pins its season and sends it with every request (X-Auftakt-Season, or ?season=);
  // no header means the registry default. Each assertion is one leg of that contract.
  console.log('\n== per-window season routing');
  {
    const routing = await ok('POST', '/seasons', { label: 'Routing-Saison' });
    const before = await ok('GET', '/seasons');
    const defaultLabel = before.seasons.find((s) => s.id === before.activeId)?.label;

    const viaHeader = await ok('GET', '/settings', undefined, { 'x-auftakt-season': String(routing.id) });
    check('the season header routes to that season', viaHeader.saison === 'Routing-Saison', String(viaHeader.saison));
    const headerless = await ok('GET', '/settings');
    check('headerless requests stay on the default season', headerless.saison !== 'Routing-Saison', String(headerless.saison));

    const viaQuery = await ok('GET', `/settings?season=${routing.id}`);
    // For callers that cannot set a header — today only main's own HTTP (seasonPath() in
    // electron/main.ts; PR50-04).
    check('?season= routes like the header', viaQuery.saison === 'Routing-Saison', String(viaQuery.saison));

    // The echo is what a fresh window pins itself from — it must name the resolved season.
    const echo = await fetch(`${API}/settings`, { headers: { 'x-auftakt-season': String(routing.id) } });
    check('the response echoes the resolved season id', echo.headers.get('x-auftakt-season') === String(routing.id));
    await echo.json();

    const gone = await req('GET', '/settings', undefined, { 'x-auftakt-season': '9999' });
    check('an unknown season answers 410, not 404', gone.status === 410, String(gone.status));

    // An empty season still exports today's page columns (SPEC §5): they hang on the season.
    const emptyTypes = await ok('GET', '/types', undefined, { 'x-auftakt-season': String(routing.id) });
    const emptyHead = (await sheetOf(`?season=${routing.id}`))[0];
    const want = ['kuenstler', 'projekt'].map((k) => emptyTypes.find((t) => t.key === k).name);
    check(
      'a season without pages still has the Künstler and Projekt columns',
      JSON.stringify(emptyHead.slice(1, 3)) === JSON.stringify(want),
      emptyHead.join(', '),
    );

    // A rename from a pinned window relabels *that* season, not the default.
    await ok('PATCH', '/settings', { saison: 'Routing II' }, { 'x-auftakt-season': String(routing.id) });
    const after = await ok('GET', '/seasons');
    check(
      'a pinned rename relabels the pinned season',
      after.seasons.find((s) => s.id === routing.id)?.label === 'Routing II',
      JSON.stringify(after.seasons.map((s) => s.label)),
    );
    check(
      'the default season keeps its label',
      after.seasons.find((s) => s.id === after.activeId)?.label === defaultLabel,
      String(defaultLabel),
    );

    // Headerless callers (Electron main, these scripts) follow the default as it moves.
    await ok('POST', `/seasons/${routing.id}/activate`);
    const followed = await ok('GET', '/settings');
    check('headerless requests follow the activated default', followed.saison === 'Routing II', String(followed.saison));
    await ok('POST', '/seasons/1/activate'); // restore: later sections purge the default season's file
  }

  // ---------------------------------------- a rename writes into the renamed season's file
  // The settings.saison sync must follow the renamed season, not the request's pin (#52).
  console.log("\n== a season rename writes into the renamed season's file (#52)");
  {
    const reg = await ok('GET', '/seasons');
    const defaultId = reg.activeId;
    const defaultLabel = reg.seasons.find((s) => s.id === defaultId).label;
    // withSeasonDb's raw-open branch: a freshly created season is initialised but never pooled,
    // so this PATCH is the first to touch it. The pinned cases below reach the pooled branch.
    const cold = await ok('POST', '/seasons', { label: 'Kalt' });
    await ok('PATCH', `/seasons/${cold.id}`, { label: 'Kalt umbenannt' });
    const coldRead = await ok('GET', '/settings', undefined, { 'x-auftakt-season': String(cold.id) });
    check('renaming a never-opened season reaches its file', coldRead.saison === 'Kalt umbenannt', String(coldRead.saison));
    await ok('DELETE', `/seasons/${cold.id}`);

    const other = await ok('POST', '/seasons', { label: 'Anderes Fenster' });
    const pin = { 'x-auftakt-season': String(other.id) };

    // Renaming the DEFAULT from a window pinned elsewhere must not touch the pinned file.
    await ok('PATCH', `/seasons/${defaultId}`, { label: 'Standard umbenannt' }, pin);
    const pinned = await ok('GET', '/settings', undefined, pin);
    check("the pinned season's settings.saison is untouched", pinned.saison === 'Anderes Fenster', String(pinned.saison));
    const dflt = await ok('GET', '/settings');
    check("the renamed default's own file follows", dflt.saison === 'Standard umbenannt', String(dflt.saison));

    // Renaming a NON-default season used to write no settings row at all.
    await ok('PATCH', `/seasons/${other.id}`, { label: 'Anderes Fenster II' });
    const renamed = await ok('GET', '/settings', undefined, pin);
    check('a non-default rename reaches its own file too', renamed.saison === 'Anderes Fenster II', String(renamed.saison));

    await ok('PATCH', `/seasons/${defaultId}`, { label: defaultLabel }); // restore the shared fixture
  }

  // --------------------------------------------------------- seasonStats is pin-independent
  // Each card must count its own season's file, whatever the request's pin (#53).
  console.log('\n== seasonStats is pin-independent (#53)');
  {
    const s = await ok('POST', '/seasons', { label: 'Statistik' });
    const pin = { 'x-auftakt-season': String(s.id) };
    // Two Künstler pages, written on disk until the page routes exist (M3-B). The server pools no
    // handle for a season it only created, and SQLite serialises a second writer anyway.
    {
      const db = openDb(seasonFile(s.file));
      const root = db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get().id;
      const kuenstler = db.prepare("SELECT id FROM page_types WHERE key = 'kuenstler'").get().id;
      const add = db.prepare('INSERT INTO pages (type_id, parent_id, name) VALUES (?, ?, ?)');
      add.run(kuenstler, root, 'Stat A');
      add.run(kuenstler, root, 'Stat B');
      db.close();
    }

    const headerless = await ok('GET', '/seasons/stats');
    const pinned = await ok('GET', '/seasons/stats', undefined, pin);
    const defaultId = (await ok('GET', '/seasons')).activeId;
    check(
      'fixture: the two seasons are distinguishable',
      headerless[defaultId].artists !== headerless[s.id].artists,
      `${headerless[defaultId].artists} vs ${headerless[s.id].artists}`,
    );
    check(
      'a pinned stats read equals the headerless one',
      JSON.stringify(pinned) === JSON.stringify(headerless),
      JSON.stringify({ pinned: pinned[defaultId], headerless: headerless[defaultId] }),
    );
    check('the pinned season counts its own rows', pinned[s.id].artists === 2, String(pinned[s.id].artists));
  }

  // ------------------------------------------------ deleted season ids are never recycled
  // A recycled id would silently route a window still pinned to it into the new season (the 410
  // recovery fires only for unknown ids, PR50-02), so nextSeasonId is monotonic.
  console.log("\n== a deleted season's id is never recycled (PR50-02)");
  {
    const first = await ok('POST', '/seasons', { label: 'Wegwerf A' }); // takes the current max id
    await ok('DELETE', `/seasons/${first.id}`); // frees the id and unlinks the file
    const second = await ok('POST', '/seasons', { label: 'Wegwerf B' });
    check('the freed max id is not handed out again', second.id !== first.id, `${first.id} → ${second.id}`);
    check('ids are strictly increasing', second.id > first.id, `${first.id} → ${second.id}`);
    await ok('DELETE', `/seasons/${second.id}`); // leave no litter for later sections
  }

  // ------------------------------------------------------- purge fixtures (SDL-01 / DBW-02)
  // Planted on disk while the server is down: the trash routes come with the page tree (M3-B), and
  // a batch has to be backdated on disk anyway. The non-default season (PR50-07) is created here.
  console.log('\n== purge fixtures');
  {
    const s = await ok('POST', '/seasons', { label: 'Kehr-Saison' });
    sweep = { seasonId: s.id, file: seasonFile(s.file), pageId: 0 };
  }

  await stopServer();

  /**
   * A writer for one stopped season file: pages and tasks with their trash batches, stamped `ago`
   * days back the way a delete stamps row and batch alike.
   * @param {string} file
   */
  const planter = (file) => {
    const db = openDb(file);
    const stampAgo = (ago) => db.prepare(`SELECT datetime('now', 'localtime', ?) AS s`).get(`-${ago} days`).s;
    const root = db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get().id;
    const kuenstler = db.prepare("SELECT id FROM page_types WHERE key = 'kuenstler'").get().id;
    return {
      root,
      /** @param {number} ago */
      batch: (ago) =>
        Number(db.prepare(`INSERT INTO trash_batches (at, root_table, root_id) VALUES (?, 'pages', 0)`).run(stampAgo(ago)).lastInsertRowid),
      /** @param {string} name @param {number} parent @param {number | null} batch @param {number} ago */
      page: (name, parent, batch, ago) =>
        Number(
          db
            .prepare('INSERT INTO pages (type_id, parent_id, name, deleted_at, del_batch) VALUES (?, ?, ?, ?, ?)')
            .run(kuenstler, parent, name, batch === null ? null : stampAgo(ago), batch).lastInsertRowid,
        ),
      /** @param {string} title @param {number} page @param {number | null} parent @param {number | null} batch @param {number} ago */
      task: (title, page, parent, batch, ago) =>
        Number(
          db
            // Keyed as the app stores every row: the closing invariant holds planted ones too.
            .prepare("INSERT INTO tasks (page_id, parent_id, title, bereich_key, deleted_at, del_batch) VALUES (?, ?, ?, 'aufgaben', ?, ?)")
            .run(page, parent, title, batch === null ? null : stampAgo(ago), batch).lastInsertRowid,
        ),
      close: () => db.close(),
    };
  };

  {
    const at = planter(seasonFile('auftakt.db'));
    // SDL-01: an expired page a live row still hangs off. A delete in generation 2 takes the
    // subtree into its batch, so this never arises from the app — it is the guard's own case.
    purge.guardedBatch = at.batch(60);
    purge.parentId = at.page('Eltern mit lebendem Kind', at.root, purge.guardedBatch, 60);
    purge.kidId = at.task('Lebende Aufgabe', purge.parentId, null, null, 0);
    // An expired page nothing references, alone in its batch.
    purge.loneBatch = at.batch(60);
    purge.loneId = at.page('Eltern ohne Kind', at.root, purge.loneBatch, 60);
    // A whole expired subtree in one batch: page under page, a task and its subtask on the lower
    // one — several passes of one sweep (the fixpoint), nothing left.
    purge.treeBatch = at.batch(60);
    purge.treeTop = at.page('Baum oben', at.root, purge.treeBatch, 60);
    purge.treeBelow = at.page('Baum unten', purge.treeTop, purge.treeBatch, 60);
    purge.treeTask = at.task('Baum-Aufgabe', purge.treeBelow, null, purge.treeBatch, 60);
    purge.treeSub = at.task('Baum-Unteraufgabe', purge.treeBelow, purge.treeTask, purge.treeBatch, 60);
    // Inside the window: row and batch stay.
    purge.freshBatch = at.batch(1);
    purge.freshId = at.page('Frisch gelöscht', at.root, purge.freshBatch, 1);
    // An expired batch whose rows were all restored: nothing carries it any more.
    purge.emptyBatch = at.batch(60);
    at.close();
  }
  {
    // The non-default season's fixture (read-write recovers the WAL; the close checkpoints it).
    const at = planter(sweep.file);
    sweep.pageId = at.page('Abgelaufen', at.root, at.batch(60), 60);
    at.close();
  }

  // The season copies, on disk (DBW-06, WP-25, WP-47).
  {
    // A `null` here is this script's two-phase shape coming apart, never a product defect: say so.
    if (!copyTarget || !projectCopyTarget || !seasonScopeCopy || !seasonScopeBare) {
      throw new Error(
        `Eine Saison-Kopie wurde nie angelegt: ${JSON.stringify({ copyTarget, projectCopyTarget, seasonScopeCopy, seasonScopeBare })}`,
      );
    }
    const rootOf = (db) => db.prepare('SELECT * FROM pages WHERE parent_id IS NULL').get();
    const pageNamed = (db, name) => db.prepare('SELECT * FROM pages WHERE name = ?').get(name);

    // ------------------------------------------------------------------ the copy, on disk
    {
      const db = openDb(copyTarget, { readonly: true });
      const dangling = db.prepare('PRAGMA foreign_key_check').all();
      check('PRAGMA foreign_key_check is clean on the copy', dangling.length === 0, `${dangling.length} dangling`);
      const project = pageNamed(db, 'Projekt');
      check('a project picked without its artist lands directly under the new root', project?.parent_id === rootOf(db).id, JSON.stringify(project));
      check('…and its artist was not copied', pageNamed(db, 'Kopie') === undefined);
      check('a page in the Papierkorb was not copied, even when picked', pageNamed(db, 'Kopie-Waise') === undefined);
      check('Termine stay in their season', db.prepare('SELECT COUNT(*) c FROM events').get().c === 0);
      check('the project layout travelled with the copy (WP-25)', JSON.parse(project?.layout ?? '[]').every((b) => b.kind !== 'links') && project?.layout !== null, String(project?.layout));
      const rootLists = JSON.parse(rootOf(db).layout ?? '[]').filter((b) => b.kind === 'unterseiten').flatMap((b) => b.config?.typeFilter ?? []);
      check('…and the new root lists the type it brought', rootLists.includes('projekt'), JSON.stringify(rootLists));
      db.close();
    }

    // -------------------------------------------------- the project under its artist, second copy
    {
      const db = openDb(projectCopyTarget, { readonly: true });
      const artist = pageNamed(db, 'Kopie');
      check('a project picked with its artist lands under the artist’s copy', pageNamed(db, 'Projekt')?.parent_id === artist?.id && artist?.parent_id === rootOf(db).id);
      check('the copy with the artist is free of dangling rows', db.prepare('PRAGMA foreign_key_check').all().length === 0);
      db.close();
    }

    // ------------------------------------ season-level rows in the copies, on disk (WP-47)
    {
      const db = openDb(seasonScopeCopy, { readonly: true });
      check('foreign_key_check is clean on the setup copy', db.prepare('PRAGMA foreign_key_check').all().length === 0);
      check('the new root is named after the season', rootOf(db).name === 'Kopie Saison-Ebene', rootOf(db).name);
      check('the root’s own rows stay in their season', db.prepare('SELECT COUNT(*) c FROM contacts').get().c === 0 && db.prepare('SELECT COUNT(*) c FROM links').get().c === 0);
      const categories = db.prepare("SELECT value FROM settings WHERE key = 'link_categories'").get()?.value;
      check('the setup brought the settings along', /vertrag/.test(categories ?? ''), String(categories));
      db.close();

      const bare = openDb(seasonScopeBare, { readonly: true });
      check('without setup_from the settings stay behind', !/vertrag/.test(bare.prepare("SELECT value FROM settings WHERE key = 'link_categories'").get()?.value ?? ''));
      bare.close();
    }
  }

  console.log('\n== purge never destroys live children (SDL-01) / reaches a pinned season (PR50-07)');
  await startServer(); // boot purgeExpired() runs here — default season only
  {
    // Boot opens only the default, so a readonly peek is safe — and proves boot did not sweep it.
    const db = openDb(sweep.file, { readonly: true });
    const there = db.prepare('SELECT COUNT(*) c FROM pages WHERE id = ?').get(sweep.pageId).c === 1;
    db.close();
    check('the boot sweep leaves a non-default season alone', there);
  }
  await ok('GET', '/settings', undefined, { 'x-auftakt-season': String(sweep.seasonId) }); // first pinned open
  await stopServer();
  {
    const db = openDb(sweep.file, { readonly: true });
    const gone = db.prepare('SELECT COUNT(*) c FROM pages WHERE id = ?').get(sweep.pageId).c === 0;
    db.close();
    check('one pinned request swept the season on first open (PR50-07)', gone);
  }
  {
    // The file, not the API: parked and purged look identical over HTTP.
    const db = openDb(seasonFile('auftakt.db'), { readonly: true });
    const exists = (table, id) => db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE id = ?`).get(id).c === 1;
    check('an expired parent with a live child survives the sweep', exists('pages', purge.parentId));
    check('…and its live child is untouched', exists('tasks', purge.kidId));
    check('…and so is the batch it still carries', exists('trash_batches', purge.guardedBatch));
    check('an expired row nothing references is purged', !exists('pages', purge.loneId));
    check('…and its batch with it', !exists('trash_batches', purge.loneBatch));
    const tree = [['pages', purge.treeTop], ['pages', purge.treeBelow], ['tasks', purge.treeTask], ['tasks', purge.treeSub]];
    const left = tree.filter(([table, id]) => exists(table, id));
    check('an expired batch goes whole, across levels, in one sweep', left.length === 0 && !exists('trash_batches', purge.treeBatch), JSON.stringify(left));
    check('a batch inside its window keeps its rows', exists('pages', purge.freshId) && exists('trash_batches', purge.freshBatch));
    check('an expired batch no row carries any more is dropped', !exists('trash_batches', purge.emptyBatch));
    check('the sweep left no dangling rows behind', db.prepare('PRAGMA foreign_key_check').all().length === 0);
    db.close();
  }

  // A season not opened since the update is still generation 1 (WP-70: a season converts when
  // something opens it). Copying out of it, or transferring into it, opens it the normal way —
  // converted first, its snapshot beside it — never raw, which would read v1 tables as nothing.
  console.log('\n== a generation-1 season is converted on the way, out of it and into it (WP-70)');
  {
    await startServer();
    // Created, never opened since: their files can be swapped under the running server.
    const old = await ok('POST', '/seasons', { label: 'Alt-Quelle' });
    const into = await ok('POST', '/seasons', { label: 'Alt-Ziel' });
    buildV1Season(seasonFile(old.file), 'Alt-Quelle', 'Alt-Künstler');
    buildV1Season(seasonFile(into.file), 'Alt-Ziel', 'Alt-Ziel-Künstler');

    const copy = await ok('POST', '/seasons', { label: 'Kopie der Alt-Quelle', setup_from: old.id });
    check('a copy from a generation-1 season reports no error', copy.copyError === undefined, String(copy.copyError));
    check('…because the source was converted first, its snapshot beside it', existsSync(seasonFile(`${old.file}.pre-core-v2.bak`)), readdirSync(dataDir).join(', '));
    const traveller = await artistPage('Reist in die Alt-Saison');
    const sent = await req('POST', '/transfer', { what: { kind: 'page', id: traveller.id }, to: { season: into.id }, mode: 'copy' });
    check('a transfer into a generation-1 season converts it first', sent.status === 201 && existsSync(seasonFile(`${into.file}.pre-core-v2.bak`)), `${sent.status} ${JSON.stringify(sent.body)}`);
    const there = (await ok('GET', '/pages', undefined, { 'x-auftakt-season': String(into.id) })).map((p) => p.name);
    check('…and the page arrives beside what the conversion made of it', there.includes('Reist in die Alt-Saison') && there.includes('Alt-Ziel-Künstler'), there.join(', '));
    await stopServer();
  }

  // Images in flowing text (WP-37). The stored reference is season-free, so pin that serving is
  // season-scoped anyway (an <img> sends no header) and that a copied season carries the bytes.
  console.log('\n== Bilder im Text: speichern, ausliefern, mitkopieren (WP-37)');
  {
    await startServer();
    // 1×1 white JPEG, as base64 so the fixture reads in a diff.
    const JPEG =
      '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
    const raw = Buffer.from(JPEG, 'base64');

    const up = await ok('POST', '/images', { data: JPEG, width: 1, height: 1, name: 'saalplan.jpg' });
    check('der Upload liefert ein Inhalts-Token', /^[0-9a-f]{32}$/.test(up.token), up.token);
    check('der Server nennt die zu speichernde URL', up.url === `/api/images/${up.token}`, up.url);

    // The point of the content token: the same picture pasted twice is one row.
    const again = await ok('POST', '/images', { data: `data:image/jpeg;base64,${JPEG}` });
    check('gleiche Bytes ergeben dasselbe Token', again.token === up.token, `${up.token} / ${again.token}`);

    const imgPath = `/images/${up.token}`; // API already ends in /api — up.url is the *stored* form
    const served = await fetch(API + imgPath);
    const servedBytes = Buffer.from(await served.arrayBuffer());
    check('GET liefert das Bild', served.status === 200, String(served.status));
    check('die Bytes kommen unverändert zurück', servedBytes.equals(raw));
    // From the allowlist, never the stored string, so an importer cannot control the header.
    check('Content-Type ist die feste Kennung', served.headers.get('content-type') === 'image/jpeg', String(served.headers.get('content-type')));
    check('nosniff ist gesetzt', served.headers.get('x-content-type-options') === 'nosniff');
    check('das ETag ist das Token', served.headers.get('etag') === `"${up.token}"`, String(served.headers.get('etag')));
    check('immutable ist gesetzt', /immutable/.test(served.headers.get('cache-control') ?? ''), String(served.headers.get('cache-control')));

    // `cache-control: ''`, because Node's fetch (undici) sends `no-cache`, which Express's `fresh`
    // honours — without it this reads 200 against a correct ETag. A browser's <img> revalidation
    // sends no such header (curl gets the 304).
    const revalidated = await fetch(API + imgPath, {
      headers: { 'if-none-match': `"${up.token}"`, 'cache-control': '' },
    });
    check('If-None-Match wird mit 304 beantwortet', revalidated.status === 304, String(revalidated.status));

    const malformed = await fetch(`${API}/images/nicht-hex`);
    check('ein Token der falschen Form ist 404', malformed.status === 404, String(malformed.status));
    const unknown = await fetch(`${API}/images/${'a'.repeat(32)}`);
    check('ein unbekanntes Token ist 404', unknown.status === 404, String(unknown.status));

    const notJpeg = await req('POST', '/images', { data: Buffer.from('kein Bild').toString('base64') });
    check('Nicht-JPEG wird abgelehnt', notJpeg.status === 400, `${notJpeg.status} ${JSON.stringify(notJpeg.body)}`);
    const oversize = await req('POST', '/images', { data: Buffer.concat([raw, Buffer.alloc(1_600_000)]).toString('base64') });
    check('ein zu großes Bild wird abgelehnt', oversize.status === 400, String(oversize.status));

    // F1: an <img> sends no X-Auftakt-Season, so the *route* is season-scoped, or a pinned window
    // gets another season's picture — silently.
    const other = await ok('POST', '/seasons', { label: 'Saison ohne Bilder' });
    const crossSeason = await fetch(`${API}${imgPath}?season=${other.id}`);
    check('ein Bild der einen Saison ist in der anderen 404', crossSeason.status === 404, String(crossSeason.status));

    // …and a copy carries the bytes: the reference lives in the text, so the copy follows it.
    const pictured = await projectPage((await artistPage('Mit Bild')).id, 'Bildprojekt');
    await ok('POST', '/texts', { page_id: pictured.id, bereich_key: 'notiz1', body: `<p><img src="${up.url}"></p>` });
    const copied = await ok('POST', '/seasons', { label: 'Kopie mit Bildern', pages_from: { season: 1, page_ids: [pictured.id] } });
    const inCopy = await fetch(`${API}${imgPath}?season=${copied.id}`);
    check('eine kopierte Saison bringt ihre Bilder mit', inCopy.status === 200, `${inCopy.status} ${JSON.stringify(copied)}`);

    await stopServer();

    const db4 = openDb(seasonFile('auftakt.db'), { readonly: true });
    check('die doppelt hochgeladene Datei liegt einmal auf der Platte', db4.prepare('SELECT COUNT(*) c FROM images').get().c === 1, JSON.stringify(db4.prepare('SELECT COUNT(*) c FROM images').get()));
    db4.close();
    const db5 = openDb(seasonFile(copied.file), { readonly: true });
    const copiedRow = db5.prepare('SELECT token, byte_size FROM images').get();
    check('das Token überlebt die Kopie unverändert', copiedRow?.token === up.token, JSON.stringify(copiedRow));
    db5.close();

    // A season file whose `images` table went missing (a pre-WP-37 file, faked by dropping it):
    // the copy opens its source the normal way, which puts the table back, so nothing has to be
    // swallowed around the read.
    const db6 = openDb(seasonFile('auftakt.db'));
    db6.exec('DROP TABLE images');
    db6.close();
    await startServer();
    const fromLegacy = await req('POST', '/seasons', {
      label: 'Kopie einer Saison ohne Bildertabelle',
      pages_from: { season: 1, page_ids: [pictured.id] },
    });
    check('eine Saison ohne Bildertabelle lässt sich kopieren', fromLegacy.status === 201 && fromLegacy.body?.copyError === undefined, `${fromLegacy.status} ${JSON.stringify(fromLegacy.body)}`);
    await stopServer();
  }

  // ------------------------------------------------------------- Schema-Version (WP-R5, #8)
  //
  // The migration chain repairs forward only, and some steps are lossy, so a file a newer build
  // stamped must not open in an older one. **The refusal is one-sided**: an older or unstamped
  // file is what the chain exists for and must keep opening.
  console.log('\n== die Schema-Version stempelt vorwärts und weigert sich rückwärts (WP-R5)');
  {
    // Read-write: a read-only handle cannot create the WAL shared-memory file. Nothing writes.
    const versionOf = (file) => {
      const db = openDb(seasonFile(file));
      const v = pragma(db, 'user_version', { simple: true });
      db.close();
      return v;
    };
    const setVersion = (file, v) => {
      const db = openDb(seasonFile(file));
      pragma(db, `user_version = ${v}`);
      db.close();
    };

    await startServer();
    // The app's own generation, read off a file this build wrote, not a copied constant.
    const future = await ok('POST', '/seasons', { label: 'Aus der Zukunft' });
    await stopServer();
    const APP = versionOf(future.file);
    check('a season this build creates carries the page-tree generation', APP >= 2, String(APP));

    // 1. The older stamp. A real older *file* is v1-shaped and converts (check:migrate); a
    // page-tree file under a lowered stamp is recognised by its shape and only restamped.
    setVersion('auftakt.db', 0);
    await startServer();
    const migrated = await req('GET', '/settings');
    check('an unstamped database still opens', migrated.status === 200 && typeof migrated.body?.saison === 'string', `${migrated.status}`);
    await stopServer();
    check('…and the chain stamps it on the way through', versionOf('auftakt.db') === APP, String(versionOf('auftakt.db')));
    check('…without converting it again', !existsSync(seasonFile('auftakt.db.pre-core-v2.bak')), readdirSync(dataDir).join(', '));

    // 2. The file from a newer build.
    setVersion(future.file, APP + 1);
    await startServer();
    const refused = await req('GET', '/settings', undefined, { 'x-auftakt-season': String(future.id) });
    check('a season from a newer build is refused', refused.status >= 400, String(refused.status));
    check('…with a message naming both versions', new RegExp(`Datenformat ${APP + 1}, diese App: ${APP}`).test(refused.body?.error ?? ''), String(refused.body?.error));

    // The refusal belongs to that season: it must not take the others or the server down (the
    // boot warm is guarded, server/src/index.ts).
    const neighbour = await req('GET', '/settings');
    check('…and every other season keeps working', neighbour.status === 200, String(neighbour.status));

    // Refusing means not touching it: a half-run migration is the damage the stamp prevents.
    check('…and the refused file was not rewritten', versionOf(future.file) === APP + 1, String(versionOf(future.file)));

    // A window pinned there must be able to leave: the registry list and the Kennzahlen degrade
    // per season rather than fail.
    const pinned = { 'x-auftakt-season': String(future.id) };
    const list = await req('GET', '/seasons', undefined, pinned);
    check('…the season switcher still lists every season', list.status === 200 && list.body?.seasons?.length > 1, `${list.status}, ${list.body?.seasons?.length} seasons`);
    const stats = await req('GET', '/seasons/stats', undefined, pinned);
    check('…and the Kennzahlen degrade to null for it instead of failing', stats.status === 200 && stats.body?.[future.id] === null, `${stats.status} ${JSON.stringify(stats.body?.[future.id])}`);

    // The copy opens its source through the same refusal, so a newer one is never read shorn —
    // and says which step failed, since the season exists either way.
    const copyAttempt = await req('POST', '/seasons', { label: 'Kopie aus der Zukunft', setup_from: future.id });
    check('a copy from a newer season is refused too', /Datenformat/.test(copyAttempt.body?.copyError ?? ''), String(copyAttempt.body?.copyError));
    check('…at the setup step', copyAttempt.status === 201 && copyAttempt.body?.copyStep === 'setup', JSON.stringify(copyAttempt.body));
    const pagesAttempt = await req('POST', '/seasons', { label: 'Seiten aus der Zukunft', pages_from: { season: future.id, page_ids: [] } });
    check('…or at the pages step', /Datenformat/.test(pagesAttempt.body?.copyError ?? '') && pagesAttempt.body?.copyStep === 'pages', JSON.stringify(pagesAttempt.body));

    // 3. The import, checked *before* anything is snapshotted, copied or renamed.
    const candidate = join(dataDir, 'zukunft.db');
    await ok('POST', '/backup/export', { path: candidate }); // VACUUM INTO: one consistent file
    {
      const db = openDb(candidate);
      pragma(db, `user_version = ${APP + 1}`);
      db.close();
    }
    // A settings row as the marker: per-season, and writable without the page routes.
    const marker = [{ value: 'vor-dem-import', label: 'Vor dem Import', color: '#e2e8f0' }];
    await ok('PATCH', '/settings', { link_categories: marker });

    const checked = await ok('POST', '/backup/import/check', { path: candidate });
    check('the import check refuses a newer file', checked.ok === false, JSON.stringify(checked));
    check('…naming both versions', new RegExp(`Datenformat ${APP + 1}, diese App: ${APP}`).test(checked.error ?? ''), String(checked.error));
    check('…and hands the dialog both numbers', checked.schema?.file === APP + 1 && checked.schema?.app === APP, JSON.stringify(checked.schema));

    const imported = await req('POST', '/backup/import', { path: candidate });
    check('the import itself is refused', imported.status === 400, String(imported.status));
    check('…with the same message', /Datenformat/.test(imported.body?.error ?? ''), String(imported.body?.error));

    // …and nothing was replaced — the failure is „refused *after* the old database was gone".
    // The pre-import assertion is the one that catches a check moved below `snapshotDb()`.
    // `includes`, not `startsWith`: without a backup folder the snapshot lands *beside* the live
    // file as `auftakt.db.pre-import-<stamp>.bak` (preImportBackupPath).
    const alive = await ok('GET', '/settings');
    check('the live database is untouched: its rows are still there', alive.link_categories?.[0]?.value === 'vor-dem-import', JSON.stringify(alive.link_categories));
    check('…no pre-import snapshot was written', !readdirSync(dataDir).some((f) => f.includes('pre-import')), readdirSync(dataDir).join(', '));
    check('…and no staged copy was left behind', !existsSync(seasonFile('auftakt.db.import-tmp')));

    // One-sided here too: an *older* candidate is what an import is usually for.
    const older = join(dataDir, 'vergangenheit.db');
    await ok('POST', '/backup/export', { path: older });
    {
      const db = openDb(older);
      pragma(db, 'user_version = 0');
      db.close();
    }
    const oldCheck = await ok('POST', '/backup/import/check', { path: older });
    check('an older, unstamped file is still importable', oldCheck.ok === true, JSON.stringify(oldCheck));
    check('…and the dialog can name its generation', oldCheck.schema?.file === 0 && oldCheck.schema?.app === APP, JSON.stringify(oldCheck.schema));

    // 4. The refusal must not disable the backups. Main reads `/backup/status` headerless, and a
    // 500 for the *default* season reads as „no folder configured" (`ensureBackupDir` returns ''),
    // so the startup backup would silently stop for **every** season — the WP-39 failure mode.
    await stopServer();
    setVersion('auftakt.db', APP + 1);
    await startServer();

    const status = await req('GET', '/backup/status');
    check('a refused default season still answers /backup/status', status.status === 200, `${status.status} ${JSON.stringify(status.body)}`);
    check('…and reports data worth protecting rather than none', status.body?.hasData === true, JSON.stringify(status.body));

    // The backup is `VACUUM INTO` on the file, never the migration chain, so the refused season is
    // backed up too — asserted on the *files*, not the 200. Created first: since WP-65 a missing
    // folder is refused, and the picker only returns one that exists.
    const target = join(dataDir, 'sicherungen');
    mkdirSync(target, { recursive: true });
    const run = await req('POST', '/backup', { dir: target });
    check('…and a startup backup still runs', run.status === 200, `${run.status} ${JSON.stringify(run.body)}`);
    check('…covering the refused season too', (run.body?.files ?? []).includes('auftakt.db'), JSON.stringify(run.body?.files));
    check('…and every other season with it', (run.body?.files ?? []).includes(future.file), JSON.stringify(run.body?.files));

    await stopServer();
    setVersion('auftakt.db', APP); // leave the fixture openable for whatever is added after this
  }

  // ------------------------------------------- no flow above left a key NULL, in any season
  console.log('\n== every live entry names its Bereich: no flow above stored a NULL bereich_key');
  {
    const unkeyed = [];
    for (const f of readdirSync(dataDir).filter((name) => name.endsWith('.db'))) {
      const db = openDb(join(dataDir, f), { readonly: true });
      try {
        // A generation-1 fixture no request ever opened has no keys to hold.
        if (!db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'bereich_key'").get()) continue;
        for (const t of ['tasks', 'events', 'contacts', 'links']) {
          const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NULL AND bereich_key IS NULL`).get().n;
          if (n) unkeyed.push(`${f}: ${n} ${t}`);
        }
      } finally {
        db.close();
      }
    }
    check('no live item in any season file has a NULL bereich_key', unkeyed.length === 0, JSON.stringify(unkeyed));
  }
} catch (err) {
  check('run completed', false, String(err));
  if (serverLog.read()) console.log(serverLog.read().slice(-900));
  await stopServer();
}

console.log(count.failures === 0 ? '\n✓ alles ok' : `\n✗ ${count.failures} Fehler`);
process.exit(count.failures === 0 ? 0 : 1);
