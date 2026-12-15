/** BO–BR · across seasons: „Neue Saison“ with pages, page/Bereich/item transfers, the moved-out batch, two windows */

import {
  captureDragPayload,
  chip,
  clickIfThere,
  dropPayload,
  gone,
  gotoPage,
  leaveEditMode,
  menuItem,
  noToasts,
  open,
  openBereichMenu,
  openPageMenu,
  openRowMove,
  pageView,
  pin,
  ready,
  seasonPin,
  shown,
  tile,
  toast,
  topDialog,
  treeRow,
  unfoldDone,
  until,
} from '../browser.mjs';
import { FIXTURE, RUN } from '../config.mjs';
import { check } from '../report.mjs';
import { api, jsonOr, layoutOf, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runTransfer(fixtures) {
  const { context, HOME, heldRoutes, quelle, ziel } = fixtures;
  const Q = scoped(quelle.id);
  const Z = scoped(ziel.id);
  /** @returns {Promise<any[]>} */
  const list = async (q, what) => {
    const r = await api(q(`/${what}`));
    return Array.isArray(r) ? r : [];
  };
  const status = async (path) => (await send('GET', path)).status;
  /** The Status column's first open value — what a copied task starts on. */
  const firstOpen = async (q) => {
    const col = (await list(q, 'custom-columns')).find((c) => c.kind === 'builtin' && c.key === 'status');
    return JSON.parse(col?.options ?? '[]').find((o) => !o.done)?.value;
  };
  const isFresh = (t, open) => t.status === open && t.due_date === null;
  /** Ids a season has under one name — a transfer's arrival is the id that was not there before. */
  const pageIds = async (q, name) => (await list(q, 'pages')).filter((p) => p.name === name).map((p) => p.id);
  /** How many Bereiche of page `id` carry `title`, Gruppen included — a clone already has one of each. */
  const titled = async (q, id, title) => {
    const flat = (bs) => bs.flatMap((b) => [b, ...flat(b.children ?? [])]);
    return flat((await layoutOf(q, id))?.layout ?? []).filter((b) => b.title === title).length;
  };
  const transferDialog = (page) => page.locator('[data-transfer-dialog]');
  /** The dialog's summary once its target tree is in — `…` stands where a name is still loading. */
  const summaryFor = (page) =>
    until(
      () => page.locator('[data-summary]').innerText().catch(() => ''),
      (t) => t.includes(ziel.label) && !t.includes('…'),
    );
  /** Open the transfer dialog from a menu panel and aim it at Ziel (trap 14: never the default). */
  const aimAtZiel = async (page, panel, mode) => {
    if (!panel || !(await clickIfThere(menuItem(panel, `${mode}-season`)))) return false;
    if (!(await shown(transferDialog(page)))) return false;
    return clickIfThere(page.locator(`[data-target-season="${ziel.id}"]`));
  };
  /** Every `POST /api/transfer` a window sends, with the season it ran in. */
  const transfers = (page) => {
    /** @type {any[]} */
    const seen = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/transfer') {
        seen.push({ body: jsonOr(r.postData()), season: r.headers()['x-auftakt-season'] });
      }
    });
    return seen;
  };
  const hash = (page) => page.evaluate(() => location.hash).catch(() => '');
  /** What a drag that never started hands on: nothing, which a drop target refuses. */
  const carried = (p) => p ?? { types: [], data: {} };

  // ======================================================================== BO · Neue Saison
  //
  // First, while Quelle is still as cloned: it is the source of the picks. „Anlegen & wechseln"
  // also makes the new season the default, so HOME is activated again straight after.
  console.log('\nBO · Neue Saison mit Seiten');
  const n = await open(context, '/');
  await pin(n, quelle.id);
  const bystander = await open(context, '/');
  await pin(bystander, quelle.id);

  /** The dialog's own read of the source tree, held so its loading state is on screen (trap 18). */
  const isTree = (u) => u.pathname === '/api/pages';
  /** @type {(v?: unknown) => void} */
  let releaseTree = () => {};
  const treeHeld = new Promise((r) => (releaseTree = r));
  heldRoutes.push({ release: releaseTree });
  const holdTree = async (route) => {
    if (route.request().method() === 'GET') await treeHeld;
    await route.continue().catch(() => {});
  };
  await n.route(isTree, holdTree);

  const openNewSeason = async (page) => {
    if (!(await clickIfThere(page.locator('button[title$="wechseln"]')))) return false;
    if (!(await clickIfThere(page.locator('[data-new-season]')))) return false;
    return shown(page.locator('[data-new-season-dialog]'));
  };
  check('BO: the switcher opens „Neue Saison“', await openNewSeason(n));
  const create = n.locator('[data-create-season]');
  check(
    'BO: while the source tree loads, the picks say so and „Anlegen“ waits (trap 18)',
    (await shown(n.locator('[data-season-pages-loading]'))) && (await create.isDisabled().catch(() => false)),
  );
  releaseTree();
  check(
    '…and once it is in, the pages are listed and „Anlegen“ is free',
    (await shown(n.locator('[data-season-pages]'))) &&
      (await gone(n.locator('[data-season-pages-loading]'))) &&
      (await until(() => create.isEnabled().catch(() => false), (v) => !!v, 5000)),
  );
  await n.unroute(isTree, holdTree);

  check(
    'BO: the setup comes from this window’s season',
    (await n.locator('[data-setup-from]').inputValue().catch(() => '')) === String(quelle.id),
  );
  const typeNames = (await list(Q, 'types')).map((t) => t.name);
  const typesRow = await n.locator('[data-setup-preview] [data-setup-row="Typen & Vorlagen"]').innerText().catch(() => '');
  check(
    '…and its preview names every type it will carry',
    typeNames.length > 0 && typeNames.every((name) => typesRow.includes(name)),
    `${typesRow.replace(/\n/g, ' ')} — erwartet ${typeNames.join(', ')}`,
  );

  // 21 with its child 2, and 4 without its parent 22 — which lands directly under the root.
  const newLabel = `${FIXTURE} ${RUN} Neue Saison`;
  await n.locator('[data-season-name]').fill(newLabel);
  await clickIfThere(topDialog(n).getByRole('button', { name: 'Keine', exact: true }));
  for (const id of [21, 2, 4]) await n.locator(`[data-season-page="${id}"]`).check().catch(() => {});
  const pickRow = (id) => n.locator('[data-season-pages] label').filter({ has: n.locator(`[data-season-page="${id}"]`) });
  check(
    'BO: a page picked without its parent says it lands under the root, one picked with it does not',
    (await shown(pickRow(4).locator('[data-rehomed]'))) && (await pickRow(2).locator('[data-rehomed]').count()) === 0,
  );
  await n.locator('[data-new-season-dialog] [data-include="openTasks"]').check().catch(() => {});
  await n.locator('[data-new-season-dialog] [data-include="links"]').uncheck().catch(() => {});
  // The last clause is the pages'; the one before it names the setup's „Dokument-Kategorien“.
  const plan = (await n.locator('[data-new-season-dialog] [data-summary]').innerText().catch(() => '')).split(' · ').pop() ?? '';
  check(
    'BO: the summary counts the picks by type and follows the include options',
    /^3 Seiten \(1 Künstler, 2 Projekte\) mit /.test(plan) && /offene Aufgaben?/.test(plan) && !/Dokument/.test(plan),
    plan,
  );

  await clickIfThere(create);
  const made = await until(
    async () => (await api('/seasons')).seasons?.find((s) => s.label === newLabel),
    (v) => !!v,
  );
  const repinned = await until(() => seasonPin(n).catch(() => null), (v) => v === String(made?.id), 15_000);
  await ready(n).catch(() => {});
  const nChip = await chip(n).catch(() => '');
  check(
    'BO: „Anlegen & wechseln“ repins this window to the new season',
    !!made && repinned === String(made.id) && nChip === newLabel,
    `Pin ${repinned}, Chip „${nChip}“`,
  );
  check(
    '…and only this one: a second window stays on its season',
    (await seasonPin(bystander)) === String(quelle.id) && (await chip(bystander).catch(() => '')) === quelle.label,
  );
  await send('POST', `/seasons/${HOME}/activate`);

  if (made) {
    const S = scoped(made.id);
    const pages = await list(S, 'pages');
    const root = pages.find((p) => p.parent_id === null);
    const byName = (name) => pages.find((p) => p.name === name);
    const nord = byName('Nordlicht Quartett');
    check(
      'BO: the new season holds the picks under its root — a child under its picked parent, an orphaned pick at the top',
      pages.length === 4 &&
        nord?.parent_id === root?.id &&
        byName('Schulworkshop')?.parent_id === nord?.id &&
        byName('Radio-Session')?.parent_id === root?.id,
      pages.map((p) => `${p.id}:${p.name}<${p.parent_id}`).join(' '),
    );
    const sOpen = await firstOpen(S);
    const src = (await list(Q, 'tasks')).filter((t) => [21, 2, 4].includes(t.page_id) && t.status !== 'done');
    const got = await list(S, 'tasks');
    check(
      'BO: its tasks are the open ones, fresh — first open status, no due date',
      got.length > 0 &&
        got.length === src.length &&
        src.every((t) => got.some((g) => g.title === t.title)) &&
        got.every((t) => isFresh(t, sOpen)),
      got.map((t) => `${t.title} [${t.status}, ${t.due_date}]`).join(' · '),
    );
    const contacts = (await list(S, 'contacts')).length;
    const links = (await list(S, 'links')).length;
    check('…contacts came, documents did not — as ticked', contacts === 2 && links === 0, `Kontakte ${contacts}, Dokumente ${links}`);
  } else {
    check('BO: the new season exists', false, newLabel);
  }

  // Its card on „Saisons" counts pages per type, in type order and by that season's own plural —
  // no tile for the root's type, none for a type without pages there.
  /** @returns {Promise<string[]>} „<n> <label>" per tile of a season's card. */
  const cardTiles = (id) =>
    n
      .locator(`[data-season-card="${id}"] [data-stat]`)
      .evaluateAll((els) => els.map((el) => `${el.firstElementChild?.textContent ?? ''} ${el.lastElementChild?.textContent ?? ''}`))
      .catch(() => []);
  const NS = scoped(made?.id ?? 0);
  const sTypes = (await list(NS, 'types')).map((t) => t.plural).join(', ');
  await n.evaluate(() => (location.hash = '#/saisons')).catch(() => {});
  const newCard = await until(() => cardTiles(made?.id), (t) => t.length > 0 && !t.some((x) => x.startsWith('–')));
  check(
    'BO: its card on „Saisons“ counts the pages per type in type order, without the root’s type or an empty one',
    newCard.slice(0, -1).join(' · ') === '1 Künstler · 2 Projekte' && /^\d+ Offene Aufgaben$/.test(newCard.at(-1) ?? ''),
    `${newCard.join(' · ')} — Typen: ${sTypes}`,
  );
  const projekt = (await list(NS, 'types')).find((t) => t.key === 'projekt');
  await send('PATCH', NS(`/types/${projekt?.id ?? 0}`), { plural: 'Produktionen' });
  await n.reload().catch(() => {});
  await ready(n).catch(() => {});
  const renamedCard = await until(() => cardTiles(made?.id), (t) => t.includes('2 Produktionen'));
  const homeCard = await cardTiles(HOME);
  check(
    '…and a plural renamed in that season is its card’s word, and only its card’s',
    renamedCard.includes('2 Produktionen') && homeCard.some((t) => t.endsWith(' Projekte')),
    `${renamedCard.join(' · ')} | Heimsaison: ${homeCard.join(' · ')}`,
  );

  // copyError: the response is the real one with the failure added, so the season really exists
  // for „Hier bleiben" to leave alone.
  const failedLabel = `${FIXTURE} ${RUN} Kopierfehler`;
  const isCreate = (u) => u.pathname === '/api/seasons';
  const amendCreate = async (route) => {
    if (route.request().method() !== 'POST') return route.continue().catch(() => {});
    const res = await route.fetch();
    const body = await res.json().catch(() => ({}));
    await route.fulfill({ response: res, json: { ...body, copyError: 'database is locked', copyStep: 'setup' } });
  };
  const f = await open(context, '/');
  await pin(f, quelle.id);
  await f.route(isCreate, amendCreate);
  if (await openNewSeason(f)) {
    await f.locator('[data-season-name]').fill(failedLabel);
    await clickIfThere(topDialog(f).getByRole('button', { name: 'Keine', exact: true }));
    await until(() => f.locator('[data-create-season]').isEnabled().catch(() => false), (v) => !!v, 10_000);
    await clickIfThere(f.locator('[data-create-season]'));
  }
  const copyError = await f.locator('[data-copy-error]').innerText({ timeout: 10_000 }).catch(() => '');
  check(
    'BO: a copy that failed after the season was made says which step',
    copyError.includes(failedLabel) && copyError.includes('die Einrichtung ließ sich nicht übernehmen (database is locked)'),
    copyError,
  );
  await f.unroute(isCreate, amendCreate);
  const failedMade = (await api('/seasons')).seasons?.some((s) => s.label === failedLabel);
  await clickIfThere(topDialog(f).getByRole('button', { name: 'Hier bleiben' }));
  check(
    '…and „Hier bleiben“ leaves the window where it was, beside a season that does exist',
    !!failedMade &&
      (await gone(f.locator('[data-copy-error]'))) &&
      (await seasonPin(f)) === String(quelle.id) &&
      (await chip(f).catch(() => '')) === quelle.label,
  );
  for (const p of [n, bystander, f]) await p.close().catch(() => {});

  // ======================================================================== BP · nach Saison …
  //
  // Quelle and Ziel are clones, so every page has a twin: a page arrives under the page named like
  // its parent, an item on the page named like its own. B shows Ziel throughout; BR reads it.
  console.log('\nBP · Seite, Bereich und Eintrag in eine andere Saison');
  const a = await open(context, '/');
  await pin(a, quelle.id, '/p/1');
  const aTransfers = transfers(a);
  const b = await open(context, '/');
  await pin(b, ziel.id, '/p/21');

  // A page copy: the include options decide what comes; tasks arrive open and undated.
  const eroeffnungBefore = await pageIds(Z, 'Eröffnungskonzert');
  check('BP: page 1 is open in Quelle', await shown(pageView(a, 1)));
  await aimAtZiel(a, await openPageMenu(a), 'copy');
  check('BP: a page copy onto a parent that has its twin says it lands beside it', await shown(a.locator('[data-twin-notice]')));
  await a.locator('[data-transfer-dialog] [data-include="openTasks"]').check().catch(() => {});
  await a.locator('[data-transfer-dialog] [data-include="contacts"]').uncheck().catch(() => {});
  const copyPlan = await summaryFor(a);
  check(
    '…and the summary follows the include options',
    /1 Seite nach .* › Nordlicht Quartett mit /.test(copyPlan) && /offene Aufgaben?/.test(copyPlan) && !/Kontakt/.test(copyPlan),
    copyPlan,
  );
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  check('BP: the copy is announced', await shown(toast(a, /„Eröffnungskonzert“ nach .* kopiert/)));
  const copied = await until(
    async () => (await pageIds(Z, 'Eröffnungskonzert')).filter((id) => !eroeffnungBefore.includes(id)),
    (ids) => ids.length === 1,
  );
  const copyId = copied[0];
  if (copyId !== undefined) {
    const zOpen = await firstOpen(Z);
    const srcOpen = (await list(Q, 'tasks')).filter((t) => t.page_id === 1 && t.status !== 'done');
    const tasks = (await list(Z, 'tasks')).filter((t) => t.page_id === copyId);
    const on = async (q, what, id) => (await list(q, what)).filter((x) => x.page_id === id).length;
    const zContacts = await on(Z, 'contacts', copyId);
    const zLinks = await on(Z, 'links', copyId);
    const zEvents = await on(Z, 'events', copyId);
    const qLinks = await on(Q, 'links', 1);
    check(
      'BP: the copy holds the open tasks, fresh, and only what was ticked — never the Termine',
      tasks.length === srcOpen.length && tasks.every((t) => isFresh(t, zOpen)) && zContacts === 0 && zLinks === qLinks && zEvents === 0,
      `Aufgaben ${tasks.length}/${srcOpen.length} (${tasks.filter((t) => !isFresh(t, zOpen)).length} nicht frisch), ` +
        `Kontakte ${zContacts}, Dokumente ${zLinks}/${qLinks}, Termine ${zEvents}`,
    );
    check('…and Quelle keeps its page', (await status(Q('/pages/1'))) === 200 && (await shown(pageView(a, 1))));
    console.log('\nBR · das Fenster der anderen Saison');
    check('BR: a transfer in one window shows in the other season’s window, without a reload', await shown(treeRow(b, copyId)));
  } else {
    check('BP: the copy arrives in Ziel', false, `Seiten „Eröffnungskonzert“: ${eroeffnungBefore} → ${copied}`);
  }

  // A page move: everything goes, the archive too; the window leaves for the parent; undo by token.
  await gotoPage(a, 3);
  const before3 = (await list(Q, 'tasks')).filter((t) => t.page_id === 3);
  const archived3 = (await list(Q, 'tasks?scope=archive')).filter((t) => t.page_id === 3);
  const setlist = before3.find((t) => t.title === 'Setlist final freigeben');
  const hauptBefore = await pageIds(Z, 'Hauptkonzert');
  await aimAtZiel(a, await openPageMenu(a), 'move');
  check(
    'BP: „Verschieben nach Saison …“ opens in move mode',
    (await a.locator('[data-transfer-mode="move"]').getAttribute('aria-checked').catch(() => null)) === 'true',
  );
  const movePlan = await summaryFor(a);
  check(
    '…and its summary counts every task, the archived ones included',
    archived3.length > 0 && movePlan.includes(`${before3.length + archived3.length} Aufgaben (davon ${archived3.length} archiviert)`),
    movePlan,
  );
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  const moveToast = toast(a, /„Hauptkonzert“ nach .* verschoben/);
  check('BP: the move is announced', await shown(moveToast));
  // The toast's button has a six-second deadline (`toast`): only server reads before it.
  const moved = await until(
    async () => (await pageIds(Z, 'Hauptkonzert')).filter((id) => !hauptBefore.includes(id)),
    (ids) => ids.length === 1,
  );
  const movedSetlist = moved.length ? (await list(Z, 'tasks')).find((t) => t.page_id === moved[0] && t.title === setlist?.title) : undefined;
  check(
    '…the page left Quelle and arrived in Ziel with its tasks as they were',
    (await status(Q('/pages/3'))) === 404 &&
      moved.length === 1 &&
      !!movedSetlist &&
      movedSetlist.status === setlist?.status &&
      movedSetlist.due_date === setlist?.due_date,
    `neu ${moved}, Setlist ${JSON.stringify(movedSetlist && { s: movedSetlist.status, d: movedSetlist.due_date })}`,
  );
  check(
    '…and this window went to its parent, the page gone from its tree',
    (await hash(a)) === '#/p/22' && (await gone(treeRow(a, 3))),
    await hash(a),
  );
  check('BP: the toast undoes it — from the source window', await clickIfThere(moveToast.getByRole('button', { name: 'Rückgängig' })));
  const back3 = await until(() => status(Q('/pages/3')), (s) => s === 200);
  check(
    '…both halves: the page is back in Quelle and gone from Ziel',
    back3 === 200 &&
      (await shown(treeRow(a, 3))) &&
      (await until(() => pageIds(Z, 'Hauptkonzert'), (ids) => ids.length === hauptBefore.length)).length === hauptBefore.length,
  );

  // A Bereich move, from its ⋯ in edit mode. Kept: BQ restores it from the Papierkorb.
  await gotoPage(a, 1);
  const werbeBefore = await titled(Z, 1, 'Werbematerial');
  await aimAtZiel(a, await openBereichMenu(a, 'cs4'), 'move');
  check(
    'BP: a Bereich onto a page that has one of its kind says it comes as its own',
    await shown(a.locator('[data-transfer-dialog] [data-bereich-notice]')),
  );
  await summaryFor(a);
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  check('…the move is announced', await shown(toast(a, /Bereich „Werbematerial“ nach .* verschoben/)));
  const werbe = await until(() => titled(Z, 1, 'Werbematerial'), (k) => k === werbeBefore + 1);
  const zPlakat = (await list(Z, 'links')).filter((l) => l.page_id === 1 && l.label === 'Plakatmotiv (Druckdaten)').length;
  check(
    '…it left the page here and sits beside its twin in Ziel, with its document',
    (await gone(tile(a, 'cs4'))) && (await titled(Q, 1, 'Werbematerial')) === 0 && werbe === werbeBefore + 1 && zPlakat === 2,
    `Ziel: Werbematerial ×${werbe}, Plakatmotiv ×${zPlakat}`,
  );
  await leaveEditMode(a);

  // An item copy from the row's ⇄: a done task with a due date arrives open and undated.
  await gotoPage(a, 7);
  await unfoldDone(a); // task 29 is done, so it sits under the folded „Erledigt"
  const zOpen = await firstOpen(Z);
  const zDone = (await list(Z, 'tasks')).filter((t) => t.title === 'Programmtext eingereicht').map((t) => t.id);
  await aimAtZiel(a, await openRowMove(a, a.locator('tr[data-task-id="29"]')), 'copy');
  const itemPlan = await summaryFor(a);
  check('BP: the row’s ⇄ copies a task into a season', itemPlan.includes('Solo-Rezital — als offene Aufgabe ohne Fälligkeit'), itemPlan);
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  check('…announced', await shown(toast(a, /Aufgabe „Programmtext eingereicht“ nach .* kopiert/)));
  const copy29 = await until(
    async () => (await list(Z, 'tasks')).find((t) => t.title === 'Programmtext eingereicht' && !zDone.includes(t.id)),
    (v) => !!v,
  );
  const q29 = await api(Q('/tasks/29'));
  check(
    '…and arrives open and undated on the page named like its own; Quelle’s stays done',
    !!copy29 && isFresh(copy29, zOpen) && copy29.page_id === 7 && q29.status === 'done' && q29.due_date !== null,
    JSON.stringify(copy29 && { s: copy29.status, d: copy29.due_date, p: copy29.page_id }),
  );

  // A real 404: the task goes to the Papierkorb while its dialog is open.
  await aimAtZiel(a, await openRowMove(a, a.locator('tr[data-task-id="30"]')), 'copy');
  await summaryFor(a);
  await send('DELETE', Q('/tasks/30'));
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  const notFound = await a.locator('[data-transfer-problem="red"]').innerText({ timeout: 10_000 }).catch(() => '');
  check(
    'BP: a row gone since the dialog opened is refused in red, and the dialog stays',
    notFound.includes('Aufgabe „Saalbestuhlung klären“ ließ sich nicht übertragen. (Der Eintrag existiert nicht mehr.)') &&
      (await a.locator('[data-transfer-confirm]').isVisible().catch(() => false)),
    notFound,
  );
  await clickIfThere(topDialog(a).getByRole('button', { name: 'Abbrechen' }));

  // 409 and `sourceError` cannot be caused from the screen: the server's shapes, fulfilled.
  await gotoPage(a, 5);
  const isTransfer = (u) => u.pathname === '/api/transfer';
  const conflict = 'Auf der Seite liegen noch 2 Einträge für „Aufgaben“ — ohne einen solchen Bereich wären sie nicht mehr zu sehen.';
  const refuse = (route) => route.fulfill({ status: 409, json: { error: conflict } });
  await a.route(isTransfer, refuse);
  await aimAtZiel(a, await openPageMenu(a), 'move');
  await summaryFor(a);
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  const red = await a.locator('[data-transfer-problem="red"]').innerText({ timeout: 10_000 }).catch(() => '');
  check(
    'BP: a 409 shows the server’s sentence in red; the dialog stays and the window is back on the page',
    red.includes(conflict) && (await a.locator('[data-transfer-confirm]').isEnabled().catch(() => false)) && (await hash(a)) === '#/p/5',
    `${red} · ${await hash(a)}`,
  );
  await a.unroute(isTransfer, refuse);
  const bothSides = (route) =>
    route.fulfill({
      status: 201,
      json: { id: 999, key: null, created_bereich: null, created_types: [], created_columns: [], token: null, sourceError: 'database is locked' },
    });
  await a.route(isTransfer, bothSides);
  await clickIfThere(a.locator('[data-transfer-confirm]'));
  const amber = await a.locator('[data-transfer-problem="amber"]').innerText({ timeout: 10_000 }).catch(() => '');
  check(
    'BP: a move that arrived but stayed here says so in amber — no undo, only „Schließen“',
    /in beiden .* Rückgängig ist dafür nicht möglich/.test(amber) &&
      (await a.locator('[data-transfer-confirm]').count()) === 0 &&
      (await toast(a, /Klanginstallation/).count()) === 0 &&
      (await hash(a)) === '#/p/5',
    amber,
  );
  await a.unroute(isTransfer, bothSides);
  await clickIfThere(topDialog(a).getByRole('button', { name: 'Schließen' }));
  check(
    'BP: every dialog transfer ran in the source season, aimed at Ziel',
    aTransfers.length > 0 && aTransfers.every((t) => t.season === String(quelle.id) && t.body?.to?.season === ziel.id),
    aTransfers.map((t) => `${t.season}→${t.body?.to?.season}`).join(' '),
  );

  // ======================================================================== BQ · Verschoben nach …
  console.log('\nBQ · der Papierkorb-Eintrag einer Verschiebung');
  await a.goto(a.url().replace(/#.*$/, '#/papierkorb'));
  const movedOut = a.locator('[data-batch][data-reason="moved-out"]').filter({ hasText: 'Werbematerial' });
  check('BQ: the Bereich that went is one entry in Quelle’s Papierkorb', (await shown(movedOut)) && (await movedOut.count()) === 1);
  const movedLine = await movedOut.locator('[data-reason-line]').innerText().catch(() => '');
  check(
    '…saying where it went, and that a restore leaves the arrival there',
    movedLine.startsWith(`Verschoben nach ${ziel.label} am `) &&
      (await movedOut.innerText().catch(() => '')).includes(`die Übernahme in ${ziel.label} bleibt dort`),
    movedLine,
  );
  await clickIfThere(movedOut.locator('[data-restore]'));
  check('BQ: restoring it is announced', await shown(toast(a, /Bereich „Werbematerial“ wiederhergestellt/)));
  const restored = await until(() => titled(Q, 1, 'Werbematerial'), (k) => k === 1);
  check(
    '…it is back on its page here, with its document, and Ziel keeps its arrival',
    restored === 1 && (await status(Q('/links/11'))) === 200 && (await titled(Z, 1, 'Werbematerial')) === werbeBefore + 1 && (await gone(movedOut)),
  );

  // ======================================================================== BR · zwei Fenster
  //
  // Two Playwright pages share no drag session: A's dragstart payload is recorded and handed to
  // B's tree as a drop (trap 13). The real OS drag between windows is on the manual list.
  console.log('\nBR · zwischen zwei Fenstern ziehen');
  await gotoPage(a, 8);
  await gotoPage(b, 21);
  const bTransfers = transfers(b);
  const hint = (page) => page.locator('[data-drop-hint]').first().innerText({ timeout: 5000 }).catch(() => null);
  const row31 = a.locator('tr[data-task-id="31"]');
  const zTasks = async (title) => (await list(Z, 'tasks')).filter((t) => t.title === title && t.page_id === 8);
  const z31Before = (await zTasks('Teilnehmerliste finalisieren')).map((t) => t.id);
  const q31 = await api(Q('/tasks/31'));

  // BP and BQ leave toasts in `a` over these rows. Under one, the row's hover retries with scrolls
  // that carry the table sideways, so the press misses the ⠿ and nothing is dragged.
  await noToasts(a);
  const task = await captureDragPayload(a, row31);
  check(
    'BR: a row’s drag names its kind and season in the type list',
    !!task?.types.includes('application/x-auftakt-move-k-task') && task.types.includes(`application/x-auftakt-move-s-${quelle.id}`),
    JSON.stringify(task?.types),
  );
  const drop = await dropPayload(b, treeRow(b, 8), carried(task), { during: hint });
  check(
    'BR: on the other season’s tree the hint says it moves and Alt copies',
    drop.accepted && drop.taken && drop.during === `aus ${quelle.label} verschieben · mit Alt kopieren`,
    JSON.stringify(drop),
  );
  const sent = await until(async () => bTransfers[0], (v) => !!v, 5000);
  check(
    '…and the drop runs a transfer from Quelle onto that page in Ziel',
    sent?.season === String(quelle.id) &&
      sent?.body?.to?.season === ziel.id &&
      sent?.body?.to?.page_id === 8 &&
      sent?.body?.mode === 'move' &&
      sent?.body?.what?.id === 31,
    JSON.stringify(sent),
  );
  const dropToast = toast(b, /Aufgabe „Teilnehmerliste finalisieren“ nach .* verschoben/);
  check('BR: the target window announces it', await shown(dropToast));
  const z31 = await until(
    async () => (await zTasks('Teilnehmerliste finalisieren')).filter((t) => !z31Before.includes(t.id)),
    (v) => v.length === 1,
  );
  check(
    '…the row left Quelle’s window and arrived as it was',
    (await status(Q('/tasks/31'))) === 404 && z31[0]?.due_date === q31.due_date && z31[0]?.status === q31.status && (await gone(row31)),
  );
  check('BR: the toast undoes it — from the target window', await clickIfThere(dropToast.getByRole('button', { name: 'Rückgängig' })));
  check(
    '…and the row is back in Quelle’s window, gone from Ziel',
    (await until(() => status(Q('/tasks/31')), (s) => s === 200)) === 200 &&
      (await shown(row31)) &&
      (await until(() => zTasks('Teilnehmerliste finalisieren'), (v) => v.length === z31Before.length)).length === z31Before.length,
  );

  // Alt: a copy — the row stays where it is.
  const row32 = a.locator('tr[data-task-id="32"]');
  const z32Before = (await zTasks('Räume für Meisterkurs buchen')).map((t) => t.id);
  await noToasts(a);
  const copyDrop = await dropPayload(b, treeRow(b, 8), carried(await captureDragPayload(a, row32)), { alt: true, during: hint });
  check('BR: with Alt the hint says copy', copyDrop.taken && copyDrop.during === `aus ${quelle.label} kopieren`, JSON.stringify(copyDrop));
  const z32 = await until(
    async () => (await zTasks('Räume für Meisterkurs buchen')).filter((t) => !z32Before.includes(t.id)),
    (v) => v.length === 1,
  );
  check(
    '…the copy arrives open and undated, and the row stays in Quelle',
    z32.length === 1 && isFresh(z32[0], zOpen) && (await status(Q('/tasks/32'))) === 200 && (await row32.isVisible().catch(() => false)),
  );

  // A page by its header icon. The source learns that its page went to another season only from
  // its own refetch answering 404, whenever the drag's dragend arrives: that dragend says „move"
  // for a same-season window's drop too, where the page stays.
  /** The dragend the OS sends a drag source after a move into another window. */
  const endDrag = (icon) =>
    icon
      ?.evaluate((el) => {
        const dt = new DataTransfer();
        // Chromium ignores `dropEffect` writes on a constructed DataTransfer.
        Object.defineProperty(dt, 'dropEffect', { value: 'move' });
        el.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      })
      .catch(() => {});
  /** Whether `text` ever shows in the window from now on — a flash between two reads included. */
  const watchFor = async (page, text) => {
    const key = `sawText${Math.random().toString(36).slice(2)}`;
    await page.evaluate(
      ([k, t]) => {
        const w = /** @type {any} */ (window);
        w[k] = false;
        const look = () => {
          if (document.body.textContent?.includes(t)) w[k] = true;
        };
        new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
      },
      [key, text],
    );
    return () => page.evaluate((k) => /** @type {any} */ (window)[k], key).catch(() => null);
  };
  const leftToast = (page) => toast(page, /Diese Seite wurde verschoben oder gelöscht/);
  /**
   * Drags page `id` from A onto row `onto` of window `into`. A's dragend follows the drop at once,
   * or — `late` — only once A has left on its own. `landed` says whether the drop did its move,
   * `settled` waits for A's answer to it; what A shows is read once every request it made about the
   * page has its answer.
   */
  const pageDrag = async ({ id, into, onto, late = false, landed, settled }) => {
    await gone(leftToast(a));
    await gotoPage(a, id);
    const icon = await a.locator('[data-page-drag]').elementHandle().catch(() => null);
    const payload = await captureDragPayload(a, a.locator('[data-page-header]'), '[data-page-drag]');
    const missing = await watchFor(a, 'Seite nicht gefunden');
    const stale = await watchFor(a, 'nicht aktualisiert');
    const asking = new Set();
    const about = (r) => {
      const u = new URL(r.url());
      return u.pathname === `/api/pages/${id}` || (u.pathname === '/api/dashboard' && u.searchParams.get('page_id') === String(id));
    };
    const onAsk = (r) => about(r) && asking.add(r);
    const onAnswer = (r) => asking.delete(r);
    a.on('request', onAsk);
    a.on('requestfinished', onAnswer);
    a.on('requestfailed', onAnswer);
    const drop = await dropPayload(into, treeRow(into, onto), carried(payload));
    if (!late) await endDrag(icon);
    const moved = drop.taken && (await landed());
    if (late && (await shown(leftToast(a)))) await endDrag(icon);
    const seen = await settled();
    await until(async () => asking.size, (n) => n === 0);
    a.off('request', onAsk);
    a.off('requestfinished', onAnswer);
    a.off('requestfailed', onAnswer);
    return { moved, hash: await hash(a), seen, said: await leftToast(a).count(), missing: await missing(), stale: await stale() };
  };
  /** Onto Ziel's 23: the page leaves Quelle, and A for the parent. */
  const across = (id, name, late) =>
    pageDrag({
      id,
      into: b,
      onto: 23,
      late,
      landed: async () =>
        (await shown(toast(b, new RegExp(`„${name}“ nach .* verschoben`)))) &&
        (await until(() => status(Q(`/pages/${id}`)), (s) => s === 404)) === 404,
      settled: async () => {
        await a.waitForURL(/#\/p\/23$/, { timeout: 10_000 }).catch(() => {});
        return gone(treeRow(a, id));
      },
    });

  const raced = await across(5, 'Klanginstallation', false);
  check('BR: a page dropped on the other season’s tree moves there', raced.moved, JSON.stringify(raced));
  check(
    '…and the source window leaves for the parent from its own refetch, saying so once — never „nicht gefunden“',
    raced.hash === '#/p/23' && raced.seen && raced.said === 1 && raced.missing === false && raced.stale === false,
    JSON.stringify(raced),
  );
  const held = await across(6, 'Late-Night-Set', true);
  check(
    'BR: with its dragend held back, the source window learns of the move from its own refetch',
    held.moved && held.said > 0,
    JSON.stringify(held),
  );
  check(
    '…leaves for the parent and says so once — no „nicht gefunden“, no stale-data toast, the late dragend changes nothing',
    held.hash === '#/p/23' && held.seen && held.said === 1 && held.missing === false && held.stale === false,
    JSON.stringify(held),
  );

  // A second window of the same season: its drop is a move within the season, and the page stays.
  const b2 = await open(context, '/');
  await pin(b2, quelle.id, '/p/1');
  const within = await pageDrag({
    id: 7,
    into: b2,
    onto: 25,
    landed: async () =>
      (await shown(toast(b2, /„Solo-Rezital“ liegt jetzt unter „Ensemble Weitwinkel“/))) &&
      (await until(async () => (await api(Q('/pages/7')))?.parent_id, (v) => v === 25)) === 25,
    settled: () => shown(a.locator('[data-breadcrumbs] [data-crumb="25"]')),
  });
  check('BR: a page dropped on a same-season window’s tree moves under that page', within.moved, JSON.stringify(within));
  check(
    '…and the source window stays on it, under its new parent — though its dragend said „move“',
    within.hash === '#/p/7' && within.seen && within.said === 0 && within.missing === false && within.stale === false,
    JSON.stringify(within),
  );
  await b2.close().catch(() => {});
}
