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
import { spawn } from 'node:child_process';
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
let deepTree = [];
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

/*
 * Generation 2 (the page tree) retired the artist/project model most sections below drive. Such a
 * section is kept, not deleted — its port starts from the invariant it guards — and prints why it
 * did not run.
 */
const PAGE_ROUTES = 'drives the artist/project routes generation 2 retired; ported with the page-tree routes (M3-B)';
const SEASON_COPY = 'the season copy is rebuilt for the page tree (M3-B); until then copySeasonData refuses';
const V1_CHAIN = 'a v1-chain step, frozen in legacy/v1.ts and reached only through the conversion (check:migrate)';
const NO_SCOPED_COLUMNS = 'generation 2 has no per-page task columns: custom columns are season-wide';
let skipped = 0;

/**
 * @param {string} reason
 * @param {string} [what] names the part, for a skip inside a section that otherwise runs
 * @returns {boolean} always true; typed wide so the block it guards still typechecks
 */
function skip(reason, what) {
  skipped++;
  console.log(`  skip  ${what ? `${what}: ` : ''}${reason}`);
  return true;
}

try {
  await startServer();

  // ------------------------------------------------------------------ writable allowlist
  // A column absent from `writable` is dropped silently — 200, value gone (CCL-24) — so assert
  // the drop.
  console.log('\n== writable allowlist (CCL-24)');
  if (!skip(PAGE_ROUTES)) {
    const a = await ok('POST', '/artists', {
      name: 'Allowlist',
      deleted_at: '2020-01-01 00:00:00',
      created_at: '1999-01-01 00:00:00',
      id: 9999,
    });
    check('an unlisted deleted_at is dropped on create', a.deleted_at === null, String(a.deleted_at));
    check('an unlisted created_at is dropped on create', !a.created_at.startsWith('1999'), a.created_at);
    check('an unlisted id is dropped on create', a.id !== 9999, String(a.id));

    const before = (await ok('GET', `/artists/${a.id}`)).created_at;
    const patched = await ok('PATCH', `/artists/${a.id}`, { name: 'Allowlist 2', created_at: '1999-01-01 00:00:00' });
    check('an unlisted created_at is dropped on patch', patched.created_at === before, patched.created_at);
    check('the listed column on the same payload still writes', patched.name === 'Allowlist 2', patched.name);
  }

  // ------------------------------------------------------------------ per-entity layout (WP-25)
  // `layout` is on both allowlists, stored as JSON text via `jsonColumns` and read back unparsed
  // (`parseEntityLayout`). `null` must survive as SQL NULL, the "never arranged" sentinel.
  console.log('\n== an entity carries its own layout (WP-25)');
  if (!skip(PAGE_ROUTES)) {
    const entries = [{ key: 'termine', width: 'half' }, { key: 'aufgaben', width: 'full' }];
    const owner = await ok('POST', '/artists', { name: 'Anordnung' });
    for (const [path, create] of [
      ['/artists', { name: 'Anordnung Künstler' }],
      ['/projects', { name: 'Anordnung Projekt', code: 'L1', artist_id: owner.id }],
    ]) {
      const row = await ok('POST', path, create);
      check(`a fresh ${path} row has no layout`, row.layout === null, String(row.layout));

      const set = await ok('PATCH', `${path}/${row.id}`, { layout: entries });
      check(`${path}: an array layout is stored as JSON text`, set.layout === JSON.stringify(entries), String(set.layout));

      const read = await ok('GET', `${path}/${row.id}`);
      check(`${path}: the layout reads back unparsed`, read.layout === JSON.stringify(entries), String(read.layout));

      const cleared = await ok('PATCH', `${path}/${row.id}`, { layout: null });
      check(`${path}: null clears it back to the template`, cleared.layout === null, String(cleared.layout));
    }
  }

  // ------------------------------------------------ per-entity task columns (WP-59)
  // Same shape for `task_columns`: on both allowlists and in `jsonColumns`, since missing either
  // is silent (CCL-24). `null` — "follows the season default" — must survive as SQL NULL, or a
  // reset would store an empty map that stops following Einstellungen.
  console.log('\n== an entity carries its own task columns (WP-59)');
  if (!skip(NO_SCOPED_COLUMNS)) {
    const map = { due: false, 'custom:99': true };
    const owner = await ok('POST', '/artists', { name: 'Spaltenwahl' });
    for (const [path, create] of [
      ['/artists', { name: 'Spaltenwahl Künstler' }],
      ['/projects', { name: 'Spaltenwahl Projekt', code: 'S9', artist_id: owner.id }],
    ]) {
      const row = await ok('POST', path, create);
      check(`a fresh ${path} row follows the season default`, row.task_columns === null, String(row.task_columns));

      const set = await ok('PATCH', `${path}/${row.id}`, { task_columns: map });
      check(`${path}: an override map is stored as JSON text`, set.task_columns === JSON.stringify(map), String(set.task_columns));

      const read = await ok('GET', `${path}/${row.id}`);
      check(`${path}: the map reads back unparsed`, read.task_columns === JSON.stringify(map), String(read.task_columns));

      // The season default (`enabled`) is untouched, or every other page would move too.
      const due = (await ok('GET', '/custom-columns?scope=global')).find((c) => c.key === 'due');
      check(`${path}: the column's own enabled is untouched`, due.enabled === 0, String(due.enabled));

      const cleared = await ok('PATCH', `${path}/${row.id}`, { task_columns: null });
      check(`${path}: null clears it back to the season default`, cleared.task_columns === null, String(cleared.task_columns));
    }
  }

  // ------------------------------------------------------------------ colour validation (CCL-12)
  // Keyed off `writable.includes('color')` in the factory, so this covers every table at once.
  console.log('\n== colours are validated on write (CCL-12)');
  if (!skip(PAGE_ROUTES)) {
    const bad = await req('POST', '/artists', { name: 'Farbe', color: 'rot' });
    check('a non-hex colour is refused on create', bad.status === 400, String(bad.status));
    check('…with a German message', /Hex-Wert/.test(bad.body?.error ?? ''), bad.body?.error);

    const a = await ok('POST', '/artists', { name: 'Farbe', color: '#4f46e5' });
    check('a #rrggbb colour is accepted', a.color === '#4f46e5', a.color);

    const short = await req('PATCH', `/artists/${a.id}`, { color: '#abc' });
    check('a #rgb shorthand is accepted (hexToRgb expands it)', short.status === 200, String(short.status));

    const cleared = await ok('PATCH', `/artists/${a.id}`, { color: '' });
    check('an empty colour still clears', cleared.color === '', JSON.stringify(cleared.color));

    const badPatch = await req('PATCH', `/artists/${a.id}`, { color: 'javascript:alert(1)' });
    check('a non-hex colour is refused on patch too', badPatch.status === 400, String(badPatch.status));

    // The other four tables that make `color` writable go through the same factory gate.
    const p = await req('POST', '/projects', { artist_id: a.id, name: 'P', code: 'C', color: 'blau' });
    check('the same guard covers projects', p.status === 400, String(p.status));
    const t = await req('POST', '/tasks', { title: 'T', artist_id: a.id, color: 'grün' });
    check('…and tasks', t.status === 400, String(t.status));
    const l = await req('POST', '/links', { artist_id: a.id, label: 'L', url: 'https://e.com', color: 'x' });
    check('…and links', l.status === 400, String(l.status));
    const c = await req('POST', '/contacts', { artist_id: a.id, name: 'K', color: 'x' });
    check('…and contacts', c.status === 400, String(c.status));
  }

  // ------------------------------------------------------------------ list filters (SRV-09)
  // An invalid filter must not fail *open* (every row), and a repeated param must not 500.
  console.log('\n== list filter params (SRV-09)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Filter' });
    await ok('POST', '/contacts', { artist_id: artist.id, name: 'Kontakt A' });
    const scoped = await ok('GET', `/contacts?artist_id=${artist.id}`);
    check('a valid filter narrows the list', scoped.length === 1, `${scoped.length} rows`);

    // The array case is the one that reaches the guard; Express 5's `simple` parser turns a
    // nested `?f[x]=` into a literal key that matches no filter.
    const repeated = await req('GET', '/contacts?artist_id=1&artist_id=2');
    check('a repeated filter param is a 400, not a 500', repeated.status === 400, String(repeated.status));

    const bogus = await ok('GET', '/contacts?artist_id=nonsense');
    check('an unmatched filter value returns nothing, it does not fail open', bogus.length === 0, `${bogus.length} rows`);

    const empty = await ok('GET', '/contacts?artist_id=');
    check('an empty filter means "no filter", not "match 0" (SDL-09)', empty.length >= 1, `${empty.length} rows`);
  }

  // ------------------------------------------------------------------ season scope (WP-47)
  // Contacts, events and links may sit directly on the season (every parent FK NULL).
  // `scope=season` lists them: an equality filter cannot say "no parent", and `?season=` is
  // already the window pin.
  console.log('\n== season scope: parentless contacts, events and links (WP-47)');
  if (!skip('generation 2 has no parentless rows: season-level rows sit on the root page')) {
    const artist = await ok('POST', '/artists', { name: 'Saison-Ebene' });
    const project = await ok('POST', '/projects', { artist_id: artist.id, name: 'Saison-Projekt', code: 'SZ1' });
    const cases = [
      { path: '/contacts', seasonBody: { name: 'Saison-Kontakt' }, parentedBody: { name: 'Künstler-Kontakt', artist_id: artist.id }, fks: ['artist_id', 'project_id'] },
      { path: '/events', seasonBody: { type: 'Auftritt', title: 'Saison-Termin', start_at: '2026-09-10', all_day: 1 }, parentedBody: { type: 'Auftritt', title: 'Künstler-Termin', artist_id: artist.id, start_at: '2026-09-11', all_day: 1 }, fks: ['artist_id', 'project_id'] },
      { path: '/links', seasonBody: { label: 'Saison-Dokument', url: 'https://e.org/saison' }, parentedBody: { label: 'Künstler-Dokument', url: 'https://e.org/kuenstler', artist_id: artist.id }, fks: ['artist_id', 'project_id', 'event_id', 'task_id', 'section_id'] },
    ];
    for (const { path, seasonBody, parentedBody, fks } of cases) {
      const row = await ok('POST', path, seasonBody);
      check(`${path}: a parentless create is accepted`, fks.every((fk) => row[fk] === null), JSON.stringify(row));
      await ok('POST', path, parentedBody);

      const scoped = await ok('GET', `${path}?scope=season`);
      check(`${path}?scope=season returns the season row`, scoped.some((r) => r.id === row.id), `${scoped.length} rows`);
      check(`${path}?scope=season returns only parentless rows`, scoped.every((r) => fks.every((fk) => r[fk] === null)), JSON.stringify(scoped));
      const all = await ok('GET', path);
      check(`${path}: the unscoped list keeps carrying everything`, all.some((r) => r.id === row.id) && all.length > scoped.length, `${all.length} vs ${scoped.length} rows`);

      await ok('DELETE', `${path}/${row.id}`);
      const gone = await ok('GET', `${path}?scope=season`);
      check(`${path}: a deleted season row leaves the scoped list`, !gone.some((r) => r.id === row.id), `${gone.length} rows`);
      await ok('POST', `${path}/${row.id}/restore`);
      const back = await ok('GET', `${path}?scope=season`);
      check(`${path}: restore brings it back season-scoped`, back.some((r) => r.id === row.id), `${back.length} rows`);

      // "At most one parent", not "any": two still violate the CHECK (a 400).
      const two = await req('POST', path, { ...seasonBody, artist_id: artist.id, project_id: project.id });
      check(`${path}: two parents are still refused`, two.status === 400, String(two.status));
    }
  }

  // ------------------------------------------------ /reorder follows the allowlist (WP-35)
  //
  // `crud.ts` mounts it wherever `sort_order` is client-writable — a coupling typecheck cannot
  // see, so dropping `sort_order` from `writable` would silently 404 the drag handles.
  console.log('\n== /reorder is mounted wherever sort_order is writable (WP-35)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Sortierbar' });
    const made = [];
    for (const name of ['Erster', 'Zweiter', 'Dritter']) {
      made.push(await ok('POST', '/contacts', { artist_id: artist.id, name }));
    }
    const ids = made.map((c) => c.id).reverse();
    await ok('POST', '/contacts/reorder', { ids });
    const rows = await ok('GET', `/contacts?artist_id=${artist.id}`);
    check(
      'a contact reorder is persisted and renumbers to 0..n-1',
      JSON.stringify(rows.map((c) => c.id)) === JSON.stringify(ids) && rows.every((c, i) => c.sort_order === i),
      rows.map((c) => `${c.name}:${c.sort_order}`).join(', '),
    );

    // Artists are the dashboard's card grid, which sends the whole live list.
    const others = (await ok('GET', '/artists')).map((a) => a.id);
    const flipped = [...others].reverse();
    await ok('POST', '/artists/reorder', { ids: flipped });
    const listed = (await ok('GET', '/artists')).map((a) => a.id);
    check(
      'an artist reorder is persisted',
      JSON.stringify(listed) === JSON.stringify(flipped),
      listed.join(','),
    );

    // The 409 arm: a stale id must roll the whole batch back, or two rows share an ordinal. The
    // batch *permutes* the rows, or „nothing moved" would pass with the rollback deleted.
    const staleIds = [...ids].reverse();
    const stale = await req('POST', '/contacts/reorder', { ids: [...staleIds, 999999] });
    check('a stale id rolls the whole batch back', stale.status === 409, String(stale.status));
    const unchanged = await ok('GET', `/contacts?artist_id=${artist.id}`);
    check(
      '…and the rows it did reach kept their old order',
      JSON.stringify(unchanged.map((c) => c.id)) === JSON.stringify(ids),
      unchanged.map((c) => c.id).join(','),
    );
  }

  // ------------------------------------------------- the dashboard's event columns (WP-33)
  //
  // `upcomingEvents` lists its own columns instead of `e.*`: the dashboard refetches after every
  // write and never renders `notes`. The query returns `unknown[]`, so `e.*` would still compile.
  // Here, not in check:dates, whose per-zone count is documented (docs/ARCHITECTURE.md).
  console.log('\n== the dashboard ships no event notes (WP-33)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Dashboard' });
    await ok('POST', '/events', {
      artist_id: artist.id,
      type: 'Auftritt',
      title: 'Termin mit Notiz',
      start_at: '2099-09-01',
      all_day: 1,
      notes: '<p>lange Notiz</p>',
    });
    const dash = await ok('GET', '/dashboard');
    const row = dash.upcoming.find((e) => e.title === 'Termin mit Notiz');
    check('the event is on the dashboard', row != null, JSON.stringify(dash.upcoming.map((e) => e.title)));
    // `in`, not `== null`: a selected-but-NULL column is still shipped.
    check('no upcoming row carries notes', !dash.upcoming.some((e) => 'notes' in e), JSON.stringify(Object.keys(row ?? {})));
    // The other half — UpcomingEvent in client/src/api/types.ts: a dropped column is a blank cell.
    const want = ['id', 'project_id', 'title', 'start_at', 'end_at', 'all_day', 'location',
      'resolved_artist_id', 'artist_name', 'artist_color', 'project_code', 'project_color'];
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

    // The saved layout is a *second* store beside the standard new pages inherit (WP-31): writing
    // one leaves the other alone, and it must be on ARRAY_KEYS or it round-trips as a string.
    if (!skip("generation 2 keeps one stored arrangement per page type, its template", 'the saved layouts (WP-31)')) {
      const entries = [{ key: 'termine', width: 'half' }];
      const saved = await ok('PATCH', '/settings', { artist_layout_saved: entries });
      check('a saved layout round-trips parsed', JSON.stringify(saved.artist_layout_saved) === JSON.stringify(entries), JSON.stringify(saved.artist_layout_saved));
      check('…and left the standard alone', saved.artist_layout === undefined, JSON.stringify(saved.artist_layout));
      const savedScalar = await req('PATCH', '/settings', { project_layout_saved: 'nonsense' });
      check('a scalar saved layout is refused', savedScalar.status === 400, String(savedScalar.status));
    }
    // …so its keys are unlisted now, and a stale client writing one stores nothing.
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
  // The two-level rule is an API invariant, enforced only here — see migrateFlattenDeepSubtasks
  // in db.ts for the back door that raw SQL used to leave open.
  console.log('\n== task parent_id rules (SRV-11, FIX-10)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Baum' });
    const root = await ok('POST', '/tasks', { title: 'Wurzel', artist_id: artist.id });
    const child = await ok('POST', '/tasks', { title: 'Kind', artist_id: artist.id, parent_id: root.id });
    check('a first-level subtask is accepted', child.parent_id === root.id, String(child.parent_id));

    const third = await req('POST', '/tasks', { title: 'Enkel', artist_id: artist.id, parent_id: child.id });
    check('a third level is refused', third.status === 400, String(third.status));

    const self = await req('PATCH', `/tasks/${root.id}`, { parent_id: root.id });
    check('self-reference is refused', self.status === 400, String(self.status));

    const cycle = await req('PATCH', `/tasks/${root.id}`, { parent_id: child.id });
    check('a cycle is refused', cycle.status === 400, String(cycle.status));
  }

  // ------------------------------------------------------------- delete/restore (SRV-13, FIX-08)
  console.log('\n== delete & restore semantics (SRV-13, FIX-08)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Papierkorb' });
    const first = await ok('DELETE', `/artists/${artist.id}`);
    check('a delete reports that it removed the row', first.deleted === true);

    const second = await ok('DELETE', `/artists/${artist.id}`);
    check('a repeat delete answers {deleted:false}, not 404', second.deleted === false, JSON.stringify(second));

    const restored = await ok('POST', `/artists/${artist.id}/restore`);
    check('restore brings the row back', restored.deleted_at === null);

    const missing = await req('POST', '/artists/999999/restore');
    check('restoring a row that no longer exists is a 404', missing.status === 404, String(missing.status));
  }

  // --------------------------------------------------------------- delete preview (WP-34)
  // The numbers behind „Löschen" on an artist or project: a soft delete, so the count is what
  // stops being visible, skipping rows already in the Papierkorb.
  console.log('\n== delete preview counts live descendants only (WP-34)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Vorschau' });
    const keep = await ok('POST', '/projects', { artist_id: artist.id, name: 'Bleibt', code: 'V1' });
    const gone = await ok('POST', '/projects', { artist_id: artist.id, name: 'Schon weg', code: 'V2' });
    await ok('POST', '/tasks', { title: 'Aufgabe am Künstler', artist_id: artist.id });
    await ok('POST', '/tasks', { title: 'Aufgabe am Projekt', project_id: keep.id });
    await ok('POST', '/contacts', { project_id: keep.id, name: 'Kontakt am Projekt' });
    await ok('POST', '/events', { project_id: gone.id, type: 'Auftritt', title: 'Termin am toten Projekt', start_at: '2026-09-03', all_day: 1 });

    const full = await ok('GET', `/artists/${artist.id}/dependents`);
    check('the artist counts both projects while both are live', full.byType.project === 2, JSON.stringify(full.byType));

    // The walk stops at a trashed row, as `liveSubtreeIds` does, so its event leaves the count too.
    await ok('DELETE', `/projects/${gone.id}`);
    const live = await ok('GET', `/artists/${artist.id}/dependents`);
    check('a trashed project drops out of the count', live.byType.project === 1, JSON.stringify(live.byType));
    check('…and so does the event underneath it', live.byType.event === undefined, JSON.stringify(live.byType));
    check('tasks are counted through the project as well as directly', live.byType.task === 2, JSON.stringify(live.byType));
    check('a project-level contact reaches the artist count', live.byType.contact === 1, JSON.stringify(live.byType));
    check('total agrees with the parts', live.total === Object.values(live.byType).reduce((a, b) => a + b, 0), JSON.stringify(live));

    // The walk only goes down the FK graph, never to the project's own artist.
    const proj = await ok('GET', `/projects/${keep.id}/dependents`);
    check('a project counts its own children', proj.byType.task === 1 && proj.byType.contact === 1, JSON.stringify(proj.byType));
    check('…and never counts upwards to its artist', proj.byType.artist === undefined, JSON.stringify(proj.byType));

    // No preview for a gone or trashed row — `{total: 0}` would read as „nothing depends on it".
    const trashed = await req('GET', `/projects/${gone.id}/dependents`);
    check('a preview of an already-trashed row is a 404', trashed.status === 404, String(trashed.status));
    const nobody = await req('GET', '/artists/999999/dependents');
    check('a preview of a row that never existed is a 404', nobody.status === 404, String(nobody.status));
  }

  // ------------------------------------------------------ search hides orphaned projects (WP-34)
  // Projects go through `parentLive` like every hit type, or one under a trashed artist stays
  // findable — the dead end SHL-07 closed elsewhere.
  console.log('\n== search drops projects whose artist is in the trash (WP-34)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Suchbar' });
    await ok('POST', '/projects', { artist_id: artist.id, name: 'Suchprojekt', code: 'SUCH1' });
    const before = await ok('GET', '/search?q=SUCH1');
    check('the project is findable while its artist is live', before.projects.length === 1, JSON.stringify(before.projects));

    await ok('DELETE', `/artists/${artist.id}`);
    const after = await ok('GET', '/search?q=SUCH1');
    check('and gone from search once the artist is trashed', after.projects.length === 0, JSON.stringify(after.projects));
  }

  // -------------------------------------------------- projects go with their artist (WP-34)
  // The same hole one layer down: `/projects` and `/projects/:id` feed the project page and
  // „Verschieben", and must hide a project whose artist is trashed.
  console.log('\n== projects leave the live reads with their artist (WP-34)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Verwaist' });
    const project = await ok('POST', '/projects', { artist_id: artist.id, name: 'Waise', code: 'W1' });
    const listed = async () => (await ok('GET', '/projects')).some((p) => p.id === project.id);
    check('the project is listed while its artist is live', await listed());

    await ok('DELETE', `/artists/${artist.id}`);
    check('and drops out of the list once the artist is trashed', !(await listed()));
    const gone = await req('GET', `/projects/${project.id}`);
    check('…and its own page is a 404, not a half-rendered one', gone.status === 404, String(gone.status));
    const filtered = await ok('GET', `/projects?artist_id=${artist.id}`);
    check('the artist_id filter hides it too', filtered.length === 0, JSON.stringify(filtered));

    // A read filter, not a cascade: restoring the artist brings the whole page back.
    await ok('POST', `/artists/${artist.id}/restore`);
    check('restoring the artist brings the project back', await listed());
    check('…with its page reachable again', (await req('GET', `/projects/${project.id}`)).status === 200);
  }

  // ------------------------------------- the season card counts what the season shows (WP-34)
  // Kennzahlen on the landing page: `seasonStats` is a bare COUNT with no `parentLive`, so the
  // artist-liveness test is spelled out — or a trashed artist's Projekte still count.
  console.log('\n== the season card drops an artist and its projects together (WP-34)');
  if (!skip(PAGE_ROUTES)) {
    const seasonId = (await ok('GET', '/seasons')).activeId;
    const stats = async () => (await ok('GET', '/seasons/stats'))[seasonId];
    const artist = await ok('POST', '/artists', { name: 'Kennzahl' });
    await ok('POST', '/projects', { artist_id: artist.id, name: 'Zählt mit', code: 'Z1' });

    const before = await stats();
    await ok('DELETE', `/artists/${artist.id}`);
    const after = await stats();
    check('the artist leaves the count', after.artists === before.artists - 1, `${before.artists} → ${after.artists}`);
    check('…and its project leaves with it', after.projects === before.projects - 1, `${before.projects} → ${after.projects}`);
  }

  // ------------------------------------------------------- the baseline order (WP-32, was TTU-11)
  // With no sort rule in effect the client keeps the API's order (`sortTasks` short-circuits), so
  // the ORDER BY may rank by nothing the user cannot see — not priority, whose column ships
  // hidden. It must match `SERVER_DEFAULT_RULES` (TaskTable.tsx), or `canDrop` refuses drops the
  // server considers ties (TTU-07). Renamed options prove priority is ignored by name too.
  console.log('\n== the baseline order is the manual order (WP-32, was TTU-11)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Reihenfolge' });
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

    // Created in priority order, so ranking by priority would return them unchanged; each create
    // leads its list, so the expected answer is the reverse.
    const made = [];
    for (const p of ['A-dringend', 'B-normal', 'C-später']) {
      made.push(await ok('POST', '/tasks', { title: `Prio ${p}`, artist_id: artist.id, priority: p }));
    }
    const prios = (await ok('GET', `/tasks?artist_id=${artist.id}`)).map((t) => t.priority);
    check(
      'priority no longer orders the list — the newest task is first',
      JSON.stringify(prios) === JSON.stringify(['C-später', 'B-normal', 'A-dringend']),
      prios.join(' < '),
    );

    // The one ORDER BY key that must stay: it sinks finished rows, and compareByRules relies on it.
    const newest = made[made.length - 1];
    await ok('PATCH', `/tasks/${newest.id}`, { status: doneValue });
    const afterDone = await ok('GET', `/tasks?artist_id=${artist.id}`);
    check(
      '…and a done task still sinks to the bottom',
      afterDone[afterDone.length - 1].id === newest.id,
      afterDone.map((t) => t.title).join(' < '),
    );
  }

  // ------------------------------------------------------------ a new task lands on top (WP-32)
  // A new task tied at sort_order 0 with every never-dragged sibling and the id tiebreak put it
  // last; the transform stamps it below its scope's minimum.
  console.log('\n== a new task lands on top (WP-32)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Obenauf' });
    const project = await ok('POST', '/projects', {
      code: 'OBEN',
      name: 'Obenauf-Projekt',
      artist_id: artist.id,
    });
    const titles = () =>
      ok('GET', `/tasks?project_id=${project.id}`).then((ts) => ts.map((t) => t.title));

    const first = await ok('POST', '/tasks', { title: 'A', project_id: project.id });
    check('the first task of an empty list gets 0', first.sort_order === 0, String(first.sort_order));

    const second = await ok('POST', '/tasks', { title: 'B', project_id: project.id });
    const third = await ok('POST', '/tasks', { title: 'C', project_id: project.id });
    check(
      'each further task takes the lowest ordinal',
      third.sort_order < second.sort_order && second.sort_order < first.sort_order,
      [first, second, third].map((t) => t.sort_order).join(' > '),
    );
    check(
      '…so the list comes back newest-first',
      JSON.stringify(await titles()) === JSON.stringify(['C', 'B', 'A']),
      (await titles()).join(' < '),
    );

    const explicit = await ok('POST', '/tasks', { title: 'D', project_id: project.id, sort_order: 99 });
    check('a client-sent sort_order is not overwritten', explicit.sort_order === 99, String(explicit.sort_order));

    // node:sqlite refuses to read an INTEGER beyond 2^53, so one stored would turn every list
    // holding the row into a 500. As text it is the same: SQLite stores "1e18" as an INTEGER.
    const huge = await req('PATCH', `/tasks/${explicit.id}`, { sort_order: 2 ** 60 });
    const hugeText = await req('PATCH', `/tasks/${explicit.id}`, { sort_order: '1e18' });
    const row = await req('GET', `/tasks/${explicit.id}`);
    const list = await req('GET', `/tasks?project_id=${project.id}`);
    check(
      'an integer beyond 2^53 is refused, as a number or as text, and the row stays readable',
      huge.status === 400 && hugeText.status === 400 && row.body?.sort_order === 99 && list.status === 200,
      `${huge.status} / ${hugeText.status} / row ${row.status} ${row.body?.sort_order} / list ${list.status}`,
    );

    // The scope is the artist/project pair: another list's ordinals must not drag this one down.
    const elsewhere = await ok('POST', '/tasks', { title: 'woanders', artist_id: artist.id });
    check('a task in another scope starts at 0', elsewhere.sort_order === 0, String(elsewhere.sort_order));
    // `IS`, not `=`: `project_id = NULL` is NULL, and every festival todo would tie at 0 again.
    const general1 = await ok('POST', '/tasks', { title: 'Festival 1' });
    const general2 = await ok('POST', '/tasks', { title: 'Festival 2' });
    check(
      'season-wide todos are their own scope, matched with IS',
      general1.sort_order === 0 && general2.sort_order === -1,
      `${general1.sort_order} / ${general2.sort_order}`,
    );

    // A trashed row keeps its ordinal and gets it back on restore, so it has to count.
    await ok('DELETE', `/tasks/${third.id}`);
    const afterDelete = await ok('POST', '/tasks', { title: 'E', project_id: project.id });
    await ok('POST', `/tasks/${third.id}/restore`);
    check(
      'a soft-deleted sibling still counts, so a restore cannot tie the new task',
      afterDelete.sort_order < third.sort_order,
      `${afterDelete.sort_order} vs restored ${third.sort_order}`,
    );

    // Same for an archived one: erledigt_am + the done status is the pair acceptsErledigtAm takes.
    const cols = await ok('GET', '/custom-columns');
    const doneValue = JSON.parse(cols.find((c) => c.key === 'status').options).find((o) => o.done).value;
    const aged = await ok('POST', '/tasks', { title: 'archiviert', project_id: project.id });
    await ok('PATCH', `/tasks/${aged.id}`, { status: doneValue, erledigt_am: '2020-01-01 12:00:00' });
    const afterArchive = await ok('POST', '/tasks', { title: 'F', project_id: project.id });
    check(
      'an archived sibling still counts',
      afterArchive.sort_order < aged.sort_order,
      `${afterArchive.sort_order} vs archived ${aged.sort_order}`,
    );

    // Subtasks: the parent's scope, so the newest child leads its own list too.
    const kid1 = await ok('POST', '/tasks', { title: 'Kind 1', project_id: project.id, parent_id: first.id });
    const kid2 = await ok('POST', '/tasks', { title: 'Kind 2', project_id: project.id, parent_id: first.id });
    check('a new subtask leads its siblings', kid2.sort_order < kid1.sort_order, `${kid2.sort_order} < ${kid1.sort_order}`);

    // A drag renumbers a group back to 0..n-1, which is what keeps the negatives from mattering.
    const ids = (await ok('GET', `/tasks?project_id=${project.id}`)).filter((t) => !t.parent_id).map((t) => t.id);
    await ok('POST', '/tasks/reorder', { ids });
    const reordered = await ok('GET', `/tasks?project_id=${project.id}`);
    const tops = reordered.filter((t) => !t.parent_id);
    check(
      'a reorder renumbers the group to 0..n-1',
      tops.every((t, i) => t.sort_order === i) && JSON.stringify(tops.map((t) => t.id)) === JSON.stringify(ids),
      tops.map((t) => t.sort_order).join(','),
    );

    const bare = await ok('POST', '/tasks', { title: 'ohne Priorität', project_id: project.id });
    check('a create without priority takes the column default', bare.priority === 'mittel', String(bare.priority));
  }

  // ----------------------------------------------- a move re-places the task (WP-32 follow-up)
  // An ordinal means nothing outside its own list (the destination is 0..n-1, the source counts
  // down from 0), so a move re-places the task.
  console.log('\n== a move places the task, and undo puts the slot back (WP-32)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Umzug' });
    const from = await ok('POST', '/projects', { code: 'VON', name: 'Quelle', artist_id: artist.id });
    const to = await ok('POST', '/projects', { code: 'NACH', name: 'Ziel', artist_id: artist.id });

    // The destination is renumbered by a drag, so every row there sits at 0..n-1.
    const a = await ok('POST', '/tasks', { title: 'Ziel A', project_id: to.id });
    const b = await ok('POST', '/tasks', { title: 'Ziel B', project_id: to.id });
    await ok('POST', '/tasks/reorder', { ids: [a.id, b.id] });

    // …while the traveller comes from a list that only ever counted downwards.
    await ok('POST', '/tasks', { title: 'Quelle 1', project_id: from.id });
    const traveller = await ok('POST', '/tasks', { title: 'Reisende', project_id: from.id });
    check('the traveller carries a negative ordinal', traveller.sort_order < 0, String(traveller.sort_order));

    const moved = await ok('POST', `/tasks/${traveller.id}/move`, {
      artist_id: null,
      project_id: to.id,
      parent_id: null,
    });
    const order = (await ok('GET', `/tasks?project_id=${to.id}`)).map((t) => t.title);
    check(
      'a moved task lands at the head of its destination',
      order[0] === 'Reisende',
      order.join(' < '),
    );

    // The endpoint is its own undo: the captured placement has to restore the exact slot.
    const prior = moved.before.find((r) => r.id === traveller.id);
    check('the move reports the prior sort_order', prior.sort_order === traveller.sort_order, String(prior.sort_order));
    await ok('POST', `/tasks/${traveller.id}/move`, {
      artist_id: prior.artist_id,
      project_id: prior.project_id,
      parent_id: prior.parent_id,
      sort_order: prior.sort_order,
    });
    const back = (await ok('GET', `/tasks?project_id=${from.id}`)).find((t) => t.id === traveller.id);
    check('undo restores the exact ordinal', back.sort_order === traveller.sort_order, String(back.sort_order));

    const bad = await req('POST', `/tasks/${traveller.id}/move`, {
      artist_id: null,
      project_id: to.id,
      parent_id: null,
      sort_order: 'oben',
    });
    check('a non-integer sort_order is refused', bad.status === 400, String(bad.status));
  }

  // ------------------------------------------- readers that are not the task table (WP-32)
  // Archiv, .xlsx and the print sheets render listTasks output verbatim and span several lists,
  // where a per-list ordinal interleaves them by position-within-their-own-project.
  console.log('\n== ?order=due orders by deadline, not by the per-list ordinal (WP-32)');
  if (!skip(PAGE_ROUTES)) {
    const artist = await ok('POST', '/artists', { name: 'Fristen' });
    const p1 = await ok('POST', '/projects', { code: 'FR1', name: 'Früh', artist_id: artist.id });
    const p2 = await ok('POST', '/projects', { code: 'FR2', name: 'Spät', artist_id: artist.id });
    // The later deadline sits in the list whose ordinals are lower, so the two orderings disagree.
    await ok('POST', '/tasks', { title: 'in sechs Monaten', project_id: p1.id, due_date: '2027-02-01' });
    await ok('POST', '/tasks', { title: 'morgen', project_id: p2.id, due_date: '2026-08-11' });

    const byDue = (await ok('GET', `/tasks?resolved_artist_id=${artist.id}&order=due`)).map((t) => t.title);
    check('order=due puts the nearer deadline first', byDue[0] === 'morgen', byDue.join(' < '));

    const undated = await ok('POST', '/tasks', { title: 'ohne Datum', project_id: p1.id });
    const withNull = (await ok('GET', `/tasks?resolved_artist_id=${artist.id}&order=due`)).map((t) => t.title);
    check('…and a task without a deadline sorts last', withNull[withNull.length - 1] === 'ohne Datum', withNull.join(' < '));
    check('the undated task still led its own list on create', undated.sort_order < 0, String(undated.sort_order));

    const bogus = await req('GET', `/tasks?order=erfunden`);
    check('an unknown order is a 400, not a silent fallback', bogus.status === 400, String(bogus.status));
  }

  // ------------------------------------------------------ column scopes (WP-51, #58)
  // A task column's owner is spelled twice — `scope`, which lists filter on, and the FK, which the
  // cascade, trash and copy follow. One half without the other put the row where no list looks.
  console.log('\n== a column names its scope and its parent together (WP-51, #58)');
  if (!skip(NO_SCOPED_COLUMNS)) {
    const artist = await ok('POST', '/artists', { name: 'Spalten-Künstler' });
    const other = await ok('POST', '/artists', { name: 'Anderer Künstler' });
    const project = await ok('POST', '/projects', { artist_id: artist.id, name: 'Spalten-Projekt', code: 'S1' });

    const mine = await ok('POST', '/custom-columns', { name: 'Freigabe', type: 'text', scope: 'artist', artist_id: artist.id });
    check('an artist column is created with its parent', mine.scope === 'artist' && mine.artist_id === artist.id, JSON.stringify(mine));
    await ok('POST', '/custom-columns', { name: 'Fremd', type: 'text', scope: 'artist', artist_id: other.id });
    await ok('POST', '/custom-columns', { name: 'Projektspalte', type: 'text', scope: 'project', project_id: project.id });

    for (const [what, body] of [
      ['a scope with no parent', { name: 'X', type: 'text', scope: 'artist' }],
      ['a scope with the wrong parent', { name: 'X', type: 'text', scope: 'artist', project_id: project.id }],
      ['a parent with no scope', { name: 'X', type: 'text', artist_id: artist.id }],
      ['a global column carrying a parent', { name: 'X', type: 'text', scope: 'global', project_id: project.id }],
      ['an unknown scope', { name: 'X', type: 'text', scope: 'saison', artist_id: artist.id }],
    ]) {
      const r = await req('POST', '/custom-columns', body);
      check(`${what} is refused`, r.status === 400, `${r.status} ${JSON.stringify(r.body)}`);
    }

    // A PATCH moving one half is judged against the half already stored.
    const halfMove = await req('PATCH', `/custom-columns/${mine.id}`, { scope: 'project' });
    check('moving the scope without the parent is refused', halfMove.status === 400, String(halfMove.status));
    const stillMine = await ok('GET', `/custom-columns/${mine.id}`);
    check('…and the column is left where it was', stillMine.scope === 'artist' && stillMine.artist_id === artist.id, JSON.stringify(stillMine));
    const renamed = await ok('PATCH', `/custom-columns/${mine.id}`, { name: 'Freigabe' });
    check('an edit that touches neither half still goes through', renamed.name === 'Freigabe', JSON.stringify(renamed));

    // The list side: `?scope=artist` alone must not hand back every artist's columns.
    const loose = await req('GET', '/custom-columns?scope=artist');
    check('a scoped list without its parent is refused', loose.status === 400, String(loose.status));
    const names = (await ok('GET', `/custom-columns?scope=artist&artist_id=${artist.id}`)).map((c) => c.name);
    check('a scoped list returns only that parent’s columns', JSON.stringify(names) === JSON.stringify(['Freigabe']), names.join(', '));
    const globals = await ok('GET', '/custom-columns?scope=global');
    check(
      'the global list needs no parent and is where the built-ins live',
      globals.every((c) => c.scope === 'global') && globals.some((c) => c.key === 'status'),
      `${globals.length} rows`,
    );

    // The .xlsx assembles its columns per scope too, and fails silently. The artist arm reads
    // `resolved_artist_id`, which the artist page's export button sends (PGS-31).
    const headersOf = async (query) => {
      const res = await fetch(`${API}/export/tasks.xlsx${query}`);
      const wb = new ExcelJS.Workbook();
      // Type-layer casts: ExcelJS's types predate the generic `Buffer`, and type `Row.values` as
      // a union with the by-key object form.
      await wb.xlsx.load(/** @type {any} */ (Buffer.from(await res.arrayBuffer())));
      // No such sheet is the export broken outright, not a missing column: stop with the reason.
      const sheet = wb.getWorksheet('Aufgaben');
      if (!sheet) throw new Error(`Die .xlsx zu „${query}“ hat kein Blatt „Aufgaben“ (HTTP ${res.status})`);
      const header = /** @type {import('exceljs').CellValue[]} */ (sheet.getRow(1).values);
      return header.filter(Boolean).map(String);
    };
    const artistSheet = await headersOf(`?resolved_artist_id=${artist.id}`);
    check("the artist sheet carries that artist's columns", artistSheet.includes('Freigabe'), artistSheet.join(', '));
    check('…and not another artist’s', !artistSheet.includes('Fremd'), artistSheet.join(', '));
    check('…nor a project’s, which spans several on that page', !artistSheet.includes('Projektspalte'), artistSheet.join(', '));
    const projectSheet = await headersOf(`?project_id=${project.id}`);
    check('the project sheet carries the project column', projectSheet.includes('Projektspalte'), projectSheet.join(', '));
    check('…and not the artist’s', !projectSheet.includes('Freigabe'), projectSheet.join(', '));

    // …and the sheet shows what the *page* shows (WP-59), in both directions, since the override
    // map can depart from the season default either way.
    const dormant = await ok('POST', '/custom-columns', { name: 'Saisonweit', type: 'text', scope: 'global', enabled: 0 });
    check('a globally hidden column stays out of the sheet', !(await headersOf(`?project_id=${project.id}`)).includes('Saisonweit'));

    await ok('PATCH', `/projects/${project.id}`, {
      task_columns: { [`custom:${dormant.id}`]: true, 'custom:0': false },
    });
    const shown = await headersOf(`?project_id=${project.id}`);
    check('…until the page shows it', shown.includes('Saisonweit'), shown.join(', '));
    check('…and the fixed block is unaffected either way', shown.includes('Fällig') && shown.includes('Kommentar'), shown.join(', '));

    await ok('PATCH', `/artists/${artist.id}`, { task_columns: { [`custom:${mine.id}`]: false } });
    const hiddenHere = await headersOf(`?resolved_artist_id=${artist.id}`);
    check('a column the page hides is dropped from its sheet', !hiddenHere.includes('Freigabe'), hiddenHere.join(', '));
    // The override belongs to one entity, so the other page's sheet is untouched by it.
    check('…and only from that page’s', (await headersOf(`?project_id=${project.id}`)).includes('Saisonweit'));

    // Back to the season default, so the copy sections below start from the shared fixture.
    await ok('PATCH', `/artists/${artist.id}`, { task_columns: null });
    await ok('PATCH', `/projects/${project.id}`, { task_columns: null });
    await ok('DELETE', `/custom-columns/${dormant.id}`);
    const restored = await headersOf(`?resolved_artist_id=${artist.id}`);
    check('clearing the map puts the column back', restored.includes('Freigabe'), restored.join(', '));

    // The cascade follows the FK: deleting an artist costs its columns and its projects' columns.
    const deps = await ok('GET', `/artists/${artist.id}/dependents`);
    check('an artist counts its columns, its project’s included', deps.byType.column === 2, JSON.stringify(deps.byType));

    // The Papierkorb names the owner, so two „Freigabe" columns are told apart.
    await ok('DELETE', `/custom-columns/${mine.id}`);
    const trashed = (await ok('GET', '/deleted')).find((d) => d.type === 'column' && d.id === mine.id);
    check('a trashed artist column names its artist', trashed?.sublabel === 'Spalten-Künstler', JSON.stringify(trashed));
    await ok('POST', `/custom-columns/${mine.id}/restore`);
  }

  // ------------------------------------------------------------------ season copy (DBW-06)
  // Every child row is gated on the parent that *actually arrived*, not on the group flag:
  // `includeEvents` forces artists along but NOT projects, so a project's event stays behind.
  // Copying it anyway (DBW-06) is invisible until a foreign_key_check or an export.
  console.log('\n== season copy leaves no dangling rows (DBW-06)');
  if (!skip(SEASON_COPY)) {
    const artist = await ok('POST', '/artists', { name: 'Kopie' });
    const project = await ok('POST', '/projects', { artist_id: artist.id, name: 'Projekt', code: 'K1' });
    await ok('POST', '/events', { artist_id: artist.id, type: 'Auftritt', title: 'Termin am Künstler', start_at: '2026-09-01', all_day: 1 });
    await ok('POST', '/events', { project_id: project.id, type: 'Auftritt', title: 'Termin am Projekt', start_at: '2026-09-02', all_day: 1 });

    // Arranged before the copy: `layout` holds no user *content*, which makes it easy to forget
    // in COPY_COLS (WP-25).
    await ok('PATCH', `/artists/${artist.id}`, { layout: [{ key: 'kontakte', width: 'half' }] });
    await ok('PATCH', `/projects/${project.id}`, { layout: [{ key: 'termine', width: 'half' }] });

    // …and the page's task columns (WP-59), for the same reason.
    await ok('PATCH', `/artists/${artist.id}`, { task_columns: { priority: true } });
    await ok('PATCH', `/projects/${project.id}`, { task_columns: { due: false } });

    // A scoped column travels with its parent only if that parent arrived (WP-51, DBW-06). This
    // copy takes artists but not projects, so the pair splits.
    await ok('POST', '/custom-columns', { name: 'Kopie-Künstlerspalte', type: 'text', scope: 'artist', artist_id: artist.id });
    await ok('POST', '/custom-columns', { name: 'Kopie-Projektspalte', type: 'text', scope: 'project', project_id: project.id });

    // The projects arm: a project whose artist is in the Papierkorb is still live, and
    // `projects.artist_id` is NOT NULL, so copying it alone plants a row pointing at nothing.
    const trashedArtist = await ok('POST', '/artists', { name: 'Kopie-Papierkorb' });
    await ok('POST', '/projects', { artist_id: trashedArtist.id, name: 'Kopie-Waise', code: 'W1' });
    await ok('DELETE', `/artists/${trashedArtist.id}`);

    const season = await ok('POST', '/seasons', { label: 'Kopie ohne Projekte', copyFrom: 1, includeEvents: true });
    check('the copy reported no error', season.copyError === undefined, String(season.copyError));
    copyTarget = seasonFile(season.file);

    // A second copy, this one *with* projects, so the project half of the layout is reachable.
    const withProjects = await ok('POST', '/seasons', { label: 'Kopie mit Projekten', copyFrom: 1, includeProjects: true });
    check('the second copy reported no error', withProjects.copyError === undefined, String(withProjects.copyError));
    projectCopyTarget = seasonFile(withProjects.file);
  }

  // ------------------------------------------- season copy, season-level rows (WP-47)
  // Parentless rows travel with their groups: contacts with includeContacts, events with
  // includeEvents, and links with includeSettings (their placement lives in dashboard_layout).
  // Asserted on disk after the shutdown.
  console.log('\n== season copy carries season-level rows with their groups (WP-47)');
  if (!skip(SEASON_COPY)) {
    const seasonEvent = (await ok('GET', '/events?scope=season')).find((e) => e.title === 'Saison-Termin');
    await ok('POST', '/links', { event_id: seasonEvent.id, label: 'Dokument am Saison-Termin', url: 'https://e.org/termin' });

    const withGroups = await ok('POST', '/seasons', { label: 'Kopie Saison-Ebene', copyFrom: 1, includeContacts: true, includeEvents: true, includeSettings: true });
    check('the with-groups copy reported no error', withGroups.copyError === undefined, String(withGroups.copyError));
    seasonScopeCopy = seasonFile(withGroups.file);

    const withoutGroups = await ok('POST', '/seasons', { label: 'Kopie ohne Saison-Ebene', copyFrom: 1, includeArtists: true });
    check('the without-groups copy reported no error', withoutGroups.copyError === undefined, String(withoutGroups.copyError));
    seasonScopeBare = seasonFile(withoutGroups.file);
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
            .prepare('INSERT INTO tasks (page_id, parent_id, title, deleted_at, del_batch) VALUES (?, ?, ?, ?, ?)')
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

  // The season copies, on disk (DBW-06, WP-25/51/59, WP-47).
  if (!skip(SEASON_COPY, 'the copies, on disk')) {
    // A `null` here is this script's two-phase shape coming apart, never a product defect: say so.
    if (!copyTarget || !projectCopyTarget || !seasonScopeCopy || !seasonScopeBare) {
      throw new Error(
        `Eine Saison-Kopie wurde nie angelegt: ${JSON.stringify({ copyTarget, projectCopyTarget, seasonScopeCopy, seasonScopeBare })}`,
      );
    }

    // ------------------------------------------------------------------ the copy, on disk
    {
      const db = openDb(copyTarget, { readonly: true });
      const dangling = db.prepare('PRAGMA foreign_key_check').all();
      check('PRAGMA foreign_key_check is clean on the copy', dangling.length === 0, `${dangling.length} dangling`);
      check('projects were not copied', db.prepare('SELECT COUNT(*) c FROM projects').get().c === 0);
      const titles = db.prepare('SELECT title FROM events ORDER BY id').all().map((e) => e.title);
      check('the artist-owned event came over', titles.includes('Termin am Künstler'), titles.join(', '));
      check('the project-owned event stayed behind (DBW-06)', !titles.includes('Termin am Projekt'), titles.join(', '));
      const copied = db.prepare("SELECT layout, task_columns FROM artists WHERE name = 'Kopie'").get();
      check('the artist layout travelled with the copy (WP-25)', copied?.layout === '[{"key":"kontakte","width":"half"}]', String(copied?.layout));
      check('the artist task columns travelled with it (WP-59)', copied?.task_columns === '{"priority":true}', String(copied?.task_columns));

      // The scoped columns split like their parents (WP-51): artists came, projects did not.
      const col = (name) => db.prepare('SELECT * FROM custom_columns WHERE name = ?').get(name);
      const artistCol = col('Kopie-Künstlerspalte');
      check(
        'the artist column came with its artist',
        artistCol?.scope === 'artist' && artistCol.artist_id === db.prepare("SELECT id FROM artists WHERE name = 'Kopie'").get()?.id,
        JSON.stringify(artistCol),
      );
      check('the project column stayed behind with its project', col('Kopie-Projektspalte') === undefined);
      db.close();
    }

    // -------------------------------------------------- the project layout, in the second copy
    {
      const db = openDb(projectCopyTarget, { readonly: true });
      const copied = db.prepare("SELECT layout, task_columns FROM projects WHERE name = 'Projekt'").get();
      check('the project layout travelled with the copy (WP-25)', copied?.layout === '[{"key":"termine","width":"half"}]', String(copied?.layout));
      check('the project task columns travelled with it (WP-59)', copied?.task_columns === '{"due":false}', String(copied?.task_columns));
      const projectCol = db.prepare("SELECT * FROM custom_columns WHERE name = 'Kopie-Projektspalte'").get();
      check(
        'the project column came once its project did (WP-51)',
        projectCol?.scope === 'project' && projectCol.project_id === db.prepare("SELECT id FROM projects WHERE name = 'Projekt'").get()?.id,
        JSON.stringify(projectCol),
      );
      check(
        'a live project under a trashed artist stayed behind (DBW-06)',
        db.prepare("SELECT COUNT(*) c FROM projects WHERE name = 'Kopie-Waise'").get().c === 0,
      );
      const dangling = db.prepare('PRAGMA foreign_key_check').all();
      check('the copy with projects and both column scopes is free of dangling rows', dangling.length === 0, JSON.stringify(dangling.slice(0, 4)));
      db.close();
    }

    // ------------------------------------ season-level rows in the copies, on disk (WP-47)
    {
      const db = openDb(seasonScopeCopy, { readonly: true });
      check('foreign_key_check is clean on the season-scope copy', db.prepare('PRAGMA foreign_key_check').all().length === 0);
      const contact = db.prepare("SELECT * FROM contacts WHERE name = 'Saison-Kontakt'").get();
      check('the season contact travelled with includeContacts', contact != null && contact.artist_id === null && contact.project_id === null, JSON.stringify(contact));
      const event = db.prepare("SELECT * FROM events WHERE title = 'Saison-Termin'").get();
      check('the season event travelled with includeEvents', event != null && event.artist_id === null && event.project_id === null, JSON.stringify(event));
      const eventLink = db.prepare("SELECT * FROM links WHERE label = 'Dokument am Saison-Termin'").get();
      check('a link on the season event followed it', eventLink != null && eventLink.event_id === event?.id, JSON.stringify(eventLink));
      const seasonLink = db.prepare("SELECT * FROM links WHERE label = 'Saison-Dokument'").get();
      check('the parentless link rode the settings group', seasonLink != null, JSON.stringify(seasonLink));
      db.close();

      const bare = openDb(seasonScopeBare, { readonly: true });
      check('without its group the season contact stays behind', bare.prepare("SELECT COUNT(*) c FROM contacts WHERE name = 'Saison-Kontakt'").get().c === 0);
      check('…the season event stays behind', bare.prepare("SELECT COUNT(*) c FROM events WHERE title = 'Saison-Termin'").get().c === 0);
      check('…and without includeSettings the parentless link stays behind', bare.prepare("SELECT COUNT(*) c FROM links WHERE label = 'Saison-Dokument'").get().c === 0);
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

  // Raw SQL, exactly as a bulk importer writes: four levels, bypassing the transform.
  console.log('\n== a raw-SQL task tree is flattened at startup (SRV-11)');
  if (!skip(V1_CHAIN)) {
    {
      const db = openDb(seasonFile('auftakt.db'));
      const ins = db.prepare(
        `INSERT INTO tasks (title, status, parent_id, created_at, updated_at)
         VALUES (?, 'new', ?, datetime('now','localtime'), datetime('now','localtime'))`,
      );
      /**
       * The row each level hangs under: `null` for the root, the level before it after that.
       * @type {number | null}
       */
      let parent = null;
      deepTree = [];
      for (const level of ['Ebene 1', 'Ebene 2', 'Ebene 3', 'Ebene 4']) {
        parent = Number(ins.run(level, parent).lastInsertRowid);
        deepTree.push(parent);
      }
      db.close();
    }
    await startServer();
    await stopServer();
    {
      const db = openDb(seasonFile('auftakt.db'), { readonly: true });
      const parentOf = (id) => db.prepare('SELECT parent_id FROM tasks WHERE id = ?').get(id).parent_id;
      const [root, l2, l3, l4] = deepTree;
      check('a raw-SQL 4-level tree is flattened at startup', [parentOf(l2), parentOf(l3), parentOf(l4)].every((p) => p === root), `${parentOf(l2)}/${parentOf(l3)}/${parentOf(l4)} vs root ${root}`);
      check('the root itself keeps no parent', parentOf(root) === null, String(parentOf(root)));
      const deep = db.prepare(
        `SELECT COUNT(*) c FROM tasks t JOIN tasks p ON p.id = t.parent_id WHERE p.parent_id IS NOT NULL`,
      ).get().c;
      check('no task is deeper than one level anywhere', deep === 0, `${deep} too deep`);
      db.close();
    }
  }

  // Idempotence: a second boot must lift nothing and change nothing.
  console.log('\n== the flatten migration is idempotent');
  if (!skip(V1_CHAIN)) {
    const snapshot = () => {
      const db = openDb(seasonFile('auftakt.db'), { readonly: true });
      const rows = JSON.stringify(db.prepare('SELECT id, parent_id FROM tasks ORDER BY id').all());
      db.close();
      return rows;
    };
    const before = snapshot();
    await startServer();
    await stopServer();
    check('a second launch leaves the tree untouched', snapshot() === before);
  }

  // `links.notes` (WP-26) is an ensureColumn, but `migrateLinksSectionParent` *rebuilds* the
  // table from a column list without it — order-dependent, and the wrong order silently drops
  // the column on a database that jumps both versions. Plant a pre-WP-S links table, boot once.
  console.log('\n== a pre-WP-S links table gains section_id *and* notes (WP-26)');
  if (!skip(V1_CHAIN)) {
    const db = openDb(seasonFile('auftakt.db'));
    db.exec(`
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
      INSERT INTO links (id, task_id, label, url, category, sort_order)
        VALUES (1, ${deepTree[0]}, 'Altdokument', 'https://e.org/a', 'technik', 3);
    `);
    db.close();

    await startServer();
    await stopServer();

    const db2 = openDb(seasonFile('auftakt.db'), { readonly: true });
    const cols = db2.prepare('PRAGMA table_info(links)').all().map((c) => c.name);
    check('the section_id rebuild ran', cols.includes('section_id'), cols.join(','));
    check('…and notes survived it', cols.includes('notes'), cols.join(','));
    const row = db2.prepare('SELECT * FROM links WHERE id = 1').get();
    check(
      'the pre-existing row came through intact',
      row?.label === 'Altdokument' && row?.category === 'technik' && row?.sort_order === 3,
      JSON.stringify(row),
    );
    check('a row written before the column reads NULL, not ""', row?.notes === null, String(row?.notes));
    db2.close();
  }

  // WP-25's fallback rests on NULL meaning "never arranged": an upgraded database reads NULL,
  // not '', or every existing page shows an *empty* layout instead of its template.
  console.log('\n== a pre-WP-25 database gains the layout column, reading NULL');
  if (!skip(V1_CHAIN)) {
    const db = openDb(seasonFile('auftakt.db'));
    db.exec(`
      ALTER TABLE artists DROP COLUMN layout;
      ALTER TABLE projects DROP COLUMN layout;
    `);
    db.close();

    await startServer();
    await stopServer();

    const db2 = openDb(seasonFile('auftakt.db'), { readonly: true });
    for (const table of ['artists', 'projects']) {
      const cols = db2.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      check(`${table}.layout was re-added`, cols.includes('layout'), cols.join(','));
      const row = db2.prepare(`SELECT layout FROM ${table} LIMIT 1`).get();
      check(`a ${table} row from before the column reads NULL, not ""`, row?.layout === null, String(row?.layout));
    }
    db2.close();
  }

  // The season-scope rebuilds (WP-47): a legacy "exactly one parent" CHECK relaxes to "<= 1",
  // keeping every row and every index (DROP TABLE takes them down). idx_links_section lives
  // outside SCHEMA, so only the rebuild can bring it back.
  console.log('\n== legacy parent CHECKs relax to the season scope (WP-47)');
  if (!skip(V1_CHAIN)) {
    const db = openDb(seasonFile('auftakt.db'));
    // node:sqlite enforces FKs by default; the drops below need them off, like the migration.
    pragma(db, 'foreign_keys = OFF');
    db.exec(`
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
      INSERT INTO contacts (id, artist_id, name, role, sort_order)
        VALUES (1, (SELECT id FROM artists WHERE deleted_at IS NULL LIMIT 1), 'Altkontakt', 'Technik', 2);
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
      INSERT INTO events (id, artist_id, type, title, start_at, all_day, sort_order)
        VALUES (1, (SELECT id FROM artists WHERE deleted_at IS NULL LIMIT 1), 'Auftritt', 'Alttermin', '2026-05-01', 1, 4);
      DROP TABLE links;
      CREATE TABLE links (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        event_id   INTEGER REFERENCES events(id),
        task_id    INTEGER REFERENCES tasks(id),
        section_id INTEGER REFERENCES custom_sections(id),
        label      TEXT NOT NULL,
        url        TEXT,
        color      TEXT,
        category   TEXT,
        notes      TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        deleted_at TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) + (event_id IS NOT NULL) + (task_id IS NOT NULL) + (section_id IS NOT NULL) = 1)
      );
      INSERT INTO links (id, task_id, label, url, category, notes, sort_order)
        VALUES (1, ${deepTree[0]}, 'Altdokument II', 'https://e.org/b', 'technik', 'Notiz', 5);
    `);
    db.close();

    await startServer();
    await stopServer();

    const db2 = openDb(seasonFile('auftakt.db'), { readonly: true });
    for (const table of ['contacts', 'events', 'links']) {
      const sql = db2.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
      check(`${table}: the CHECK now allows season-level rows`, sql.includes('<= 1'), sql);
    }
    const contact = db2.prepare('SELECT * FROM contacts WHERE id = 1').get();
    check('the planted contact came through intact', contact?.name === 'Altkontakt' && contact?.role === 'Technik' && contact?.sort_order === 2, JSON.stringify(contact));
    const event = db2.prepare('SELECT * FROM events WHERE id = 1').get();
    check('the planted event came through intact', event?.title === 'Alttermin' && event?.all_day === 1 && event?.sort_order === 4, JSON.stringify(event));
    const link = db2.prepare('SELECT * FROM links WHERE id = 1').get();
    check('the planted link came through intact', link?.label === 'Altdokument II' && link?.notes === 'Notiz' && link?.sort_order === 5, JSON.stringify(link));
    const indexes = db2.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all().map((r) => r.name);
    for (const idx of ['idx_contacts_artist', 'idx_contacts_project', 'idx_events_artist', 'idx_events_project', 'idx_events_start', 'idx_links_parents', 'idx_links_section']) {
      check(`${idx} survives the rebuild`, indexes.includes(idx), indexes.join(','));
    }
    check('the rebuilds left no dangling rows', db2.prepare('PRAGMA foreign_key_check').all().length === 0);
    db2.close();
  }

  // The column-scope rebuild (WP-51): a pre-artist-scope row whose `scope` names a parent it
  // lacks is normalised by its FK on the way in, or the CHECK would fail the whole open.
  console.log('\n== a legacy custom_columns gains the artist scope (WP-51)');
  if (!skip(V1_CHAIN)) {
    const db = openDb(seasonFile('auftakt.db'));
    pragma(db, 'foreign_keys = OFF');
    db.exec(`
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
      INSERT INTO custom_columns (id, name, type, scope, project_id, icon, sort_order)
        VALUES (901, 'Altspalte', 'text', 'global', NULL, '📎', 7);
      INSERT INTO custom_columns (id, name, type, scope, project_id, sort_order)
        VALUES (902, 'Altprojektspalte', 'text', 'project',
                (SELECT id FROM projects WHERE deleted_at IS NULL LIMIT 1), 8);
      -- The straggler: project-scoped, no project. Legal before WP-51, and invisible in every
      -- list, because each one binds the scope and the parent id together.
      INSERT INTO custom_columns (id, name, type, scope, project_id, sort_order)
        VALUES (903, 'Heimatlose Spalte', 'text', 'project', NULL, 9);
      -- Its mirror: global, but carrying a project. Equally legal before WP-51 and equally
      -- CHECK-failing now — but this one is *visible*, on the Übersicht and every artist page, so
      -- the direction of the fix is the assertion below: the stray parent is dropped, rather than
      -- the scope rewritten to follow it into a single project and out of sight.
      INSERT INTO custom_columns (id, name, type, scope, project_id, sort_order)
        VALUES (904, 'Spalte mit Fremdeltern', 'text', 'global',
                (SELECT id FROM projects WHERE deleted_at IS NULL LIMIT 1), 10);
    `);
    db.close();

    await startServer();
    await stopServer();

    const db2 = openDb(seasonFile('auftakt.db'), { readonly: true });
    const sql = db2.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'custom_columns'").get().sql;
    check('the scope/parent CHECK is installed', sql.includes("scope = 'artist'"), sql);
    check('artist_id is there to hang a column on', sql.includes('artist_id'), sql);
    const row = (id) => db2.prepare('SELECT * FROM custom_columns WHERE id = ?').get(id);
    check('the plain global column came through intact', row(901)?.name === 'Altspalte' && row(901)?.icon === '📎' && row(901)?.sort_order === 7, JSON.stringify(row(901)));
    check('the project column kept its parent', row(902)?.scope === 'project' && row(902)?.project_id != null, JSON.stringify(row(902)));
    check('the straggler is normalised rather than dropped', row(903)?.name === 'Heimatlose Spalte' && row(903)?.scope === 'global', JSON.stringify(row(903)));
    check(
      'the mirror row keeps the scope it is visible under, and loses the stray parent',
      row(904)?.scope === 'global' && row(904)?.project_id === null,
      JSON.stringify(row(904)),
    );
    const builtins = db2.prepare("SELECT COUNT(*) c FROM custom_columns WHERE kind = 'builtin'").get().c;
    check('the built-ins are back after the table was replaced', builtins > 0, `${builtins} built-ins`);
    check('the column rebuild left no dangling rows', db2.prepare('PRAGMA foreign_key_check').all().length === 0);
    db2.close();
  }

  // The same legacy rows down the other path (WP-51): copySeasonData reads the source raw
  // (unmigrated) into a target with the CHECK, so a mismatched row would abort the copy between
  // groups — artists but no tasks. Planted in a season file never opened as the active one.
  console.log('\n== a copy from a legacy season normalises instead of aborting (WP-51)');
  if (!skip(SEASON_COPY)) {
    await startServer();
    const src = await ok('POST', '/seasons', { label: 'Alt-Quelle' });
    const pin = { 'x-auftakt-season': String(src.id) };
    await ok('POST', '/artists', { name: 'Alt-Künstler' }, pin);
    // Copied *after* the columns, so its arrival is what proves the copy ran past them.
    await ok('POST', '/tasks', { title: 'Aufgabe nach den Spalten' }, pin);
    await stopServer();

    // Roll its custom_columns back to the pre-WP-51 shape; nothing re-migrates a non-default file.
    const old = openDb(seasonFile(src.file));
    pragma(old, 'foreign_keys = OFF');
    old.exec(`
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
      INSERT INTO custom_columns (id, name, type, scope, project_id, sort_order)
        VALUES (911, 'Alt-Spalte mit Fremdeltern', 'text', 'global', 4242, 1);
      INSERT INTO custom_columns (id, name, type, scope, project_id, sort_order)
        VALUES (912, 'Alt-Spalte ohne Eltern', 'text', 'project', NULL, 2);
    `);
    old.close();

    await startServer();
    const copy = await ok('POST', '/seasons', {
      label: 'Kopie der Alt-Quelle',
      copyFrom: src.id,
      includeArtists: true,
      includeTasks: true, // forces the columns group along
    });
    check('the copy from a legacy season reported no error', copy.copyError === undefined, String(copy.copyError));
    await stopServer();

    const db3 = openDb(seasonFile(copy.file), { readonly: true });
    const col = (name) => db3.prepare('SELECT * FROM custom_columns WHERE name = ?').get(name);
    const global = (c) => c?.scope === 'global' && c.artist_id === null && c.project_id === null;
    check('the mirror row came over as the global column it was displayed as', global(col('Alt-Spalte mit Fremdeltern')), JSON.stringify(col('Alt-Spalte mit Fremdeltern')));
    check('the straggler came over rather than being dropped', global(col('Alt-Spalte ohne Eltern')), JSON.stringify(col('Alt-Spalte ohne Eltern')));
    const titles = db3.prepare('SELECT title FROM tasks').all().map((t) => t.title);
    check('the copy ran past the column group', titles.includes('Aufgabe nach den Spalten'), titles.join(', '));
    check('the copy from a legacy season left no dangling rows', db3.prepare('PRAGMA foreign_key_check').all().length === 0);
    db3.close();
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

    // …and a copy carries the bytes whatever groups were ticked: the reference lives in Markdown.
    /** @type {any} */
    let copied = null;
    if (!skip(SEASON_COPY, 'eine kopierte Saison bringt ihre Bilder mit')) {
      copied = await ok('POST', '/seasons', { label: 'Kopie mit Bildern', copyFrom: 1, includeArtists: true });
      const inCopy = await fetch(`${API}${imgPath}?season=${copied.id}`);
      check('eine kopierte Saison bringt ihre Bilder mit', inCopy.status === 200, String(inCopy.status));
    }

    await stopServer();

    const db4 = openDb(seasonFile('auftakt.db'), { readonly: true });
    check('die doppelt hochgeladene Datei liegt einmal auf der Platte', db4.prepare('SELECT COUNT(*) c FROM images').get().c === 1, JSON.stringify(db4.prepare('SELECT COUNT(*) c FROM images').get()));
    db4.close();
    if (!skip(SEASON_COPY, 'das Token überlebt die Kopie; eine Saison ohne Bildertabelle lässt sich kopieren')) {
      const db5 = openDb(seasonFile(copied.file), { readonly: true });
      const copiedRow = db5.prepare('SELECT token, byte_size FROM images').get();
      check('das Token überlebt die Kopie unverändert', copiedRow?.token === up.token, JSON.stringify(copiedRow));
      db5.close();

      // A pre-WP-37 season file has no `images` table — the only thing the copy's try/catch may
      // swallow, around the read alone. Faked by dropping the table.
      const db6 = openDb(seasonFile('auftakt.db'));
      db6.exec('DROP TABLE images');
      db6.close();
      await startServer();
      const fromLegacy = await req('POST', '/seasons', {
        label: 'Kopie einer Saison ohne Bildertabelle',
        copyFrom: 1,
        includeArtists: true,
      });
      check('eine Saison ohne Bildertabelle lässt sich kopieren', fromLegacy.status === 201, `${fromLegacy.status} ${JSON.stringify(fromLegacy.body)}`);
      await stopServer();
    }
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
    check('…without converting it again', !readdirSync(dataDir).some((f) => f.includes('pre-core-v2')), readdirSync(dataDir).join(', '));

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

    // The copy reads a fixed column list, so a newer source would arrive silently shorn.
    if (!skip(SEASON_COPY, 'a copy from a newer season is refused too')) {
      const copyAttempt = await req('POST', '/seasons', {
        label: 'Kopie aus der Zukunft',
        copyFrom: future.id,
        includeArtists: true,
      });
      check('a copy from a newer season is refused too', /Datenformat/.test(copyAttempt.body?.copyError ?? ''), String(copyAttempt.body?.copyError));
    }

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
} catch (err) {
  check('run completed', false, String(err));
  if (serverLog.read()) console.log(serverLog.read().slice(-900));
  await stopServer();
}

console.log(count.failures === 0 ? '\n✓ alles ok' : `\n✗ ${count.failures} Fehler`);
if (skipped > 0) console.log(`  ${count.checks} Prüfungen gelaufen, ${skipped} Abschnitte übersprungen (Generation 2, siehe „skip")`);
process.exit(count.failures === 0 ? 0 : 1);
