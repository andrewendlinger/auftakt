/**
 * BJ–BN · moves inside a season, in `movesSeason`: an item onto a page (BJ), an item between two
 * Bereiche of a page (BK), a Bereich onto a page (BL), a page in the tree (BM), references (BN).
 */

import {
  HANDLE,
  MOVE_HANDLE,
  clickIfThere,
  dragPageIcon,
  editMode,
  gone,
  gotoPage,
  leaveEditMode,
  nativeDrag,
  noToasts,
  open,
  openPageMenu,
  openRowMove,
  pageView,
  pin,
  pointerDrag,
  refRow,
  shown,
  tile,
  toast,
  treeRow,
  until,
} from '../browser.mjs';
import { check } from '../report.mjs';
import { api, jsonOr, layoutOf, scoped } from '../stack.mjs';

/** One level of the sidebar's nesting in px — `TREE_INDENT` in the client's treeMoves. */
const TREE_INDENT = 16;

/** Every write a window sends from now on. */
function recordWrites(page) {
  /** @type {Array<{ method: string, path: string, body: any }>} */
  const seen = [];
  const on = (r) => {
    if (r.method() === 'GET' || !r.url().includes('/api/')) return;
    seen.push({ method: r.method(), path: new URL(r.url()).pathname.replace(/^\/api/, ''), body: jsonOr(r.postData()) });
  };
  page.on('request', on);
  return { seen, stop: () => page.off('request', on), said: () => seen.map((x) => `${x.method} ${x.path}`).join(', ') || 'keine Anfrage' };
}

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runMoves(fixtures) {
  const { context, movesSeason } = fixtures;
  const M = scoped(movesSeason.id);
  const mv = await open(context, '/');
  await pin(mv, movesSeason.id, '/p/4');
  await shown(pageView(mv, 4));
  /** The next response to a write on a path matching `re`, with its request body. */
  const nextWrite = (method, re, timeout = 8000) =>
    mv
      .waitForResponse((r) => r.request().method() === method && re.test(new URL(r.url()).pathname), { timeout })
      .then((r) => ({ status: r.status(), body: jsonOr(r.request().postData()) }))
      .catch(() => null);
  /** Click the „Rückgängig" of the toast saying `re` — before its six seconds are up. */
  const undoToast = (re) => toast(mv, re).getByRole('button', { name: 'Rückgängig' }).first().click({ timeout: 5000 }).catch(() => {});
  const task = (id) => api(M(`/tasks/${id}`));
  const hint = (p) => p.locator('[data-drop-hint]').allInnerTexts();
  const label = (p) => p.locator('[data-drag-label]').innerText().catch(() => '');

  // ======================================================================== BJ · item → page
  console.log('\nBJ · Eintrag auf eine Seite');
  const row36 = mv.locator('tr[data-task-id="36"]');
  const moved36 = nextWrite('POST', /^\/api\/transfer$/);
  const drop36 = await nativeDrag(mv, row36, treeRow(mv, 3), { during: hint });
  const sent36 = (await moved36)?.body;
  const [t36, t37, t38] = await Promise.all([task(36), task(37), task(38)]);
  check(
    'a task dragged onto a sidebar page moves there, into its primary list, subtasks along',
    (drop36.during ?? []).includes('hierher verschieben') &&
      sent36?.to?.page_id === 3 &&
      t36.page_id === 3 &&
      t36.bereich_key === 'aufgaben' &&
      t37.page_id === 3 &&
      t38.page_id === 3,
    `${(drop36.during ?? []).join()} · ${t36.page_id}/${t36.bereich_key}, ${t37.page_id}, ${t38.page_id}`,
  );
  const said = await until(() => toast(mv, /verschoben nach/).first().innerText().catch(() => ''), (s) => !!s, 5000);
  check('the toast names the target page', /„Studiotermin bestätigen“ verschoben nach „Hauptkonzert“/.test(said), said.replace(/\n/g, ' '));
  await undoToast(/verschoben nach „Hauptkonzert“/);
  const home36 = await until(() => task(36), (x) => x.page_id === 4, 8000);
  check('…and its Rückgängig brings it back', home36.page_id === 4 && (await task(37)).page_id === 4 && (await shown(row36)));

  const panel = await openRowMove(mv, row36);
  await clickIfThere((panel ?? mv.locator('[data-panel]')).locator('[data-menu-item="move-to"]'));
  const picker = mv.locator('[data-page-picker]');
  const picked = nextWrite('POST', /^\/api\/transfer$/);
  if (await shown(picker, 5000)) {
    await picker.locator('[data-picker-search]').fill('Solo');
    await mv.keyboard.press('Enter');
  }
  await picked;
  check('the row’s ⇄ → „Verschieben nach …“ → type and Enter moves it too', (await task(36)).page_id === 7, String((await task(36)).page_id));

  // One of each other kind, natively onto a tree row.
  await gotoPage(mv, 8);
  const ev = nextWrite('POST', /^\/api\/transfer$/);
  await nativeDrag(mv, mv.locator('[data-event="7"]'), treeRow(mv, 7), { handle: MOVE_HANDLE });
  await ev;
  await gotoPage(mv, 7);
  const ct = nextWrite('POST', /^\/api\/transfer$/);
  await nativeDrag(mv, tile(mv, 'kontakte').locator('li').filter({ hasText: 'Ines Kubowski' }), treeRow(mv, 8), { handle: HANDLE });
  await ct;
  await gotoPage(mv, 21);
  const lk = nextWrite('POST', /^\/api\/transfer$/);
  await nativeDrag(mv, tile(mv, 'links').locator('li').filter({ hasText: 'Rahmenvertrag 2026' }), treeRow(mv, 22), { handle: HANDLE });
  await lk;
  const [e7, c5, l13] = await Promise.all([api(M('/events/7')), api(M('/contacts/5')), api(M('/links/13'))]);
  check(
    'a Termin, a contact and a link each move onto a page the same way',
    e7.page_id === 7 && c5.page_id === 8 && l13.page_id === 22,
    `Termin ${e7.page_id}, Kontakt ${c5.page_id}, Link ${l13.page_id}`,
  );

  await gotoPage(mv, 8);
  await noToasts(mv);
  const subMove = nextWrite('POST', /^\/api\/transfer$/);
  await nativeDrag(mv, mv.locator('tr[data-task-id="33"]'), treeRow(mv, 2));
  await subMove;
  const t33 = await task(33);
  await gotoPage(mv, 2);
  check(
    'a subtask moved alone becomes a top-level task on the other page',
    t33.page_id === 2 && t33.parent_id === null && (await mv.locator('tr[data-task-id="33"]').getAttribute('data-depth').catch(() => null)) === '0',
    `${t33.page_id}, Eltern ${t33.parent_id}`,
  );

  // ======================================================================== BK · between two Bereiche
  console.log('\nBK · Eintrag in einen anderen Bereich derselben Seite');
  await gotoPage(mv, 10);
  /**
   * Scroll a row to the bottom of the screen, clear of the toasts, so the Bereich above it shows:
   * a native drag only starts if its source is still under the press point (VERIFYING, BK).
   */
  const low = (loc) =>
    loc
      .evaluate((el) => {
        el.scrollIntoView({ block: 'end' });
        el.closest('[data-main]')?.scrollBy(0, 100);
      })
      .catch(() => {});
  /**
   * Scroll `target`'s last 48 px to just under the page bar, `source` below it on the same screen —
   * for a source further below its target than `low` can bridge (VERIFYING, BK).
   */
  const underTarget = async (source, target) => {
    const t = await target.elementHandle().catch(() => null);
    await source
      .evaluate((el, t) => {
        const main = el.closest('[data-main]');
        const bar = main?.querySelector('[data-page-bar]')?.getBoundingClientRect().bottom ?? 0;
        if (t) main?.scrollBy(0, t.getBoundingClientRect().bottom - (bar + 48));
      }, t)
      .catch(() => {});
  };
  const keys = async (ids) => (await Promise.all(ids.map((id) => task(id)))).map((x) => `${x.page_id}/${x.bereich_key}`).join(' ');
  const row107 = mv.locator('tr[data-task-id="107"]');
  await noToasts(mv);
  await underTarget(row107, tile(mv, 'aufgaben'));
  const writes = recordWrites(mv);
  const rekeyed = nextWrite('PATCH', /^\/api\/tasks\/107$/);
  const across = await nativeDrag(mv, row107, tile(mv, 'aufgaben'), { during: hint });
  const rekey = await rekeyed;
  writes.stop();
  const after = await keys([107, 108, 109, 110]);
  check(
    'a task dropped on the other Aufgaben Bereich changes only its list, subtasks along',
    (across.during ?? []).includes('hierher verschieben') &&
      rekey?.body?.bereich_key === 'aufgaben' &&
      !writes.seen.some((x) => x.path === '/transfer') &&
      after === '10/aufgaben 10/aufgaben 10/aufgaben 10/aufgaben',
    `${writes.said()} · ${after}`,
  );
  await undoToast(/verschoben nach/);
  const reverted = await until(() => keys([107, 108]), (v) => v === '10/aufgaben2 10/aufgaben2', 8000);
  check('…and Rückgängig puts it back in its list', !!rekey && reverted === '10/aufgaben2 10/aufgaben2', reverted);

  // Under a header sort the in-table drop is refused and the drag-away still works (trap 5).
  await clickIfThere(tile(mv, 'aufgaben2').locator('th[title^="Sortieren"]').first());
  const sortedHandle = tile(mv, 'aufgaben2').locator('tr[data-task-id="100"] [title^="Ziehen: in einen anderen"]');
  check('under a header sort the ⠿ says it only carries the row away', (await sortedHandle.count()) === 1);
  // Row 100 near the top and clear of the page bar, 107 below it on the same screen: else `aimAt`
  // scrolls 100 out from under the bar after 107 was pressed, and the drag starts nothing.
  await mv.locator('tr[data-task-id="100"]').evaluate((el) => {
    el.scrollIntoView({ block: 'start' });
    el.closest('[data-main]')?.scrollBy(0, -160);
  });
  const quiet = recordWrites(mv);
  const inTable = await nativeDrag(mv, row107, tile(mv, 'aufgaben2').locator('tr[data-task-id="100"]'), {
    handle: MOVE_HANDLE,
    during: (p) =>
      p.locator('tr[data-task-id]').evaluateAll((els) => ({
        faded: els.filter((e) => Number(getComputedStyle(e).opacity) < 0.6).map((e) => e.getAttribute('data-task-id')),
        target: els.filter((e) => getComputedStyle(e).outlineStyle !== 'none').length,
      })),
  });
  await mv.waitForTimeout(600);
  quiet.stop();
  check(
    '…the in-table drop is refused: the drag runs, nothing lights up, nothing is sent',
    (inTable.during?.faded ?? []).includes('107') && inTable.during?.target === 0 && quiet.seen.length === 0,
    `${JSON.stringify(inTable.during)} · ${quiet.said()}`,
  );
  await low(mv.locator('tr[data-task-id="100"]'));
  const away = nextWrite('PATCH', /^\/api\/tasks\/100$/);
  await nativeDrag(mv, mv.locator('tr[data-task-id="100"]'), tile(mv, 'aufgaben'), { handle: MOVE_HANDLE });
  const awayRes = await away;
  check('…and dragging it onto the other Bereich still moves it', awayRes?.body?.bereich_key === 'aufgaben' && (await task(100)).bereich_key === 'aufgaben');

  // ======================================================================== BL · Bereich → page
  console.log('\nBL · Bereich auf eine Seite');
  await gotoPage(mv, 1);
  await editMode(mv);
  await noToasts(mv); // BK's „verschoben nach“ would take this one's Rückgängig
  const bereichMove = nextWrite('POST', /^\/api\/transfer$/);
  const carried = await pointerDrag(mv, tile(mv, 'links'), treeRow(mv, 7), {
    during: async (p) => ({ chip: await p.locator('[data-bereich-drop-chip]').innerText().catch(() => ''), row: await hint(p) }),
  });
  const bm = (await bereichMove)?.body;
  check(
    'a tile dragged onto a sidebar row shows the drop chip mid-flight (trap 3)',
    /mit Inhalt verschieben/.test(carried.during?.chip ?? '') && (carried.during?.row ?? []).includes('Bereich hierher verschieben'),
    JSON.stringify(carried.during),
  );
  const seven = await layoutOf(M, 7);
  const onSeven = (await api(M('/links?page_id=7'))).map((l) => `${l.id}:${l.bereich_key}`).join(' ');
  check(
    'the Bereich leaves page 1 with its links and arrives on 7 under a fresh key beside 7’s own',
    bm?.what?.kind === 'bereich' &&
      bm?.to?.page_id === 7 &&
      (await gone(tile(mv, 'links'), 5000)) &&
      seven?.layout.filter((b) => b.kind === 'links').map((b) => b.key).sort().join() === 'links,links-2' &&
      onSeven.split(' ').length === 5 &&
      onSeven.split(' ').every((x) => x.endsWith(':links-2')),
    `${seven?.layout.map((b) => b.key).join(' ')} · ${onSeven}`,
  );
  await undoToast(/verschoben nach/);
  const sevenBack = await until(() => layoutOf(M, 7), (l) => l?.own === false, 8000);
  check(
    '…and one Rückgängig restores both pages',
    sevenBack?.own === false && (await shown(tile(mv, 'links'), 8000)) && (await api(M('/links?page_id=7'))).length === 0,
  );
  const stay = recordWrites(mv);
  const self = await pointerDrag(mv, tile(mv, 'cs4'), treeRow(mv, 1), {
    during: (p) => p.locator('[data-bereich-drop-chip]').innerText().catch(() => ''),
  });
  await mv.waitForTimeout(600);
  stay.stop();
  check('onto its own page it says so and sends nothing', /schon auf dieser Seite/.test(self.during ?? '') && stay.seen.length === 0, `${self.during} · ${stay.said()}`);
  await leaveEditMode(mv);

  // ======================================================================== BM · page moves
  console.log('\nBM · Seiten verschieben');
  const parentOf = async (id) => (await api(M(`/pages/${id}`))).parent_id;
  const renest = nextWrite('POST', /^\/api\/pages\/23\/move$/);
  const into22 = await pointerDrag(mv, treeRow(mv, 23), treeRow(mv, 22), { during: label });
  await renest;
  const parent23 = await parentOf(23);
  // The move's answer comes before the tree's refetch has re-rendered the row: wait for the screen.
  const depth23 = await until(
    () => treeRow(mv, 23).getAttribute('data-depth', { timeout: 500 }).catch(() => null),
    (d) => d === '2',
    8000,
  );
  check(
    'a tree row dropped on another row’s middle goes in, as the label said',
    /→ in „Ana Belém Trio“/.test(into22.during ?? '') && parent23 === 22 && depth23 === '2',
    `${into22.during} · parent ${parent23}, depth ${depth23}`,
  );
  await undoToast(/liegt jetzt unter/);
  check('…and Rückgängig puts it back', (await until(() => parentOf(23), (p) => p === 20, 8000)) === 20);

  const rowH = (await treeRow(mv, 27).boundingBox())?.height ?? 32;
  const level = recordWrites(mv);
  const same = await pointerDrag(mv, treeRow(mv, 28), treeRow(mv, 27), { dy: rowH * 0.35, during: label });
  await mv.waitForTimeout(600);
  level.stop();
  check(
    'below a row at the same depth: the label names its own place, and the drop sends nothing',
    /nach „Großer Saal“/.test(same.during ?? '') && level.seen.length === 0,
    `${same.during} · ${level.said()}`,
  );
  const deeper = nextWrite('POST', /^\/api\/pages\/28\/move$/);
  const nested = await pointerDrag(mv, treeRow(mv, 28), treeRow(mv, 27), { dy: rowH * 0.35, dx: TREE_INDENT, during: label });
  const nestRes = await deeper;
  check(
    'the same gap one indent to the right nests it under that row',
    /in „Großer Saal“, ganz oben/.test(nested.during ?? '') && nestRes?.body?.parent_id === 27 && (await parentOf(28)) === 27,
    nested.during,
  );
  await undoToast(/liegt jetzt unter/);
  await until(() => parentOf(28), (p) => p === 20, 8000);

  await gotoPage(mv, 12);
  const loop = recordWrites(mv);
  const own = await dragPageIcon(mv, treeRow(mv, 13), { during: hint });
  await mv.waitForTimeout(600);
  loop.stop();
  check(
    'the page icon over its own descendant is refused with a reason, and nothing is sent',
    (own.during ?? []).includes('nicht in sich selbst') && loop.seen.length === 0,
    `${(own.during ?? []).join()} · ${loop.said()}`,
  );
  await gotoPage(mv, 20);
  const rootMoves = recordWrites(mv);
  const rootDrag = await pointerDrag(mv, treeRow(mv, 20), treeRow(mv, 21), { during: (p) => p.locator('[data-drag-ghost]').count() });
  await mv.waitForTimeout(400);
  rootMoves.stop();
  check(
    'the root can be dragged neither by its row nor by its icon',
    rootDrag.during === 0 && rootMoves.seen.length === 0 && (await mv.locator('[data-page-drag="20"]').getAttribute('draggable')) === 'false',
  );

  const pageMenu12 = await openPageMenu(mv, 12);
  await clickIfThere((pageMenu12 ?? mv.locator('[data-panel]')).locator('[data-menu-item="move-to"]'));
  const inside = mv.locator('[data-page-picker] [data-pick-page="13"]');
  check(
    '„Verschieben nach …“ greys out the page’s own subtree, saying why',
    (await shown(inside, 5000)) && (await inside.isDisabled()) && /liegt darin/.test(await inside.innerText()),
  );
  await mv.keyboard.press('Escape');
  const pageMenu13 = await openPageMenu(mv, 13);
  await clickIfThere((pageMenu13 ?? mv.locator('[data-panel]')).locator('[data-menu-item="move-to"]'));
  const home = mv.locator('[data-page-picker] [data-pick-page="26"]');
  const noop = (await shown(home, 5000)) && (await home.isDisabled()) && /liegt schon hier/.test(await home.innerText());
  const picked13 = nextWrite('POST', /^\/api\/pages\/13\/move$/);
  await clickIfThere(mv.locator('[data-page-picker] [data-pick-page="28"]'));
  await picked13;
  check('…offers no no-op (its own parent), and a pick moves it', noop && (await parentOf(13)) === 28);
  await undoToast(/liegt jetzt unter/);
  await until(() => parentOf(13), (p) => p === 26, 8000);

  await gotoPage(mv, 13);
  const iconMove = nextWrite('POST', /^\/api\/pages\/13\/move$/);
  const iconDrop = await dragPageIcon(mv, treeRow(mv, 25), { during: hint });
  await iconMove;
  check(
    'the page’s header icon dropped on a row moves the page there',
    (iconDrop.during ?? []).includes('hierunter verschieben') && (await parentOf(13)) === 25,
    (iconDrop.during ?? []).join(),
  );
  await undoToast(/liegt jetzt unter/);
  await until(() => parentOf(13), (p) => p === 26, 8000);

  // ======================================================================== BN · references
  console.log('\nBN · Verweise');
  const menu25 = await openPageMenu(mv, 25);
  await clickIfThere((menu25 ?? mv.locator('[data-panel]')).locator('[data-menu-item="also-under"]'));
  const refAdd = nextWrite('POST', /^\/api\/pages\/25\/refs$/);
  if (await shown(mv.locator('[data-page-picker]'), 5000)) {
    await mv.locator('[data-picker-search]').fill('Großer');
    await mv.keyboard.press('Enter');
  }
  const refRes = await refAdd;
  await gotoPage(mv, 25);
  check(
    '„Auch zeigen unter …“ adds an italic reference row and the header’s „Erscheint auch unter“',
    refRes?.body?.under_id === 27 &&
      (await shown(refRow(mv, 25, 27).locator('span.italic'))) &&
      (await shown(mv.locator('[data-also-under-list] [data-also-under="27"]'))),
  );
  const refGone = nextWrite('DELETE', /^\/api\/pages\/25\/refs\/27$/);
  await refRow(mv, 25, 27).hover();
  await clickIfThere(mv.locator('[data-remove-ref="27:25"]'));
  await refGone;
  check('the reference row’s × removes just the reference', (await gone(refRow(mv, 25, 27), 5000)) && (await parentOf(25)) === 20);

  const aliased = nextWrite('POST', /^\/api\/pages\/23\/refs$/);
  const alt = await pointerDrag(mv, treeRow(mv, 23), treeRow(mv, 28), { alt: true, during: label });
  const altRes = await aliased;
  check(
    'Alt pressed mid-gesture makes a reference instead of a move (trap 4)',
    /auch unter „Kammermusiksaal“ zeigen/.test(alt.during ?? '') && altRes?.body?.under_id === 28 && (await parentOf(23)) === 20 && (await shown(refRow(mv, 23, 28))),
    alt.during,
  );
  const twice = recordWrites(mv);
  const again = await pointerDrag(mv, treeRow(mv, 24), treeRow(mv, 12), { alt: true, during: label });
  await mv.waitForTimeout(600);
  twice.stop();
  check(
    'an illegal reference says why and sends nothing',
    /schon gezeigt/.test(again.during ?? '') && twice.seen.length === 0,
    `${again.during} · ${twice.said()}`,
  );

  await gotoPage(mv, 12);
  check(
    'on the second parent the referenced page’s card is marked as a reference',
    (await shown(tile(mv, 'dozierende').locator('[data-subpage-card="24"][data-alias]'))) &&
      (await tile(mv, 'dozierende').locator('[data-subpage-card="26"][data-alias]').count()) === 0,
  );
  // 7 and 8 sit on page 7 below 24, 21 on 13; the past Termin 6 is not listed, and 12's own 20
  // shows in its own Termine Bereich.
  const rolled = [7, 8, 21];
  const once = await until(
    () => Promise.all(rolled.map((id) => tile(mv, 'alle-termine').locator(`[data-event="${id}"]`).count())),
    (n) => n.every((x) => x > 0),
    5000,
  );
  check('a roll-up through the reference counts its pages’ Termine once', once.join() === '1,1,1', `${rolled.join()} → ${once.join()}`);
  await mv.close();
}
