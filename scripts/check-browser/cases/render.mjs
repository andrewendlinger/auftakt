/**
 * L–L4, M, N–N5 · the two pure render assurances: the smallest window (incl. the toast/menu
 * layer, #175), and paper — the Ein-Pager of one page and of a page with its Unterseiten.
 */

import { stubElectron } from '../bridge.mjs';
import { NARROW, PLACEHOLDER_SELECT_PX, cardWith, clickIfThere, gone, open, pin, ready, scrollSettled, shown, taskAction, tile, toast, topDialog, until, windowContext } from '../browser.mjs';
import { UI } from '../config.mjs';
import { painted, paintedAt, paintedTimes, printPdf, sheet, where, withoutPrintRule } from '../pdf.mjs';
import { overflowReport, sweepWithProbe } from '../probes.mjs';
import { check } from '../report.mjs';
import { api, layoutOf, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runRender(fixtures) {
  const { PAGE_BREAK_FIRST, PAGE_BREAK_TRIES, chrome, context, emptySeason, heldRoutes, menuToast, pageBreak, sheets } = fixtures;
  // ======================================================================== L · the smallest window
  //
  // WP-55 took the window minimum from 1024×680 to 624×560 so two of them fit side by side, and
  // shipped that promise with nothing checking it: not one case above sets a viewport, and
  // Playwright's default is 1280×720.
  //
  // **The viewport is not the window.** `useContentSize` is false, so `MINIMUM` is the outer size
  // and the frame comes off before the renderer sees anything — driving at 624×560 checks a
  // window nobody has. The real pair is the two `NARROW` viewports above. Both are under
  // Tailwind's `sm:`, which is exactly 640, so both stay in the one-column layout; they are still
  // checked separately, because 14 px of width and 34 of height is what a wrap decision is made
  // of.
  //
  // What the two assertions per page are, and why neither is enough alone, is on
  // `overflowReport`. They are followed here by a control that injects an overhanging element and
  // requires the sweep to see it — otherwise „no offenders" is also what a sweep that silently
  // matches nothing reports, which is the failure mode the whole file exists to avoid.
  console.log('\nL · Das kleinste Fenster (WP-55)');
  // Every route of the shell: the header search, the season switcher and the sidebar are on all of
  // them, the task table is on the four pages, and the Papierkorb's rows carry two buttons each.
  //
  // The settings' Aufgaben tab is on the list for WP-64c's fix: the add row of `TaskSortEditor` is
  // a `<select>` beside „+ Hinzufügen", and a `<select>`'s automatic minimum width is its longest
  // option — 465 px here — so as a flex item it refused to shrink and pushed the button 7 px past a
  // 610 px window. `min-w-0` lets it shrink again. What this page needs before it can be measured
  // at all is on the precondition below.
  //
  // **Each window is swept twice — with the sidebar, and without it.** It is 288 px of a 610 px
  // window, so the two are different layouts: the main column is 322 px with it (one grid column)
  // and the whole window without it (six, trap 6). It is hidden by its own toggle, which is per
  // window, so the state survives every reload below.
  const NARROW_PAGES = ['/', '/saisons', '/p/21', '/p/1', '/p/10', '/archiv', '/papierkorb', '/einstellungen/aufgaben', '/einstellungen/typen'];
  const WITH_TABLE = new Set(['/', '/p/21', '/p/1', '/p/10']);
  const SORT_TAB = '/einstellungen/aufgaben';

  for (const vp of NARROW) {
    const ctx = await windowContext(chrome, vp);
    const n = await open(ctx, '/');
    for (const sidebar of [true, false]) {
      const state = sidebar ? 'mit Seitenbaum' : 'ohne Seitenbaum';
      if (sidebar) {
        check(`${vp.label}: der Seitenbaum steht auch im kleinsten Fenster`, await shown(n.locator('[data-sidebar]')));
      } else {
        await clickIfThere(n.locator('[data-sidebar-toggle]'));
        check(`${vp.label}: …und lässt sich dort ausblenden`, await gone(n.locator('[data-sidebar]')));
      }
      for (const hash of NARROW_PAGES) {
        await n.goto(`${UI}/#${hash}`);
        await n.reload(); // a `goto` to a different hash keeps data-app-ready — see `ready`
        await ready(n);
        // Measured only once a row is laid out. `data-app-ready` also arrives from BootReady's
        // unconditional 700 ms budget, and a table measured in that window reports a *narrower*
        // preferred width than the one the user sees — the same run gave 758 and 1347 for
        // `#/project/1`.
        /** Geometry of the sort editor's add row — filled in below, on the one page that has one. */
        let addRule = { options: 0, rowRight: 0, cardRight: 0 };
        if (WITH_TABLE.has(hash)) {
          check(
            `${hash} ${state} hat eine Aufgabentabelle, bevor gemessen wird`,
            await shown(n.locator('div.overflow-x-auto table tbody tr')),
          );
        }
        // The same rule for the same reason, one layer down — and with a twist that is the whole
        // reason this page looked flaky. The sort editor's `<select>` is `PLACEHOLDER_SELECT_PX` wide
        // while it holds nothing but „Spalte wählen…", and **Chromium does not re-measure it when
        // React fills the options in**: the width is decided at the select's first layout and then
        // simply stays, whichever value it took. Waiting for the options is therefore not enough —
        // measured after a `reload()` the box is 181 px in six loads out of six, and the page is
        // clean whatever the CSS says. What does re-run the intrinsic sizing is a `change` on the
        // select, i.e. the thing a user does before pressing „+ Hinzufügen": 24 of 24 (WP-64c).
        //
        // Everything here is scoped to the sort card. A page-wide `select` is one element today and
        // a strict-mode violation the day this tab grows a second one — thrown from inside the
        // check, past `check()` (which does not throw) and into the outer catch, i.e. every case
        // after L silently skipped.
        //
        // With the sidebar shown the card is narrower than the placeholder width, so the select is
        // capped by its row either way and the re-measure has no room to show: there the
        // precondition is the filled list, and the row-in-card check below carries the case.
        if (hash === SORT_TAB) {
          const sortRow = cardWith(n, 'Automatische Aufgaben-Sortierung').locator('select');
          const options = await until(() => sortRow.locator('option').count(), (c) => c > 1);
          // Guarded, because `check` does not throw and `selectOption` does: a page that no longer
          // renders this editor at all would abort the whole run instead of failing one assertion.
          let sized = 0;
          if (options > 1) {
            await sortRow.selectOption({ index: 1 });
            // „It grew past the placeholder", not „it is at least N px": the healthy width is a
            // layout number (412 px at 610, 424 at 624) and would have to be re-tuned by anyone who
            // changes the card's padding, while the invariant under test is only that the box
            // re-measured itself at all.
            sized = await until(
              () => sortRow.evaluate((el) => Math.round(el.getBoundingClientRect().width)),
              (w) => sidebar || w > PLACEHOLDER_SELECT_PX + 50,
              5000,
            );
            addRule = await sortRow.evaluate((el) => {
              const select = /** @type {HTMLSelectElement} */ (el);
              const button = select.parentElement?.querySelector('button') ?? null;
              const card = select.closest('div.rounded-2xl');
              return {
                options: select.options.length,
                rowRight: Math.round(button?.getBoundingClientRect().right ?? 0),
                cardRight: Math.round(card?.getBoundingClientRect().right ?? 0),
              };
            });
          }
          check(
            sidebar
              ? `${hash} ${state}: die Spaltenauswahl ist gefüllt, bevor die Seite gemessen wird`
              : `${hash} ${state}: die Spaltenauswahl ist gefüllt und vermessen, bevor die Seite gemessen wird`,
            options > 1 && (sidebar ? sized > 0 : sized > PLACEHOLDER_SELECT_PX + 50),
            `${options} Optionen, Auswahl ${sized} px breit`,
          );
        }
        const at = `${vp.label} ${vp.width}×${vp.height} ${state} ${hash}`;
        // Trap 6: the grid counts the main column, not the window, and arranging needs all twelve.
        if (hash === '/p/1') {
          const want = sidebar ? '1' : '6';
          const cols = await until(
            () => n.locator('[data-grid]').first().getAttribute('data-cols').catch(() => null),
            (c) => c === want,
            3000,
          );
          check(`${at}: das Raster hat ${want} Spalte${want === '1' ? '' : 'n'}`, cols === want, `data-cols ${cols}`);
          const edit = await n
            .locator('[data-edit]')
            .evaluate((el) => ({ disabled: /** @type {HTMLButtonElement} */ (el).disabled, title: el.getAttribute('title') }))
            .catch(() => null);
          check(
            `${at}: „Anordnen“ ist gesperrt und sagt, warum`,
            !!edit && edit.disabled && edit.title === 'Zum Anordnen das Fenster breiter ziehen',
            JSON.stringify(edit),
          );
        }
        const m = await n.evaluate(overflowReport);
        check(
          `${at}: das Dokument ist nicht breiter als das Fenster`,
          m.scrollWidth <= m.clientWidth,
          `scrollWidth ${m.scrollWidth}, clientWidth ${m.clientWidth}`,
        );
        check(
          `${at}: nichts ragt außerhalb eines Scroll-Containers hinaus`,
          m.offenders.length === 0,
          m.offenders.slice(0, 4).join(' · '),
        );
        // …and the same row against its *card* rather than against the window, because the window
        // question is only asked in one of the two: without `min-w-0` the row ends at 617 px in
        // **both** — 7 px past a 610 px viewport, where the sweep reports it, and 7 px inside a
        // 624 px one, where the sweep has nothing to say while the row still overhangs its card
        // (600 px) by 17. The card is where the content is actually cut off, so this is the
        // assertion that bites at both widths (WP-64c).
        if (hash === SORT_TAB) {
          check(
            `${at}: die Sortier-Regel-Zeile endet in ihrer Karte`,
            addRule.rowRight > 0 && addRule.rowRight <= addRule.cardRight + 1,
            `„+ Hinzufügen“ bis ${addRule.rowRight}, Karte bis ${addRule.cardRight}, ${addRule.options} Optionen`,
          );
        }
      }
    }

    // WP-55's third fix, and the one a width sweep cannot see: the add row and the `<table>` sit
    // in one `min-w-min` box, so „Neue Aufgabe" and its bottom border are as wide as the table
    // instead of ending in mid-air as soon as the table is scrolled. `offsetWidth`, never
    // `scrollWidth` — the add row's content is short, and the question is how wide its *box* is.
    await n.goto(`${UI}/#/p/1`);
    await n.reload();
    await ready(n);
    await shown(n.locator('[data-tile="aufgaben"] div.overflow-x-auto table tbody tr'));
    const box = await n.evaluate(() => {
      const scroller = /** @type {HTMLElement | null} */ (document.querySelector('[data-tile="aufgaben"] div.overflow-x-auto'));
      const table = /** @type {HTMLElement | null} */ (scroller?.querySelector('table') ?? null);
      const addRow = /** @type {HTMLElement | null} */ (scroller?.querySelector('div.flex.items-center') ?? null);
      return {
        addRow: addRow?.offsetWidth ?? 0,
        table: table?.offsetWidth ?? 0,
        client: scroller?.clientWidth ?? 0,
        scroll: scroller?.scrollWidth ?? 0,
      };
    });
    check(
      `${vp.label}: die Neue-Aufgabe-Zeile ist so breit wie die Tabelle`,
      box.addRow > 0 && box.addRow === box.table,
      `Zeile ${box.addRow}, Tabelle ${box.table}`,
    );
    // …and the case is not vacuous: at this width the table really does overhang its container,
    // which is what makes the sweep's exemption above load-bearing rather than theoretical.
    check(
      `${vp.label}: die Tabelle scrollt wirklich in ihrem Container`,
      box.scroll > box.client + 1,
      `${box.scroll} in ${box.client}`,
    );
    await n.close();
    await ctx.close();
  }

  // The sweep's own control, one probe per verdict it has to reach — „0 offenders" is also what a
  // sweep that has quietly stopped matching anything reports.
  const probe = await windowContext(chrome, NARROW[0]);
  const g = await open(probe, '/');

  const wide = await sweepWithProbe(g, '<div id="probe-weit" style="width:3000px;height:8px"></div>');
  check(
    'das breite Kontrollelement wächst das Dokument über den Viewport',
    wide.scrollWidth > wide.clientWidth,
    `${wide.scrollWidth} bei ${wide.clientWidth}`,
  );
  check(
    '…und der Sweep meldet es',
    wide.offenders.some((o) => o.includes('probe-weit')),
    wide.offenders.join(' · '),
  );

  // The second one is the case the first half structurally cannot see, and the reason the sweep
  // reports a `hidden` ancestor rather than exempting it: content cut off by a clipping box never
  // grows the document, so `scrollWidth` stays exactly at the viewport while a row of a card is
  // out of reach.
  const cut = await sweepWithProbe(
    g,
    '<div style="overflow:hidden;width:100px"><div id="probe-abgeschnitten" style="width:3000px;height:8px"></div></div>',
  );
  check(
    'ein abgeschnittenes Kontrollelement wächst das Dokument gerade nicht',
    cut.scrollWidth <= cut.clientWidth,
    `${cut.scrollWidth} bei ${cut.clientWidth}`,
  );
  check(
    '…und genau deshalb muss der Sweep es melden',
    cut.offenders.some((o) => o.includes('probe-abgeschnitten')),
    cut.offenders.join(' · '),
  );

  // The season switcher is the one popover that does not go through `useAnchoredPopover`, which
  // is what flips and caps the others against the viewport. It hangs off the *sticky* header, so
  // an overlong list cannot be reached by scrolling the document either — in the smallest window
  // its last entries were simply unreachable before WP-55 capped and scrolled it.
  await g.locator('button[title$="wechseln"]').first().click();
  // Addressed by its shape, not its layer: the menu moved off `z-40` onto the shared popover layer
  // (#175, `POPOVER_LAYER`), and a selector that encoded the z-value would have to move with it —
  // which is the brittleness that made this line need touching. `absolute left-0 w-64` is the
  // switcher menu and nothing else (its backdrop is `fixed inset-0`).
  const menu = g.locator('div.absolute.left-0.w-64').first();
  check('der Saison-Umschalter öffnet im schmalen Fenster', await shown(menu));
  const cap = await menu.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      overflowY: cs.overflowY,
      maxHeight: parseFloat(cs.maxHeight),
      bottom: Math.round(el.getBoundingClientRect().bottom),
      inner: window.innerHeight,
    };
  });
  check('…seine Liste scrollt', cap.overflowY === 'auto', cap.overflowY);
  check(
    '…seine Höhe ist gegen den Viewport gedeckelt',
    cap.maxHeight <= cap.inner * 0.7 + 1,
    `max-height ${cap.maxHeight} bei ${cap.inner}`,
  );
  check('…und sie endet im Fenster', cap.bottom <= cap.inner, `Unterkante ${cap.bottom} bei ${cap.inner}`);
  await g.keyboard.press('Escape');
  await g.close();
  await probe.close();

  // ======================================================================== L2 · a toast over a menu
  //
  // #175, and the one interaction the whole gate could not reach: the toast stack is
  // `fixed bottom-4 z-50` and `pointer-events-none`, but each card re-enables pointer events, so a
  // live undo toast did not merely sit over an open popover menu — it took that menu's clicks. It is
  // reachable *only* at the smallest window: `useAnchoredPopover` caps a downward menu at the space
  // below its anchor, so a menu on a low row ends within a few px of the viewport bottom, inside the
  // bottom-centred toast's band. The `WIDE` viewport every other case runs in cannot see it; case L
  // is the only place at `NARROW`, and it never opened a pill with a toast up. The fix moved every
  // popover menu onto `POPOVER_LAYER` (`z-[55]`, above the toast); this is the proof it bites.
  //
  // Asserted by real hit-testing (`elementsFromPoint`), never by comparing z-index numbers: the
  // toast *card* that steals the click carries no z-index of its own (`z-index: auto`, computed 0) —
  // its layer comes from the `z-50` container — so a card-vs-menu z compare reads „40 > 0" and
  // passes on the very build that has the bug. So the case *constructs* the overlap — it scrolls a
  // pill to where its downward menu lands over the toast — rather than relying on where a row
  // happened to sit, then asks who is on top at every option. Runs in a disposable copy: the deletes
  // that raise the toast are never undone, so they must land nowhere another case reads.
  console.log('\nL2 · Ein Toast verdeckt kein offenes Menü (#175)');
  const macNarrow = NARROW.find((v) => v.width === 624) ?? NARROW[NARROW.length - 1];
  const tctx = await windowContext(chrome, macNarrow);
  const tp = await open(tctx, '/p/1');
  await pin(tp, menuToast.id, '/p/1');
  await shown(tp.locator('div.overflow-x-auto table tbody tr[data-task-id]'));

  // A fresh 6 s undo toast, raised by deleting the *last* task so the top pills this loop opens keep
  // their indices while the toast is re-raised. Tolerant of both confirm shapes: a task with
  // subtasks offers „Nur diese Aufgabe" instead of „Löschen".
  const raiseToast = async () => {
    const row = tp.locator('table tbody tr[data-task-id]').last();
    if (!(await shown(row, 3000))) return false;
    await row.scrollIntoViewIfNeeded().catch(() => {});
    if (!(await taskAction(row, 'button[title="Löschen"]'))) return false;
    await clickIfThere(topDialog(tp).getByRole('button', { name: /^(Löschen|Nur diese Aufgabe)$/ }), 3000);
    return shown(toast(tp, /Rückgängig/), 3000);
  };
  const toastIsUp = () => toast(tp, /Rückgängig/).count().then((c) => c > 0);

  // One reading of the open menu against the live toast: do they overlap, how many options does the
  // toast cover, and — for the scroll that *forces* the overlap — where the menu sits and how far
  // the window is scrolled. Coverage is the pointer-events question the bug is about, read with
  // `elementsFromPoint` at three x-fractions of every option (a menu covered only at its left edge
  // is still broken), never by comparing z-index numbers (see the note above).
  const measure = () =>
    tp.evaluate(() => {
      const card = [...document.querySelectorAll('.pointer-events-auto')].pop();
      const list = document.querySelector('[role="listbox"]');
      if (!card || !list) return null;
      const cr = card.getBoundingClientRect();
      const mr = list.getBoundingClientRect();
      const overlap = mr.left < cr.right && mr.right > cr.left && mr.top < cr.bottom && mr.bottom > cr.top;
      let covered = 0;
      for (const o of list.querySelectorAll('[role="option"]')) {
        const r = o.getBoundingClientRect();
        for (const f of [0.15, 0.5, 0.85]) {
          const top = document.elementsFromPoint(r.left + r.width * f, r.top + r.height / 2)[0];
          if (top && top !== o && !o.contains(top) && card.contains(top)) {
            covered++;
            break;
          }
        }
      }
      return {
        overlap,
        covered,
        toastPe: getComputedStyle(card).pointerEvents,
        menuTop: mr.top,
        menuH: mr.height,
        toastTop: cr.top,
        scrollY: window.scrollY,
      };
    });

  const openMenu = async (pill) => {
    if (!(await toastIsUp())) await raiseToast();
    if (!(await clickIfThere(pill))) return null;
    if (!(await shown(tp.locator('[role="listbox"]'), 1500))) return null;
    await scrollSettled(tp); // #155: the pill's own scroll must land before the menu is read
    return measure();
  };

  await raiseToast();
  const pills = tp.locator('button[aria-haspopup="listbox"]');
  // The overlap is *constructed*, not hoped for: whether a menu reaches the bottom-centred toast is
  // a function of where its anchor sits, so a run that left the row elsewhere must not be able to
  // report „nichts verdeckt" against a build that still has the bug (the caused-outcome rule — a red
  // means the defect, never a scroll's timing). Pills nearest the middle of the document are tried
  // first: they have room above and below to be scrolled to the position that puts their menu over
  // the toast, where a top or bottom row is pinned against an edge.
  const scan = await tp.evaluate(() => {
    const y = window.scrollY;
    const pillDocBottoms = [...document.querySelectorAll('button[aria-haspopup="listbox"]')].map(
      (b) => b.getBoundingClientRect().bottom + y,
    );
    return { pillDocBottoms, mid: document.documentElement.scrollHeight / 2 };
  });
  const order = scan.pillDocBottoms
    .map((docBottom, i) => ({ i, d: Math.abs(docBottom - scan.mid) }))
    .sort((a, b) => a.d - b.d)
    .map((x) => x.i)
    .slice(0, 6);
  /** @type {{ overlap: boolean, covered: number, toastPe: string } | null} */
  let hit = null;
  for (const i of order) {
    if (hit) break;
    const pill = pills.nth(i);
    let m = await openMenu(pill);
    // `useAnchoredPopover` places a fitting downward menu at `anchor.bottom + 4`, and the toast is
    // `fixed` (its top does not move with the scroll). So scroll the window until this menu's top
    // would land at `toastTop - menuH + 20`, putting ~20 px of options over the toast, then reopen.
    // A pill the document cannot bring there leaves the menu clear and falls through to the next.
    if (m && !m.overlap && m.menuH > 0) {
      const anchorDocBottom = m.menuTop - 4 + m.scrollY;
      const scrollYNew = Math.max(0, Math.round(anchorDocBottom - (m.toastTop - m.menuH + 20)));
      await tp.keyboard.press('Escape').catch(() => {});
      await tp.evaluate((y) => window.scrollTo(0, y), scrollYNew);
      await scrollSettled(tp);
      m = await openMenu(pill);
    }
    await tp.keyboard.press('Escape').catch(() => {});
    if (m && m.overlap) hit = m;
  }
  check(
    'bei 624×532 lässt sich ein Statusmenü über das Band des Undo-Toasts legen — der Fall ist echt (#175)',
    !!hit && hit.toastPe === 'auto',
    hit ? `Toast pointer-events ${hit.toastPe}` : 'kein überlappendes Menü herstellbar',
  );
  check(
    '…und dann wird kein Menüeintrag vom Toast verdeckt',
    !!hit && hit.covered === 0,
    hit ? `${hit.covered} Einträge verdeckt` : 'nichts gemessen',
  );
  await tp.close();
  await tctx.close();

  // ======================================================================== L3, L4 · the table in its Bereich
  //
  // The customer's laptop at 125 %: a 1426×670 window. With the full-width Aufgaben there the
  // tile is 1074 px, and the real tables — the built-ins, one custom text column, comments of a
  // few hundred characters, the row actions — still overhung it by 17–133 px. L3 is that table,
  // built over the API so its columns are exactly those; L4 is the demo's page 1, whose four
  // custom columns cannot fit, and asserts that the scroll this leaves is not silent.
  console.log('\nL3, L4 · Die Aufgabentabelle in ihrem Bereich');
  const LAPTOP = { width: 1426, height: 670 };
  const lctx = await chrome.newContext({ reducedMotion: 'reduce', viewport: LAPTOP, deviceScaleFactor: 1.25 });
  const wideSeason = await emptySeason('Breite');
  const W = scoped(wideSeason.id);
  const wideCols = await api(W('/custom-columns'));
  for (const key of ['priority', 'due']) {
    const col = wideCols.find?.((c) => c.kind === 'builtin' && c.key === key);
    if (col) await send('PATCH', W(`/custom-columns/${col.id}`), { enabled: 1 });
  }
  const person = (await send('POST', W('/custom-columns'), { name: 'Person', type: 'text', sort_order: 100 })).body;
  const wideRoot = (await api(W('/pages'))).find?.((p) => p.parent_id === null);
  const wideType = (await api(W('/types'))).find?.((t) => t.key === 'projekt');
  const widePage = (await send('POST', W('/pages'), { type_id: wideType?.id, parent_id: wideRoot?.id, name: 'Breite' })).body;
  const LONG_COMMENT =
    'Ablauf mit der Technik abstimmen: Aufbau ab 14 Uhr, Soundcheck um 17 Uhr, Einlass 19 Uhr. ' +
    'Backline laut Rider prüfen, zwei Monitorwege mehr als im Vorjahr, Stromanschluss 32 A an der Bühnenseite links. ' +
    'Catering für acht Personen ab 16 Uhr, davon zwei vegetarisch und eine Person vegan. ' +
    'Parkplatz für den Sprinter am Bühneneingang reservieren und die Durchfahrtsgenehmigung beim Ordnungsamt beantragen, ' +
    'die Kopie liegt im Ordner bei den Verträgen. Danach alles noch einmal mit der Produktionsleitung durchgehen.';
  const addWide = (body) => send('POST', W('/tasks'), { page_id: widePage.id, ...body });
  const personOf = (name) => ({ custom_values: { [String(person.id)]: name } });
  const longRow = (await addWide({ title: 'Technischen Ablauf mit dem Haus abstimmen', comment: LONG_COMMENT, ...personOf('Anna Beispiel') })).body;
  const parentRow = (await addWide({ title: 'Probenplan verschicken', comment: 'Bis Freitag an alle.', ...personOf('Ben') })).body;
  await addWide({ title: 'Hotelzimmer buchen', parent_id: parentRow.id, ...personOf('Clara Musterfrau') });
  await addWide({ title: 'Programmheft Korrektur lesen', parent_id: parentRow.id });
  // Blocks with margins between them, where a height clamp cut a line through.
  const BLOCK_COMMENT =
    'Kurz vorab.\n\n- Erstens die Technik am Vormittag prüfen und abnehmen lassen\n- Zweitens das Catering für den Abend bestätigen\n\n' +
    'Danach die Abrechnung mit der Produktionsleitung durchgehen und ablegen.';
  const blockRow = (await addWide({ title: 'Abend vorbereiten', comment: BLOCK_COMMENT })).body;
  // `-webkit-line-clamp` counts no line inside a table: only the clamp's height backstop caps it.
  const TABLE_COMMENT =
    '| Zeit | Was |\n|---|---|\n| 14:00 | Aufbau und Technik |\n| 17:00 | Soundcheck mit Band |\n| 19:00 | Einlass |\n| 20:00 | Beginn |\n\n' +
    'Danach Abbau, Übergabe an die Haustechnik.';
  const tableRow = (await addWide({ title: 'Ablauf festhalten', comment: TABLE_COMMENT })).body;

  const lp = await open(lctx, '/');
  await pin(lp, wideSeason.id, `/p/${widePage.id}`);
  check(
    'L3: die Seite mit Eingebauten, „Person“ und einem langen Kommentar hat ihre Tabelle',
    await shown(tile(lp, 'aufgaben').locator(`tr[data-task-id="${longRow.id}"]`)),
    `${LONG_COMMENT.length} Zeichen Kommentar`,
  );
  /** The table's scroller and its cues, read in one layout. */
  const scrollerOf = (page) =>
    tile(page, 'aufgaben').evaluate((t) => {
      const s = /** @type {HTMLElement | null} */ (t.querySelector('div.overflow-x-auto'));
      const cues = [...t.querySelectorAll('[data-scroll-cue]')].map((c) => c.getAttribute('data-scroll-cue'));
      return { client: s?.clientWidth ?? 0, scroll: s?.scrollWidth ?? 0, tile: Math.round(t.getBoundingClientRect().width), cues };
    });
  const fit = await scrollerOf(lp);
  check(
    'L3: bei 1426×670 und 125 % braucht die Tabelle keinen Seitwärts-Scroll',
    fit.client > 0 && fit.scroll <= fit.client,
    `scrollWidth ${fit.scroll}, clientWidth ${fit.client}, Kachel ${fit.tile}`,
  );
  check('L3: …und zeigt darum keinen Scroll-Hinweis', fit.cues.length === 0, fit.cues.join(', '));

  // The four actions, by what they are rather than by position.
  const ACTIONS = ['button[title="Unteraufgabe hinzufügen"]', '[data-move-row]', 'button[aria-label="Farbe wählen"]', 'button[title="Löschen"]'];
  const longTr = lp.locator(`tr[data-task-id="${longRow.id}"]`);
  /** Each action: shown, inside the scroller and the window, and the element a click there hits. */
  const reach = () =>
    longTr.evaluate((tr, sels) => {
      const scroller = tr.closest('div.overflow-x-auto');
      const sb = scroller?.getBoundingClientRect();
      return sels
        .map((sel) => {
          const el = /** @type {HTMLElement | null} */ (tr.querySelector(sel));
          if (!el || !sb) return `${sel}: fehlt`;
          const r = el.getBoundingClientRect();
          const bar = el.closest('[data-row-actions]');
          const lit = bar ? getComputedStyle(bar).opacity === '1' : false;
          const inside = r.left >= sb.left - 0.5 && r.right <= sb.right + 0.5 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const hits = !!hit && (hit === el || el.contains(hit));
          return lit && inside && hits
            ? ''
            : `${sel}: ${lit ? '' : 'unsichtbar '}${inside ? '' : 'abgeschnitten '}${hits ? '' : `verdeckt von ${hit?.tagName}`}`;
        })
        .filter(Boolean);
    }, ACTIONS);
  await longTr.scrollIntoViewIfNeeded();
  // At rest the toolbar takes nothing: the last column's value under it gets the click.
  // A bare mouse move, not `hover()`: a toolbar in the way would fail that as a throw, not a red.
  const personBtn = longTr.locator('td:nth-last-child(2) button');
  const pb = await personBtn.boundingBox();
  if (pb) await lp.mouse.move(pb.x + 3, pb.y + pb.height / 2);
  const underBar = await personBtn.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2, r.right - 3]
      .map((x) => document.elementFromPoint(x, r.top + r.height / 2))
      .filter((hit) => !(hit === el || el.contains(hit)))
      .map((hit) => `${hit?.tagName} ${hit?.getAttribute('title') ?? ''}`)
      .join(', ');
  });
  check('L3: auf der letzten Spalte nimmt die Werkzeugleiste keinen Klick weg', underBar === '', underBar);
  await longTr.locator('td:last-child').hover();
  const byMouse = await until(reach, (r) => r.length === 0, 3000);
  check('L3: über dem ⋯ stehen alle vier Aktionen sichtbar, ganz und klickbar', byMouse.length === 0, byMouse.join(' · '));

  // The keyboard: Tab from the row's last value walks the four actions, each shown while focused.
  await lp.mouse.move(2, 2);
  await personBtn.focus();
  /** @type {string[]} */
  const walk = [];
  for (let i = 0; i < ACTIONS.length; i++) {
    await lp.keyboard.press('Tab');
    walk.push(
      await lp.evaluate((sels) => {
        const a = /** @type {HTMLElement | null} */ (document.activeElement);
        const at = sels.findIndex((s) => a?.matches(s));
        const bar = a?.closest('[data-row-actions]');
        return `${at}${bar && getComputedStyle(bar).opacity === '1' ? '' : '(unsichtbar)'}`;
      }, ACTIONS),
    );
  }
  check('L3: Tab erreicht von der letzten Spalte aus alle vier Aktionen, sichtbar und in Reihenfolge', walk.join(' ') === '0 1 2 3', walk.join(' '));
  for (let i = 0; i < 3; i++) await lp.keyboard.press('Shift+Tab');
  await lp.keyboard.press('Enter');
  const subComposer = lp.locator('input[placeholder^="Neue Unteraufgabe"]');
  check('L3: …und Enter auf „Unteraufgabe hinzufügen“ öffnet das Eingabefeld', await shown(subComposer, 3000));
  await lp.keyboard.press('Escape');
  await gone(subComposer);

  // Unfolded, the toolbar covers the last column's value: it must hide it, not show through.
  await longTr.locator('td:last-child').hover();
  const solid = await until(
    () => longTr.locator('[data-row-actions]').evaluate((bar) => `${getComputedStyle(bar).opacity} ${getComputedStyle(bar).backgroundColor}`),
    (x) => x.startsWith('1 '),
    3000,
  );
  check('L3: aufgeklappt ist die Werkzeugleiste deckend weiß', solid === '1 rgb(255, 255, 255)', solid);

  // Focus a mouse leaves behind must not hold the toolbar open over the last column: `pick()` hands
  // it back to the swatch's trigger, the Modal back to 🗑. The click on the value would hit 🗑.
  /** The toolbar of `tr` — shown, clickable — and whether the focus left in it counts as keyboard focus. */
  const barOf = (tr) =>
    tr
      .locator('[data-row-actions]')
      .evaluate((bar) => ({
        opacity: getComputedStyle(bar).opacity,
        events: getComputedStyle(bar).pointerEvents,
        focused: bar.contains(document.activeElement) ? (document.activeElement?.matches(':focus-visible') ? 'sichtbar' : 'still') : 'außerhalb',
      }))
      .catch(() => null);
  const resting = (b) => !!b && b.opacity === '0' && b.events === 'none';
  /** Click the middle of `tr`'s last value; whether its editor opened, the row survived, and the column's width before and in the editor. */
  const clickValue = async (tr, id) => {
    const cell = tr.locator('td:nth-last-child(2)');
    const width = () => cell.evaluate((td) => Math.round(td.getBoundingClientRect().width * 10) / 10);
    const before = await width();
    const box = await cell.locator('button').boundingBox();
    if (box) await lp.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const opened = await shown(cell.locator('input'), 3000);
    const editing = await width();
    if (opened) await lp.keyboard.press('Escape');
    return {
      opened,
      status: (await send('GET', W(`/tasks/${id}`))).status,
      dialog: await topDialog(lp).getByText('Aufgabe löschen').count(),
      widths: [before, editing],
    };
  };
  await clickIfThere(longTr.locator('button[aria-label="Farbe wählen"]'));
  const coloured = lp
    .waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/tasks/${longRow.id}`, { timeout: 8000 })
    .catch(() => null);
  await clickIfThere(lp.locator('button[data-color]').first());
  await coloured;
  await lp.mouse.move(2, 2);
  const afterPick = await until(() => barOf(longTr), resting, 3000);
  check('L3: nach einer Farbwahl mit der Maus fällt die Werkzeugleiste zurück — der Fokus hält sie nicht offen', resting(afterPick), JSON.stringify(afterPick));
  const pickClick = await clickValue(longTr, longRow.id);
  check(
    'L3: …und ein Klick auf „Person“ trifft die Zelle, nicht 🗑 — die Aufgabe bleibt',
    pickClick.opened && pickClick.status === 200,
    JSON.stringify(pickClick),
  );
  // A fresh load, so this path starts clean whatever the one above left behind.
  await lp.reload();
  check(
    'L3: „Person“ ist beim Bearbeiten so breit wie in Ruhe — die Spalte springt nicht',
    pickClick.opened && Math.abs(pickClick.widths[0] - pickClick.widths[1]) <= 0.5,
    `${pickClick.widths.join(' → ')} px`,
  );
  const parentTr = lp.locator(`tr[data-task-id="${parentRow.id}"]`);
  await shown(parentTr);
  await taskAction(parentTr, 'button[title="Löschen"]');
  const asked = topDialog(lp).getByText('Aufgabe löschen');
  await shown(asked, 3000);
  await clickIfThere(topDialog(lp).getByRole('button', { name: 'Abbrechen' }));
  await gone(asked, 3000);
  await lp.mouse.move(2, 2);
  const afterCancel = await until(() => barOf(parentTr), resting, 3000);
  const cancelClick = await clickValue(parentTr, parentRow.id);
  check(
    'L3: ebenso nach „Abbrechen“ im Löschen-Dialog, der den Fokus an 🗑 zurückgibt',
    resting(afterCancel) && cancelClick.opened && cancelClick.status === 200 && cancelClick.dialog === 0,
    `${JSON.stringify(afterCancel)} · ${JSON.stringify(cancelClick)}`,
  );

  // The ⋯ is a button: a click opens the toolbar without hover, clickable, until a click elsewhere.
  const moreOf = (tr) => tr.locator('button[aria-label="Aktionen"]');
  /** Shown, clickable, its ⋯'s `aria-expanded`, and whether a click at 🗑's middle reaches 🗑. */
  const openBar = (tr) =>
    tr
      .evaluate((row) => {
        const bar = row.querySelector('[data-row-actions]');
        const bin = row.querySelector('button[title="Löschen"]');
        const r = bin?.getBoundingClientRect();
        const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
        return {
          opacity: bar ? getComputedStyle(bar).opacity : null,
          events: bar ? getComputedStyle(bar).pointerEvents : null,
          expanded: row.querySelector('button[aria-label="Aktionen"]')?.getAttribute('aria-expanded') ?? null,
          binHit: !!bin && !!hit && (hit === bin || bin.contains(hit)),
        };
      })
      .catch(() => null);
  const clickable = (b) => !!b && b.opacity === '1' && b.events === 'auto' && b.expanded === 'true' && b.binHit;
  await moreOf(longTr).click({ timeout: 5000 }).catch(() => {});
  await lp.mouse.move(2, 2);
  const byClick = await until(() => openBar(longTr), clickable, 3000);
  check('L3: ein Klick auf ⋯ öffnet die Werkzeugleiste — sichtbar und klickbar, ohne dass die Maus darauf bleibt', clickable(byClick), JSON.stringify(byClick));
  const elsewhere = lp.locator(`tr[data-task-id="${blockRow.id}"] [data-comment-box]`);
  await elsewhere.click({ timeout: 5000 }).catch(() => {});
  const afterOutside = await until(() => openBar(longTr), (b) => resting(b) && b?.expanded === 'false', 3000);
  check('L3: …und ein Klick woanders schließt sie wieder', resting(afterOutside) && afterOutside?.expanded === 'false', JSON.stringify(afterOutside));
  await moreOf(longTr).focus({ timeout: 5000 }).catch(() => {});
  await lp.keyboard.press('Enter');
  const byEnter = await until(() => openBar(longTr), clickable, 3000);
  await lp.keyboard.press('Escape');
  const afterEscape = await until(() => openBar(longTr), (b) => resting(b), 3000);
  const onMore = await moreOf(longTr).evaluate((el) => el === document.activeElement).catch(() => false);
  check(
    'L3: Enter auf ⋯ öffnet sie, Escape schließt sie und lässt den Fokus auf ⋯',
    clickable(byEnter) && resting(afterEscape) && onMore,
    `${JSON.stringify(byEnter)} · ${JSON.stringify(afterEscape)} · Fokus auf ⋯ ${onMore}`,
  );
  // Keyboard focus on an action shows the toolbar, however it got there: a key never acts on a
  // button nobody can see. Shift+Tab from that ⋯ comes from inside the cell, past `ActionsCell`'s open.
  /** Where focus is (which action, or outside), and the toolbar's opacity and pointer-events. */
  const focusAt = (tr) =>
    tr
      .evaluate((row, sels) => {
        const a = document.activeElement;
        const bar = row.querySelector('[data-row-actions]');
        const at = bar?.contains(a) ? sels.findIndex((sel) => a?.matches(sel)) : -1;
        return { at, visible: a?.matches(':focus-visible') ?? false, opacity: bar ? getComputedStyle(bar).opacity : null, events: bar ? getComputedStyle(bar).pointerEvents : null };
      }, ACTIONS)
      .catch(() => null);
  const shownAt = (f, at) => !!f && f.at === at && f.opacity === '1' && f.events === 'auto';
  await lp.keyboard.press('Shift+Tab');
  const onBin = await until(() => focusAt(longTr), (f) => shownAt(f, 3), 3000);
  check('L3: Shift+Tab von ⋯ auf 🗑 zeigt die Werkzeugleiste, klickbar', shownAt(onBin, 3), JSON.stringify(onBin));
  // A colour picked by keyboard hands focus back to the swatch: it must stay on a control in view.
  await lp.keyboard.press('Shift+Tab');
  await lp.keyboard.press('Enter');
  const keyGrid = await shown(lp.locator('button[data-color]').first(), 3000);
  const keyPatch = lp
    .waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/tasks/${longRow.id}`, { timeout: 8000 })
    .catch(() => null);
  await lp.keyboard.press('ArrowRight');
  await lp.keyboard.press('Enter');
  const keyPicked = !!(await keyPatch);
  const onSwatch = await until(() => focusAt(longTr), (f) => shownAt(f, 2), 3000);
  await lp.keyboard.press('Tab');
  const thenBin = await until(() => focusAt(longTr), (f) => shownAt(f, 3), 3000);
  check(
    'L3: nach einer Farbwahl per Tastatur steht der Fokus auf einer sichtbaren Aktion — und Tab weiter auf 🗑 ebenso',
    keyGrid && keyPicked && shownAt(onSwatch, 2) && shownAt(thenBin, 3),
    `Raster ${keyGrid}, PATCH ${keyPicked} · ${JSON.stringify(onSwatch)} · ${JSON.stringify(thenBin)}`,
  );
  // Escape out of a mouse-opened colour grid hands focus back as keyboard focus: what shows then
  // must take a click, and what takes no click must not show.
  await taskAction(longTr, 'button[aria-label="Farbe wählen"]');
  await shown(lp.locator('button[data-color]').first(), 3000);
  await lp.keyboard.press('Escape');
  await gone(lp.locator('button[data-color]').first(), 3000);
  await lp.mouse.move(2, 2);
  const honest = (b) => !!b && ((b.opacity === '1' && b.events === 'auto') || (b.opacity === '0' && b.events === 'none'));
  const afterGrid = await until(() => openBar(longTr), honest, 3000);
  check('L3: nach Escape aus dem Farbraster ist die Werkzeugleiste entweder klickbar oder unsichtbar', honest(afterGrid), JSON.stringify(afterGrid));
  await elsewhere.click({ timeout: 5000 }).catch(() => {});
  await until(() => openBar(longTr), (b) => resting(b), 3000);

  // A collapsed comment shows whole lines: its box is padding and border plus exactly two lines,
  // for one paragraph, across blocks with margins between them, and over a table alike.
  const clamps = await Promise.all(
    [longRow.id, blockRow.id, tableRow.id].map((id) =>
      lp
        .locator(`tr[data-task-id="${id}"] [data-comment-box]`)
        .evaluate((box) => {
          const s = getComputedStyle(box);
          const px = (v) => parseFloat(v);
          const want = px(s.borderTopWidth) + px(s.borderBottomWidth) + px(s.paddingTop) + px(s.paddingBottom) + 2 * px(s.lineHeight);
          const md = box.firstElementChild;
          const cut = !!md && md.scrollHeight > md.clientHeight;
          return { h: Math.round(box.getBoundingClientRect().height * 10) / 10, want, cut };
        })
        .catch(() => null),
    ),
  );
  check(
    'L3: ein eingeklappter Kommentar ist zwei Zeilen hoch — als Absatz, über Blöcke hinweg und mit Tabelle',
    clamps.every((c) => !!c && c.cut && Math.abs(c.h - c.want) <= 0.5),
    JSON.stringify(clamps),
  );
  await lp.close();

  // Touch: Tailwind gates `group-hover` on `(hover: hover)`, so on a touch-only screen hover never
  // unfolds the toolbar — the ⋯ button is the only way to the row's actions there.
  const touchCtx = await chrome.newContext({ reducedMotion: 'reduce', viewport: LAPTOP, hasTouch: true });
  const touchPage = await open(touchCtx, '/');
  await pin(touchPage, wideSeason.id, `/p/${widePage.id}`);
  const tTr = touchPage.locator(`tr[data-task-id="${longRow.id}"]`);
  await shown(tTr);
  await tTr.scrollIntoViewIfNeeded();
  const noHover = await touchPage.evaluate(() => matchMedia('(hover: none)').matches);
  await moreOf(tTr)
    .tap({ timeout: 5000 })
    .catch(() => {});
  const byTap = await until(() => openBar(tTr), clickable, 3000);
  check('L3: auf einem reinen Touch-Bildschirm öffnet ein Tipp auf ⋯ die Werkzeugleiste, klickbar', noHover && clickable(byTap), `hover: none ${noHover} · ${JSON.stringify(byTap)}`);
  await tTr
    .locator('button[aria-label="Farbe wählen"]')
    .tap({ timeout: 5000 })
    .catch(() => {});
  const tapped = touchPage.locator('button[data-color]').nth(2);
  const tapColour = (await shown(tapped, 3000)) ? await tapped.getAttribute('data-color') : null;
  const tapPatch = touchPage
    .waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/tasks/${longRow.id}`, { timeout: 8000 })
    .catch(() => null);
  await tapped.tap({ timeout: 5000 }).catch(() => {});
  await tapPatch;
  const afterTapPick = await until(() => openBar(tTr), (b) => resting(b) && b?.expanded === 'false', 3000);
  const tapStored = (await send('GET', W(`/tasks/${longRow.id}`))).body?.color ?? null;
  check(
    '…und ein Tipp auf eine Farbe setzt sie und klappt die Leiste zu',
    !!tapColour && tapStored === tapColour && resting(afterTapPick) && afterTapPick?.expanded === 'false',
    `${tapColour} → ${tapStored} · ${JSON.stringify(afterTapPick)}`,
  );
  await touchCtx.close();

  // L4 · four custom columns cannot fit 1074 px. Asserted: that this really is the overflow case;
  // that the hidden side carries a cue over the scroller's full height and the other side none;
  // and that scrolled to the end the cues swap and the last column and the ⋯ are wholly inside the
  // scroller — nothing is cut off at either end.
  const many = await open(lctx, '/p/1');
  await shown(tile(many, 'aufgaben').locator('tr[data-task-id]'));
  const atStart = await scrollerOf(many);
  check(
    'L4: Seite 1 mit vier eigenen Spalten passt bei 1426×670 nicht — der Fall ist echt',
    atStart.scroll > atStart.client + 20,
    `scrollWidth ${atStart.scroll}, clientWidth ${atStart.client}`,
  );
  check('L4: am Anfang zeigt nur die rechte Kante einen Scroll-Hinweis', atStart.cues.join() === 'right', atStart.cues.join(', ') || 'keiner');
  const cueBox = await tile(many, 'aufgaben').evaluate((t) => {
    const s = t.querySelector('div.overflow-x-auto')?.getBoundingClientRect();
    const c = t.querySelector('[data-scroll-cue="right"]');
    const r = c?.getBoundingClientRect();
    if (!s || !r || !c) return 'fehlt';
    const painted = getComputedStyle(c).backgroundImage.includes('gradient');
    return Math.abs(r.right - s.right) <= 1 && Math.abs(r.height - s.height) <= 1 && r.width >= 16 && painted
      ? ''
      : `Hinweis ${Math.round(r.left)}–${Math.round(r.right)} × ${Math.round(r.height)}, Scroller bis ${Math.round(s.right)} × ${Math.round(s.height)}, Verlauf ${painted}`;
  });
  check('L4: …als Schatten über die ganze Höhe der Tabelle', cueBox === '', cueBox);
  await tile(many, 'aufgaben').locator('div.overflow-x-auto').evaluate((s) => (s.scrollLeft = s.scrollWidth));
  const atEnd = await until(() => scrollerOf(many), (r) => r.cues.join() === 'left', 3000);
  check('L4: ans Ende gescrollt wechselt der Hinweis an die linke Kante', atEnd.cues.join() === 'left', atEnd.cues.join(', ') || 'keiner');
  const endCut = await tile(many, 'aufgaben').evaluate((t) => {
    const s = t.querySelector('div.overflow-x-auto')?.getBoundingClientRect();
    const ths = t.querySelectorAll('thead th');
    const last = ths[ths.length - 2]?.getBoundingClientRect();
    const more = t.querySelector('tr[data-task-id] button[aria-label="Aktionen"]')?.getBoundingClientRect();
    if (!s || !last || !more) return 'fehlt';
    return last.right <= s.right + 0.5 && more.right <= s.right + 0.5
      ? ''
      : `letzte Spalte bis ${Math.round(last.right)}, ⋯ bis ${Math.round(more.right)}, Scroller bis ${Math.round(s.right)}`;
  });
  check('L4: …und die letzte Spalte und das ⋯ stehen dann ganz im Bild', endCut === '', endCut);
  await many.close();
  await lctx.close();

  // ======================================================================== M · a done row
  //
  // WP-58: a done task was only half marked as done. `text-neutral-400` on the `<tr>` is pure
  // inheritance, so every cell carrying a `text-*` of its own stayed black, and `line-through` on
  // the `<tr>` reaches no cell at all — text-decoration does not propagate into atomic inline
  // boxes, and nearly every leaf here is a `<button>` or an `inline-flex`.
  //
  // Which is why the naive assertion — read `text-decoration-line` off the `<p>` the Markdown
  // renderer emits — fails against working code. The property is not inherited: the decoration
  // propagates *visually* into in-flow block boxes while the computed value on every one of them
  // stays `none`. So the strike is asserted on the element that carries the class, and the
  // *precondition* that propagation relies on — `display: block`, `float: none`,
  // `position: static` on the descendant — is asserted separately. An `inline-block` there would
  // silently stop the strike.
  //
  // The colour half is WP-62's pair, and it has to be a pair: on the done row alone „grey wins"
  // also passes on a build that never paints the colour at all.
  console.log('\nM · Erledigte Zeilen: Strich, Grau und Farbe (WP-58, WP-62)');
  const statusCol = (await api('/custom-columns')).find((c) => c.kind === 'builtin' && c.key === 'status');
  const done = JSON.parse(statusCol?.options ?? '[]').find((o) => o.done)?.value ?? 'done';
  const seven = await api('/tasks?page_id=7');
  // Picked by their fixture properties rather than by id, so a renumbered demo fails loudly here
  // instead of asserting about whatever row happens to carry that number.
  const doneRow = seven.find((t) => t.status === done && (t.comment ?? '').includes('tc-'));
  const openRow = seven.find((t) => t.status !== done && (t.comment ?? '').includes('tc-'));
  const emptyRow = seven.find((t) => t.status === done && !t.due_date);
  check(
    'die Fixture-Zeilen stehen auf #/p/7 (WP-58)',
    !!doneRow && !!openRow && !!emptyRow,
    `erledigt ${doneRow?.id}, offen ${openRow?.id}, ohne Datum ${emptyRow?.id}`,
  );
  // Nothing below dereferences those rows, and the reason is that `check` does not throw: a demo
  // whose fixture has drifted would raise a TypeError here, the outer catch would swallow it as
  // one opaque „run completed" failure, and N/N2 would never run at all. Missing ids fall through
  // to selectors that match nothing, so every assertion below reports what it really found.
  const doneId = doneRow?.id ?? 0;
  const doneTitle = doneRow?.title ?? '';

  const h = await open(context, '/p/7');
  await shown(h.locator('div.overflow-x-auto table tbody tr'));
  // One evaluate for every reading: two round trips can straddle a background refetch's
  // re-render and compare styles from different commits.
  const marks = await h.evaluate(
    ([dId, oId, eId, title]) => {
      const row = (id) => document.querySelector(`[data-task-id="${id}"]`);
      const cs = (el) => (el ? getComputedStyle(el) : null);
      const titleBtn = Array.from(row(dId)?.querySelectorAll('button') ?? []).find(
        (b) => b.textContent?.trim() === title,
      );
      const commentBox = row(dId)?.querySelector('div.cursor-text');
      const para = commentBox?.querySelector('.prose-md p');
      const quote = commentBox?.querySelector('.prose-md blockquote');
      const doneSpan = commentBox?.querySelector('[class*="tc-"]');
      const openSpan = row(oId)?.querySelector('div.cursor-text [class*="tc-"]');
      const pill = row(dId)?.querySelector('button[aria-haspopup="listbox"]');
      const dashes = Array.from(row(eId)?.querySelectorAll('td span') ?? [])
        .filter((s) => s.textContent?.trim() === '—')
        .map((s) => cs(s)?.textDecorationLine);
      return {
        title: { found: !!titleBtn, deco: cs(titleBtn)?.textDecorationLine },
        box: { deco: cs(commentBox)?.textDecorationLine, color: cs(commentBox)?.color },
        para: {
          deco: cs(para)?.textDecorationLine,
          display: cs(para)?.display,
          float: cs(para)?.float,
          position: cs(para)?.position,
        },
        quote: quote ? cs(quote)?.color : null,
        doneSpan: doneSpan ? cs(doneSpan)?.color : null,
        openSpan: openSpan ? cs(openSpan)?.color : null,
        openColour: cs(row(oId)?.querySelector('div.cursor-text'))?.color,
        pill: pill ? { filter: cs(pill)?.filter, opacity: cs(pill)?.opacity } : null,
        dashes,
      };
    },
    [doneId, openRow?.id ?? 0, emptyRow?.id ?? 0, doneTitle],
  );

  check('der Titel der erledigten Zeile ist durchgestrichen', marks.title.found && marks.title.deco === 'line-through', String(marks.title.deco));
  check('ihr Kommentar auch', marks.box.deco === 'line-through', String(marks.box.deco));
  check(
    '…und das gerenderte <p> darunter meldet erwartungsgemäß „none“',
    marks.para.deco === 'none',
    String(marks.para.deco),
  );
  check(
    '…weil der Strich per Blockfluss dorthin wandert — die Bedingung dafür steht',
    marks.para.display === 'block' && marks.para.float === 'none' && marks.para.position === 'static',
    `${marks.para.display} / ${marks.para.float} / ${marks.para.position}`,
  );
  // `.prose-md blockquote` sets a colour of its own, so a Zitat in einem erledigten Kommentar sat
  // visibly darker than the rest of the row until `.prose-md--done` beat that rule.
  check(
    'das Zitat im erledigten Kommentar nimmt das Grau der Zeile',
    marks.quote === marks.box.color,
    `Zitat ${marks.quote}, Zelle ${marks.box.color}`,
  );
  // Tailwind v4 serialises `text-neutral-400` as `oklch(0.708 0 none)`, so the honest assertion is
  // the comparison itself and never a hardcoded rgb.
  check(
    'der farbige Lauf der erledigten Zeile ebenso (WP-62)',
    marks.doneSpan === marks.box.color,
    `Lauf ${marks.doneSpan}, Zelle ${marks.box.color}`,
  );
  check(
    '…und der der offenen Zeile bleibt rot — das Paar ist die Zusicherung',
    marks.openSpan === 'rgb(185, 28, 28)' && marks.openSpan !== marks.openColour,
    String(marks.openSpan),
  );
  check(
    'die Status-Pille ist entfärbt statt durchgestrichen',
    !!marks.pill && /grayscale/.test(marks.pill.filter ?? '') && Number(marks.pill.opacity) < 1,
    JSON.stringify(marks.pill),
  );
  // A line through an em dash reads as a second dash, which is what `doneCell`'s `filled`
  // argument exists for.
  check(
    'die „—“-Platzhalter der erledigten Zeile bleiben ungestrichen',
    marks.dashes.length > 0 && marks.dashes.every((d) => d === 'none'),
    marks.dashes.join(' | '),
  );
  await h.close();

  // ======================================================================== N · the print sheets
  //
  // Everything here is asserted against the PDF's bytes rather than against the DOM, because the
  // defects only exist on paper. `page.pdf()`'s default `printBackground: false` **is** the
  // SHL-11 repro — Chromium's „Hintergrundgrafiken" is off by default in the browser and in
  // Electron's `window.print()` — and a screenshot can never show it, because screenshots always
  // paint backgrounds. The fix was `print-color-adjust: exact` scoped to `.print-page`.
  //
  // So the case takes a second PDF with that property overridden back to `economy` and requires
  // the group headings to vanish from it. Without that control the case would also pass on a
  // Chromium that simply prints backgrounds regardless — i.e. it would assert nothing about the
  // fix. Measured: the `.print-page` colours are 19 with the fix and 18 without.
  //
  // Two things decide *which* colour may carry that assertion, and both rule out the obvious one.
  // The page-code badge is out because the header's `border-b-4` carries the same accent and a
  // border prints under `economy` too. And the status-group pills are only unambiguous once the
  // page has **no status**: `StatusPill` paints „In Progress" in exactly the shade its group
  // heading uses (`DEFAULT_STATUS_OPTIONS`), and demo page 1 carries that status — so on
  // the demo, half of this assertion is satisfiable by a pill in the header while the group
  // heading prints white on white. Hence the copied season and the one PATCH: in it each group
  // colour is painted **exactly once**, which pins the fill to the heading rather than merely
  // finding it somewhere on the sheet.
  console.log('\nN · Druckbögen als PDF (SHL-11, WP-62)');
  const P = scoped(sheets.id);
  const stripped = await send('PATCH', P('/pages/1'), { status: null });
  check('die Fixture-Seite trägt keine Status-Pille mehr', stripped.body?.status === null, `HTTP ${stripped.status}`);

  const p1 = await open(context, '/');
  await pin(p1, sheets.id, '/print/p/1');
  await p1.locator('.print-group-head').first().waitFor({ timeout: 10_000 });
  const ink = await p1.evaluate(() => {
    // Looked up once and kept: a fixture that lost its coloured runs must fail the one check
    // written for it, not throw out of the case and take N2 with it — so „not there" is the empty
    // string rather than a `getComputedStyle(null)`.
    const rot = document.querySelector('.print-page .tc-rot');
    const gruen = document.querySelector('.print-page .tc-gruen');
    return {
      groups: Array.from(document.querySelectorAll('.print-group-head span')).map(
        (s) => getComputedStyle(s).backgroundColor,
      ),
      rot: rot ? getComputedStyle(rot).color : '',
      gruen: gruen ? getComputedStyle(gruen).color : '',
      statusPill: document.querySelectorAll('.print-page header .rounded-full').length,
    };
  });
  check(
    'der Projektbogen hat zwei Statusgruppen und farbigen Text',
    ink.groups.length === 2 && !!ink.rot && !!ink.gruen && ink.statusPill === 0,
    JSON.stringify(ink),
  );

  const paper = sheet(await printPdf(p1));
  check('der Bogen wird zu einem PDF', paper.pages.length > 0, `${paper.pages.length} Seiten`);
  check(
    'die Hintergründe der Gruppenköpfe stehen auf dem Papier — je genau einmal (SHL-11)',
    ink.groups.length > 0 && ink.groups.every((c) => paintedTimes(paper, c) === 1),
    ink.groups.map((c) => `${c} ×${paintedTimes(paper, c)}`).join(' | '),
  );
  // WP-62's document-sized fixture is page 1's notes: a `tc-gruen` list item and a
  // `**<u><span class="tc-rot">…</span></u>**` run, i.e. the nesting the serializer produces.
  check('die Schriftfarben auch (WP-62)', painted(paper, ink.rot) && painted(paper, ink.gruen), `${ink.rot} / ${ink.gruen}`);

  const economy = await withoutPrintRule(
    p1,
    '.print-page { -webkit-print-color-adjust: economy !important; print-color-adjust: economy !important; }',
  );
  check(
    '…und ohne print-color-adjust: exact wären sie weg — die Zusicherung ist nicht vakuum',
    ink.groups.every((c) => !painted(economy, c)),
    ink.groups.filter((c) => painted(economy, c)).join(' | '),
  );
  check(
    '…während die Schriftfarbe bleibt: Vordergrund druckt Chromium ohnehin',
    painted(economy, ink.rot),
  );
  await p1.close();

  // The Künstler sheet's image, which is **not** an avatar: what prints here are the two pictures
  // in page 21's notes (WP-37 — one in a Zitat, one wrapped in a link), rendered inside `<header>`
  // because `PrintHeader` takes the notes as its children.
  //
  // „It printed" is asserted as an image XObject of the *stored* dimensions plus a `Do` that draws
  // it. Both halves are needed and neither may be loosened: a bare `/Subtype /Image` count is 4 on
  // a sheet with **no** picture at all, because Skia embeds colour emoji as bitmaps (📍 in the
  // events, 🚐 in the note), and `DCTDecode` would pin the assertion to this fixture being a JPEG.
  // The dimensions come from the DOM, so the check follows the fixture rather than repeating it.
  const p2 = await open(context, '/print/p/21');
  await p2.locator('.print-page table').first().waitFor({ timeout: 10_000 });
  // An `<img>` that has not arrived yet leaves the layout intact and the paper empty, and
  // `printToPDF` will happily snapshot that — the one-run-in-ten failure mode this gate must not
  // have. Wait for the bytes, not for the element.
  const loaded = await p2
    .waitForFunction(
      () =>
        Array.from(document.querySelectorAll('.print-page img')).every(
          (i) => /** @type {HTMLImageElement} */ (i).complete && /** @type {HTMLImageElement} */ (i).naturalWidth > 0,
        ),
      { timeout: 10_000 },
    )
    .then(() => true)
    .catch(() => false);
  const shot = await p2.evaluate(() => {
    const img = /** @type {HTMLImageElement | null} */ (document.querySelector('.print-page img'));
    return img ? { w: img.naturalWidth, h: img.naturalHeight, inHeader: !!img.closest('header') } : null;
  });
  const artistPaper = sheet(await printPdf(p2));
  check('das Bild aus der Notiz ist geladen, bevor gedruckt wird', loaded && !!shot, JSON.stringify(shot));
  check(
    '…und es steht mit seinen Maßen im PDF (WP-37)',
    !!shot &&
      new RegExp(`/Subtype\\s*/Image\\s*/Width ${shot.w}\\s*/Height ${shot.h}\\b`).test(
        artistPaper.buf.toString('latin1'),
      ) &&
      artistPaper.pages.some((c) => /\/X\d+ Do/.test(c)),
    shot ? `${shot.w}×${shot.h}, ${artistPaper.pages.length} Seiten` : 'kein Bild',
  );
  await p2.close();

  // Both sheets omit done tasks and say so in the heading, which is the reason WP-58's strike is
  // asserted on the table above and not here: a done row never reaches paper at all. Read from the
  // same copied season the sheet is pinned to, so the count and the sheet cannot disagree about
  // which database they are describing.
  const p3 = await open(context, '/');
  await pin(p3, sheets.id, '/print/p/7');
  await p3.locator('.print-page table').first().waitFor({ timeout: 10_000 });
  // Section headings are CSS-uppercased, so `innerText` says „AUFGABEN (1 OFFEN)" — a
  // case-sensitive match here finds nothing on a sheet that is counting correctly.
  const sheetText = (await p3.locator('.print-page').innerText()).toLowerCase();
  const openCount = (await api(P('/tasks?page_id=7'))).filter((t) => t.status !== done).length;
  check(
    `der Bogen zählt „(${openCount} offen)“`,
    sheetText.includes(`(${openCount} offen)`),
    sheetText.split('\n').find((l) => l.includes('offen)')) ?? '',
  );
  check(
    '…und die erledigte Aufgabe steht nicht darauf',
    !!doneTitle && !sheetText.includes(doneTitle.toLowerCase()),
    doneTitle || 'kein Fixture',
  );
  await p3.close();

  // ======================================================================== N2 · a group header at a page break
  //
  // `.print-group-head` is a `<tr><td colSpan>`, so neither `tr { break-inside: avoid }` nor the
  // heading rule beside it reached it, and „In Arbeit (7)" could print alone as the last line of a
  // page. `break-after: avoid` on that class is the fix.
  //
  // The fixture is tuned to a page boundary and neighbouring counts silently miss it, which is
  // exactly how this case would come to assert nothing. So it does not trust the number: it takes
  // a second PDF with the rule overridden and requires the two to *differ*. If a runner's metrics
  // move the boundary, the list is resized around the tuned length — three rows either way,
  // nearest first — until they do; and with the rule gone from index.css no length differs at all,
  // which is what makes this a gate rather than a fixture.
  //
  // The heading is found in the PDF by the colour of its own pill, and „is it stranded" is read as
  // paint order: content is emitted in DOM order, so „nothing before it on its page" means it
  // heads that page, and „n text runs after it" is how much of its group came along.
  console.log('\nN2 · Der Gruppenkopf am Seitenumbruch');
  const p4 = await open(context, '/');
  await pin(p4, pageBreak.seasonId, `/print/p/${pageBreak.page.id}`);
  await p4.locator('.print-group-head').first().waitFor({ timeout: 10_000 });
  const heads = await p4.evaluate(() =>
    Array.from(document.querySelectorAll('.print-group-head span')).map((s) => ({
      text: s.textContent ?? '',
      colour: getComputedStyle(s).backgroundColor,
    })),
  );
  check(
    `das Fixture hat zwei Gruppen, die erste mit ${PAGE_BREAK_FIRST} Aufgaben`,
    heads.length === 2 && heads[0].text.includes(String(PAGE_BREAK_FIRST)),
    heads.map((x) => x.text).join(' | '),
  );

  /** @typedef {ReturnType<typeof paintedAt>} Painted where a colour sits, and what surrounds it */
  /**
   * The length at which the rule first moved the head across the break, or `null` for „in none of
   * `PAGE_BREAK_TRIES` did it" — which is an assertion below, not a reason to stop.
   * @type {{ rows: number, kept: Painted, split: Painted } | null}
   */
  let boundary = null;
  /**
   * The last pair measured, so a search that found no boundary can still say what it saw.
   * @type {{ kept: Painted, split: Painted } | null}
   */
  let last = null;
  for (const offset of PAGE_BREAK_TRIES) {
    if (boundary) break;
    const rows = PAGE_BREAK_FIRST + offset;
    if (offset !== 0) {
      await pageBreak.resize(rows);
      await p4.reload();
      await ready(p4);
      await p4.locator('.print-group-head').first().waitFor({ timeout: 10_000 });
    }
    const kept = paintedAt(sheet(await printPdf(p4)), heads[1]?.colour ?? '');
    const split = paintedAt(
      await withoutPrintRule(p4, '.print-group-head { break-after: auto !important; }'),
      heads[1]?.colour ?? '',
    );
    last = { kept, split };
    console.log(`      ${rows} Aufgaben — mit Regel: ${where(kept)} | ohne: ${where(split)}`);
    if (kept.page > split.page) boundary = { rows, kept, split };
  }

  // Read the pill's colour back out of the PDF before anything is concluded from where it sits:
  // „not found" and „found on page 1" are the same zero otherwise.
  check('der Gruppenkopf ist im PDF wiederzufinden', (last?.kept.page ?? 0) > 0, where(last?.kept ?? { page: 0, pages: 0, before: 0, after: 0 }));
  check(
    'break-after: avoid schiebt den Gruppenkopf über den Umbruch',
    !!boundary,
    boundary ? `bei ${boundary.rows} Aufgaben` : `in ${PAGE_BREAK_TRIES.length} Längen keine Wirkung`,
  );
  if (boundary) {
    check('…er steht dann als Erstes auf seiner Seite', boundary.kept.before === 0, where(boundary.kept));
    check(
      '…und nimmt mehr von seiner Gruppe mit als ohne die Regel',
      boundary.kept.after > boundary.split.after,
      `${boundary.kept.after} statt ${boundary.split.after}`,
    );
  }
  await p4.close();

  // ======================================================================== N3 · off the sheet again
  //
  // WP-71, and a customer's own words: „einmal im Ein-Pager kann ich nur noch ‚Als PDF speichern /
  // Drucken' drücken und komme nicht mehr raus. Ich kann nur Auftakt komplett schließen." The
  // print routes live outside `Layout`, so the sheet has no header, no Breadcrumbs and no season
  // switcher, and the packaged app has neither browser chrome nor a „Zurück" in its menu — the
  // sheet really was a one-way door.
  //
  // **Why N and N2 could not see it.** Both `pin()` a window straight onto `#/print/…` and then
  // read the bytes; nothing in this file had ever walked *in* through the page bar's „Ein-Pager"
  // or tried to walk out again. So this case is the walk, in both directions, on a Projekt and on
  // a Künstler page, and the assertion is the URL on the other side: the page the sheet belongs
  // to, never the start page — `PrintFallback`'s „Zur Startseite" is the error case.
  //
  // The paper half is the other property the control has to keep: it is `no-print`, and a button
  // printed onto a handout is exactly what that class exists to prevent. Asserted by *marking*
  // the two controls with a colour nothing else on the sheet paints, rather than by their own
  // Tailwind shades — `bg-neutral-900` is also the sheet's body text, so „is it in the bytes"
  // would be answered by every line of it.
  console.log('\nN3 · Der Weg auf den Bogen und wieder herunter (WP-71)');
  const taskRows = (page) => tile(page, 'aufgaben').locator('div.overflow-x-auto table tbody tr');
  const p5 = await open(context, '/p/1');
  await clickIfThere(p5.locator('[data-print-page]'));
  const onProjectSheet = await until(() => p5.url(), (u) => u.endsWith('#/print/p/1'), 8000);
  const projectSheet = await shown(p5.locator('.print-page'));
  check(
    'die Projektseite führt über ihren „Ein-Pager“ auf den Bogen',
    onProjectSheet.endsWith('#/print/p/1') && projectSheet,
    onProjectSheet,
  );
  const backLink = p5.getByRole('link', { name: /^Zurück/ });
  check('der Bogen trägt einen Weg zurück', await shown(backLink));
  await clickIfThere(backLink);
  const backOnProject = await until(() => p5.url(), (u) => u.endsWith('#/p/1'), 8000);
  // The table, not just the URL: a hash that changed while nothing rendered is the shape a broken
  // back link would have.
  const projectPage = await shown(taskRows(p5));
  check(
    '…und er führt auf das Projekt zurück, nicht auf die Startseite',
    backOnProject.endsWith('#/p/1') && projectPage,
    backOnProject,
  );

  await p5.goto(`${UI}/#/p/21`);
  await p5.reload();
  await ready(p5);
  await clickIfThere(p5.locator('[data-print-page]'));
  const onArtistSheet = await until(() => p5.url(), (u) => u.endsWith('#/print/p/21'), 8000);
  check(
    'der Künstlerbogen ist genauso zu erreichen',
    onArtistSheet.endsWith('#/print/p/21') && (await shown(p5.locator('.print-page'))),
    onArtistSheet,
  );
  await clickIfThere(p5.getByRole('link', { name: /^Zurück/ }));
  const backOnArtist = await until(() => p5.url(), (u) => u.endsWith('#/p/21'), 8000);
  check(
    '…und genauso wieder zu verlassen',
    backOnArtist.endsWith('#/p/21') && (await shown(taskRows(p5))),
    backOnArtist,
  );

  // Marked on the elements themselves, not on the row: both carry a `text-*` class of their own,
  // so a colour set on the container would be inherited by neither.
  const MARK = 'rgb(1, 254, 3)';
  await p5.goto(`${UI}/#/print/p/21`);
  await p5.reload();
  await ready(p5);
  await p5.locator('.print-page table').first().waitFor({ timeout: 10_000 });
  const marked = await p5.evaluate((colour) => {
    const controls = document.querySelectorAll('.print-page .no-print a, .print-page .no-print button');
    for (const el of controls) {
      if (el instanceof HTMLElement) el.style.color = colour;
    }
    return controls.length;
  }, MARK);
  check('der Bogen trägt seine beiden Bedienelemente über dem Blatt', marked === 2, `${marked} Elemente`);
  const handout = sheet(await printPdf(p5));
  check('…und keines davon steht auf dem Papier', !painted(handout, MARK), `${paintedTimes(handout, MARK)}×`);
  // The control, like everywhere else in this section: without `.no-print` the marked colour is in
  // the bytes, so the assertion above is about the rule and not about Chromium's own reticence.
  const printedChrome = await withoutPrintRule(p5, '.no-print { display: flex !important; }');
  check(
    '…ohne die no-print-Regel stünde es dort — die Zusicherung ist nicht vakuum',
    painted(printedChrome, MARK),
    `${paintedTimes(printedChrome, MARK)}×`,
  );
  await p5.close();

  // ======================================================================== N4 · saving the sheet
  //
  // The other half of the same report, and a decision taken over it (2026-08-26): „Als PDF
  // speichern / Drucken" was one button doing whatever `window.print()` does, and on Windows that
  // is the *printer* list — „Als PDF speichern" is not honestly on offer there, it is one entry
  // among the machine's real printers. The button is a save now, and only a save: under Electron
  // it hands the sheet's title to `savePdf`, and main renders this window with `printToPDF` into
  // the file its save dialog names.
  //
  // Driven at the recording bridge and never at the real one, like U and U2 — the real member
  // opens a dialog on the machine running this and then writes a PDF wherever it is pointed.
  //
  // **Two observables, and the pair is the assertion.** The recorder holds the title, and
  // `window.print` was *not* called — overridden here, because a real call in headless Chromium
  // leaves nothing to read. Without the second half the case also passes on a build that hands the
  // bridge a title and opens the printer dialog beside it, which is the defect itself.
  console.log('\nN4 · „Als PDF speichern“ am Bridge-Stub (WP-71)');
  const watchPrint = (page) =>
    page.addInitScript(() => {
      const w = /** @type {any} */ (window);
      w.__printed = 0;
      w.print = () => {
        w.__printed++;
      };
    });
  const printCount = (page) => page.evaluate(() => /** @type {any} */ (window).__printed);
  const p6 = await open(context, '/p/1', async (page) => {
    await stubElectron(page);
    await watchPrint(page);
  });
  await clickIfThere(p6.locator('[data-print-page]'));
  await shown(p6.locator('.print-page'));
  await clickIfThere(p6.getByRole('button', { name: 'Als PDF speichern' }));
  const pdfs = await until(
    () => p6.evaluate(() => /** @type {any} */ (window).__pdfs),
    (v) => v.length > 0,
    5000,
  );
  // Read back from the API rather than written down here: the title *is* the proposed file name,
  // so it has to be this page's own, and a renamed fixture must redden this line instead of
  // being what the expectation was copied from.
  const printedProject = await api('/pages/1');
  const named = [printedProject.code, printedProject.name].filter(Boolean).join(' ');
  check(
    '„Als PDF speichern“ reicht den Titel des Bogens an die Bridge',
    pdfs.length === 1 && pdfs[0] === named,
    `${pdfs.join(' | ') || 'nichts aufgezeichnet'} — erwartet „${named}“`,
  );
  check('…und öffnet dabei keinen Druckdialog mehr', (await printCount(p6)) === 0, `${await printCount(p6)}×`);
  await p6.close();

  // Without a bridge the same button is the browser's own print preview, whose default destination
  // is „Als PDF speichern" — the degradation every bridge call in this app makes, and what keeps
  // the one label honest in both environments. No stub at all here, which is the state every other
  // case in this gate runs in.
  const p7 = await open(context, '/print/p/1', watchPrint);
  const controls = (await p7.locator('.print-page .no-print').innerText()).replace(/\s+/g, ' ').trim();
  check(
    'die Leiste des Bogens trägt genau „Zurück“ und „Als PDF speichern“ — „Drucken“ nicht mehr',
    controls === 'Zurück Als PDF speichern',
    controls,
  );
  await clickIfThere(p7.getByRole('button', { name: 'Als PDF speichern' }));
  const printed = await until(() => printCount(p7), (n) => n > 0, 5000);
  check('ohne Bridge bleibt der Druckdialog des Browsers die Rückfallebene', printed === 1, `${printed}×`);
  await p7.close();

  // ======================================================================== N5 · the Ein-Pager
  //
  // A page prints as laid out — its Bereiche in reading order, a Notiz and a Links Bereich where
  // they stand rather than in fixed sections — and „mit Unterseiten" every page below it after it,
  // in the sidebar's order. The headings are matched by the titles the layout gives them; an
  // untitled Bereich's heading is derived and only its position counts.
  console.log('\nN5 · Der Ein-Pager mit Unterseiten');
  const below = (await api('/pages'))
    .filter?.((x) => x.parent_id === 21)
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((x) => x.id);
  const expectSheets = [21, ...(below ?? [])];
  const p8 = await open(context, '/p/21');
  await clickIfThere(p8.locator('[data-print-page]'));
  const onBook = await until(() => p8.url(), (u) => u.endsWith('#/print/p/21'), 8000);
  check(
    '„Ein-Pager“ auf einer Seite mit Unterseiten druckt sie mit',
    onBook.endsWith('#/print/p/21') && expectSheets.length > 1 && (await shown(p8.locator(`[data-print-sheets="${expectSheets.length}"]`))),
    `${onBook} — erwartet ${expectSheets.length} Bögen`,
  );
  const toggle = p8.locator('[data-print-unterseiten]');
  check('„mit Unterseiten“ ist vorab an', await toggle.isChecked().catch(() => false));
  const sheetIds = await p8
    .locator('[data-print-sheet]')
    .evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-print-sheet'))));
  check('die Unterseiten folgen in der Reihenfolge des Seitenbaums', JSON.stringify(sheetIds) === JSON.stringify(expectSheets), sheetIds.join(' '));

  const own = await layoutOf((x) => x, 21);
  const reading = [...(own?.layout ?? [])].sort((a, b) => a.y - b.y || a.x - b.x);
  // textContent, not innerText: the headings are CSS-uppercased.
  const headings = await p8.locator('[data-print-sheet="21"] > section > h2').allTextContents();
  check(
    'der Bogen folgt der Lesereihenfolge der Seite — Notiz und Links an ihrem Platz',
    reading.some((b) => b.kind === 'notiz' && b.title) &&
      reading.some((b) => b.kind === 'links' && b.title) &&
      headings.length === reading.length &&
      reading.every((b, i) => !b.title || headings[i]?.startsWith(b.title)),
    `${headings.join(' | ')} — Layout ${reading.map((b) => b.title ?? b.kind).join(' | ')}`,
  );

  await toggle.uncheck().catch(() => {});
  check(
    'ohne „mit Unterseiten“ steht nur die Seite selbst auf dem Bogen',
    (await shown(p8.locator('[data-print-sheets="1"]'))) && (await p8.locator('[data-print-sheet]').count()) === 1 && (await p8.locator('[data-print-sheet="21"]').count()) === 1,
  );
  await p8.goto(`${UI}/#/print/p/1`);
  await p8.reload();
  await ready(p8);
  check(
    'eine Seite ohne Unterseiten bietet den Schalter gar nicht an',
    (await shown(p8.locator('[data-print-sheets="1"]'))) && (await p8.locator('[data-print-unterseiten]').count()) === 0,
  );
  await p8.close();

  // Without the columns every task would print as open under „Ohne Status", and the PDF is
  // whatever is on screen when it is saved — so the sheet waits for them. Asserted with the
  // sheet's own data already in, so the hold is the only thing keeping it back.
  const columnsHeld = { release: /** @type {(v?: unknown) => void} */ (() => {}) };
  const columnsGate = new Promise((r) => {
    columnsHeld.release = r;
  });
  heldRoutes.push(columnsHeld);
  /** @type {Promise<boolean>} */
  let dataIn = Promise.resolve(false);
  const p9 = await open(context, '/print/p/21', async (page) => {
    dataIn = page
      .waitForResponse((r) => /\/api\/print\/21(\?|$)/.test(r.url()) && r.ok(), { timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    await page.route(
      (url) => url.pathname === '/api/custom-columns',
      async (route) => {
        await columnsGate;
        await route.continue().catch(() => {}); // the page may be gone by the time it is released
      },
    );
  });
  const arrived = await dataIn;
  check(
    'solange die Spalten fehlen, wartet der Bogen — seine Daten sind schon da',
    arrived && (await p9.locator('[data-print-sheets]').count()) === 0,
    arrived ? `${await p9.locator('[data-print-sheets]').count()} Bögen gezeigt` : 'Druckdaten nicht angekommen',
  );
  columnsHeld.release();
  check('…und steht, sobald sie ankommen', await shown(p9.locator(`[data-print-sheets="${expectSheets.length}"]`)));
  await p9.close();
}
