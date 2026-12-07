/**
 * Regression guard for the paths that only exist once a browser has laid the page out: boots the
 * real stack against the demo dataset and drives it with Chromium.
 *
 *   npm run check:browser
 *   CHECK_BROWSER_SERVE=built CHECK_BROWSER_PORT=4361 npm run check:browser -- --only tree,moves
 *
 * Not part of `npm run check`, which must run on any machine: this needs a browser binary and a
 * free :5317. CI runs it as its own `browser` job. It **rebuilds `.demo`**, and refuses to start
 * while :5317 or :4325 is taken. The second line is the dev-only built mode (`config.mjs`): one
 * port of your choosing, its own `.demo-<port>`, beside a running `npm run demo`. `--only` runs a
 * subset, plus the files whose helpers it reads; a subset is never held to `EXPECTED_CHECKS`.
 *
 * The proof that it bites: revert `client/src/main.tsx`'s focus listener to `handleFocus(true)`
 * (the #54 latch) and case A fails — it asserts the *second* focus refetches.
 *
 * Every wait and selector in `check-browser/` is a trap out of `docs/VERIFYING.md`, which stays the
 * specification: a new trap is written down there first and encoded here second.
 *
 * This file is the runner only — port refusal, stack, fixture seasons, the ordered areas, summary
 * and teardown (docs/DECISIONS.md „Die sechs Gates teilen sich eine Harness, und das Browser-Gate
 * ist fünfzehn Dateien"). Everything it drives lives beside it:
 *
 *   check-browser/config.mjs     the ports, the serve mode, the run tag, the waits that are decisions
 *   check-browser/report.mjs     one `check()` for every scenario file, so one total comes out
 *   check-browser/stack.mjs      the demo stack and the JSON round trip to it
 *   check-browser/browser.mjs    Chromium, its windows, and every locator and gesture helper
 *   check-browser/bridge.mjs     the preload bridge, stubbed to record instead of act
 *   check-browser/probes.mjs     what a case asks the page about itself
 *   check-browser/pdf.mjs        reading a `page.pdf()` back
 *   check-browser/fixtures.mjs   the type of what crosses a scenario file's boundary
 *   check-browser/cases/*.mjs    the assertions — one file per surface, in `SCENARIOS` below
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireFreePorts } from './lib/ports.mjs';
import { BUILT, FIXTURE, PORT, RUN, UI } from './check-browser/config.mjs';
import { check, count, pin } from './check-browser/report.mjs';
import { api, assertDemo, scoped, send, shutdown, stackLog, startStack, waitForStack } from './check-browser/stack.mjs';
import { launch, reloadedSurfaces, reopenedPopovers } from './check-browser/browser.mjs';
import { runSeasons } from './check-browser/cases/seasons.mjs';
import { runTasks } from './check-browser/cases/tasks.mjs';
import { runRecords } from './check-browser/cases/records.mjs';
import { runRender } from './check-browser/cases/render.mjs';
import { runSettings } from './check-browser/cases/settings.mjs';
import { runKeyboard } from './check-browser/cases/keyboard.mjs';
import { runElectron } from './check-browser/cases/electron.mjs';
import { runAnnouncements } from './check-browser/cases/announcements.mjs';
import { runSubtasks } from './check-browser/cases/subtasks.mjs';
import { runToolbox } from './check-browser/cases/toolbox.mjs';
import { runImages } from './check-browser/cases/images.mjs';
import { runArchive } from './check-browser/cases/archive.mjs';
import { runColumns } from './check-browser/cases/columns.mjs';
import { runLanding } from './check-browser/cases/landing.mjs';
import { runReorder } from './check-browser/cases/reorder.mjs';
import { runRoutes } from './check-browser/cases/routes.mjs';
import { runTree } from './check-browser/cases/tree.mjs';
import { runGrid } from './check-browser/cases/grid.mjs';
import { runTemplates } from './check-browser/cases/templates.mjs';
import { runMoves } from './check-browser/cases/moves.mjs';
import { runTransfer } from './check-browser/cases/transfer.mjs';
import { runTrash } from './check-browser/cases/trash.mjs';

/**
 * The run, in order — load-bearing, not alphabetical: the fixture seasons are taken before any file
 * runs, the carried files run before the new gesture files so a fragile one cannot hide them, and
 * helpers are handed strictly forwards (`needs`: `records` builds the scope `reorder` works in,
 * `subtasks` and `toolbox` the note helpers `images` reuses, `archive` the row reader `columns`
 * reuses). Moving a line here is changing the gate.
 *
 * `checks` is the file's exact assertion count on a green run, the one place it is written down;
 * their sum is `EXPECTED_CHECKS`. `null` until the file's cases are final — a full run then cannot
 * pin, and says which file still owes its number.
 *
 * @type {Array<{ name: string, run: (f: import('./check-browser/fixtures.mjs').Fixtures) => Promise<void>, checks: number | null, needs?: string[] }>}
 */
