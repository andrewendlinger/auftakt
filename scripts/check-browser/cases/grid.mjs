/**
 * BB–BF2 · the page grid in `gridSeason`: edit mode and its wobble (BB), moving and resizing a tile
 * (BC), a fixed height as a cap (BC2, with an empty season of its own), the catalog, reordering
 * two Bereiche of one kind and a Bereich's settings (BD), removing one (BE), the Gruppe (BF), and
 * a page's Gruppen as tabs (BF2).
 */

import {
  WIDE,
  clickSteady,
  editMode,
  editingGrid,
  gone,
  gotoPage,
  leaveEditMode,
  noToasts,
  open,
  openBereichMenu,
  pageView,
  pin,
  pointerDrag,
  pressUndo,
  shown,
  tile,
  toast,
  topDialog,
  until,
} from '../browser.mjs';
import { check } from '../report.mjs';
import { api, jsonOr, layoutOf, scoped } from '../stack.mjs';

/** Tiles in reading order, as the server stores the page — `layoutOf` with the template filled in. */
const keysOf = (layout) => [...layout].sort((a, b) => a.y - b.y || a.x - b.x).map((b) => b.key);

/** The wobble as the page runs it: how many tiles carry it, how many animations are playing. */
const wobble = (page) =>
  page.evaluate(() => ({
    tiles: document.querySelectorAll('.arrange-wobble').length,
    running: document
      .getAnimations()
      .filter((a) => /** @type {any} */ (a).animationName === 'arrange-wobble' && a.playState === 'running').length,
  }));

/** Every write a window sends from now on, with its body. */
function recordWrites(page) {
  /** @type {Array<{ method: string, path: string, body: any }>} */
  const seen = [];
  const on = (r) => {
    if (r.method() === 'GET' || !r.url().includes('/api/')) return;
    seen.push({ method: r.method(), path: new URL(r.url()).pathname.replace(/^\/api/, ''), body: jsonOr(r.postData()) });
  };
  page.on('request', on);
  return { seen, stop: () => page.off('request', on) };
}

/**
 * Wait for the page column to stop scrolling. A new Bereich is scrolled into view smoothly (the
 * arranger's flash), and an aim taken meanwhile is stale by the time the pointer moves.
 */
async function scrollStill(page) {
  let last = -1;
  await until(
    async () => {
      const now = await page.evaluate(() => Math.round(document.querySelector('[data-main]')?.scrollTop ?? 0));
      const same = now === last;
      last = now;
      return same;
    },
    (same) => same,
    3000,
  );
}

