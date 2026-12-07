/**
 * I–K · deleting a page, and reordering by the ⠿ and in the sidebar.
 *
 * I2 (a delete out of a dirty record form, WP-34) is retired: no form edits a page and no item
 * form carries a delete. Its one lasting point — the count walks through sub-pages rather than
 * stopping at them — is asserted in I on page 23's confirm.
 */

import { sleep } from '../../lib/wait.mjs';
import { clickIfThere, dragHandleOnto, dragOver, gone, grabHandle, moveTo, open, pageView, pin, pointerDrag, ready, shown, tile, toast, topDialog, treeRow, until } from '../browser.mjs';
import { UI } from '../config.mjs';
import { check } from '../report.mjs';
import { api, scoped, send } from '../stack.mjs';

/** Rows of a list endpoint in the order the server keeps them. */
const ordered = (rows) => (Array.isArray(rows) ? [...rows] : []).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runRecords(fixtures) {
  const { context, sorted, trash } = fixtures;
  // Handed forward to `reorder` first thing, so a throw below cannot take its scope with it.
  const S = scoped(sorted.id);
  Object.assign(fixtures, { S });

  // ======================================================================== I · the delete path
  //
  // A clone keeps the row ids, so the counts below are the demo's (docs/VERIFYING.md); its
  // Papierkorb is the demo's too, so the batch is found by its page's name.
  //
  // **How the page was reached is part of the case.** „Daten konnten nicht aktualisiert werden.
  // (not found)" after a delete reproduced when the page was reached by a client-side navigation
  // and *not* after a `page.goto` to it: the unmount raced a DELETE that takes ~2 ms against
  // localhost. The page delete now leaves for the parent before it sends the DELETE (Seitenbaum
  // trap 20), and this case clicks its way in — sidebar row, then Unterseiten card — so the „no
  // error toast" assertion below still means something.
  console.log('\nI · Löschen, Papierkorb, Rückgängig');
  const T = scoped(trash.id);
  const e = await open(context, '/');
  await pin(e, trash.id, '/');
  const top = topDialog(e);

  await clickIfThere(treeRow(e, 21));
  await e.waitForURL(/#\/p\/21$/, { timeout: 15_000 }).catch(() => {});
  // The URL changes with the transition, one query before the cards are on screen.
  const card = e.locator('[data-subpage-card="2"]');
  check('the project is a card on its artist’s page', (await shown(card)) && (await card.count()) === 1);
  await clickIfThere(card);
  await e.waitForURL(/#\/p\/2$/, { timeout: 15_000 }).catch(() => {});
  check('…and the card opens it', await shown(pageView(e, 2)), await e.evaluate(() => location.hash));

  const confirmHeading = e.getByRole('heading', { name: /^Seite „Schulworkshop“ löschen$/ });
  await clickIfThere(e.locator('[data-delete-page]'));
  // The dependents are fetched when the confirm opens, so „Einen Moment …" is on screen first.
  const counted = await until(() => top.innerText().catch(() => ''), (t) => /Mit der Seite gehen/.test(t), 8000);
  check(
    "the confirm counts the page's tasks",
    (await confirmHeading.count()) === 1 && /Mit der Seite gehen 3 Aufgaben in den Papierkorb/.test(counted),
    counted.replace(/\n/g, ' | '),
  );
  check('…and says how to get it back', /„Rückgängig“/.test(counted));

  await e.keyboard.press('Escape');
  check('Escape closes the confirm and leaves the page where it is', (await gone(confirmHeading)) && (await pageView(e, 2).count()) === 1);
  check('…and nothing was deleted', (await send('GET', T('/pages/2'))).status === 200);

  await clickIfThere(e.locator('[data-delete-page]'));
  // `click` waits for the button to enable, which it does once the count is in.
  await clickIfThere(top.locator('[data-confirm-delete]'), 8000);
  await e.waitForURL(/#\/p\/21$/, { timeout: 15_000 }).catch(() => {});
  check('the delete lands on the parent page', (await e.evaluate(() => location.hash)) === '#/p/21', await e.evaluate(() => location.hash));
  const deleted = await until(() => send('GET', T('/pages/2')).then((r) => r.status), (s) => s === 404);
  check('the page is soft-deleted', deleted === 404, `HTTP ${deleted}`);

  // Scoped to the toast that names *this* page: toasts stack and hold six seconds, so an earlier
  // step's „Rückgängig" may still be up and `.first()` would revert the wrong row.
  check('an undo toast names the deleted page', await shown(toast(e, /Schulworkshop/)));
  // Read after the toast, which lands once the delete settled: the parent view must not ask for
  // the row now in the Papierkorb and report that as a failure.
  check('…and no „nicht aktualisiert" error toast beside it', (await toast(e, /nicht aktualisiert/).count()) === 0);
  check('the card disappears from the parent page', await gone(card));
  check('…and the row from the sidebar', await gone(treeRow(e, 2)));

  // A bookmark to the deleted page must say so, not spin and not serve the cache (PGS-05).
  await e.goto(`${UI}/#/p/2`);
  await e.reload(); // a `goto` to a different hash keeps data-app-ready — it says nothing about the route
  await ready(e);
  check('a bookmark to the deleted page shows „nicht gefunden“ (PGS-05)', await shown(e.getByText('Seite nicht gefunden')));

  // One user action, one batch — the page took its three tasks along in the same row. By its
  // title, because the demo's link 5 lies in the Papierkorb *on* this page and names it too.
  await e.goto(`${UI}/#/papierkorb`);
  await e.reload();
  await ready(e);
  const batch = e.locator('[data-batch]').filter({ hasText: '„NQ2 · Schulworkshop“' });
  check(
    'the Papierkorb lists the page as one batch',
    (await shown(batch)) && (await batch.count()) === 1,
    (await batch.allInnerTexts()).map((t) => t.replace(/\n/g, ' ')).join(' || '),
  );
  await clickIfThere(batch.locator('[data-restore]'));
  const restored = await until(() => send('GET', T('/pages/2')).then((r) => r.status), (s) => s === 200);
  check('restoring brings it back', restored === 200, `HTTP ${restored}`);
  const tasksBack = await until(() => api(T('/tasks?page_id=2')), (r) => Array.isArray(r) && r.length === 3);
  check('…with its tasks', Array.isArray(tasksBack) && tasksBack.length === 3, `${tasksBack?.length} Aufgaben`);

  // The count walks *through* sub-pages: Künstler 23 reaches its two Projekte, 14 tasks across
  // the three pages, a contact and an event. Then one undo brings the whole subtree back.
  await e.goto(`${UI}/#/`);
  await e.reload();
  await ready(e);
  await clickIfThere(treeRow(e, 23));
  await e.waitForURL(/#\/p\/23$/, { timeout: 15_000 }).catch(() => {});
  await shown(pageView(e, 23));
  await clickIfThere(e.locator('[data-delete-page]'));
  const cascade = await until(() => top.innerText().catch(() => ''), (t) => /Mit der Seite gehen/.test(t), 8000);
  check(
    'the confirm counts through the sub-pages, not up to them',
    /\b2 Unterseiten\b/.test(cascade) && /\b14 Aufgaben\b/.test(cascade) && /\b1 Kontakt\b/.test(cascade) && /\b1 Termin\b/.test(cascade),
    cascade.replace(/\n/g, ' | '),
  );
  await clickIfThere(top.locator('[data-confirm-delete]'), 8000);
  await e.waitForURL(/#\/$/, { timeout: 15_000 }).catch(() => {});

  // Read the deleted state, then press „Rückgängig", then assert: the toast is dismissed by a
  // plain 6 s timer that hovering does not pause, so the click goes first and the reads that
  // describe the undone state cannot be taken after it.
  const subtreeGone = await until(
    () => Promise.all([23, 5, 6].map((id) => send('GET', T(`/pages/${id}`)).then((r) => r.status))),
    (s) => s.every((x) => x === 404),
    5000,
  );
  const hits = await api(T(`/search?q=${encodeURIComponent('Klanginstallation')}`));
  const undone = await clickIfThere(toast(e, /Kollektiv Halbton/).getByRole('button', { name: 'Rückgängig' }), 4000);
  const subtreeBack = await until(
    () => Promise.all([23, 5, 6].map((id) => send('GET', T(`/pages/${id}`)).then((r) => r.status))),
    (s) => s.every((x) => x === 200),
  );
  check('the page goes with both its sub-pages', subtreeGone.every((x) => x === 404), subtreeGone.join(' '));
  check(
    '…and takes them out of the search',
    Array.isArray(hits.pages) && !hits.pages.some((p) => p.id === 5),
    JSON.stringify((hits.pages ?? []).map((p) => p.id)),
  );
  check('one undo brings the whole subtree back', undone && subtreeBack.every((x) => x === 200), subtreeBack.join(' '));
  await e.close();

  // ======================================================================== J · reordering
  //
  // The payload is a private MIME type, because `text/plain` made every drag a native *text* drag
  // that any editable element accepts, so releasing a row over an inline editor typed the raw row
  // id into it (CCL-15); and the arm is released from the *window*, because a grab that ends
  // anywhere but on the ⠿ left the row `draggable` for good (CCL-19).
  //
  // The interleaving is the point of the contact cases. Page 1's three contacts carry
  // `sort_order` 0, 6, 7 and page 21's two carry 1, 8, so a reorder that renumbered by hand — or
  // renumbered the wrong page's list — reshuffles rows on a page nobody was looking at. Each half
  // therefore asserts the *other* page stayed put.
  console.log('\nJ · Umsortieren — Kontakte per ⠿, Seiten im Baum');
  const f = await open(context, '/p/1');
  await pin(f, sorted.id, '/p/1');

  const contactsOf = (pageId) => api(S(`/contacts?page_id=${pageId}`)).then(ordered);
  const stamps = (rows) => rows.map((c) => `${c.name}:${c.sort_order}`).join(' | ');
  const projectContacts = tile(f, 'kontakte').locator('li');
  const artistBefore = stamps(await contactsOf(21));
  const projectBefore = (await contactsOf(1)).map((c) => c.name);

  await dragHandleOnto(
    f,
    projectContacts.filter({ hasText: 'Wanda Groß' }).first(),
    projectContacts.filter({ hasText: 'Merle Dahlke' }).first(),
  );
  const moved = await until(() => contactsOf(1), (r) => r[0]?.name === 'Wanda Groß');
  check('the third contact moved to the top', moved[0]?.name === 'Wanda Groß', stamps(moved));
  check(
    '…and nothing else changed its relative order',
    JSON.stringify(moved.slice(1).map((c) => c.name)) === JSON.stringify(projectBefore.filter((n) => n !== 'Wanda Groß')),
    stamps(moved),
  );
  // The renumbering covers the whole of *this* list, which is what makes the interleave safe.
  check('sort_order is renumbered 0..n-1', JSON.stringify(moved.map((c) => c.sort_order)) === '[0,1,2]', stamps(moved));
  check('the other page’s interleaved rows are untouched', stamps(await contactsOf(21)) === artistBefore, artistBefore);

  await f.goto(`${UI}/#/p/21`);
  await f.reload();
  await ready(f);
  const artistContacts = tile(f, 'kontakte').locator('li');
  await dragHandleOnto(
    f,
    artistContacts.filter({ hasText: 'Sven Ostermann' }).first(),
    artistContacts.filter({ hasText: 'Piet Aalders' }).first(),
  );
  const movedArtist = await until(() => contactsOf(21), (r) => r[0]?.name === 'Sven Ostermann');
  check('contacts reorder on the Künstler page too', movedArtist[0]?.name === 'Sven Ostermann', stamps(movedArtist));
  check('…and this time it is page 1’s rows that stay put', stamps(await contactsOf(1)) === stamps(moved), stamps(moved));

  // Page order is the sidebar's: the Unterseiten cards are drop targets only (Seitenbaum trap 21).
  // A sidebar row drags by pointer; the top band of the first Künstler row is the gap above it
  // (`treeDrop`), so the depth cannot drift into a re-nest.
  const childrenOf = async (parentId) =>
    ordered((await api(S('/pages'))).filter?.((p) => p.parent_id === parentId)).map((p) => p.id);
  const root = (await api(S('/pages'))).find?.((p) => p.parent_id === null)?.id ?? 20;
  const rootBefore = await childrenOf(root);
  const underBefore = await childrenOf(21);
  const first = treeRow(f, rootBefore[0] ?? 21);
  const firstBox = await first.boundingBox().catch(() => null);
  const dragged = firstBox
    ? await pointerDrag(f, treeRow(f, 24), { x: firstBox.x + firstBox.width / 2, y: firstBox.y + firstBox.height * 0.15 })
    : { ok: false };
  const expected = moveTo(rootBefore, 24, rootBefore[0]);
  const rootAfter = await until(() => childrenOf(root), (ids) => ids[0] === 24);
  check('a Künstler dragged above the first one leads the root’s pages', dragged.ok && rootAfter[0] === 24, rootAfter.join(' '));
  check('…and the others kept their relative order', JSON.stringify(rootAfter) === JSON.stringify(expected), `${rootAfter.join(' ')} statt ${expected.join(' ')}`);
  check('…while another page’s sub-pages stayed put', JSON.stringify(await childrenOf(21)) === JSON.stringify(underBefore), underBefore.join(' '));
  check('…and the window did not navigate', (await f.evaluate(() => location.hash)) === '#/p/21', await f.evaluate(() => location.hash));
  await f.reload();
  await ready(f);
  // Polled: `ready()` can arrive on the 700 ms budget with the tree still in flight.
  const rows = await until(
    () => f.locator('[data-tree-row][data-depth="1"]').evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-tree-row')))),
    (list) => list.length >= rootBefore.length,
  );
  check('the persisted order survives a reload', JSON.stringify(rows) === JSON.stringify(expected), rows.join(' '));

  // ======================================================================== K · the drag’s limit
  //
  // Links are one flat `sort_order` sequence rendered in groups, so a drop across a category
  // would move a row under a heading that contradicts it — `canDrop` refuses those pairings.
  // Page 1's „Technik" is the only link group with two rows, and its `sort_order` values (0, 6)
  // are interleaved with the other groups' (2, 5, 7) — the same trap as the contacts above.
  //
  // A refused drop used to be silent: the row snapped back, and a rule nobody can see reads as a
  // broken feature (WP-35). So the refusal is asserted three ways — the handle's tooltip names the
  // limit, the foreign groups dim *mid-flight*, and the release changes nothing.
  console.log('\nK · Links sortieren nur innerhalb ihrer Kategorie');
  await f.goto(`${UI}/#/p/1`);
  await f.reload();
  await ready(f);

  const links = () => api(S('/links?page_id=1')).then((r) => ordered(r).map((l) => l.label));
  const linkRows = tile(f, 'links').locator('li');
  const rider = linkRows.filter({ hasText: 'Technikrider' }).first();
  const plan = linkRows.filter({ hasText: 'Bühnenplan' }).first();
  const vertrag = linkRows.filter({ hasText: 'Vertrag (unterschrieben)' }).first();
  const linksBefore = await links();

  await dragHandleOnto(f, plan, rider);
  const linksAfter = await until(links, (l) => l.indexOf('Bühnenplan') < l.indexOf('Technikrider (PDF)'));
  check(
    'a link leads its category group after the drag',
    linksAfter.indexOf('Bühnenplan') < linksAfter.indexOf('Technikrider (PDF)'),
    linksAfter.join(' | '),
  );
  // Lifting one item out of the *whole* list and re-inserting it keeps every other item's
  // relative position, so renumbering all of them afterwards rewrites nothing else.
  const others = (l) => l !== 'Bühnenplan';
  check(
    'every link outside the group kept its relative order',
    JSON.stringify(linksAfter.filter(others)) === JSON.stringify(linksBefore.filter(others)),
    linksAfter.filter(others).join(' | '),
  );

  const tooltip = await plan.locator('[title^="Zum Verschieben ziehen"]').first().getAttribute('title').catch(() => null);
  check('the handle names the limit', tooltip === 'Zum Verschieben ziehen (innerhalb der Kategorie)', String(tooltip));

  // Hold the drag over the foreign group and read the dimming before releasing. It is a CSS
  // transition, so poll for it, and require the dragged row's own group to stay lit — the half
  // that fails if the dimming is simply applied to everything.
  const groups = () =>
    tile(f, 'links')
      .locator('div.transition-opacity')
      .evaluateAll((els) => els.map((el) => [el.querySelector('span')?.textContent?.trim() ?? '', getComputedStyle(el).opacity]));
  const grabbed = await grabHandle(f, plan);
  if (grabbed) await dragOver(f, vertrag);
  const dimmed = await until(groups, (gs) => gs.some(([name, o]) => !/technik/i.test(name) && Number(o) < 0.6), 5000);
  check(
    'mid-flight the foreign groups dim and the source group stays lit',
    grabbed &&
      dimmed.length > 1 &&
      dimmed.every(([name, o]) => (/technik/i.test(name) ? Number(o) === 1 : Number(o) < 0.6)) &&
      dimmed.some(([name]) => /vertrag/i.test(name)),
    JSON.stringify(dimmed),
  );
  await f.mouse.up();

  // A refused drop issues no request at all, so there is nothing to poll for — the honest shape
  // is a beat longer than the reorder above took, then the same read.
  await sleep(800);
  const refused = await links();
  check('the refused drop across the category border changed nothing', JSON.stringify(refused) === JSON.stringify(linksAfter), refused.join(' | '));

  // The ⠿ used to be invisible until the row was hovered (WP-35). Reload with the pointer parked
  // off every row, so nothing is hovered and the resting state is what is measured.
  await f.mouse.move(1390, 990);
  await f.reload();
  await ready(f);
  const rest = await tile(f, 'links')
    .locator('[title^="Zum Verschieben ziehen"]')
    .first()
    .evaluate((el) => getComputedStyle(el).opacity)
    .catch(() => '0');
  check('a handle nobody is hovering is still visible', Number(rest) > 0.2, `opacity ${rest}`);
  await f.close();
}