const SCENARIOS = [
  { name: 'seasons', run: runSeasons, checks: null },
  { name: 'tasks', run: runTasks, checks: null },
  { name: 'records', run: runRecords, checks: null },
  { name: 'render', run: runRender, checks: null },
  { name: 'settings', run: runSettings, checks: null },
  { name: 'keyboard', run: runKeyboard, checks: null },
  { name: 'electron', run: runElectron, checks: null },
  { name: 'announcements', run: runAnnouncements, checks: null },
  { name: 'subtasks', run: runSubtasks, checks: null },
  { name: 'toolbox', run: runToolbox, checks: null, needs: ['subtasks'] },
  { name: 'images', run: runImages, checks: null, needs: ['subtasks', 'toolbox'] },
  { name: 'archive', run: runArchive, checks: null, needs: ['toolbox'] },
  { name: 'columns', run: runColumns, checks: null, needs: ['archive'] },
  { name: 'landing', run: runLanding, checks: null },
  { name: 'reorder', run: runReorder, checks: null, needs: ['records'] },
  { name: 'routes', run: runRoutes, checks: null },
  { name: 'tree', run: runTree, checks: null },
  { name: 'grid', run: runGrid, checks: null },
  { name: 'templates', run: runTemplates, checks: null },
  { name: 'moves', run: runMoves, checks: null },
  { name: 'transfer', run: runTransfer, checks: null },
  { name: 'trash', run: runTrash, checks: null },
];

/** Every assertion a green full run makes, exactly — the sum of the per-file counts above. */
const EXPECTED_CHECKS = SCENARIOS.every((x) => x.checks !== null)
  ? SCENARIOS.reduce((n, x) => n + (x.checks ?? 0), 0)
  : null;

/** `--only a,b` / `--only=a,b`: those files, plus what they `need`, in run order. `null` = all. */
function onlyArg() {
  const at = process.argv.findIndex((a) => a === '--only' || a.startsWith('--only='));
  if (at < 0) return null;
  const raw = process.argv[at].includes('=') ? process.argv[at].split('=')[1] : process.argv[at + 1];
  const names = String(raw ?? '').split(',').map((n) => n.trim().replace(/\.mjs$/, '')).filter(Boolean);
  const unknown = names.filter((n) => !SCENARIOS.some((x) => x.name === n));
  if (!names.length || unknown.length) {
    console.error(
      `FAIL  --only kennt ${unknown.length ? `„${unknown.join(', ')}“ nicht` : 'keine Datei'} — ` +
        `möglich: ${SCENARIOS.map((x) => x.name).join(', ')}`,
    );
    process.exit(1);
  }
  const wanted = new Set();
  const add = (n) => {
    if (wanted.has(n)) return;
    wanted.add(n);
    for (const need of SCENARIOS.find((x) => x.name === n)?.needs ?? []) add(need);
  };
  names.forEach(add);
  return wanted;
}
const only = onlyArg();
const selected = only ? SCENARIOS.filter((x) => only.has(x.name)) : SCENARIOS;

// ---------------------------------------------------------------------------- the run

/*
 * Refuse to run while anything holds the ports, **before the stack is spawned**: spawning is
 * already destructive (the seed `rmSync`s the demo dir), and a running `npm run demo` would be left
 * answering from a deleted inode. Both address families — see `lib/ports.mjs`.
 */
