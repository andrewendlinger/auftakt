/** BS–BT · the Papierkorb by batch: the list, restore and purge */

import { clickIfThere, gone, gotoPage, open, pageView, pin, shown, tile, toast, topDialog, treeRow, until } from '../browser.mjs';
import { NO_MATCH, UI } from '../config.mjs';
import { check } from '../report.mjs';
import { api, layoutOf, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runTrash(fixtures) {
  const { context, trashSeason } = fixtures;
  const T = scoped(trashSeason.id);
  /** @returns {Promise<any[]>} */
  const batches = async () => {
    const r = await api(T('/deleted'));
    return Array.isArray(r) ? r : [];
  };
  const status = async (path) => (await send('GET', path)).status;
  // The clone's Papierkorb as seeded (docs/VERIFYING.md, „HOME's Papierkorb is eleven batches").
  const seeded = await batches();
  const batchOf = (table, id) => seeded.find((b) => b.root.table === table && b.root.id === id);
  const page9 = batchOf('pages', 9);
  const link61 = batchOf('links', 61);
  const cs5 = seeded.find((b) => b.root.table === 'bereich' && b.note?.bereich?.key === 'cs5');
  const cs18 = seeded.find((b) => b.root.table === 'bereich' && b.note?.bereich?.key === 'cs18');
  const morgenrot = batchOf('pages', 29);
  const afterparty = batchOf('tasks', 54);
  const orphan = batchOf('tasks', 11);
  const link5 = batchOf('links', 5);
  const movedOut = seeded.find((b) => b.reason === 'moved-out');
  /** „2026-12-06 18:52:17" → „06.12.2026": the stamp's own date, no zone applied. */
  const dmy = (at) => String(at ?? '').slice(0, 10).split('-').reverse().join('.');

  console.log('\nBS · der Papierkorb, ein Eintrag je Aktion');
  const t = await open(context, '/');
  await pin(t, trashSeason.id, '/papierkorb');
  const rows = t.locator('[data-batch]');
  const row = (b) => t.locator(`[data-batch="${b?.id ?? NO_MATCH}"]`);
  const shownIds = () => rows.evaluateAll((els) => els.map((e) => Number(/** @type {HTMLElement} */ (e).dataset.batch)));
  await shown(rows);
  const ids = await shownIds();
  check(
    'BS: one entry per batch, newest first — as the server lists them',
    seeded.length === 11 && JSON.stringify(ids) === JSON.stringify(seeded.map((b) => b.id)),
    `${ids} / ${seeded.map((b) => b.id)}`,
  );
  const f4 = await row(morgenrot).innerText().catch(() => '');
  // A real space between the title and its count: copied or read aloud, they stay two phrases.
  check(
    'BS: a page batch leads with its type’s icon and counts what it took along (F4)',
    f4.includes('🎤') && f4.includes('Künstler „Duo Morgenrot“ mit 1 Unterseite und 4 Einträgen'),
    f4.replace(/\n/g, ' | '),
  );
  const task54 = await row(afterparty).innerText().catch(() => '');
  check(
    '…an item batch with its glyph, its subtasks, and the page it was on',
    task54.includes('☑') && task54.includes('Aufgabe „Afterparty-Bar planen“ mit 1 Unteraufgabe') && task54.includes('auf „Late-Night-Set“'),
    task54.replace(/\n/g, ' | '),
  );
  const purgeLine = (b) => row(b).locator('[data-purge-line]').innerText().catch(() => '');
  const lines = { link5: await purgeLine(link5), cs18: await purgeLine(cs18), orphan: await purgeLine(orphan) };
  check(
    'BS: the purge counts down in days — 29 for yesterday’s, 2 for the oldest that expires',
    lines.link5 === 'wird in 29 Tagen endgültig entfernt' && lines.cs18 === 'wird in 2 Tagen endgültig entfernt',
    JSON.stringify(lines),
  );
  check('…and the batch a live subtask hangs off names that instead of a date (F1)', lines.orphan === 'wird nicht automatisch entfernt', lines.orphan);
  const deletedLine = await row(link5).locator('[data-reason-line]').innerText().catch(() => '');
  check(
    'BS: a delete says when, on the stamp’s own date (naive local time)',
    !!link5 && deletedLine === `Gelöscht am ${dmy(link5.at)}`,
    `${deletedLine} — Stempel ${link5?.at}`,
  );
  const moved = row(movedOut);
  const movedLine = await moved.locator('[data-reason-line]').innerText().catch(() => '');
  check(
    'BS: a moved-out batch says where it went, and that a restore leaves the arrival there (F2)',
    movedLine === `Verschoben nach Demofest 2027 am ${dmy(movedOut?.at)}` &&
      (await moved.getAttribute('data-reason').catch(() => null)) === 'moved-out' &&
      (await moved.innerText().catch(() => '')).includes('die Übernahme in Demofest 2027 bleibt dort'),
    movedLine,
  );

  const filter = t.locator('[data-trash-filter]');
  await filter.fill('Morgenrot');
  const byName = await until(shownIds, (v) => v.length === 1);
  await filter.fill('verschoben');
  const byReason = await until(shownIds, (v) => v.length === 1);
  check(
    'BS: the filter narrows by title and by reason',
    byName[0] === morgenrot?.id && byReason[0] === movedOut?.id,
    `Morgenrot → ${byName}, verschoben → ${byReason}`,
  );
  await filter.fill('');
  check('…and an empty filter shows them all again', (await until(shownIds, (v) => v.length === seeded.length)).length === seeded.length);

  // ======================================================================== BT · restore and purge
  console.log('\nBT · Wiederherstellen und endgültig löschen');
  const blocked = await row(link61).locator('[data-blocked]').innerText().catch(() => '');
  const restore61 = row(link61).locator('[data-restore]');
  check(
    'BT: a document on a page that is itself in the Papierkorb cannot come back first, and says why (F3)',
    blocked.includes('„Gestrichenes Nebenkonzert“ liegt selbst im Papierkorb') &&
      (await restore61.isDisabled().catch(() => false)) &&
      (await restore61.getAttribute('title').catch(() => null)) === 'Erst „Gestrichenes Nebenkonzert“ wiederherstellen',
    blocked,
  );

  await clickIfThere(row(page9).locator('[data-restore]'));
  const back9 = toast(t, /Projekt „JW3 · Gestrichenes Nebenkonzert“ wiederhergestellt/);
  check('BT: restoring a page batch is announced, with a way to it', await shown(back9));
  await clickIfThere(back9.getByRole('button', { name: 'Anzeigen' }));
  check(
    '…which lands on the page, its task with it and back in the tree',
    (await shown(pageView(t, 9))) && (await shown(t.locator('tr[data-task-id="52"]'))) && (await shown(treeRow(t, 9))),
    await t.evaluate(() => location.hash),
  );
  check('…and the server has both back', (await status(T('/pages/9'))) === 200 && (await status(T('/tasks/52'))) === 200);

  await t.goto(`${UI}/#/papierkorb`);
  check('BT: with its page back, the document’s restore is free', (await gone(row(link61).locator('[data-blocked]'))) && (await restore61.isEnabled().catch(() => false)));
  await clickIfThere(restore61);
  check(
    '…and it comes back onto that page',
    (await shown(toast(t, /Dokument „Absage an die Agentur“ wiederhergestellt/))) &&
      (await until(() => status(T('/links/61')), (s) => s === 200)) === 200 &&
      (await api(T('/links/61'))).page_id === 9,
  );

  await clickIfThere(row(cs5).locator('[data-restore]'));
  check('BT: restoring a Bereich batch is announced', await shown(toast(t, /Bereich „Alte Sammlung“ wiederhergestellt/)));
  const layout1 = await until(
    () => layoutOf(T, 1),
    (l) => JSON.stringify(l?.layout ?? []).includes('"cs5"'),
  );
  await gotoPage(t, 1);
  check(
    '…the Bereich is back on its page with its document',
    JSON.stringify(layout1?.layout ?? []).includes('"cs5"') &&
      (await status(T('/links/12'))) === 200 &&
      (await shown(tile(t, 'cs5').getByText('Verwaistes Dokument'))),
  );

  // Purge: the dialog counts what is destroyed; a moved-out batch's says the arrival stays.
  await t.goto(`${UI}/#/papierkorb`);
  await clickIfThere(row(movedOut).locator('[data-purge]'));
  const movedPurge = await topDialog(t).innerText().catch(() => '');
  check(
    'BT: purging a moved-out batch says what arrived in the other season stays there',
    movedPurge.includes('Was in Demofest 2027 angekommen ist, bleibt dort.'),
    movedPurge.replace(/\n/g, ' | '),
  );
  await clickIfThere(topDialog(t).getByRole('button', { name: 'Abbrechen' }));
  await clickIfThere(row(morgenrot).locator('[data-purge]'));
  const confirm = t.locator('[data-confirm-purge]');
  const purgeText = await topDialog(t).innerText().catch(() => '');
  check(
    'BT: „Endgültig löschen“ asks first, naming the batch and counting what goes with it',
    (await shown(confirm)) &&
      purgeText.includes('Künstler „Duo Morgenrot“ endgültig löschen?') &&
      purgeText.includes('Mit gelöscht werden 1 Unterseite, 2 Aufgaben, 1 Termin und 1 Kontakt.'),
    purgeText.replace(/\n/g, ' | '),
  );
  await clickIfThere(confirm);
  check(
    '…then the entry is gone for good: off the list, and nothing left to restore',
    (await shown(toast(t, /Künstler „Duo Morgenrot“ endgültig gelöscht/))) &&
      (await gone(row(morgenrot))) &&
      !(await batches()).some((b) => b.id === morgenrot?.id) &&
      (await send('POST', T(`/trash/${morgenrot?.id}/restore`))).status === 404,
  );
  check(
    'BT: the list is the server’s after it all — the moved-out batch still there',
    JSON.stringify(await shownIds()) === JSON.stringify((await batches()).map((b) => b.id)) && (await row(movedOut).count()) === 1,
  );
}
