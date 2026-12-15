/**
 * AH–AK · the archive and its boundary — `#/archiv` and `#/papierkorb` are two pages now.
 *
 * AH: the „Festival" list is the root page's Aufgaben, and „Fortschritt" is read on page 3's
 * Statistik Bereich (the Festival template has none). AI: retired are „each Papierkorb row has two
 * controls" and the search narrowing the Papierkorb in either direction (PGS-22) — the Papierkorb
 * is no longer on this page; the Archiv's own filter is still read. AI2: the parked batch is F1,
 * the orphan's trashed parent, since v2 parks only a batch a live subtask still references.
 * AJ: the boundary tasks sit on the empty season's root page. AK: moving the done flag clears no
 * `erledigt_am`, so the flag's round trip puts the row back into the archive under its own date.
 */

import { sleep } from '../../lib/wait.mjs';
import { clickIfThere, gone, gotoPage, open, pageView, pin, shown, topDialog, unfoldDone, until } from '../browser.mjs';
import { UI } from '../config.mjs';
import { handedOver } from '../fixtures.mjs';
import { check } from '../report.mjs';
import { api, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runArchive(fixtures) {
  const { HOME, agedSeason, context } = fixtures;
  /** `boxOf` comes from `toolbox`, which runs two files earlier. */
  const { boxOf } = handedOver(fixtures, ['boxOf']);
  // ======================================================================== AH–AK · the archive
  //
  // Distinct from I/I2 and BS–BT, which own the **Papierkorb** — soft-deleted batches, restore
  // and purge. This is the age-based archive: a task in the „erledigt" category whose
  // `erledigt_am` has aged past `ARCHIVE_AFTER_DAYS` leaves every live list — the views that stop
  // showing it, what the archived row can and cannot do, and the boundary itself.
  //
  // No date is written down anywhere below. `demo.ts` stamps its archived rows relative to today,
  // so „past the cutoff" holds whenever the gate runs, and AJ's own pair is computed from
  // `/api/settings.archive_after_days` — the same number the page prints under its title.

  /**
   * One row of the archived-task table. `ArchivePage` is a plain `<table>` + `.map()`, not
   * `TaskTable`, so there is no `data-task-id` and no `tbody[data-group-id]` to address.
   * `controls` counts everything but the Zuordnung cell, whose chip is a button that navigates —
   * the way back, not an edit; `chip` is that button's text.
   */
  const archiveRows = (page) =>
    page.evaluate(() =>
      [...document.querySelectorAll('tr[data-archived-task]')].map((tr) => {
        const zuordnung = tr.querySelectorAll('td')[1];
        const others = [...tr.querySelectorAll('td')].filter((td) => td !== zuordnung);
        return {
          id: tr.getAttribute('data-archived-task'),
          title: (tr.querySelector('td')?.textContent ?? '').trim(),
          links: [...(zuordnung?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href') ?? ''),
          chip: [...(zuordnung?.querySelectorAll('button') ?? [])].map((b) => (b.textContent ?? '').trim()).join(' '),
          controls: others.reduce(
            (n, td) => n + td.querySelectorAll('button, input, select, textarea, [contenteditable], [data-comment-box]').length,
            0,
          ),
          taskId: tr.getAttribute('data-task-id'),
        };
      }),
    );

  /** The Archiv page's state: rows on screen and the `EmptyState` text when there are none. */
  const archiveState = (page) =>
    page.evaluate(() => {
      const root = document.querySelector('[data-archive-page]');
      return {
        rows: root?.querySelectorAll('tr[data-archived-task]').length ?? 0,
        empty: (root?.querySelector('div.bg-neutral-50')?.textContent ?? '').trim(),
      };
    });

  /** Whatever task table is on screen, as row ids. */
  // Every row the table holds, „Erledigt" unfolded: done rows start folded under it.
  const rowIds = async (page) => {
    await unfoldDone(page);
    return page.evaluate(() =>
      [...document.querySelectorAll('tr[data-task-id]')].map((tr) => tr.getAttribute('data-task-id') ?? ''),
    );
  };
  Object.assign(fixtures, { rowIds });

  /**
   * A Statistik Bereich's „Fortschritt" tile as one line — „<pct>% <done>/<total> FORTSCHRITT", the
   * label CSS-uppercased. The innermost `div` whose last child is the label.
   */
  const fortschritt = (page, key) =>
    page.evaluate((key) => {
      const tile = [...document.querySelectorAll(`[data-bereich="${key}"] div`)].find(
        (d) => d.lastElementChild?.textContent === 'Fortschritt' && d.lastElementChild.children.length === 0,
      );
      return tile ? /** @type {HTMLElement} */ (tile).innerText.replace(/\s+/g, ' ').trim() : '';
    }, key);

  /** `dayCount` from `client/src/lib/dates.ts` — „1 Tag" / „30 Tage", which the two texts below use. */
  const dayCountDe = (n) => `${n} Tag${n === 1 ? '' : 'e'}`;

  /** `YYYY-MM-DD HH:MM:SS`, local — the shape `acceptsErledigtAm` takes and SQLite compares. */
  const pad2 = (n) => String(n).padStart(2, '0');
  Object.assign(fixtures, { pad2 });
  const stampAt = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };

  // ======================================================================== AH · what the lists drop
  //
  // Read-only, against the demo's own season: the archived rows are `demo.ts`'s and nothing here
  // writes. Two surfaces stop showing an aged task — a page's table and the root page's season-wide
  // list — and „Fortschritt" is the pair, the one number that must *not* stop at that edge (CCL-04).
  console.log('\nAH · Was die Listen verschweigen und was das Archiv zeigt');
  const arc = await open(context, '/');
  await pin(arc, HOME, '/p/1');
  const ROOT = (await api('/pages')).find((p) => p.parent_id === null)?.id;

  const archColumns = await api('/custom-columns');
  const archStatus = archColumns.find((c) => c.kind === 'builtin' && c.key === 'status');
  const archDone = JSON.parse(archStatus?.options ?? '[]').find((o) => o.done)?.value ?? 'done';
  const agedRows = await api('/tasks?scope=archive');
  const liveSeason = await api('/tasks?scope=live');
  const allSeason = await api('/tasks?scope=all');
  const liveIds = new Set(liveSeason.map((t) => t.id));
  check(
    'die Demo pflanzt sechs archivierte Aufgaben: alle erledigt, alle mit Abschlussdatum',
    agedRows.length === 6 && agedRows.every((t) => t.status === archDone && !!t.erledigt_am),
    agedRows.map((t) => `${t.id}:${t.erledigt_am}`).join(' '),
  );
  // The one server-side reading this case takes, and the fixture fact both halves below lean on:
  // the archive is exactly the difference between the two scopes, so „missing from the table" and
  // „listed in the Archiv" are about the same rows and not about two unrelated sets.
  check(
    '…und sie sind genau das, was der Live-Liste fehlt',
    allSeason.length === liveSeason.length + agedRows.length && agedRows.every((t) => !liveIds.has(t.id)),
    `${allSeason.length} alle, ${liveSeason.length} live, ${agedRows.length} archiviert`,
  );

  const p1Live = await api('/tasks?page_id=1&scope=live');
  const p1All = await api('/tasks?page_id=1&scope=all');
  // Polled on the length the assertion then compares: `ready()` also resolves from `BootReady`'s
  // unconditional 700 ms budget, so a one-shot read is an empty table on a loaded runner — and an
  // empty table satisfies „the archived rows are not there" perfectly.
  const p1Rows = await until(() => rowIds(arc), (r) => r.length === p1Live.length, 8000);
  check(
    'die Tabelle der Seite zeigt genau die lebende Liste — die beiden archivierten Zeilen fehlen',
    [...p1Rows].sort().join(' ') === p1Live.map((t) => String(t.id)).sort().join(' '),
    `${p1Rows.join(' ')} statt ${p1Live.map((t) => t.id).join(' ')}`,
  );
  // The pair, and the reason this case needs no date at all: tasks 4 and 53 are both done children
  // of task 1, and only the older one is gone. „Erledigt" on its own archives nothing.
  const youngDone = p1All.find((t) => t.id === 4);
  const agedKid = p1All.find((t) => t.id === 53);
  check(
    '…die beiden erledigten Kinder derselben Aufgabe liegen auf verschiedenen Seiten der Grenze',
    youngDone?.status === archDone &&
      agedKid?.status === archDone &&
      p1Rows.includes('4') &&
      !p1Rows.includes('53'),
    `4 seit ${youngDone?.erledigt_am} → ${p1Rows.includes('4')}, 53 seit ${agedKid?.erledigt_am} → ${p1Rows.includes('53')}`,
  );

  await gotoPage(arc, ROOT);
  // Polled on the *neighbour* the assertion also reads: „the aged row is absent" is true of a
  // table that has not rendered a single row yet.
  const festival = await until(() => rowIds(arc), (r) => r.includes('20'), 8000);
  // The root page's Aufgaben is the second table an aged row could turn up in, and task 27
  // („Save-the-Date verschickt") is the one archived todo on it. Task 20 is its live neighbour,
  // so this is not „the list rendered nothing".
  check(
    'auch die „Festival“-Liste der Wurzelseite lässt die gealterte Saison-Aufgabe weg',
    !festival.includes('27') && festival.includes('20'),
    festival.join(' '),
  );

  // …and the one number that must see *past* the edge. Fed the page's own `scope: 'live'` list,
  // „Fortschritt" falls as work is finished and ages out — 0 %, 0/0 for a page that is finished
  // (CCL-04). Page 3's Statistik (no roll-up) holds archived task 25, so its two counts differ;
  // both are read, because comparing against only one of them passes either way.
  const cnt = (rows) => ({ done: rows.filter((t) => t.status === archDone).length, total: rows.length });
  const allCount = cnt(await api('/tasks?page_id=3&scope=all'));
  const liveCount = cnt(await api('/tasks?page_id=3&scope=live'));
  await gotoPage(arc, 3);
  const tile = await until(() => fortschritt(arc, 'statistik'), (t) => /\d+\/[1-9]/.test(t), 8000);
  check(
    'die „Fortschritt“-Kachel einer Statistik zählt über die Archivgrenze hinweg (CCL-04)',
    tile.includes(`${allCount.done}/${allCount.total}`),
    `${tile} — erwartet ${allCount.done}/${allCount.total}`,
  );
  check(
    '…und die Live-Liste hätte etwas anderes gesagt: sonst prüfte die Zeile darüber nichts',
    allCount.done !== liveCount.done && allCount.total !== liveCount.total,
    `alle ${allCount.done}/${allCount.total}, live ${liveCount.done}/${liveCount.total}`,
  );

  await arc.goto(`${UI}/#/archiv`);
  await shown(arc.locator('[data-archive-page]'));
  const listed = await until(() => archiveRows(arc), (r) => r.length === agedRows.length, 8000);
  check(
    'das Archiv zeigt genau diese sechs und keine andere Zeile',
    listed.map((r) => r.title).sort().join(' | ') === agedRows.map((t) => t.title).sort().join(' | '),
    listed.map((r) => r.title).join(' | ') || 'leer',
  );
  // PGS-24: the line under the title states the policy the server really follows. A hardcoded
  // „30" passes against a build that has stopped reading the constant.
  const retention = (await api('/settings')).archive_after_days;
  const archSub = (await arc.locator('[data-archive-page] h1 + p').first().textContent().catch(() => '')) ?? '';
  check(
    '…unter einem Titel, der die Aufbewahrungsfrist des Servers nennt (PGS-24)',
    archSub.startsWith(`Erledigte Aufgaben, älter als ${dayCountDe(retention)}.`),
    `„${archSub}“ bei archive_after_days=${retention}`,
  );
  // The Zuordnung is the page's path below the root: the outer pages as links, the page itself as
  // a chip. Four depths in one table — the root (27), a Künstler (26), a page under one (24), and
  // F5's row three levels down (58). The expectation is walked off `/pages`, never written down.
  const treePages = await api('/pages');
  const byId = new Map(treePages.map((p) => [p.id, p]));
  const outerPath = (id) => {
    const out = [];
    for (let p = byId.get(byId.get(id)?.parent_id); p && p.parent_id !== null; p = byId.get(p.parent_id)) out.unshift(`#/p/${p.id}`);
    return out.join(' ');
  };
  const zuordnung = [24, 26, 27, 58].map((id) => {
    const task = agedRows.find((t) => t.id === id);
    const row = listed.find((r) => r.id === String(id));
    const page = byId.get(task?.page_id);
    return {
      id,
      ok: !!row && !!page && row.links.join(' ') === outerPath(page.id) && row.chip.includes(page.code || page.name),
      seen: row ? `${row.links.join(' ') || '–'} [${row.chip}]` : 'keine Zeile',
    };
  });
  check(
    'die Zuordnung zeigt den Pfad der Seite: äußere Seiten als Verweis, die Seite selbst als Marke',
    zuordnung.every((z) => z.ok) && outerPath(agedRows.find((t) => t.id === 58)?.page_id).split(' ').length >= 2,
    zuordnung.map((z) => `${z.id}: ${z.seen}${z.ok ? '' : ' ✗'}`).join(' | '),
  );

  // The archive is a view, not a deletion, and the search is where that becomes visible:
  // `/api/search` filters `deleted_at` and the live parents and nothing else. Following the hit
  // lands on the page the task belongs to, where the row is not in the table — the same one-way
  // trip the Zuordnung link makes in AI, asserted there.
  await arc.keyboard.press('ControlOrMeta+k');
  await arc.keyboard.type('Probenraum');
  const found = await until(
    () => arc.locator('#gs-hits [role="option"]').evaluateAll((els) => els.map((e) => e.id)),
    (ids) => ids.includes('gs-hit-t24'),
    8000,
  );
  check(
    'die Suche findet die archivierte Aufgabe weiterhin',
    found.includes('gs-hit-t24'),
    found.join(' ') || 'keine Treffer',
  );
  await arc.keyboard.press('Escape');
  await arc.keyboard.press('Escape');

  // ======================================================================== AI · what the row offers
  //
  // The other half of „a view": an archived row is a *report*, not a task. Case M owns WP-58 on the
  // task table's done row — the strike's propagation into block children and the precondition it
  // relies on — and nothing here re-asserts that mechanism. What is asserted is this page's own
  // markup: four `<td>`s, three of them struck, and a `prose-md--done` of its own.
  console.log('\nAI · Was eine archivierte Zeile hergibt und was nicht');
  // An invariant guard rather than a regression detector, and worth knowing before writing a canary
  // for it: what this line forbids is a control being *added* to the archive table, and no plausible
  // revert of an existing fix takes it red on its own (the `scope: 'all'` canary does, but for the
  // row count). What bites AI is the strike, the Zitat's colour, the filter and the chip's way back.
  // Its pair is the live done row on page 1 at the end of this case, which carries all of them.
  const bare = await until(() => archiveRows(arc), (r) => r.length === agedRows.length, 8000);
  check(
    'keine der Zeilen trägt ein Bedienelement — keinen Knopf, kein Feld, keinen Kommentarkasten',
    bare.length === agedRows.length && bare.every((r) => r.controls === 0 && r.taskId === null),
    bare.map((r) => `${r.title}:${r.controls}`).join(' | ') || 'keine Zeilen',
  );

  // A missing button is not a missing handler: `InlineNotes` opens on a single click and
  // `CommentCell` on a double one, and neither surface exists here. Task 25 is the one archived row
  // with a comment, i.e. the only cell a double click could plausibly open. An invariant guard like
  // the line above, and for the same reason: what it forbids is an editor being *added* here.
  const archCommentRow = arc.locator('tr[data-archived-task]').filter({ hasText: 'Technikrider geprüft' });
  await clickIfThere(arc.locator('tr[data-archived-task]').first().locator('td').first());
  const archCommentBox = await boxOf(archCommentRow.locator('td').nth(3));
  if (archCommentBox) await arc.mouse.dblclick(archCommentBox.x + 20, archCommentBox.y + 8);
  await sleep(500); // long enough for an editor this must not be mounting
  const openedEditors = await arc.locator('.rte-content').count();
  check(
    'ein Klick auf den Titel und ein Doppelklick auf den Kommentar öffnen nichts',
    !!archCommentBox && openedEditors === 0 && (await arc.locator('table input').count()) === 0,
    `${openedEditors} Editoren, Kommentarzelle ${archCommentBox ? 'gefunden' : 'nicht gefunden'}`,
  );

  const look = await arc.evaluate(() => {
    const cs = (el) => (el ? getComputedStyle(el) : null);
    const row = [...document.querySelectorAll('tr[data-archived-task]')].find(
      (r) => (r.querySelectorAll('td')[3]?.textContent ?? '').trim().length > 0,
    );
    if (!row) return null;
    const tds = [...row.querySelectorAll('td')];
    return {
      row: cs(row)?.color ?? '',
      deco: tds.map((td) => cs(td)?.textDecorationLine ?? ''),
      link: cs(tds[1]?.querySelector('a'))?.color ?? 'kein Link',
      quote: cs(row.querySelector('blockquote'))?.color ?? 'kein Zitat',
      cell: cs(tds[3])?.color ?? '',
    };
  });
  check(
    'Aufgabe, „Erledigt am“ und Kommentar sind durchgestrichen — die Zuordnung nicht',
    look?.deco.join(' ') === 'line-through none line-through line-through',
    look?.deco.join(' ') ?? 'keine Zeile mit Kommentar',
  );
  check(
    '…das Grau erbt trotzdem jede Zelle, den Link darin eingeschlossen',
    !!look && look.link === look.row && look.row !== '',
    `Link ${look?.link}, Zeile ${look?.row}`,
  );
  // `.prose-md blockquote` paints `#6b7280` of its own (index.css) and `.prose-md--done` hands it
  // back to the row — so the pair is the assertion and needs no second fixture: the Zitat takes the
  // row's grey *and* is not the colour it would carry without the modifier.
  check(
    'das Zitat im archivierten Kommentar nimmt das Grau der Zeile statt seines eigenen',
    !!look && look.quote === look.cell && look.quote !== 'rgb(107, 114, 128)',
    `Zitat ${look?.quote}, Zelle ${look?.cell}`,
  );

  // The Archiv's own filter. „Keine Treffer." is a different empty state from „Noch nichts
  // archiviert", which case AK reads.
  //
  // Every `fill` here is bounded and swallowed for the reason `clickIfThere` exists: a build that
  // has lost the box would otherwise wait out the default actionability timeout and then **throw**,
  // taking the rest of the run down instead of letting the assertions report.
  const archSearch = arc.locator('[data-archive-filter]');
  const search = (text) => archSearch.fill(text, { timeout: 5000 }).catch(() => {});
  await search('Probenraum');
  const narrowed = await until(() => archiveState(arc), (s) => s.rows === 1, 5000);
  await search('Gelöschter Elterntask');
  const nothing = await until(() => archiveState(arc), (s) => s.rows === 0, 5000);
  check(
    'die Suche verengt das Archiv auf die passende Zeile — und sagt es, wenn keine passt',
    narrowed.rows === 1 && nothing.rows === 0 && nothing.empty === 'Keine Treffer.',
    `${JSON.stringify(narrowed)} / ${JSON.stringify(nothing)}`,
  );
  await search('');
  const cleared = await until(() => archiveState(arc), (s) => s.rows === agedRows.length, 5000);
  check(
    '…geleert steht die Liste wieder vollständig da',
    cleared.rows === agedRows.length,
    JSON.stringify(cleared),
  );

  // What the row *can* do. The Zuordnung's chip is where the task came from and the way back — to
  // the page, not to the row: the archive edge is one-way from here, exactly as it is from the
  // search hit above. By the row's id, not by position: the archived rows tie under the order.
  const badge = await clickIfThere(arc.locator('tr[data-archived-task="24"] td:nth-child(2) button'));
  // Guarded, and the fallback is a plain navigation: a build whose chip goes nowhere must take the
  // line below red and still let the *pair* underneath report, which is about what page 1 holds
  // and not about how it was reached.
  const arrived = badge && (await shown(pageView(arc, 1), 15_000));
  if (!arrived) await gotoPage(arc, 1);
  const backHome = await until(() => rowIds(arc), (r) => r.length === p1Live.length, 8000);
  const backHash = await arc.evaluate(() => location.hash);
  check(
    'die Marke der Zeile führt auf die Seite zurück, wo die Aufgabe herkam',
    arrived && backHash === '#/p/1' && backHome.length === p1Live.length,
    `${badge ? 'geklickt' : 'keine Marke'}, ${backHash}, ${backHome.length} Zeilen`,
  );
  const liveShape = await arc.evaluate(
    (title) => {
      const done = document.querySelector('tr[data-task-id="4"]');
      const commented = document.querySelector('tr[data-task-id="5"]');
      return {
        buttons: done?.querySelectorAll('button').length ?? 0,
        titled: [...(done?.querySelectorAll('button') ?? [])].some((b) => (b.textContent ?? '').trim() === title),
        commentBox: commented?.querySelectorAll('[data-comment-box]').length ?? 0,
      };
    },
    youngDone?.title ?? '',
  );
  check(
    '…wo die archivierte Zeile weiterhin fehlt, ihre lebende erledigte Schwester aber alles trägt, was jener fehlte',
    !backHome.includes('24') &&
      !backHome.includes('53') &&
      liveShape.buttons > 0 &&
      liveShape.titled &&
      liveShape.commentBox === 1,
    `${JSON.stringify(liveShape)}, 24/53 gerendert=${backHome.includes('24')}/${backHome.includes('53')}`,
  );

  // ======================================================================== AI2 · the row that never expires
  //
  // The other retention, and the only fixture in the app that is *past* it: F1, task 11 („Gelöschter
  // Elterntask"), trashed alone three days beyond `PURGE_AFTER_DAYS`, and still here because its
  // live child 12 references it — the sweep skips a batch a live row still points into (SDL-01,
  // `purgeBlocked`). The sweep runs at startup, so the cause is this run's own cold start; nothing
  // here has to arrange it, and nothing here may write — this is the demo's own season.
  //
  // What the page says is the pair: the parked batch promises no date, and a batch nothing hangs
  // off still counts down. Both on one screen. The Papierkorb no longer says *why* the first one
  // stays — `purge_at: null` reads the same for a blocked batch and a non-expiring one.
  console.log('\nAI2 · Der Eintrag, der nicht abläuft');
  await arc.goto(`${UI}/#/papierkorb`);
  await shown(arc.locator('[data-trash-page]'));

  const batches = await api('/deleted');
  const parkRetention = (await api('/settings')).purge_after_days;
  // Naive local time, the app's own convention (`docs/ARCHITECTURE.md`): the space becomes a `T`
  // so the string parses as local rather than as UTC, which is a whole day either way at the edge.
  const daysGone = (b) =>
    Math.floor((Date.now() - new Date(String(b.at).replace(' ', 'T')).getTime()) / 86_400_000);
  const overdue = batches.filter((b) => daysGone(b) > parkRetention);
  const parked = batches.find((b) => b.root?.table === 'tasks' && b.root?.id === 11);
  const counting = batches.find((b) => b.purge_at !== null && b.id !== parked?.id);
  const purgeLineOf = async (b) =>
    b ? ((await arc.locator(`li[data-batch="${b.id}"] [data-purge-line]`).first().textContent().catch(() => null)) ?? 'keine Zeile') : 'kein Stapel';
  const lines = await until(() => arc.locator('li[data-batch]').count(), (n) => n === batches.length, 8000);
  const orphan = await api('/tasks/12');

  check(
    `genau ein Papierkorb-Eintrag ist älter als die ${parkRetention} Tage — und er hat den Sweep dieses Kaltstarts überlebt (SDL-01)`,
    overdue.length === 1 && overdue[0]?.id === parked?.id,
    overdue.map((b) => `${b.root?.table} ${b.root?.id} „${b.root?.label}“ seit ${daysGone(b)} Tagen`).join(' | ') ||
      `keiner von ${batches.length} Einträgen (${lines} auf dem Schirm)`,
  );
  const parkedLine = await purgeLineOf(parked);
  check(
    '…und er verspricht kein Datum, weil eine lebende Unteraufgabe auf ihn zeigt',
    parked?.purge_at === null && orphan?.parent_id === 11 && !orphan?.deleted_at && parkedLine === 'wird nicht automatisch entfernt',
    `purge_at ${String(parked?.purge_at)}, Aufgabe 12 → ${orphan?.parent_id}, „${parkedLine}“`,
  );
  const countingLine = await purgeLineOf(counting);
  check(
    '…während ein Eintrag, an dem nichts hängt, auf derselben Liste weiter herunterzählt',
    !!counting && /^wird in .+ endgültig entfernt$/.test(countingLine),
    `${counting?.root?.table ?? 'kein Stapel'} „${counting?.root?.label ?? ''}“: purge_at ${String(counting?.purge_at)}, „${countingLine}“`,
  );

  // ======================================================================== AJ · the boundary itself
  //
  // In a season of its own, and not a copy — `agedSeason`, made with the other fixture seasons
  // before any case has written. `erledigt_am` is server-derived,
  // so the two stamps go in through the one door that accepts them: the `{status, erledigt_am}`
  // pair `acceptsErledigtAm` takes, which exists for the undo stack (SDL-02). A lone `erledigt_am`
  // is dropped and the transform stamps today instead, which would read as a broken archive query.
  //
  // Both are computed from the server's own retention constant, ten minutes either side of it. That
  // is also what says the cutoff is a *timestamp*: twenty minutes decide, not a calendar day.
  console.log('\nAJ · Die Grenze: zwanzig Minuten entscheiden');
  const G = scoped(agedSeason.id);
  const retentionDays = (await api(G('/settings'))).archive_after_days;
  const gStatusCol = (await api(G('/custom-columns'))).find((c) => c.kind === 'builtin' && c.key === 'status');
  const gOptions = JSON.parse(gStatusCol?.options ?? '[]');
  const gDone = gOptions.find((o) => o.done)?.value ?? 'done';
  // On the empty season's root page — the one page it has.
  const gRoot = (await api(G('/pages'))).find((p) => p.parent_id === null)?.id;
  const TEN_MIN = 600_000;
  // `setDate`, never `Date.now() - N * 86_400_000`. The server's cutoff is
  // `datetime('now', 'localtime', '-N days')` — calendar-day arithmetic on the *naive local*
  // clock, i.e. the same wall-clock time N days ago — while a fixed span of milliseconds is an
  // absolute one. For the ~30 days after either DST transition the two differ by exactly one
  // hour, six times this case's ±10-minute margin, so in Europe/Berlin the older fixture lands on
  // the wrong side of the cutoff and four assertions go red against correct code. CI runs in UTC
  // and never sees it (docs/VERIFYING.md, „Das Archiv").
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffMs = cutoff.getTime();
  /** A task completed `offset` ms from the cutoff — or an open one when `offset` is null. */
  const atBoundary = async (title, offset) => {
    const made = (await send('POST', G('/tasks'), { page_id: gRoot, title })).body;
    if (offset == null) return { ...made, wanted: null };
    const wanted = stampAt(cutoffMs + offset);
    const patched = await send('PATCH', G(`/tasks/${made.id}`), { status: gDone, erledigt_am: wanted });
    return { ...patched.body, wanted };
  };
  const older = await atBoundary('Zehn Minuten jenseits der Grenze', -TEN_MIN);
  const younger = await atBoundary('Zehn Minuten diesseits der Grenze', TEN_MIN);
  const stillOpen = await atBoundary('Noch offen', null);
  check(
    'beide Abschlusszeitpunkte stehen so in der Datenbank, wie sie gesetzt wurden (SDL-02)',
    older.erledigt_am === older.wanted && younger.erledigt_am === younger.wanted,
    `${older.erledigt_am} / ${younger.erledigt_am}`,
  );
  // Read off the two stored stamps rather than off the clock, so the failure detail is the pair the
  // server really holds.
  const apartMs =
    Date.parse(String(younger.erledigt_am).replace(' ', 'T')) -
    Date.parse(String(older.erledigt_am).replace(' ', 'T'));
  check(
    '…zwanzig Minuten liegen dazwischen, kein Kalendertag',
    apartMs === 2 * TEN_MIN,
    `${older.erledigt_am} → ${younger.erledigt_am}`,
  );

  const gLive = await api(G(`/tasks?page_id=${gRoot}&scope=live`));
  const gArchived = await api(G(`/tasks?page_id=${gRoot}&scope=archive`));
  check(
    'erledigt allein archiviert nichts: die jüngere Zeile steht mit der offenen in der Live-Liste',
    gLive.map((t) => t.id).sort().join(' ') === [younger.id, stillOpen.id].sort().join(' '),
    gLive.map((t) => `${t.id}:${t.status}`).join(' ') || 'leer',
  );
  check(
    '…und das Archiv hält genau die ältere',
    gArchived.map((t) => t.id).join(' ') === String(older.id),
    gArchived.map((t) => t.id).join(' ') || 'leer',
  );

  const gp = await open(context, '/');
  await pin(gp, agedSeason.id, `/p/${gRoot}`);
  const gRows = await until(() => rowIds(gp), (r) => r.length === gLive.length, 8000);
  check(
    'die Tabelle der Seite zeigt die jüngere und die offene Zeile, die ältere nicht',
    [...gRows].sort().join(' ') === gLive.map((t) => String(t.id)).sort().join(' ') &&
      !gRows.includes(String(older.id)),
    gRows.join(' ') || 'keine Zeilen',
  );
  await gp.goto(`${UI}/#/archiv`);
  await shown(gp.locator('[data-archive-page]'));
  const gArchivePage = await until(() => archiveRows(gp), (r) => r.length === 1, 8000);
  check(
    '…und das Archiv dieser Saison zeigt sie, und nur sie',
    gArchivePage.length === 1 && gArchivePage[0]?.title === older.title,
    gArchivePage.map((r) => r.title).join(' | ') || 'leer',
  );

  // ======================================================================== AK · what „erledigt“ means
  //
  // The archive is the pair `(status = the done option) AND (erledigt_am <= cutoff)`, and only the
  // first half is configurable. Moving the flag to another category takes a task back *out* of the
  // archive, but no settings change clears `erledigt_am`: the row keeps its date while it is open,
  // and the round trip puts it back under that date.
  //
  // The door is „Verwalten" on `#/einstellungen/aufgaben`, not the Kategorien tab, which holds the
  // other three option lists (case Q) and not this one.
  console.log('\nAK · Was „erledigt“ heißt, entscheidet über das Archiv');
  /** Open „Spalten verwalten" → the Status row's ✎, and say whether both really opened. */
  const openStatusEditor = async (page) => {
    await page.goto(`${UI}/#/einstellungen/aufgaben`);
    await clickIfThere(page.getByRole('button', { name: 'Verwalten' }));
    const manager = topDialog(page);
    const managerUp = await shown(manager.getByRole('heading', { name: 'Spalten verwalten' }), 8000);
    // „Status" appears in no other row's text — Priorität reads „Priorität / Auswahl · 3".
    await clickIfThere(
      manager.locator('[data-column-row]').filter({ hasText: 'Status' }).first().locator('button[title="Bearbeiten"]'),
    );
    const editor = topDialog(page);
    const editorUp = await shown(editor.getByRole('heading', { name: /„Status“ bearbeiten/ }), 8000);
    return { editor, ok: managerUp && editorUp };
  };
  /** Which option rows carry the „erledigt" radio, in order. */
  const doneFlags = (editor) =>
    editor
      .locator('input[type="radio"]')
      .evaluateAll((els) => els.map((el) => /** @type {HTMLInputElement} */ (el).checked));

  const flagFirst = await openStatusEditor(gp);
  const optionLabels = flagFirst.ok
    ? await flagFirst.editor
        .locator('[data-option-label]')
        .evaluateAll((els) => els.map((el) => /** @type {HTMLInputElement} */ (el).value))
    : [];
  const flagsBefore = flagFirst.ok ? await doneFlags(flagFirst.editor) : [];
  check(
    'der Editor der Status-Spalte trägt die Kategorien der Saison, und genau eine ist „erledigt“',
    flagFirst.ok && optionLabels.length === gOptions.length && flagsBefore.filter(Boolean).length === 1,
    `${optionLabels.join(' | ')} — ${flagsBefore.join(',')}`,
  );

  // A radio, not a checkbox: picking one clears the others (`OptionsEditor.update`), so there is
  // nothing to untick first. The target category is the one no fixture task holds, so the only thing
  // this save changes is which rows the archive query can match.
  const doneIndex = flagsBefore.indexOf(true);
  const flagTarget = doneIndex === 1 ? 0 : 1;
  await clickIfThere(flagFirst.editor.locator('[data-option-row]').nth(flagTarget).locator('input[type="radio"]'));
  const flagsAfter = await until(
    () => doneFlags(flagFirst.editor),
    (f) => f[flagTarget] === true && f.filter(Boolean).length === 1,
    4000,
  );
  check(
    '…das Umschalten nimmt es der alten Kategorie ab, statt eine zweite zu markieren',
    flagsAfter[flagTarget] === true && flagsAfter.filter(Boolean).length === 1,
    flagsAfter.join(','),
  );
  await clickIfThere(flagFirst.editor.getByRole('button', { name: 'Speichern' }), 8000);
  const storedOptions = await until(
    () =>
      api(G('/custom-columns')).then((cols) =>
        JSON.parse(cols.find((c) => c.key === 'status')?.options ?? '[]'),
      ),
    (o) => o[flagTarget]?.done === true && o.filter((x) => x.done).length === 1,
    8000,
  );
  check(
    'gespeichert trägt genau die andere Kategorie das Kennzeichen, unter ihrem alten Wert',
    storedOptions.filter((o) => o.done).length === 1 &&
      storedOptions[flagTarget]?.done === true &&
      storedOptions[flagTarget]?.value === gOptions[flagTarget]?.value,
    storedOptions.map((o) => `${o.label}${o.done ? '*' : ''}`).join(' | '),
  );
  // „Spalten verwalten" stays open behind the editor it opened, and its backdrop would eat the next
  // navigation's clicks.
  await gp.keyboard.press('Escape');
  await gone(gp.getByRole('heading', { name: 'Spalten verwalten' }), 5000);

  // Reloaded, both: the flag moved under queries this window already holds.
  await pin(gp, agedSeason.id, '/archiv');
  await shown(gp.locator('[data-archive-page]'));
  const archEmpty = await until(() => archiveState(gp), (s) => s.empty.length > 0, 8000);
  check(
    'das Archiv ist damit leer — und sagt die Frist des Servers dazu, statt „30“ zu behaupten',
    archEmpty.rows === 0 &&
      archEmpty.empty ===
        `Noch nichts archiviert. Erledigte Aufgaben wandern ${dayCountDe(retentionDays)} nach Abschluss hierher.`,
    JSON.stringify(archEmpty),
  );
  await pin(gp, agedSeason.id, `/p/${gRoot}`);
  const backInTable = await until(() => rowIds(gp), (r) => r.length === 3, 8000);
  check(
    '…und die gealterte Zeile steht wieder in der Tabelle der Seite',
    backInTable.length === 3 && backInTable.includes(String(older.id)),
    backInTable.join(' ') || 'keine Zeilen',
  );
  const kept = await api(G(`/tasks/${older.id}`));
  check(
    '…mit unverändertem Status und unverändertem Abschluss: das Kennzeichen löscht kein Datum',
    kept.erledigt_am === older.wanted && kept.status === gDone,
    `${kept.erledigt_am} / ${kept.status}`,
  );

  // And back, because „the archive emptied" is also what a broken archive query looks like.
  const flagSecond = await openStatusEditor(gp);
  if (flagSecond.ok) {
    await clickIfThere(flagSecond.editor.locator('[data-option-row]').nth(doneIndex).locator('input[type="radio"]'));
    await clickIfThere(flagSecond.editor.getByRole('button', { name: 'Speichern' }), 8000);
  }
  const archivedAgain = (
    await until(() => api(G(`/tasks?page_id=${gRoot}&scope=archive`)), (rows) => rows.length > 0, 8000)
  ).map((t) => t.id);
  const returned = await api(G(`/tasks/${older.id}`));
  check(
    'zurückgeschoben ist sie wieder erledigt — mit ihrem alten Abschluss, also wieder im Archiv',
    returned.erledigt_am === older.wanted && archivedAgain.join(' ') === String(older.id),
    `${returned.erledigt_am} (gesetzt ${older.wanted}), Archiv ${archivedAgain.join(' ') || 'leer'}`,
  );
  await gp.keyboard.press('Escape');
  await gp.close().catch(() => {});
  await arc.close().catch(() => {});
}