await requireFreePorts(BUILT ? [PORT] : [PORT, 5317], (port, host) =>
  BUILT
    ? `FAIL  Port ${port} ist belegt (${host}) — einen anderen CHECK_BROWSER_PORT wählen.`
    : `FAIL  Port ${port} ist belegt (${host}) — vermutlich ein laufendes \`npm run demo\` oder\n` +
      `      ein übrig gebliebener Server. Dieser Lauf würde dessen Datenbank neu aufbauen.\n` +
      `      Beenden mit:  lsof -ti tcp:4325 -ti tcp:5317 | xargs kill\n` +
      `      (das -i muss wiederholt werden — macOS' lsof liest das zweite tcp: sonst als Datei)\n` +
      `      Daneben laufen geht nur im built-Modus: CHECK_BROWSER_SERVE=built CHECK_BROWSER_PORT=<n>`,
);
startStack();
await waitForStack();
const registry = await assertDemo();
const HOME = registry.activeId; // the demo's own default season; every case returns to it

console.log(
  `\ndemo auf ${UI}${BUILT ? ' (gebauter Client)' : ''}, Saison ${HOME} — ${registry.seasons.length} Saisons` +
    (only ? `\nnur: ${selected.map((x) => x.name).join(', ')}` : '') +
    '\n',
);

/** @type {import('playwright-core').Browser | null} */
let browser = null;

/**
 * Every request a case has parked, so `finally` can release them before the browser closes — a
 * throw between hold and release leaves one parked. Releasing a settled hold is a no-op.
 * @type {Array<{ release: (v?: unknown) => void }>}
 */
const heldRoutes = [];

/** Where HOME is exported once, for every clone; dropped in `finally`. */
const cloneDir = mkdtempSync(join(tmpdir(), 'auftakt-browser-'));
const homeFile = join(cloneDir, 'home.db');
let homeExported = false;

/** A fixture season with nothing in it but its root page. */
async function emptySeason(what) {
  const { status, body: season } = await send('POST', '/seasons', { label: `${FIXTURE} ${RUN} ${what}` });
  if (status !== 201) throw new Error(`Saison „${what}“ nicht angelegt: ${JSON.stringify(season)}`);
  return season;
}

/**
 * A fixture season holding HOME as seeded, ids and all, by export → import — never `copyFrom`,
 * which v2 ignores (and whose copies got fresh ids and only open tasks). The clone carries the
 * Papierkorb, the archive and the orphan too. Its root page is renamed to the label: it still
 * says „Demofest 2026" after the import (trap 12).
 */
async function cloneSeason(what) {
  if (!homeExported) {
    const out = await send('POST', `/backup/export?season=${HOME}`, { path: homeFile });
    if (out.status !== 200) throw new Error(`Export von Saison ${HOME} fehlgeschlagen: ${JSON.stringify(out.body)}`);
    homeExported = true;
  }
  const season = await emptySeason(what);
  const q = scoped(season.id);
  const imported = await send('POST', q('/backup/import'), { path: homeFile });
  if (imported.status !== 200) throw new Error(`Klon „${what}“ nicht importiert: ${JSON.stringify(imported.body)}`);
  const root = (await api(q('/pages'))).find?.((p) => p.parent_id === null);
  if (!root) throw new Error(`Klon „${what}“ hat keine Wurzelseite`);
  const renamed = await send('PATCH', q(`/pages/${root.id}`), { name: season.label });
  if (renamed.status !== 200) throw new Error(`Klon „${what}“: Wurzel nicht umbenannt: ${JSON.stringify(renamed.body)}`);
  return season;
}

/**
 * How many tasks the first status group starts with, and the lengths case N2 tries around it —
 * symmetric, because the page boundary can drift either way (a Chromium metric, a line of sheet
 * chrome). Nearest first, so the normal run stops at 0.
 */
const PAGE_BREAK_FIRST = 56;
const PAGE_BREAK_TRIES = [0, 1, -1, 2, -2, 3, -3];

/**
 * The Projekt sheet's page-break fixture: one Projekt page under the root whose open tasks fall
 * into two status groups, the first sized so the second group's header lands on a page boundary.
 * Built over the API into an empty season, not into `demo.ts`: the geometry must be predictable —
 * nothing that wraps, and every line height an explicit Tailwind value, so a tuned count survives
 * CI fonts. The page carries **no status**, or its pill would share the colour the case finds the
 * „In Progress" heading by.
 */
