/**
 * Regression guard for the paths that only exist once a browser has laid the page out: boots the
 * real stack against the demo dataset and drives it with Chromium.
 *
 *   npm run check:browser
 *
 * Not part of `npm run check`, which must run on any machine: this needs a browser binary and a
 * free :5317. CI runs it as its own `browser` job. It **rebuilds `.demo`**, and refuses to start
 * while :5317 or :4325 is taken.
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
 *   check-browser/config.mjs     the ports, the run tag, the three waits that are decisions
 *   check-browser/report.mjs     one `check()` for all fifteen files, so one total comes out
 *   check-browser/stack.mjs      the demo stack and the JSON round trip to it
 *   check-browser/browser.mjs    Chromium, its windows, and every locator helper
 *   check-browser/bridge.mjs     the preload bridge, stubbed to record instead of act
 *   check-browser/probes.mjs     what a case asks the page about itself
 *   check-browser/pdf.mjs        reading a `page.pdf()` back
 *   check-browser/fixtures.mjs   the type of what crosses a scenario file's boundary
 *   check-browser/cases/*.mjs    the assertions — fifteen files, one per surface, covering areas A–AX
 */
import { requireFreePorts } from './lib/ports.mjs';
import { FIXTURE, PORT, RUN } from './check-browser/config.mjs';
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

/**
 * Every assertion a green run makes, exactly — the one source of truth for the count; prose points
 * here instead of repeating it. Adding or removing a case moves this constant.
 */
const EXPECTED_CHECKS = 672;

// ---------------------------------------------------------------------------- the run

/*
 * Refuse to run while anything holds either port, **before the stack is spawned**: spawning is
 * already destructive (`demo:seed` `rmSync`s `.demo`), and a running `npm run demo` would be left
 * answering from a deleted inode. Both address families — see `lib/ports.mjs`.
 */
await requireFreePorts(
  [PORT, 5317],
  (port, host) =>
    `FAIL  Port ${port} ist belegt (${host}) — vermutlich ein laufendes \`npm run demo\` oder\n` +
    `      ein übrig gebliebener Server. Dieser Lauf würde dessen Datenbank neu aufbauen.\n` +
    `      Beenden mit:  lsof -ti tcp:4325 -ti tcp:5317 | xargs kill\n` +
    `      (das -i muss wiederholt werden — macOS' lsof liest das zweite tcp: sonst als Datei)`,
);
startStack();
await waitForStack();
const registry = await assertDemo();
const HOME = registry.activeId; // the demo's own default season; every case returns to it

console.log(`\ndemo auf :${PORT}, Saison ${HOME} — ${registry.seasons.length} Saisons\n`);

/** @type {import('playwright-core').Browser | null} */
let browser = null;

/**
 * Every request a case has parked, so `finally` can release them before the browser closes — a
 * throw between hold and release leaves one parked. Releasing a settled hold is a no-op.
 * @type {Array<{ release: (v?: unknown) => void }>}
 */
const heldRoutes = [];

