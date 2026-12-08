/**
 * AZ–BA2 · the sidebar's page tree. AZ reads it on HOME (depth, references, the current row,
 * collapse, and the Unterseiten cards it opens from); BA writes to it in `treeSeason` (new pages, the page menu, the toggle, the broadcast);
 * BA2 edits a page's Kürzel there — in the header, and through „Kürzel hinzufügen" in the page menu.
 */

import { RUN, UI } from '../config.mjs';
import {
  clickIfThere,
  gone,
  gotoPage,
  menuItem,
  open,
  openPageMenu,
  pageView,
  pin,
  pressUndo,
  refRow,
  rowAction,
  shown,
  treeRow,
  until,
  windows,
} from '../browser.mjs';
import { check } from '../report.mjs';
import { api, scoped } from '../stack.mjs';

/** Every `/api/` request a window sends from now on, for „this sent nothing". */
function recordApi(page) {
  /** @type {string[]} */
  const seen = [];
  const on = (r) => {
    if (r.url().includes('/api/')) seen.push(`${r.method()} ${r.url().replace(/^.*\/api/, '')}`);
  };
  page.on('request', on);
  return { seen, stop: () => page.off('request', on) };
}

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runTree(fixtures) {
  const { HOME, context, treeSeason } = fixtures;

  // ======================================================================== AZ · reading the tree
  console.log('\nAZ · Seitenbaum lesen');
  const H = scoped(HOME);
  const live = (await api(H('/pages'))).map((p) => p.id).sort((a, b) => a - b);
  const w = await open(context, '/p/24');
  await shown(pageView(w, 24));
  const rowIds = () => w.locator('[data-tree-row]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-tree-row'))));
  const shownIds = await rowIds();
  check(
    'every live page has exactly one tree row',
    [...shownIds].sort((a, b) => a - b).join() === live.join(),
    `Baum ${shownIds.length}, API ${live.length}`,
  );
  check('the trashed page 9 has none', (await treeRow(w, 9).count()) === 0);
  const depths = await Promise.all([20, 12, 26, 13].map((id) => treeRow(w, id).getAttribute('data-depth')));
  check('the chain 20 › 12 › 26 › 13 is depth 0–3', depths.join() === '0,1,2,3', depths.join());

  const ref = refRow(w, 24, 12);
  check(
    'page 24 also shows under 12 as an italic reference row with the alias badge',
    (await ref.count()) === 1 && (await ref.locator('span.italic').innerText().catch(() => '')) === 'Jonas Wehrmann' && (await ref.locator('svg').count()) > 0,
  );
  const row12 = await treeRow(w, 12).innerText();
  check('a row carries its type icon and code badge (KA1)', /📋/.test(row12) && /KA1/.test(row12), row12.replace(/\n/g, ' '));

  const selected = () => w.locator('[role="treeitem"][aria-selected="true"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tree-row')));
  check('the current page is the one selected row', (await selected()).join() === '24', (await selected()).join());
  await gotoPage(w, 20);
  await clickIfThere(ref);
  const viaRef = await w
    .waitForURL((u) => u.hash === '#/p/24', { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  check('the reference row opens the page itself', viaRef && (await shown(pageView(w, 24))));
  await gotoPage(w, 20);
  // The Künstler cards on the Übersicht: 21 carries a rich note and its projects' tasks.
  const cardsOf = await api(H('/dashboard?page_id=20'));
  const c21 = cardsOf.cards?.['21'];
  const card21 = w.locator('[data-subpage-card="21"]').first();
  await shown(card21.locator('[data-card-progress]'));
  // `innerText` of a clamped box is all of its text: the clamp is read off its height.
  const preview = await card21
    .locator('[data-card-notes]')
    .evaluate((el) => ({ text: el.textContent ?? '', lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)) }))
    .catch(() => null);
  check(
    'a card shows its page’s notes as plain text, at most three lines',
    !!preview && preview.text.startsWith('Streichquartett, Residenz über das ganze Festival.') && !/[<>*\[\]]/.test(preview.text) && preview.lines >= 1 && preview.lines <= 3,
    JSON.stringify(preview),
  );
  const progress = await card21.locator('[data-card-progress]').innerText().catch(() => '');
  const barPct = await card21
    .locator('[data-card-progress] > span > span')
    .evaluate((el) => Math.round((el.getBoundingClientRect().width / (el.parentElement?.getBoundingClientRect().width || 1)) * 100))
    .catch(() => -1);
  check(
    '…and a bar with „x/y erledigt“, the server’s numbers',
    !!c21 && c21.total > 0 && progress.trim() === `${c21.done}/${c21.total} erledigt` && Math.abs(barPct - c21.pct) <= 1,
    `${progress} · ${barPct} % · ${JSON.stringify(c21)}`,
  );
  const bare = (await api(H('/pages'))).find((p) => p.name === 'Kollektiv Halbton')?.id;
  // Per row of cards (tile and top): each progress bar's top, and whether its card shows notes.
  // A grid row stretches its cards anyway; only the pinned footer puts the bars on one line.
  const rows = await w.locator('[data-subpage-card]').evaluateAll((els) => {
    const byTop = new Map();
    for (const e of els) {
      const bar = e.querySelector('[data-card-progress]');
      if (!bar) continue;
      const key = `${e.parentElement?.closest('[data-tile]')?.getAttribute('data-tile')}:${Math.round(e.getBoundingClientRect().top)}`;
      byTop.set(key, [...(byTop.get(key) ?? []), { bar: Math.round(bar.getBoundingClientRect().top), notes: !!e.querySelector('[data-card-notes]') }]);
    }
    return [...byTop.values()].filter((cards) => cards.length > 1);
  });
  const mixed = rows.filter((cards) => cards.some((c) => c.notes) && cards.some((c) => !c.notes));
  check(
    '…a card without notes shows none, and in a row of cards with and without notes the progress bars line up',
    !!bare &&
      (await w.locator(`[data-subpage-card="${bare}"]`).count()) > 0 &&
      (await w.locator(`[data-subpage-card="${bare}"] [data-card-notes]`).count()) === 0 &&
      mixed.length > 0 &&
      rows.every((cards) => Math.max(...cards.map((c) => c.bar)) - Math.min(...cards.map((c) => c.bar)) <= 1),
    `${bare} · ${JSON.stringify(rows)}`,
  );
  await clickIfThere(w.locator('[data-subpage-card="21"]'));
  const viaCard = await until(selected, (s) => s.join() === '21', 8000);
  check('…and after an Unterseiten card click the selection follows the route', viaCard.join() === '21', viaCard.join());

  // Collapse on another branch: navigating re-opens the current page's ancestors (trap 17).
  await gotoPage(w, 24);
  const net = recordApi(w);
  await clickIfThere(treeRow(w, 21).locator('button[aria-label="Zuklappen"]'));
  const folded = await gone(treeRow(w, 1), 5000);
  await w.waitForTimeout(300);
  net.stop();
  check(
    'collapsing 21 takes its children out of the DOM and sends nothing',
    folded && (await treeRow(w, 21).getAttribute('aria-expanded')) === 'false' && net.seen.length === 0,
    net.seen.join(', ') || 'keine Anfrage',
  );
  await w.reload();
  await shown(pageView(w, 24));
  check(
    '…and survives a reload of that window',
    (await treeRow(w, 21).getAttribute('aria-expanded')) === 'false' && (await treeRow(w, 1).count()) === 0,
    String(await w.evaluate(() => sessionStorage.getItem('auftakt.tree.collapsed'))),
  );
  const fresh = await open(context, '/p/24');
  check('a fresh window starts expanded', await shown(treeRow(fresh, 1)));
  await fresh.close();
  await gotoPage(w, 1);
  check(
    'navigating to a hidden page re-opens its ancestors',
    (await shown(treeRow(w, 1))) && (await treeRow(w, 21).getAttribute('aria-expanded')) === 'true',
  );
  await w.close();

  // ======================================================================== BA · writing to the tree
  console.log('\nBA · Seitenbaum schreiben');
  const T = scoped(treeSeason.id);
  const venue = (await api(T('/types'))).find?.((x) => x.key === 'spielstaette')?.id;
  const [a, b] = await windows(context, 2);
  await pin(a, treeSeason.id, '/');
  await pin(b, treeSeason.id, '/');
  await shown(pageView(a, 20));
  await shown(pageView(b, 20));

  const name = `Probebühne ${RUN}`;
  await clickIfThere(a.locator('[data-new-page]'));
  await clickIfThere(a.locator('[data-new-page-type="spielstaette"]'));
  const landed = await a
    .waitForURL((u) => /^#\/p\/\d+$/.test(u.hash) && u.hash !== '#/p/20', { timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  const nameField = a.locator('[data-page-header] input');
  const focused = landed && (await shown(nameField, 5000)) && (await nameField.evaluate((el) => el === document.activeElement).catch(() => false));
  check('„+ Seite“ → Spielstätte creates the page and lands on it with the name focused', focused, await a.evaluate(() => location.hash));
  await nameField.fill(name);
  await nameField.press('Enter');
  const made = await until(
    async () => (await api(T('/pages'))).find?.((p) => p.name === name),
    (p) => !!p,
    8000,
  );
  check(
    '…Enter names it, under the page it was made from, as a Spielstätte',
    !!made && made.parent_id === 20 && made.type_id === venue && (await shown(treeRow(a, made.id).filter({ hasText: name }))),
    made ? `parent ${made.parent_id}, Typ ${made.type_id}` : 'keine Seite',
  );
  check('the page made in window A appears in window B’s tree without a reload', !!made && (await shown(treeRow(b, made?.id ?? -1).filter({ hasText: name }))));

  await gotoPage(a, 12);
  await clickIfThere(a.locator('[data-new-subpage]'));
  await clickIfThere(a.locator('[data-new-page-type="projekt"]'));
  const sub = await a
    .waitForURL((u) => /^#\/p\/\d+$/.test(u.hash) && u.hash !== '#/p/12', { timeout: 10_000 })
    .then(() => Number(new URL(a.url()).hash.split('/').pop()))
    .catch(() => null);
  const subPage = sub ? await api(T(`/pages/${sub}`)) : null;
  check(
    '„+ Unterseite“ on 12 makes a Projekt under it, a depth-2 row',
    subPage?.parent_id === 12 && (await treeRow(a, sub ?? -1).getAttribute('data-depth').catch(() => null)) === '2',
    `${sub} unter ${subPage?.parent_id}`,
  );
  await a.keyboard.press('Escape'); // the name field stays as it is

  /** The page a „+" lands on after its type is picked, or null. */
  const madeFrom = async (from) => {
    await a
      .waitForURL((u) => /^#\/p\/\d+$/.test(u.hash) && u.hash !== from, { timeout: 10_000 })
      .catch(() => {});
    const id = Number(new URL(a.url()).hash.match(/^#\/p\/(\d+)$/)?.[1] ?? NaN);
    await a.keyboard.press('Escape');
    return Number.isNaN(id) || `#/p/${id}` === from ? null : api(T(`/pages/${id}`));
  };
  // Not on 22 means the window was pulled back to the page made above, and `madeFrom` reads that.
  const on22 = await gotoPage(a, 22);
  const before = new URL(a.url()).hash;
  await rowAction(treeRow(a, 27), '[data-new-subpage-of="27"]');
  await clickIfThere(a.locator('[data-new-page-type="projekt"]'));
  const underRow = await madeFrom('#/p/22');
  check(
    'a tree row’s hover „+“ makes the page under that row, not under the open one',
    on22 && underRow?.parent_id === 27 && (await treeRow(a, underRow.id).getAttribute('data-depth').catch(() => null)) === '2',
    `${on22 ? '' : `auf ${before} statt #/p/22 — `}${underRow?.id} unter ${underRow?.parent_id}`,
  );
  await refRow(a, 24, 12).hover();
  check('…and a reference row has none', (await refRow(a, 24, 12).locator('[data-new-subpage-of]').count()) === 0);

  // The router commits a route as a transition and runs its effects a task later. Navigating from
  // an observer of that commit lands in the gap every time instead of by timing (trap 23).
  await gotoPage(a, 22);
  await a.evaluate(() => {
    const selected = () => document.querySelector('[role="treeitem"][aria-selected="true"]')?.getAttribute('data-tree-row');
    const mo = new MutationObserver(() => {
      const id = selected();
      if (!id || id === '22') return;
      mo.disconnect();
      document.documentElement.dataset.leftNew = id;
      location.hash = '#/p/20';
    });
    mo.observe(document.querySelector('[data-sidebar]') ?? document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected'] });
  });
  await clickIfThere(a.locator('[data-new-subpage]'));
  await clickIfThere(a.locator('[data-new-page-type="projekt"]'));
  const stayed = await shown(pageView(a, 20), 8000);
  const left = Number(await a.evaluate(() => document.documentElement.dataset.leftNew ?? NaN));
  const leftPage = left > 0 ? await api(T(`/pages/${left}`)) : null;
  const hash = new URL(a.url()).hash;
  check(
    '…and leaving the new page before its view has settled is not undone by its rename state',
    leftPage?.parent_id === 22 && stayed && hash === '#/p/20',
    `${left > 0 ? `Seite ${left} unter ${leftPage?.parent_id} verlassen` : 'neue Seite nie gerendert'}, Fenster auf ${hash}`,
  );

  await a.goto(`${UI}/#/einstellungen`);
  await clickIfThere(a.locator('[data-new-page]'));
  await clickIfThere(a.locator('[data-new-page-type="kuenstler"]'));
  const offPage = await madeFrom('#/einstellungen');
  check('off the page routes „+ Seite“ is still there and makes the page under the root', offPage?.parent_id === 20, `${offPage?.id} unter ${offPage?.parent_id}`);

  const menu = await openPageMenu(a, 22);
  check('right-click on a row opens its page menu', !!menu && (await menu.locator('[data-menu-item="move-to"]').count()) === 1);
  await a.keyboard.press('Escape');
  check('…and Escape closes it', await gone(a.locator('[data-panel="page-menu"]'), 3000));

  const toggle = a.locator('[data-sidebar-toggle]');
  await clickIfThere(toggle);
  const hidden = await gone(a.locator('[data-sidebar]'), 3000);
  check('the sidebar toggle hides the tree', hidden && (await toggle.getAttribute('aria-pressed')) === 'false');
  await clickIfThere(toggle);
  check('…and brings it back', (await shown(a.locator('[data-sidebar]'), 3000)) && (await toggle.getAttribute('aria-pressed')) === 'true');

  // ======================================================================== BA2 · a page's Kürzel
  // Edited where the name is, in the header: a click on the badge, or „Kürzel hinzufügen" in the
  // page bar's ⋯ for a page without one (11, the demo's one Projekt without). Stored NULL when
  // cleared; its undo is Cmd+Z, as a rename's is.
  console.log('\nBA2 · das Kürzel einer Seite');
  const codeOf = async (id) => (await api(T(`/pages/${id}`))).code;
  const rowText = (w, id) => treeRow(w, id).innerText().catch(() => '');
  /** Type into an open Kürzel editor and press `key`; false when none opened, so the checks report it rather than the file throwing. */
  const typeCode = (field, text, key) =>
    field
      .fill(text, { timeout: 5000 })
      .then(() => field.press(key))
      .then(() => true, () => false);
  await gotoPage(a, 12);
  const badge = pageView(a, 12).locator('[data-page-code]');
  const codeField = pageView(a, 12).locator('[data-kicker] input');
  await clickIfThere(badge);
  check(
    'a click on the Kürzel opens it in the header, focused, holding its value',
    (await shown(codeField, 5000)) &&
      (await codeField.inputValue().catch(() => null)) === 'KA1' &&
      (await codeField.evaluate((el) => el === document.activeElement).catch(() => false)),
  );
  await typeCode(codeField, 'KA9', 'Enter');
  const edited = await until(() => codeOf(12), (c) => c === 'KA9', 8000);
  const sideEdited = await until(() => rowText(a, 12), (t) => /KA9/.test(t), 5000);
  check(
    '…Enter stores the new one, and the header and the sidebar show it',
    edited === 'KA9' && (await badge.innerText().catch(() => '')) === 'KA9' && /KA9/.test(sideEdited),
    `${edited} · ${sideEdited.replace(/\n/g, ' ')}`,
  );
  check('…the other window’s sidebar as well', /KA9/.test(await until(() => rowText(b, 12), (t) => /KA9/.test(t), 5000)));

  const codeNet = recordApi(a);
  await clickIfThere(badge);
  const typedXX = await typeCode(codeField, 'XX', 'Escape');
  await a.waitForTimeout(300);
  codeNet.stop();
  const writes = codeNet.seen.filter((r) => !r.startsWith('GET'));
  check(
    'Escape leaves it as it was and sends nothing',
    typedXX && (await codeField.count()) === 0 && (await badge.innerText().catch(() => '')) === 'KA9' && writes.length === 0,
    writes.join(', ') || 'keine Schreibanfrage',
  );

  await clickIfThere(badge);
  await typeCode(codeField, '', 'Enter');
  const cleared = await until(() => codeOf(12), (c) => c === null, 8000);
  const sideCleared = await until(() => rowText(a, 12), (t) => !/KA9/.test(t), 5000);
  check(
    'clearing it removes the Kürzel — NULL, and no badge in the header or the sidebar',
    cleared === null && (await gone(badge, 5000)) && !/KA9/.test(sideCleared),
    `${JSON.stringify(cleared)} · ${sideCleared.replace(/\n/g, ' ')}`,
  );
  const undone = await pressUndo(a);
  const back = await until(() => codeOf(12), (c) => c === 'KA9', 8000);
  check(
    'Cmd+Z puts it back, with a toast like a rename’s, and the sidebar follows',
    /Kürzeländerung rückgängig gemacht/.test(undone) && back === 'KA9' && /KA9/.test(await until(() => rowText(a, 12), (t) => /KA9/.test(t), 5000)),
    `${undone} · ${back}`,
  );

  const withCode = await openPageMenu(a);
  const offeredWith = withCode ? await menuItem(withCode, 'add-code').count() : -1;
  await a.keyboard.press('Escape');
  await gotoPage(a, 11);
  const without = await openPageMenu(a);
  const add = without ? menuItem(without, 'add-code') : null;
  check(
    '„Kürzel hinzufügen“ is in the ⋯ of a page without one, and not of a page with one',
    offeredWith === 0 && !!add && (await add.innerText().catch(() => '')).startsWith('Kürzel hinzufügen'),
    `mit Kürzel ${offeredWith}`,
  );
  const newField = pageView(a, 11).locator('[data-kicker] input');
  if (add) await clickIfThere(add);
  check(
    '…and opens the same editor in the header, focused and empty',
    (await shown(newField, 5000)) &&
      (await newField.inputValue().catch(() => null)) === '' &&
      (await newField.evaluate((el) => el === document.activeElement).catch(() => false)),
  );
  await typeCode(newField, '  NR1  ', 'Enter');
  const added = await until(() => codeOf(11), (c) => c === 'NR1', 8000);
  check(
    '…where a new one is stored trimmed and shows in the sidebar',
    added === 'NR1' && /NR1/.test(await until(() => rowText(a, 11), (t) => /NR1/.test(t), 5000)),
    JSON.stringify(added),
  );
  await a.close();
  await b.close();
}