async function fillPageBreakFixture(seasonId) {
  const q = scoped(seasonId);
  // Never the literals: headings, colours and values are the Status column's options.
  const columns = await api(q('/custom-columns'));
  const status = columns.find((c) => c.kind === 'builtin' && c.key === 'status');
  const open = JSON.parse(status?.options ?? '[]').filter((o) => !o.done);
  if (open.length < 2) throw new Error(`Statusspalte hat keine zwei offenen Optionen: ${status?.options}`);
  const projekt = (await api(q('/types'))).find?.((t) => t.key === 'projekt');
  const root = (await api(q('/pages'))).find?.((p) => p.parent_id === null);
  if (!projekt || !root) throw new Error('Druck-Saison: Typ „projekt“ oder Wurzelseite fehlt');

  const page = (
    await send('POST', q('/pages'), { type_id: projekt.id, parent_id: root.id, name: 'Seitenumbruch', code: 'DB1', color: '#0b5fe9' })
  ).body;
  const add = (title, value) => send('POST', q('/tasks'), { page_id: page.id, title, status: value });
  /** @type {number[]} */
  const firstGroup = [];
  for (let i = 0; i < PAGE_BREAK_FIRST; i++) {
    firstGroup.push((await add(`Aufgabe ${String(i + 1).padStart(2, '0')}`, open[0].value)).body.id);
  }
  // The group under test is small: a header stranded above six rows is the shape the customer met.
  for (let i = 0; i < 6; i++) await add(`Nachlauf ${i + 1}`, open[1].value);

  /** Take the first group to exactly `n` rows; shrinking is a soft delete, as the sheet filters. */
  const resize = async (n) => {
    while (firstGroup.length > n) {
      await send('DELETE', q(`/tasks/${firstGroup.pop()}`));
    }
    while (firstGroup.length < n) {
      firstGroup.push((await add(`Aufgabe ${String(firstGroup.length + 1).padStart(2, '0')}`, open[0].value)).body.id);
    }
    return firstGroup.length;
  };
  return { seasonId, page, resize };
}