async function makeSeason(what, copy = false) {
  const body = { label: `${FIXTURE} ${RUN} ${what}` };
  if (copy) {
    Object.assign(body, {
      copyFrom: HOME,
      includeArtists: true,
      includeContacts: true,
      includeEvents: true,
      includeProjects: true,
      includeTasks: true,
      includeColumns: true,
      includeSettings: true,
    });
  }
  const { status, body: season } = await send('POST', '/seasons', body);
  if (status !== 201) throw new Error(`Saison „${what}“ nicht angelegt: ${JSON.stringify(season)}`);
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
 * The project sheet's page-break fixture: one project whose open tasks fall into two status
 * groups, the first sized so the second group's header lands on a page boundary. Built over the
 * API into a fresh season, not into `demo.ts`: the geometry must be predictable — nothing that
 * wraps, and every line height an explicit Tailwind value, so a tuned count survives CI fonts.
 * The project carries **no status**, or its pill would share the colour the case finds the
 * „In Progress" heading by.
 */
async function fillPageBreakFixture(seasonId) {
  const q = scoped(seasonId);
  // Never the literals: headings, colours and values are the Status column's options.
  const columns = await api(q('/custom-columns'));
  const status = columns.find((c) => c.kind === 'builtin' && c.key === 'status');
  const open = JSON.parse(status?.options ?? '[]').filter((o) => !o.done);
  if (open.length < 2) throw new Error(`Statusspalte hat keine zwei offenen Optionen: ${status?.options}`);

  const artist = (await send('POST', q('/artists'), { name: 'Druckbogen', color: '#0b5fe9' })).body;
  const project = (
    await send('POST', q('/projects'), { artist_id: artist.id, code: 'DB1', name: 'Seitenumbruch' })
  ).body;
  const add = (title, value) => send('POST', q('/tasks'), { project_id: project.id, title, status: value });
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
  return { seasonId, project, resize };
}

try {
  const { browser: chrome, context } = await launch();
  browser = chrome;

  const data = await makeSeason('Daten', true);
  // Every fixture season is taken **here**, before any case has written: the counts the cases
  // assert are facts of the demo as seeded (docs/VERIFYING.md), and a copy taken later inherits
  // an earlier case's writes — e.g. case F's task and case H's „Nachtrag" on project 2.
  //
  // I and J: the delete („3 Aufgaben" for project 2, „14" for artist 3) and the reorder.
  const trash = await makeSeason('Löschen', true);
  const sorted = await makeSeason('Reihenfolge', true);
  // N: prints demo rows with one changed (project 1 loses its status pill).
  const sheets = await makeSeason('Bögen', true);
  // L2 (#175): disposable — its deletes are never undone.
  const menuToast = await makeSeason('Menü-Toast', true);
  // N2: **not** a copy — a task list of a tuned length (`fillPageBreakFixture`).
  const printed = await makeSeason('Druck');
  // O–R2 rewrite settings, from the seeded values („eine Regel: Status", four event types).
  const config = await makeSeason('Einstellungen', true);
  // X–Z write in the subtask tree („1/3" live children, „4 Unteraufgaben"). W writes nothing.
  const subtree = await makeSeason('Unteraufgaben', true);
  // AA–AC type into project 2's description and task 30's comment, the notes the demo plants for
  // this (docs/VERIFYING.md, „a short, plain note to colour and un-colour").
  const toolbox = await makeSeason('Werkzeugleiste', true);
  // AD–AG: pictures — a different season from `toolbox`, whose offsets a picture would move.
  const pictures = await makeSeason('Bilder', true);
  // AJ–AK: **not** a copy — the archive boundary is legible only when the list is their three rows.
  const agedSeason = await makeSeason('Grenze');
  // AL–AO: project-scoped columns on project 2, whose three open tasks have empty `custom_values`,
  // so no poll can be satisfied by a value the demo planted.
  const columnsSeason = await makeSeason('Typen', true);
  // AP, AS on `#/`: its content is cross-season (`seasons.json`), so this buys only a card to edit
  // and `labels` to rename. **Not** a copy: AP needs the empty-season card.
  const landingSeason = await makeSeason('Startseite');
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
    makeSeason,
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
    pageBreak,
  };

  // The run, in order — load-bearing, not alphabetical: `records` builds the scope `reorder` works
  // in, `toolbox` the note helpers `images` reuses, `archive` the row reader `columns` reuses.
  // Moving a line here is changing the gate.
  /**
   * One area — then close the windows it left behind (#178): every open page multiplies each
   * write's broadcast refetch, which then lands inside a later case's gesture. Safe because pages
   * never cross a file boundary (docs/VERIFYING.md, „A window left open costs every later case").
   */
  const area = async (run) => {
    await run(fixtures);
    for (const page of context.pages()) await page.close().catch(() => {});
  };

  await area(runSeasons);
  await area(runTasks);
  await area(runRecords);
  await area(runRender);
  await area(runSettings);
  await area(runKeyboard);
  await area(runElectron);
  await area(runAnnouncements);
  await area(runSubtasks);
  await area(runToolbox);
  await area(runImages);
  await area(runArchive);
  await area(runColumns);
  await area(runLanding);
  await area(runReorder);

  // Only on a green run: a failed `check()` may have short-circuited the rest of its case.
  if (count.failures === 0) pin(EXPECTED_CHECKS);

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
  // Sweep every fixture season, including leftovers of a killed earlier run.
  const reg = await api('/seasons').catch(() => ({ seasons: [] }));
  for (const s of reg.seasons ?? []) {
    if (s.label?.startsWith(FIXTURE) && s.id !== reg.activeId) {
      await send('DELETE', `/seasons/${s.id}`).catch(() => {});
    }
  }
}

await shutdown(count.failures === 0 ? 0 : 1);