/** Task ids a tile lists. */
const taskIds = (page, key) => tile(page, key).locator('tr[data-task-id]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-task-id'))));

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runGrid(fixtures) {
  const { browser, context, gridSeason, emptySeason } = fixtures;
  const G = scoped(gridSeason.id);
  const g = await open(context, '/');
  await pin(g, gridSeason.id, '/p/2');
  await shown(pageView(g, 2));
  const marker = () => g.locator('[data-template-marker]').getAttribute('data-template-marker').catch(() => null);
  /** The next response to a write on `path`, its request body included — layout saves queue (trap 10). */
  const nextWrite = (method, path, timeout = 8000) =>
    g
      .waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname === `/api${path}`, { timeout })
      .then((r) => ({ status: r.status(), body: jsonOr(r.request().postData()) }))
      .catch(() => null);

  // ======================================================================== BB · edit mode
  console.log('\nBB · Bearbeiten-Modus');
  const tiles = await g.locator('[data-tile]').count();
  check(
    'outside edit mode no tile offers (−) or the resize corner',
    tiles > 0 && (await g.locator('[data-remove], [data-resize]').count()) === 0 && (await editingGrid(g).count()) === 0,
    `${tiles} Kacheln`,
  );
  const entered = await editMode(g);
  check(
    '„Bearbeiten“ puts the grid in edit mode, every tile with (−) and a corner',
    entered && (await g.locator('[data-remove]').count()) === tiles && (await g.locator('[data-resize]').count()) === tiles,
  );
  const still = await wobble(g);
  check('under reduced motion the tiles carry the wobble class but nothing runs', still.tiles === tiles && still.running === 0, JSON.stringify(still));
  check('„Fertig“ leaves edit mode', await leaveEditMode(g));
  await editMode(g);
  await g.keyboard.press('Escape');
  check('Escape leaves edit mode', await gone(editingGrid(g), 3000));
  const panel = await openBereichMenu(g, 'aufgaben');
  await g.keyboard.press('Escape');
  const panelClosed = await gone(g.locator('[data-panel="bereich-settings"]'), 3000);
  check('Escape with a Bereich’s ⋯ open closes only the panel (trap 7)', !!panel && panelClosed && (await editingGrid(g).count()) === 1);
  await g.keyboard.press('Escape');
  await gone(editingGrid(g), 3000);

  // One context with motion on: the wobble runs, and `clickSteady` still reaches a wobbling button.
  const moving = await browser.newContext({ reducedMotion: 'no-preference', viewport: WIDE });
  const m = await open(moving, '/');
  await pin(m, gridSeason.id, '/p/2');
  await shown(pageView(m, 2));
  await editMode(m);
  const live = await until(() => wobble(m), (x) => x.running > 0, 3000);
  const steady = await clickSteady(m.locator('[data-bereich-settings="aufgaben"]'));
  check(
    'with motion on the wobble runs, and a forced click still opens a tile’s ⋯ (trap 1)',
    live.running > 0 && steady && (await shown(m.locator('[data-panel="bereich-settings"]'), 3000)),
    JSON.stringify(live),
  );
  await moving.close();

  // ======================================================================== BC · move and resize
  console.log('\nBC · verschieben und Größe ändern');
  const before = await layoutOf(G, 2);
  const projektTemplate = async () => (await api(G('/types'))).find?.((x) => x.key === 'projekt')?.template;
  const templateBefore = await projektTemplate();
  check('precondition: page 2 follows the Projekt template', before?.own === false && (await marker()) === 'vorlage', String(await marker()));
  await editMode(g);
  const writes = recordWrites(g);
  const moved = nextWrite('PATCH', '/pages/2');
  const drag = await pointerDrag(g, tile(g, 'links'), tile(g, 'notiz1'), {
    during: async (p) => p.locator('[data-placeholder]').count(),
  });
  const saved = await moved;
  writes.stop();
  check('dragging a tile shows the placeholder mid-flight', drag.ok && drag.during === 1, `ok ${drag.ok}, ${drag.during}`);
  const sent = saved?.body?.layout;
  check(
    'the drop is one PATCH of the page carrying the whole layout',
    writes.seen.filter((x) => x.path === '/pages/2').length === 1 &&
      Array.isArray(sent) &&
      keysOf(sent).sort().join() === keysOf(before?.layout ?? []).sort().join(),
    writes.seen.map((x) => `${x.method} ${x.path}`).join(', '),
  );
  check(
    '…with integer columns, every Bereich inside the 12',
    Array.isArray(sent) && sent.every((b) => Number.isInteger(b.x) && Number.isInteger(b.w) && b.x >= 0 && b.x + b.w <= 12),
    JSON.stringify(sent?.map((b) => `${b.key}:${b.x}+${b.w}`)),
  );
  check(
    '…and the page now has its own layout, the template untouched',
    (await until(marker, (v) => v === 'eigen', 5000)) === 'eigen' &&
      (await layoutOf(G, 2))?.own === true &&
      !!templateBefore &&
      (await projektTemplate()) === templateBefore,
  );

  /** Drag `key`'s corner sideways by `cols` columns; the label it showed and the width it stored. */
  const resize = async (key, cols) => {
    const handle = g.locator(`[data-resize="${key}"]`);
    const box = await handle.boundingBox();
    const width = (await g.locator('[data-grid]').boundingBox())?.width ?? 0;
    const step = (width - 11 * 16) / 12 + 16;
    if (!box) return { label: '', w: null };
    const wrote = nextWrite('PATCH', '/pages/2');
    const r = await pointerDrag(g, handle, { x: box.x + box.width / 2 + cols * step, y: box.y + box.height / 2 }, {
      during: (p) => p.locator('[data-resize-label]').innerText().catch(() => ''),
    });
    const body = (await wrote)?.body;
    return { label: r.during ?? '', w: body?.layout?.find?.((b) => b.key === key)?.w ?? null };
  };
  const narrower = await resize('aufgaben', -2.6);
  check('the corner snaps to whole columns and says so mid-flight', narrower.w === 9 && /^9 Spalten/.test(narrower.label), JSON.stringify(narrower));
  const floor = await resize('aufgaben', -12);
  check('…and never below the kind’s minimum (Aufgaben: 4)', floor.w === 4 && /^4 Spalten/.test(floor.label), JSON.stringify(floor));
  /** @type {string[]} */
  const undos = [];
  for (let i = 0; i < 3; i++) {
    const undone = nextWrite('PATCH', '/pages/2');
    await pressUndo(g);
    const res = await undone;
    const u = typeof res?.body?.layout === 'string' ? JSON.parse(res.body.layout) : res?.body?.layout;
    undos.push(!res ? 'keine Anfrage' : u === null ? 'NULL' : u.map((b) => `${b.key}:${b.x}+${b.w}`).join(' '));
  }
  check(
    'undoing back to the template’s shape stores NULL again (trap 9)',
    (await layoutOf(G, 2))?.own === false && (await until(marker, (v) => v === 'vorlage', 5000)) === 'vorlage',
    undos.join(' | '),
  );

  // ======================================================================== BC2 · a fixed height is a cap
  console.log('\nBC2 · eine feste Höhe ist eine Obergrenze');
  /** The Termine tile: its cap, its box, the nearest tile below it, and whether its list is cut. */
  const termine = (page) =>
    page.evaluate(() => {
      const t = document.querySelector('[data-tile="termine"]');
      if (!t) return null;
      const r = t.getBoundingClientRect();
      const below = [...document.querySelectorAll('[data-tile]')]
        .map((o) => o.getBoundingClientRect())
        .filter((o) => o.left < r.right && o.right > r.left && o.top >= r.bottom)
        .map((o) => o.top);
      const sc = t.querySelector('[data-fit-scroll]');
      return {
        cap: Number(t.getAttribute('data-fixed')),
        top: Math.round(r.top),
        h: Math.round(r.height),
        next: below.length ? Math.round(Math.min(...below)) : null,
        more: [...t.querySelectorAll('button')].some((b) => /^alle \d+ anzeigen$/.test((b.textContent ?? '').trim())),
        overflow: sc ? sc.scrollHeight - sc.clientHeight : null,
      };
    });
  const rootOf = async (scope) => (await api(scope('/pages'))).find?.((p) => p.parent_id === null)?.id;
  const bare = await emptySeason('Obergrenze');
  const B = scoped(bare.id);
  const bareRoot = await rootOf(B);
  const e = await open(context, '/');
  await pin(e, bare.id, `/p/${bareRoot}`);
  await shown(tile(e, 'termine'));
  const empty = await until(() => termine(e), (x) => !!x && x.h > 0 && x.h < 200, 5000);
  check(
    'an empty Festival „Nächste Termine“ (h 468) is as tall as its content, well short of its h',
    empty?.cap === 468 && empty.h > 0 && empty.h < empty.cap / 2,
    JSON.stringify(empty),
  );
  check(
    '…and the Bereich below it moves up: the grid flows the real height, not the h',
    empty?.next != null && empty.next >= empty.top + empty.h && empty.next < empty.top + empty.cap,
    JSON.stringify(empty),
  );
  await editMode(e);
  const corner = e.locator('[data-resize="termine"]');
  const cb = await corner.boundingBox();
  const gw = (await e.locator('[data-grid]').boundingBox())?.width ?? 0;
  const sideways = e
    .waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${bareRoot}`, { timeout: 8000 })
    .then((r) => jsonOr(r.request().postData()))
    .catch(() => null);
  if (cb) await pointerDrag(e, corner, { x: cb.x + cb.width / 2 - ((gw - 11 * 16) / 12 + 16), y: cb.y + cb.height / 2 });
  const kept = (await sideways)?.layout?.find?.((b) => b.key === 'termine');
  check('…a sideways resize keeps its h, though the box shows less', kept?.w === 4 && kept?.h === 468, JSON.stringify(kept));
  await e.close();

  // Its own window: BD goes on where BC left `g`, on page 2 in edit mode.
  const f = await open(context, '/');
  await pin(f, gridSeason.id, `/p/${await rootOf(G)}`);
  await shown(tile(f, 'termine'));
  const full = await until(() => termine(f), (x) => !!x && x.more, 5000);
  check(
    'a full one is still capped: whole rows up to its h, then „alle N anzeigen“',
    full?.cap === 468 && full.more && full.h <= full.cap && full.h > full.cap - 100 && full.overflow !== null && full.overflow <= 1,
    JSON.stringify(full),
  );
  await f.close();

  // ======================================================================== BD · catalog, reorder, settings
  console.log('\nBD · Katalog, zwei gleiche Bereiche, Einstellungen');
  const added = nextWrite('PATCH', '/pages/2');
  await clickSteady(g.locator('[data-add-bereich]'));
  await clickSteady(g.locator('[data-catalog-kind="aufgaben"]'));
  await added;
  const aufgabenKeys = () => g.locator('[data-tile][data-kind="aufgaben"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tile')));
  const both = await until(aufgabenKeys, (k) => k.length === 2, 5000);
  const second = both.find((k) => k !== 'aufgaben') ?? '';
  check('the catalog adds a second Aufgaben Bereich beside the first', both.length === 2 && !!second, both.join(', '));
  await scrollStill(g);

  // The explicit-key fix: a reorder that changes which Aufgaben comes first moves no entry.
  const tasksBefore = (await api(G('/tasks?page_id=2'))).map((t) => `${t.id}:${t.bereich_key}`).sort().join();
  const shownBefore = (await taskIds(g, 'aufgaben')).sort().join();
  const swapped = nextWrite('PATCH', '/pages/2');
  await pointerDrag(g, tile(g, second), tile(g, 'aufgaben'));
  await swapped;
  const order = keysOf((await layoutOf(G, 2))?.layout ?? []);
  check(
    'dragging the new one above the first makes it the first Aufgaben in reading order',
    order.indexOf(second) >= 0 && order.indexOf(second) < order.indexOf('aufgaben'),
    order.join(' '),
  );
  const tasksAfter = (await api(G('/tasks?page_id=2'))).map((t) => `${t.id}:${t.bereich_key}`).sort().join();
  const shownAfter = await until(async () => (await taskIds(g, 'aufgaben')).sort().join(), (v) => v === shownBefore, 5000);
  check(
    'reordering two Aufgaben Bereiche moves none of their entries',
    tasksAfter === tasksBefore && shownAfter === shownBefore && shownBefore.length > 0 && (await taskIds(g, second)).length === 0,
    `${tasksBefore} → ${tasksAfter}; auf der Seite ${shownAfter}`,
  );

  const settings = await openBereichMenu(g, second);
  const titled = nextWrite('PATCH', '/pages/2');
  await settings?.locator('[data-settings-title]').fill('Proben');
  await settings?.locator('[data-settings-title]').press('Enter');
  await titled;
  check('a Bereich’s ⋯ renames it', /Proben/i.test(await tile(g, second).locator('h2').innerText().catch(() => '')));
  await g.keyboard.press('Escape');
  await leaveEditMode(g);

  // „inkl. Unterseiten" on page 22's Termine: the sub-pages' rows come and go with the toggle.
  await gotoPage(g, 22);
  const rolled = tile(g, 'termine').locator('[data-event="3"]');
  const readOnly = (await shown(rolled)) && (await rolled.locator('[title^="Ziehen"]').count()) === 0 && /AB1/.test(await rolled.innerText());
  check('a rolled-up Termin shows read-only, with its page’s chip', readOnly);
  const rollPanel = await openBereichMenu(g, 'termine');
  const rollSwitch = (rollPanel ?? g.locator('[data-panel]')).locator('[data-settings-rollup] [role="switch"]');
  const off = nextWrite('PATCH', '/pages/22');
  await clickSteady(rollSwitch);
  await off;
  const offOk = (await rollSwitch.getAttribute('aria-checked')) === 'false' && (await gone(rolled, 5000));
  const on = nextWrite('PATCH', '/pages/22');
  await clickSteady(rollSwitch);
  await on;
  check('„inkl. Unterseiten“ in the ⋯ takes them out and puts them back', offOk && (await shown(rolled, 5000)));
  await g.keyboard.press('Escape');
  await leaveEditMode(g);

  // The type filter of the root's „Festival-Projekte" Unterseiten.
  await gotoPage(g, 20);
  const cards = () => tile(g, 'projekte').locator('[data-subpage-card]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-subpage-card'))).sort((a, b) => a - b));
  const cardsBefore = await until(cards, (c) => c.length > 0, 5000);
  const filterPanel = await openBereichMenu(g, 'projekte');
  const filtered = nextWrite('PATCH', '/pages/20');
  await clickSteady((filterPanel ?? g.locator('[data-panel]')).locator('[data-settings-type-filter] [data-type-filter="spielstaette"]'));
  await filtered;
  await g.keyboard.press('Escape');
  await leaveEditMode(g);
  const cardsAfter = await until(cards, (c) => c.length > cardsBefore.length, 5000);
  check(
    'ticking Spielstätten in the Unterseiten type filter adds 27 and 28 to the cards',
    cardsBefore.join() === '12' && cardsAfter.join() === '12,27,28',
    `${cardsBefore.join()} → ${cardsAfter.join()}`,
  );

  // ======================================================================== BE · removing a Bereich
  console.log('\nBE · Bereich entfernen');
  await gotoPage(g, 10);
  const dialog = topDialog(g);
  await editMode(g);
  const emptyGone = nextWrite('DELETE', '/pages/10/bereiche/termine');
  await clickSteady(g.locator('[data-remove="termine"]'));
  const emptyRes = await emptyGone;
  check(
    'an empty Bereich goes at once, no question asked',
    emptyRes?.status === 200 && (await gone(tile(g, 'termine'), 5000)) && (await g.locator('[data-remove-bereich-dialog]').count()) === 0,
    String(emptyRes?.status),
  );
  await toast(g, /entfernt/).getByRole('button', { name: 'Rückgängig' }).first().click({ timeout: 5000 }).catch(() => {});
  check('…and its toast’s Rückgängig brings it back', await shown(tile(g, 'termine'), 8000));

  await clickSteady(g.locator('[data-remove="cs6"]'));
  const asked = g.locator('[data-remove-bereich-dialog="cs6"]');
  const target = await asked.locator('select[data-remove-to="cs6"]').inputValue().catch(() => '');
  check(
    'a Bereich with entries asks: move them (the default) or delete them',
    (await shown(asked)) && (await asked.locator('[data-remove-entries="move"]').isChecked().catch(() => false)) && /^cs\d+$/.test(target),
    `Ziel ${target}`,
  );
  const removedMove = nextWrite('DELETE', '/pages/10/bereiche/cs6');
  await clickSteady(dialog.locator('[data-remove-confirm]'));
  await removedMove;
  const linksIn = async (key) => (await api(G('/links?page_id=10'))).filter((l) => l.bereich_key === key).map((l) => l.id).sort((a, b) => a - b).join();
  const cs6Links = '18,19,20,21,22,23,24';
  const carried = (v) => cs6Links.split(',').every((id) => v.split(',').includes(id));
  const movedTo = await until(() => linksIn(target), carried, 5000);
  check(
    '„Verschieben und entfernen“ re-keys its links to the picked list and the tile goes',
    carried(movedTo) && (await gone(tile(g, 'cs6'), 5000)),
    `${target}: ${movedTo}`,
  );
  await toast(g, /Einträge verschoben/).getByRole('button', { name: 'Rückgängig' }).first().click({ timeout: 5000 }).catch(() => {});
  const restored = await until(() => linksIn('cs6'), (v) => v === cs6Links, 8000);
  check('one Rückgängig restores the Bereich and its links', restored === cs6Links && (await shown(tile(g, 'cs6'), 5000)), restored);

  await clickSteady(g.locator('[data-remove="kontakte"]'));
  const last = g.locator('[data-remove-bereich-dialog="kontakte"]');
  check(
    'the last Kontakte Bereich offers only deleting its entries',
    (await shown(last)) &&
      (await last.locator('[data-last-of-kind]').count()) === 1 &&
      (await last.locator('[data-remove-entries="move"]').count()) === 0 &&
      (await last.locator('[data-remove-entries="delete"]').isChecked().catch(() => false)),
  );
  const batchesBefore = (await api(G('/deleted'))).length;
  const removedDelete = nextWrite('DELETE', '/pages/10/bereiche/kontakte');
  await clickSteady(dialog.locator('[data-remove-confirm]'));
  await removedDelete;
  const batches = await api(G('/deleted'));
  const batch = batches.find?.((x) => x.root?.page?.id === 10 && x.counts?.contact === 18);
  check(
    '„Löschen und entfernen“ trashes its 18 contacts in one batch with the Bereich',
    batches.length === batchesBefore + 1 && !!batch && (await api(G('/contacts?page_id=10'))).length === 0,
    JSON.stringify(batch?.root ?? null),
  );
  await leaveEditMode(g);

  // ======================================================================== BF · the Gruppe
  console.log('\nBF · Gruppe');
  const childrenOf = async (page, key) =>
    ((await layoutOf(G, page))?.layout ?? []).find((b) => b.key === key)?.children?.map((c) => c.key).join() ?? '';
  const orga = tile(g, 'orga');
  // Outside edit mode page 10's Gruppe sits behind a tab of its own (BF2).
  await g.locator('[data-page-tab="orga"]').click({ timeout: 5000 }).catch(() => {});
  const notes = await orga.locator('[data-group-child]').evaluateAll((els) => els.map((e) => e.getAttribute('data-group-child')));
  const orgaText = await orga.innerText().catch(() => '');
  check(
    'page 10’s „Organisation“ renders its three Notizen with their texts',
    notes.join() === 'cs7,cs8,cs11' && /Mittagsverpflegung/.test(orgaText) && /Zwölf Zimmer/.test(orgaText) && /Vorverkauf/.test(orgaText),
    notes.join(),
  );

  // ======================================================================== BF2 · Gruppen as tabs
  console.log('\nBF2 · Gruppen als Reiter');
  /** The tabs in order, the picked one starred: „ueberblick*,orga". */
  const tabs = () =>
    g
      .locator('[data-page-tab]')
      .evaluateAll((els) => els.map((e) => `${e.getAttribute('data-page-tab')}${e.getAttribute('aria-selected') === 'true' ? '*' : ''}`).join())
      .catch(() => '');
  const tileKeys = () => g.locator('[data-tile]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tile')).sort().join());
  const gridBox = await g.locator('[data-tile]').first().locator('xpath=..').boundingBox();
  const orgaBox = await orga.boundingBox();
  check(
    'the „Organisation“ tab shows the Gruppe alone, across the grid, without its heading',
    (await tabs()) === 'ueberblick,orga*' &&
      (await tileKeys()) === 'orga' &&
      !!gridBox && !!orgaBox && orgaBox.width > gridBox.width - 4 &&
      (await orga.getByText('GRUPPE', { exact: true }).count()) === 0,
    `${await tabs()} · ${await tileKeys()} · ${orgaBox?.width}/${gridBox?.width}`,
  );
  await g.locator('[data-page-tab="ueberblick"]').click();
  const outside = ((await layoutOf(G, 10))?.layout ?? []).filter((b) => b.kind !== 'gruppe').map((b) => b.key).sort().join();
  const overview = await until(tileKeys, (v) => v === outside, 3000);
  check('„Überblick“ shows every Bereich outside the Gruppe, and not the Gruppe', overview === outside, overview);

  await g.locator('[data-page-tab="orga"]').click();
  await gotoPage(g, 2);
  const noTabs = await g.locator('[data-page-tabs]').count();
  await gotoPage(g, 10);
  check('a page without Gruppen has no tabs; one opened again shows the tab last picked there', noTabs === 0 && (await tabs()) === 'ueberblick,orga*', await tabs());

  await editMode(g);
  const whole = await tileKeys();
  const editTabs = await g.locator('[data-page-tabs]').count();
  const hint = await g.locator('[data-tabs-editing]').count();
  await leaveEditMode(g);
  check(
    '„Bearbeiten“ shows the whole page without tabs, „Fertig“ brings back the tab picked',
    editTabs === 0 && hint === 1 && whole.split(',').includes('orga') && whole.split(',').includes('aufgaben') && (await tabs()) === 'ueberblick,orga*',
    `${whole} · ${await tabs()}`,
  );

  await g.locator('[data-page-tab="orga"]').focus();
  await g.keyboard.press('ArrowLeft');
  const walked = (await tabs()) === 'ueberblick,orga*' && (await g.evaluate(() => document.activeElement?.getAttribute('data-page-tab'))) === 'ueberblick';
  await g.keyboard.press('Enter');
  check('←/→ walk the tabs without picking, Enter picks', walked && (await tabs()) === 'ueberblick*,orga', await tabs());

  // On „Überblick" of the very page the hit is on: no remount, so the hit's tab must still win.
  await g.keyboard.press('ControlOrMeta+k');
  await g.locator('input[role="combobox"]').fill('Allergien');
  const hit = g.locator('#gs-hits [id^="gs-hit-x"]').filter({ hasText: 'Catering' }).first();
  await shown(hit, 8000);
  await hit.click();
  const opened = await until(tabs, (v) => v === 'ueberblick,orga*', 5000);
  check('a search hit in a Gruppe opens its tab, on the page already open too', opened === 'ueberblick,orga*' && (await shown(orga, 3000)), opened);

  await gotoPage(g, 27);
  await editMode(g);
  await noToasts(g); // BE's, over the bottom of the page
  // The child's middle, not its title: the title's centre is its rename button (VERIFYING, BF).
  const out = nextWrite('PATCH', '/pages/27');
  const lifted = await pointerDrag(g, g.locator('[data-group-child="plaene"]'), tile(g, 'aufgaben'), {
    dy: 140,
    during: (p) => p.locator('[data-lifted="plaene"]').count(),
  });
  await out;
  check(
    'a Gruppe child dragged out floats on its own and lands as a top-level tile',
    lifted.during === 1 && (await shown(tile(g, 'plaene'))) && (await childrenOf(27, 'technik')) === 'buehne',
    await childrenOf(27, 'technik'),
  );
  // Both ends on screen before aiming: a scroll while `pointerDrag` aims leaves its start stale.
  await tile(g, 'plaene').scrollIntoViewIfNeeded().catch(() => {});
  const body = await tile(g, 'technik').boundingBox();
  const back = nextWrite('PATCH', '/pages/27');
  const inserted = await pointerDrag(g, tile(g, 'plaene'), { x: (body?.x ?? 0) + (body?.width ?? 0) / 2, y: (body?.y ?? 0) + (body?.height ?? 0) - 30 }, {
    during: (p) => p.locator('[data-group-insert]').count(),
  });
  await back;
  check(
    '…and back into the Gruppe’s body, with the insert bar mid-flight',
    (inserted.during ?? 0) > 0 && (await childrenOf(27, 'technik')) === 'buehne,plaene' && (await tile(g, 'plaene').count()) === 0,
    await childrenOf(27, 'technik'),
  );

  const addedGroup = nextWrite('PATCH', '/pages/27');
  await clickSteady(g.locator('[data-add-bereich]'));
  await clickSteady(g.locator('[data-catalog-kind="gruppe"]'));
  await addedGroup;
  await g.keyboard.press('Escape'); // the new Gruppe's name field
  await scrollStill(g);
  const group = g.locator('[data-tile][data-kind="gruppe"]').filter({ hasNot: g.locator('[data-group-child]') });
  const groupKey = (await group.first().getAttribute('data-tile').catch(() => null)) ?? '';
  const body2 = await tile(g, 'technik').boundingBox();
  const nested = await pointerDrag(g, tile(g, groupKey).locator('section > div').first(), {
    x: (body2?.x ?? 0) + (body2?.width ?? 0) / 2,
    y: (body2?.y ?? 0) + (body2?.height ?? 0) - 30,
  }, { during: (p) => p.locator('[data-group-insert]').count() });
  await g.waitForTimeout(600);
  const top = keysOf((await layoutOf(G, 27))?.layout ?? []);
  check(
    'a Gruppe dragged onto a Gruppe offers no slot and stays top-level',
    !!groupKey && nested.ok && nested.during === 0 && (await childrenOf(27, 'technik')) === 'buehne,plaene' && top.includes(groupKey),
    `${groupKey}: ${top.join(' ')}`,
  );
  await leaveEditMode(g);
  await g.close();
}