try {
  const { browser: chrome, context } = await launch();
  browser = chrome;

  // Every fixture season is taken **here**, before any case has written: the counts the cases
  // assert are facts of the demo as seeded (docs/VERIFYING.md), and a clone taken later inherits
  // an earlier case's writes.
  const data = await cloneSeason('Daten');
  // I and J: the delete and the reorder.
  const trash = await cloneSeason('Löschen');
  const sorted = await cloneSeason('Reihenfolge');
  // N: prints demo rows with one changed (page 1 loses its status pill).
  const sheets = await cloneSeason('Bögen');
  // L2 (#175): disposable — its deletes are never undone.
  const menuToast = await cloneSeason('Menü-Toast');
  // N2: **not** a clone — a task list of a tuned length (`fillPageBreakFixture`).
  const printed = await emptySeason('Druck');
  // O–R3 rewrite settings, from the seeded values.
  const config = await cloneSeason('Einstellungen');
  // X–Z write in the subtask tree. W writes nothing.
  const subtree = await cloneSeason('Unteraufgaben');
  // AA–AC type into page 2's notes and task 30's comment, the notes the demo plants for this.
  const toolbox = await cloneSeason('Werkzeugleiste');
  // AD–AG: pictures — a different season from `toolbox`, whose offsets a picture would move.
  const pictures = await cloneSeason('Bilder');
  // AJ–AK: **not** a clone — the archive boundary is legible only when the list is their rows.
  const agedSeason = await emptySeason('Grenze');
  // AL–AO: the typed columns, on page 2, whose open tasks have empty `custom_values`.
  const columnsSeason = await cloneSeason('Typen');
  // AP, AS on `#/saisons`: its content is cross-season, so this buys only a card to edit and
  // `labels` to rename. **Not** a clone: AP needs the empty-season card.
  const landingSeason = await emptySeason('Startseite');
  // The page-tree files, one clone each, so their writes never meet.
  const treeSeason = await cloneSeason('Baum');
  const gridSeason = await cloneSeason('Raster');
  const templatesSeason = await cloneSeason('Vorlagen');
  const movesSeason = await cloneSeason('Verschieben');
  const trashSeason = await cloneSeason('Papierkorb');
  // BO–BR: two clones, so a transfer finds every id on both sides.
  const quelle = await cloneSeason('Quelle');
  const ziel = await cloneSeason('Ziel');
  const pageBreak = await fillPageBreakFixture(printed.id);

  /**
   * Everything that crosses a scenario file's boundary. Handed only *forwards*: the prologue's
   * seasons and browser handles, plus helpers an area adds for a later one (`Object.assign` at the
   * foot of `records`, `subtasks`, `toolbox` and `archive`).
   */
  const fixtures = {
    registry,
    browser,
    chrome,
    context,
    HOME,
    heldRoutes,
    cloneSeason,
    emptySeason,
    PAGE_BREAK_FIRST,
    PAGE_BREAK_TRIES,
    data,
    trash,
    sorted,
    sheets,
    menuToast,
    printed,
    config,
    subtree,
    toolbox,
    pictures,
    agedSeason,
    columnsSeason,
    landingSeason,
    treeSeason,
    gridSeason,
    templatesSeason,
    movesSeason,
    trashSeason,
    quelle,
    ziel,
    pageBreak,
  };

  /** What each file asserted, for the summary — and for writing its `checks` line. */
  /** @type {Array<{ name: string, checks: number, expected: number | null }>} */
  const tally = [];

  /**
   * One file. A throw is caught here and counted as a failed check, so one crashing file does not
   * hide the ones after it; the run still fails. Then close what it left behind (#178): every open
   * window multiplies each write's broadcast refetch, which then lands inside a later case's
   * gesture — safe because pages never cross a file boundary (docs/VERIFYING.md, „A window left
   * open costs every later case"). A thrown file can also leave a context of its own and a parked
   * request, so those go too.
   */
  const area = async ({ name, run, checks }) => {
    const before = count.checks;
    try {
      await run(fixtures);
    } catch (err) {
      check(`${name}.mjs ran to its end`, false, (err instanceof Error ? err.message : String(err)).split('\n')[0]);
    } finally {
      for (const page of context.pages()) await page.close().catch(() => {});
      for (const other of chrome.contexts()) if (other !== context) await other.close().catch(() => {});
      for (const held of heldRoutes.splice(0)) held.release();
    }
    tally.push({ name, checks: count.checks - before, expected: checks });
  };

  for (const scenario of selected) await area(scenario);

  console.log(
    `\nPrüfungen je Datei: ${tally
      .map((t) => `${t.name} ${t.checks}${t.expected === null ? ' (offen)' : t.checks === t.expected ? '' : ` (erwartet ${t.expected})`}`)
      .join(' · ')}`,
  );

  // Only on a green full run: a failed `check()` may have short-circuited the rest of its case,
  // and a subset is never held to the total.
  if (count.failures === 0 && !only) {
    if (EXPECTED_CHECKS === null) {
      check(
        'every scenario file has its count in SCENARIOS',
        false,
        `noch offen: ${SCENARIOS.filter((x) => x.checks === null).map((x) => x.name).join(', ')}`,
      );
    } else pin(EXPECTED_CHECKS);
  }

  console.log(
    `\n${count.failures ? `✗ ${count.failures} Fehler` : '✓ alles ok'} (${count.checks} Prüfungen)` +
      (reloadedSurfaces
        ? ` — ${reloadedSurfaces}× neu geladen, weil ein Editor nicht zuging (siehe ⚠ oben)`
        : '') +
      (reopenedPopovers
        ? ` — ${reopenedPopovers}× ein Pillenmenü erneut geöffnet, weil ein Scroll es zuschlug (siehe ⚠ oben)`
        : ''),
  );
} catch (err) {
  check('run completed', false, err instanceof Error ? err.message : String(err));
  if (stackLog.read()) console.error(`\n--- Stack-Ausgabe (Ende) ---\n${stackLog.read().slice(-2000)}`);
} finally {
  for (const held of heldRoutes) held.release();
  if (browser) await browser.close();
  rmSync(cloneDir, { recursive: true, force: true });
  // Sweep every fixture season, including leftovers of a killed earlier run.
  const reg = await api('/seasons').catch(() => ({ seasons: [] }));
  for (const s of reg.seasons ?? []) {
    if (s.label?.startsWith(FIXTURE) && s.id !== reg.activeId) {
      await send('DELETE', `/seasons/${s.id}`).catch(() => {});
    }
  }
}

await shutdown(count.failures === 0 ? 0 : 1);