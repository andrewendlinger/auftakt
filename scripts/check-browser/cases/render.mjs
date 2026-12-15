/**
 * L–L4, M · the pure render assurances: the smallest window (incl. the toast/menu layer, #175),
 * the task table in its Bereich, and a done row's strike, grey and colour.
 */

import { NARROW, PLACEHOLDER_SELECT_PX, cardWith, clickIfThere, gone, open, pin, ready, scrollSettled, shown, taskAction, tile, toast, topDialog, unfoldDone, until, windowContext } from '../browser.mjs';
import { UI } from '../config.mjs';
import { overflowReport, sweepWithProbe } from '../probes.mjs';
import { check } from '../report.mjs';
import { api, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runRender(fixtures) {
  const { chrome, context, emptySeason, menuToast } = fixtures;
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
  // built over the API so its columns are exactly those; L4 is the demo's page 1 in a narrower
  // window, whose four custom columns cannot fit it, and asserts that the scroll this leaves is not
  // silent.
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

  // A collapsed comment shows its first line: its box is padding and border plus exactly one line,
  // for one paragraph, across blocks with margins between them, and over a table alike. Reloaded,
  // because the clicks „elsewhere" above landed on a comment and unfolded it.
  await lp.reload();
  await ready(lp);
  /** The comment box's height against border, padding and `lines` lines, and whether it cuts. */
  const commentBox = (id, lines) =>
    lp
      .locator(`tr[data-task-id="${id}"] [data-comment-box]`)
      .evaluate((box, n) => {
        const s = getComputedStyle(box);
        const px = (v) => parseFloat(v);
        const want = px(s.borderTopWidth) + px(s.borderBottomWidth) + px(s.paddingTop) + px(s.paddingBottom) + n * px(s.lineHeight);
        const md = box.firstElementChild;
        const cut = !!md && md.scrollHeight > md.clientHeight;
        return { h: Math.round(box.getBoundingClientRect().height * 10) / 10, want, cut };
      }, lines)
      .catch(() => null);
  const clamps = await Promise.all([longRow.id, blockRow.id, tableRow.id].map((id) => commentBox(id, 1)));
  check(
    'L3: ein eingeklappter Kommentar ist eine Zeile hoch — als Absatz, über Blöcke hinweg und mit Tabelle',
    clamps.every((c) => !!c && c.cut && Math.abs(c.h - c.want) <= 0.5),
    JSON.stringify(clamps),
  );
  // A click shows all of it, with „weniger" and „bearbeiten"; „weniger" folds it back.
  const longTr2 = lp.locator(`tr[data-task-id="${longRow.id}"]`);
  await longTr2.locator('[data-comment-box]').click({ timeout: 5000 }).catch(() => {});
  const unfolded = await until(() => commentBox(longRow.id, 1), (c) => !!c && !c.cut && c.h > c.want + 20, 3000);
  const links = await longTr2.getByRole('button', { name: /^(weniger|bearbeiten)$/ }).allInnerTexts().catch(() => []);
  await longTr2.getByRole('button', { name: 'weniger' }).click({ timeout: 5000 }).catch(() => {});
  const refolded = await until(() => commentBox(longRow.id, 1), (c) => !!c && c.cut && Math.abs(c.h - c.want) <= 0.5, 3000);
  check(
    'L3: ein Klick zeigt den ganzen Kommentar mit „weniger“ und „bearbeiten“, „weniger“ klappt ihn wieder ein',
    !!unfolded && !unfolded.cut && JSON.stringify(links) === '["weniger","bearbeiten"]' && !!refolded && refolded.cut && Math.abs(refolded.h - refolded.want) <= 0.5,
    `${JSON.stringify(unfolded)} · ${links.join('/')} · ${JSON.stringify(refolded)}`,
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

  // L4 · the demo's page 1 with its four custom columns, in a window too narrow for them. Since
  // the comment sits under the title it fits the laptop's 1074 px, so the case takes a narrower
  // window. Asserted: that this really is the overflow case; that the hidden side carries a cue
  // over the scroller's full height and the other side none; and that scrolled to the end the
  // cues swap and the last column and the ⋯ are wholly inside the scroller — nothing is cut off
  // at either end.
  const nctx = await chrome.newContext({ reducedMotion: 'reduce', viewport: { width: 1100, height: 670 }, deviceScaleFactor: 1.25 });
  const many = await open(nctx, '/p/1');
  await shown(tile(many, 'aufgaben').locator('tr[data-task-id]'));
  const atStart = await scrollerOf(many);
  check(
    'L4: Seite 1 mit vier eigenen Spalten passt bei 1100×670 nicht — der Fall ist echt',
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
  await nctx.close();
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
  // one opaque „run completed" failure, and the assertions below would never run. Missing ids fall
  // through to selectors that match nothing, so every assertion below reports what it really found.
  const doneId = doneRow?.id ?? 0;
  const doneTitle = doneRow?.title ?? '';

  const h = await open(context, '/p/7');
  await shown(h.locator('div.overflow-x-auto table tbody tr'));
  // Done tasks start folded under „Erledigt".
  await unfoldDone(h);
  await shown(h.locator(`[data-task-id="${doneId}"]`));
  // One evaluate for every reading: two round trips can straddle a background refetch's
  // re-render and compare styles from different commits.
  const marks = await h.evaluate(
    ([dId, oId, eId, title]) => {
      const row = (id) => document.querySelector(`[data-task-id="${id}"]`);
      const cs = (el) => (el ? getComputedStyle(el) : null);
      const titleBtn = Array.from(row(dId)?.querySelectorAll('button') ?? []).find(
        (b) => b.textContent?.trim() === title,
      );
      const commentBox = row(dId)?.querySelector('[data-comment-box]');
      const para = commentBox?.querySelector('.prose-md p');
      const quote = commentBox?.querySelector('.prose-md blockquote');
      const doneSpan = commentBox?.querySelector('[class*="tc-"]');
      const openSpan = row(oId)?.querySelector('[data-comment-box] [class*="tc-"]');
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
        openColour: cs(row(oId)?.querySelector('[data-comment-box]'))?.color,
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
}
