/** O–R3 · the four Einstellungen tabs, what they write, and the two words the user owns */

import { cardWith, clickIfThere, gone, open, pin, ready, shown, toast, topDialog, until } from '../browser.mjs';
import { sleep } from '../../lib/wait.mjs';
import { RUN, UI } from '../config.mjs';
import { tabStop } from '../probes.mjs';
import { check } from '../report.mjs';
import { api, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runSettings(fixtures) {
  const { HOME, config, context, emptySeason, registry } = fixtures;
  // ======================================================================== O · the four tabs
  //
  // Einstellungen is four *routes*, each behind a `NavLink`, and not four buttons — so
  // `getByRole('button', { name: 'Kategorien' })` waits out its timeout against a page that is
  // working perfectly (docs/VERIFYING.md). The slugs are the half that survives: WP-54 renamed all
  // four labels and moved two cards between the tabs, and every script keyed on a slug came
  // through that untouched while every script keyed on a label did not.
  //
  // Each tab is then asserted by a card only that tab renders. „The link marks itself current" on
  // its own is satisfied by a router that changed the URL and rendered nothing into the `<Outlet>`.
  console.log('\nO · Die vier Reiter der Einstellungen');
  const C = scoped(config.id);
  const tabLink = (page, slug) => page.locator(`a[href="#/einstellungen/${slug}"]`);

  const s = await open(context, '/dashboard');
  await pin(s, config.id, '/einstellungen/kategorien');
  // The redirect is asserted as a navigation, not as „the URL is this after a reload": `#/einstellungen`
  // has no page of its own, it is an index route that sends the window on to the first tab.
  await s.goto(`${UI}/#/einstellungen`);
  const landed = await s
    .waitForURL(/#\/einstellungen\/aufgaben$/, { timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  check('#/einstellungen leitet auf „Aufgaben & Übersicht“ weiter', landed, await s.evaluate(() => location.hash));

  const tabs = s.locator('a[href^="#/einstellungen/"]');
  check(
    'die vier Reiter sind Links',
    (await shown(tabs)) && (await tabs.count()) === 4,
    `${await tabs.count()} Links`,
  );
  check(
    '…und keine Buttons — genau daran wartet sich ein `getByRole("button")` tot',
    (await s.getByRole('button', { name: 'Programm & Hilfe' }).count()) === 0,
  );

  for (const tab of [
    { slug: 'aufgaben', card: 'Automatische Aufgaben-Sortierung' },
    { slug: 'kategorien', card: 'Dokument-Kategorien' },
    { slug: 'daten', card: 'Datenbank & Backups' },
    { slug: 'hilfe', card: 'Feedback & Diagnose' },
  ]) {
    await tabLink(s, tab.slug).click();
    await s.waitForURL(new RegExp(`#/einstellungen/${tab.slug}$`), { timeout: 10_000 });
    // `aria-current` is set on render, which is a commit later than the URL change.
    const current = await until(() => tabLink(s, tab.slug).getAttribute('aria-current'), (v) => v === 'page', 5000);
    check(`„${tab.slug}“ markiert sich als aktiver Reiter`, current === 'page', String(current));
    check(`…und rendert „${tab.card}“`, await shown(cardWith(s, tab.card)));
  }
  // „Programm & Hilfe" is the one tab whose contents depend on there being an Electron bridge, and
  // this window has none: `UpdateCard` sits behind `hasElectron` while the feedback card
  // deliberately does not (a `mailto:` needs no bridge, and a card that vanished in browser mode
  // would be a card no driving script could ever see). Case U asserts the other half against the
  // stub — the pair is the assertion, „the card is there" alone says nothing about the branch.
  check(
    'ohne Bridge fehlt die Update-Karte auf diesem Reiter',
    (await cardWith(s, 'Version & Updates').count()) === 0,
  );

  // ======================================================================== P · the editors write
  //
  // Three editors share „Aufgaben & Übersicht" and all three write through the same guarded PATCH,
  // so the assertion that means anything for each of them is the **stored** value: an editor that
  // renders its change and never sends it looks identical on screen, which is exactly the state
  // PGS-09 left the user in.
  //
  // `TaskSortEditor` has no „Speichern" — it writes on every interaction — so each step is polled
  // for rather than slept on. The two „Zeitfenster" fields are asserted as a *pair*: they have sat
  // on one tab since WP-54, they look alike, and each has to write its own key. „Both cards save"
  // is also true of a page that writes one key twice.
  console.log('\nP · Die Editoren auf „Aufgaben & Übersicht“ schreiben wirklich');
  await tabLink(s, 'aufgaben').click();
  await s.waitForURL(/#\/einstellungen\/aufgaben$/, { timeout: 10_000 });

  const sortCard = cardWith(s, 'Automatische Aufgaben-Sortierung');
  const rules = () => api(C('/settings')).then((v) => v.task_sort ?? []);
  const ruleText = (v) => v.map((r) => `${r.id}:${r.dir}`).join(' | ');
  // The option list arrives with the columns query; „Fällig" is not selectable before it does.
  const options = await until(() => sortCard.locator('select option').count(), (c) => c > 1);
  check('die Spaltenauswahl ist gefüllt', options > 1, `${options} Optionen`);
  const rulesBefore = await rules();
  check('die Saison startet mit genau einer Regel', ruleText(rulesBefore) === 'status:asc', ruleText(rulesBefore));
  // Two whole settings bodies, kept for the injection below: this one predates the rule the case
  // is about, the next one has it in the place it was moved from.
  const preAdd = await api(C('/settings'));

  await sortCard.locator('select').selectOption('due');
  await sortCard.getByRole('button', { name: '+ Hinzufügen' }).click();
  const added = await until(rules, (v) => v.length === 2);
  check('eine hinzugefügte Regel steht in den Einstellungen', ruleText(added) === 'status:asc | due:asc', ruleText(added));

  const secondRule = sortCard.locator('[data-rule-row]').nth(1);
  await secondRule.getByRole('button', { name: 'Absteigend' }).click();
  const turned = await until(rules, (v) => v[1]?.dir === 'desc');
  check('…die Richtung wird mitgeschrieben', ruleText(turned) === 'status:asc | due:desc', ruleText(turned));
  const preMove = await api(C('/settings'));

  await secondRule.locator('[data-arrow="up"]').click();
  const reordered = await until(rules, (v) => v[0]?.id === 'due');
  check('…und ▲ schreibt die neue Reihenfolge', ruleText(reordered) === 'due:desc | status:asc', ruleText(reordered));
  // RTE-14: the focus goes with the rule, or the second ↑ undoes the first — focus would sit on
  // the position the rule left, which now holds the rule it swapped with. The restore runs off the
  // *server* array, so it lands a render after the write; polled for that reason (docs/VERIFYING.md).
  //
  // The probe reads the row's **name** as well as its index, because „row 0" alone is also true of
  // focus sitting on the *other* rule's arrow after a reorder that did not happen. And it reads
  // `off`, because „row 0, ▲" is also true of the defect sampled a frame early: since Chromium 152
  // the arrow the move disables keeps focus until the next focus fixup and only then falls to
  // `<body>` (docs/VERIFYING.md). Up to 151 a focused disabled arrow could not be observed at all.
  const sortFocus = () =>
    s.evaluate(() => {
      const row = document.activeElement?.closest('[data-rule-row]');
      return {
        row: row ? Array.from(document.querySelectorAll('[data-rule-row]')).indexOf(row) : -1,
        arrow: document.activeElement?.getAttribute('data-arrow') ?? '',
        off: document.activeElement instanceof HTMLButtonElement && document.activeElement.disabled,
        rule: row ? (row.textContent ?? '').replace(/\s+/g, ' ').trim() : '',
      };
    });
  const carried = await until(sortFocus, (v) => v.row === 0 && !v.off, 5000);
  check(
    'der Fokus wandert mit der verschobenen Regel (RTE-14)',
    carried.row === 0 && !!carried.arrow && !carried.off && carried.rule.includes('Fällig'),
    JSON.stringify(carried),
  );

  // ------------------------------------------------------------------ …and stays with it (#139)
  //
  // The half of RTE-14 that CI kept finding and this machine never could: a `GET /api/settings`
  // that an already-committed write overtook lands late, puts the rule somewhere else for one
  // commit, the arrow it is sitting on disables, Chromium drops focus — and a restore that had
  // already spent itself leaves the keyboard at `<body>`. `{"row":-1,"arrow":""}`, on roughly a
  // third of CI `browser` runs, never here (0/10 at 8× CPU throttle).
  //
  // **Injected, not raced.** Parking the read reproduces nothing — React Query cancels an
  // in-flight fetch when a newer refetch starts, so a held response is discarded rather than
  // applied (0/7, both shapes, docs/VERIFYING.md). What the product has to survive is the
  // *commit*, so that is what the gate causes: one GET answered with a body the window has been
  // past for two writes. Do not "improve" this back into a hold.
  let sortReads = 0;
  s.on('response', (r) => {
    if (r.url().includes('/api/settings') && r.request().method() === 'GET') sortReads++;
  });
  /**
   * Make this window re-read its settings, through the app's own cross-window signal — the one
   * mechanism that refetches whatever `staleTime` says (a synthetic `focus` event does not; the
   * five seconds in main.tsx would swallow it). `client/src/lib/broadcast.ts` states that the
   * spec suppresses delivery only to the posting channel *object*, so a second channel in this
   * window is delivered to the app's singleton. Held on `window` so it survives its own message.
   */
  const sortReread = () =>
    s.evaluate(() => {
      const w = /** @type {any} */ (window);
      w.__gateChannel ??= new BroadcastChannel('auftakt');
      w.__gateChannel.postMessage({ v: 1, type: 'invalidate' });
    });
  /**
   * Answer exactly one settings GET with `body`, and report whether it really was answered.
   *
   * The quiet window first: a GET still in flight from the ▲'s own `invalidate()` would eat the
   * shot, the injected commit would never happen, and the focus checks below would go red for a
   * product that is working. `served` is what tells those two apart, which is why it is asserted
   * rather than assumed — the same rule `check:boot` follows for injected causes.
   */
  const injectStale = async (body) => {
    await until(
      async () => {
        const before = sortReads;
        await sleep(250);
        return before === sortReads;
      },
      (quiet) => quiet === true,
      5000,
    );
    const state = { armed: false, served: false };
    await s.route('**/api/settings', async (route) => {
      if (state.armed && route.request().method() === 'GET') {
        state.armed = false;
        // Guarded like every route callback in this suite: it runs outside the runner's `try`, so
        // a rejection here ends the process instead of failing one line (docs/VERIFYING.md). And
        // `served` is set from the fulfil rather than before it — a swallowed rejection leaves the
        // read *unanswered*, which renders the tab's ErrorState and unmounts the editor. That is
        // the same misdiagnosis this flag exists to prevent, arriving through the guard.
        await route
          .fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
          .then(
            () => {
              state.served = true;
            },
            () => {},
          );
        return;
      }
      await route.continue().catch(() => {});
    });
    state.armed = true;
    await sortReread();
    return state;
  };
  const firstRule = sortCard.locator('[data-rule-row]').first();
  /** Let the real answer through again, and wait for the list to be back on its feet. */
  const sortRecover = async () => {
    await s.unroute('**/api/settings');
    await sortReread();
    return until(() => firstRule.innerText(), (t) => t.includes('Fällig'), 8000);
  };

  const staleKnown = await injectStale(preMove);
  const putBack = await until(() => firstRule.innerText(), (t) => t.includes('Status'), 8000);
  check(
    'ein überholter Lesevorgang stellt die Regel für einen Commit auf ihren alten Platz zurück (#139)',
    staleKnown.served && putBack.includes('Status'),
    `eingeschleust ${staleKnown.served}, Zeile 1 „${putBack.replace(/\s+/g, ' ').trim()}“`,
  );
  const chased = await until(sortFocus, (v) => v.row === 1 && !v.off, 5000);
  check(
    '…und der Fokus reist mit ihr, statt am <body> zu stranden',
    chased.row === 1 && chased.arrow === 'up' && !chased.off && chased.rule.includes('Fällig'),
    JSON.stringify(chased),
  );
  const recovered = await sortRecover();
  const regained = await until(sortFocus, (v) => v.row === 0 && !v.off, 5000);
  check(
    '…und kommt mit ihr zurück, sobald die richtige Reihenfolge nachkommt',
    recovered.includes('Fällig') && regained.row === 0 && !!regained.arrow && !regained.off && regained.rule.includes('Fällig'),
    JSON.stringify(regained),
  );

  // The other shape, and the one a one-shot restore also dies on: a read overtaken by *two*
  // writes answers with an array the rule was never in, so the row leaves the DOM altogether.
  // A restore that stands down when it cannot find its rule strands the keyboard just the same.
  const staleUnknown = await injectStale(preAdd);
  const withoutRule = await until(() => sortCard.locator('[data-rule-row]').count(), (n) => n === 1, 8000);
  check(
    '…auch wenn der überholte Lesevorgang die Regel gar nicht kennt (#139)',
    staleUnknown.served && withoutRule === 1,
    `eingeschleust ${staleUnknown.served}, ${withoutRule} Zeile(n)`,
  );
  const recovered2 = await sortRecover();
  const regained2 = await until(sortFocus, (v) => v.row === 0 && !v.off, 5000);
  check(
    '…wartet die Wiederherstellung auf den Commit, der sie wieder trägt',
    recovered2.includes('Fällig') && regained2.row === 0 && !!regained2.arrow && !regained2.off && regained2.rule.includes('Fällig'),
    JSON.stringify(regained2),
  );
  // The rules are back to `due:desc | status:asc` on the server and in this window's cache, so the
  // ✕ below computes its `removeAt(0)` from the truth rather than from an injected body.

  await sortCard.locator('[data-rule-row]').first().getByRole('button', { name: 'Entfernen' }).click();
  const dropped = await until(rules, (v) => v.length === 1);
  check('…und ✕ nimmt sie wieder heraus', ruleText(dropped) === 'status:asc', ruleText(dropped));

  // Both „Zeitfenster" boxes are `type="number"` on this one tab since WP-54, which is why every
  // selector here is scoped to its card — a bare `input[type="number"]` is ambiguous and so is
  // „Speichern".
  //
  // The gesture is „leeren, dann tippen", and that is the whole point of it: the draft is a
  // *string*, clamped on blur and on save rather than per keystroke, because clamping each
  // keystroke wrote the empty field back as a 1 and the next digits appended to it — so emptying
  // the box and typing 60 stored 160, with no validation message (PGS-04). Select-all-and-type
  // never empties the field and passes against that defect.
  const attentionCard = cardWith(s, 'Aufgaben-Übersicht');
  const eventCard = cardWith(s, 'Termine in der Übersicht');
  check('beide Zeitfenster-Felder liegen auf diesem Reiter (WP-54)', (await s.locator('input[type="number"]').count()) === 2);

  await attentionCard.getByRole('button', { name: 'Bald fällig' }).click();
  const attentionBox = attentionCard.locator('input[type="number"]');
  await attentionBox.click();
  await attentionBox.press('ControlOrMeta+a');
  await attentionBox.press('Backspace');
  await attentionBox.type('60');
  await attentionCard.getByRole('button', { name: 'Speichern' }).click();
  const savedWindow = await until(() => api(C('/settings')), (v) => v.attention_window_days === '60', 8000);
  check(
    'die Übersichts-Karte schreibt Fenster und Kennzahlen in einem Zug',
    savedWindow.attention_window_days === '60' && JSON.stringify(savedWindow.task_stats ?? []).includes('baldfaellig'),
    `${savedWindow.attention_window_days} Tage, ${JSON.stringify(savedWindow.task_stats ?? [])}`,
  );
  check('…und der Knopf ist danach wieder stumpf', !(await attentionCard.getByRole('button', { name: 'Speichern' }).isEnabled()));

  const eventBox = eventCard.locator('input[type="number"]');
  await eventBox.click();
  await eventBox.press('ControlOrMeta+a');
  await eventBox.press('Backspace');
  await eventBox.type('21');
  await eventCard.getByRole('button', { name: 'Speichern' }).click();
  const both = await until(() => api(C('/settings')), (v) => v.event_window_days === '21', 8000);
  check(
    '…die Termin-Karte schreibt ihren eigenen Schlüssel und lässt den anderen stehen',
    both.event_window_days === '21' && both.attention_window_days === '60',
    `Termine ${both.event_window_days}, Aufmerksamkeit ${both.attention_window_days}`,
  );

  // ======================================================================== Q · the option lists
  //
  // „Kategorien" is three `OptionsEditor`s over one settings key each. The interesting half is not
  // that a save lands but that a *refused* one does not: `validateOptions` is shared with the
  // column manager because the invariants belong to the option list rather than to the screen
  // editing it — bolted onto one call site, the other silently discarded the row (RTE-12).
  console.log('\nQ · Die Optionslisten auf „Kategorien“');
  await tabLink(s, 'kategorien').click();
  await s.waitForURL(/#\/einstellungen\/kategorien$/, { timeout: 10_000 });
  // Reloaded before anything is typed, and again after the save below. Every write on this page
  // ends in a blanket invalidate, each refetch of `['settings']` reseeds this editor's draft, and
  // more than one refetch can be in flight — case P has just made two writes. A reload starts a
  // fresh cache with nothing pending, which is the only way this case can be sure the draft it
  // types into is the draft it saves.
  await s.reload();
  await ready(s);

  const typeCard = cardWith(s, 'Termin-Typen');
  const types = () => api(C('/settings')).then((v) => v.event_types ?? []);
  const typeText = (v) => v.map((o) => o.label).join(' | ');
  check('alle drei Listen stehen auf dem Reiter', (await shown(typeCard)) && (await s.locator('div.rounded-2xl:has([data-option-row])').count()) === 3);
  const typesBefore = await types();
  check('die Termin-Typen der Demo stehen darin', typesBefore.length === 4, typeText(typesBefore));

  // Everything below reads the draft's own labels off the inputs (`el.value`, a *property* — React
  // never writes the attribute) rather than trusting a position, and checks them **before** every
  // save. The reason is the reseed: `OptionsEditor` re-seeds its draft from the server list on any
  // `['settings']` refetch, so a row that is being typed can vanish under the script — and „the
  // last row" is then a *demo* category, which a save would rename or delete for real. Read as
  // assertions these are „what the user typed is in the draft and nothing else moved"; read as
  // guards they are what keeps a red check from becoming a damaged fixture.
  const optionRows = typeCard.locator('[data-option-row]');
  const draftLabels = () =>
    typeCard
      .locator('[data-option-label]')
      .evaluateAll((els) => els.map((el) => /** @type {HTMLInputElement} */ (el).value));
  const demoLabels = typeText(typesBefore);
  const newType = `Probe ${RUN}`;
  const saveTypes = typeCard.getByRole('button', { name: 'Speichern' });
  /**
   * Click „Speichern", bounded. The button is `disabled` while the draft equals the stored list,
   * so a reseed landing between the read above and this click leaves a dead button — and the
   * default 30 s actionability wait would end the *run* rather than the case. The message travels
   * into the next check's detail instead.
   */
  const saveTypesNow = () =>
    saveTypes
      .click({ timeout: 8000 })
      .then(() => '')
      .catch((e) => ` — Speichern: ${String(e.message).split('\n')[0]}`);

  // A row with no name is refused *before* it can be saved, and the refusal is the button rather
  // than a message afterwards: `normalizeOptions` ends in `.filter(o => o.label)`, so a blank row
  // saved would be silently dropped and read as a failed save (RTE-12).
  await typeCard.getByRole('button', { name: '+ Typ' }).click();
  await until(draftLabels, (v) => v.length === 5, 5000);
  const problem = await until(() => typeCard.locator('.text-amber-700').innerText().catch(() => ''), (t) => t.length > 0, 5000);
  check('eine namenlose Zeile wird benannt statt gespeichert', /keine Bezeichnung/.test(problem), problem.replace(/\n/g, ' '));
  check('…und „Speichern“ ist so lange stumpf', !(await saveTypes.isEnabled()));

  await typeCard.locator('[data-option-label]').last().fill(newType);
  const named = await until(draftLabels, (v) => v[4] === newType, 5000);
  const namedOk = named.length === 5 && named[4] === newType && named.slice(0, 4).join(' | ') === demoLabels;
  check('die getippte Zeile steht neben den unveränderten Demo-Kategorien', namedOk, named.join(' | '));
  const savedAdd = namedOk ? await saveTypesNow() : ' — nicht gespeichert';
  const typesAfter = await until(types, (v) => v.some((o) => o.label === newType), 8000);
  check(
    'ein benannter Typ wird gespeichert',
    typesAfter.some((o) => o.label === newType),
    `${typeText(typesAfter)}${savedAdd}`,
  );
  await s.reload();
  await ready(s);
  const seeded = await until(draftLabels, (v) => v.length === 5 && v[4] === newType, 8000);
  check('…und steht nach einem Neuladen im Editor', seeded.join(' | ') === `${demoLabels} | ${newType}`, seeded.join(' | '));

  // One row, one click: the rows are keyed by index, so two clicks on „das letzte ✕" inside one
  // render address the same position twice — and the second would take a demo category with it.
  await optionRows.last().getByRole('button', { name: 'Entfernen' }).click();
  const shrunk = await until(draftLabels, (v) => v.length === 4, 5000);
  check('…und ✕ nimmt sie wieder heraus', shrunk.join(' | ') === demoLabels, shrunk.join(' | '));
  const savedRemoval = shrunk.join(' | ') === demoLabels ? await saveTypesNow() : ' — nicht gespeichert';
  const typesRestored = await until(types, (v) => v.length === 4, 8000);
  check(
    'die gespeicherte Liste steht wieder wie zuvor',
    typeText(typesRestored) === demoLabels,
    `${typeText(typesRestored)}${savedRemoval}`,
  );
  // Removing a category *nothing uses* saves straight away; the reassignment dialog belongs to the
  // other branch. Asserted rather than assumed, and cleared if it is there — its backdrop would
  // otherwise swallow the next case's clicks and turn one red check into an aborted run.
  const openDialogs = await s.locator('.fixed.inset-0').count();
  check('ein unbenutzter Typ geht ohne Zuordnungs-Dialog', openDialogs === 0, `${openDialogs} Dialoge`);
  if (openDialogs > 0) {
    await s.keyboard.press('Escape');
    await gone(s.locator('.fixed.inset-0'));
  }

  // ======================================================================== R · seasons and backups
  //
  // The data tab holds the only *irreversible* delete in the app — a season is a file, not a row:
  // no `deleted_at`, no Papierkorb, no undo (DECISIONS.md) — and the backup card, which is the
  // one card that renders differently for having no Electron bridge. This page has none, so the
  // browser half is asserted here and its stubbed twin in case U.
  console.log('\nR · Saisons löschen und die Backup-Karte ohne Bridge');
  await tabLink(s, 'daten').click();
  await s.waitForURL(/#\/einstellungen\/daten$/, { timeout: 10_000 });

  const backupCard = cardWith(s, 'Datenbank & Backups');
  check('ohne Bridge ist der Backup-Ordner nicht wählbar', !(await backupCard.getByRole('button', { name: 'Wählen…' }).isEnabled()));
  check('…und die Karte sagt, warum', /nur in der Desktop-App/.test(await backupCard.innerText()));

  // Scoped to the season card by the sentence only it carries: `li` is a page-wide selector, and
  // the day anything else on this tab renders a list the rows below stop being the seasons.
  const homeLabel = registry.seasons.find((x) => x.id === HOME)?.label ?? '';
  const seasonRows = cardWith(s, 'Anlegen und Umbenennen').locator('li');
  const defaultRow = seasonRows.filter({ hasText: 'Standard' });
  check(
    'die Standard-Saison ist als solche markiert',
    (await shown(defaultRow)) && (await defaultRow.innerText()).includes(homeLabel),
    (await defaultRow.count()) ? (await defaultRow.innerText()).replace(/\n/g, ' ') : 'keine Zeile',
  );
  check('…und trägt keinen Löschknopf, weil der Server sie ohnehin verweigert', (await defaultRow.locator('button[title="Löschen"]').count()) === 0);

  // Reloaded rather than waited for: a season created over the API broadcasts nothing, so this
  // window keeps rendering the list it has (docs/VERIFYING.md). That is a fact about the script's
  // own fixture, not a promise of the app — `refetchOnWindowFocus` is on, so „it is not on screen
  // yet" is a state a stray focus event may end at any moment, and asserting it would be asserting
  // cache staleness as if it were an invariant.
  const doomedSeason = await emptySeason('Löschziel');
  await s.reload();
  await ready(s);
  const doomedRow = seasonRows.filter({ hasText: doomedSeason.label });
  check('eine neu angelegte Saison steht nach dem Neuladen in der Liste', await shown(doomedRow));

  await doomedRow.locator('button[title="Löschen"]').click();
  await s.getByRole('heading', { name: /endgültig löschen$/ }).waitFor({ timeout: 8000 });
  const confirmText = await topDialog(s).innerText();
  check(
    'die Rückfrage nennt die Saison und sagt, dass es keinen Weg zurück gibt',
    confirmText.includes(doomedSeason.label) && /nicht rückgängig/.test(confirmText),
    confirmText.replace(/\n/g, ' | '),
  );
  // WP-42: a confirm dialog has no tabbable in its body, so the focus effect falls through to the
  // footer's first button — and that is „Abbrechen". The keystroke that reaches the question
  // answers it, and the safe answer is the one it lands on.
  // Polled, like every other transition here: `Modal` places focus from a passive effect, so a
  // one-shot read taken the moment the heading is on screen can precede it.
  const confirmFocus = await until(() => tabStop(s), (v) => v.at >= 0, 5000);
  check('der Fokus liegt auf „Abbrechen“ (WP-42)', confirmFocus.text === 'Abbrechen', JSON.stringify(confirmFocus));
  await s.keyboard.press('Enter');
  const afterEnter = await gone(s.locator('.fixed.inset-0'));
  check('Enter beantwortet sie damit — der Dialog geht zu', afterEnter, `${await s.locator('.fixed.inset-0').count()} Dialoge`);
  check('…und die Saison steht noch da', (await api('/seasons')).seasons.some((x) => x.id === doomedSeason.id));
  // Leave nothing standing if that assertion failed: the delete below clicks the same 🗑, and a
  // confirm still up would turn one red check into an aborted run that never reaches R2 or S.
  if ((await s.locator('.fixed.inset-0').count()) > 0) {
    await s.keyboard.press('Escape');
    await gone(s.locator('.fixed.inset-0'));
  }

  await doomedRow.locator('button[title="Löschen"]').click();
  await topDialog(s).getByRole('button', { name: 'Endgültig löschen' }).click();
  const remaining = await until(
    () => api('/seasons').then((r) => (r.seasons ?? []).map((x) => x.id)),
    (ids) => !ids.includes(doomedSeason.id),
  );
  check('„Endgültig löschen“ löscht sie wirklich', !remaining.includes(doomedSeason.id), `${remaining.length} Saisons übrig`);
  check('…und der Hinweis nennt sie', await shown(toast(s, new RegExp(doomedSeason.label))));

  // ======================================================================== R2 · the term
  //
  // „Saison" is a word the user owns: it is stored registry-wide in seasons.json, not per season,
  // and every screen composes its headings from it. The tab's own label is the shortest proof that
  // the word travels — `SettingsPage` builds it from `useSeasonTerm`, so a card that saved into
  // the wrong store would leave the tab reading „Saison & Daten" beside a renamed everything else.
  console.log('\nR2 · Die Bezeichnung trägt bis in den Reiter');
  const termCard = cardWith(s, 'Bezeichnung');
  await termCard.locator('input').nth(0).fill('Festival');
  await termCard.locator('input').nth(1).fill('Festivals');
  await termCard.getByRole('button', { name: 'Speichern' }).click();
  const terms = await until(() => api('/seasons').then((r) => r.terms ?? {}), (t) => t.season === 'Festival', 8000);
  check('die Bezeichnung wird registryweit gespeichert', terms.season === 'Festival' && terms.seasonPlural === 'Festivals', JSON.stringify(terms));
  const renamedTab = await until(() => tabLink(s, 'daten').innerText(), (t) => t.includes('Festival'), 5000);
  check('…und der Reiter heißt danach', renamedTab.trim() === 'Festival & Daten', renamedTab.trim());

  await termCard.locator('input').nth(0).fill('');
  await termCard.locator('input').nth(1).fill('');
  await termCard.getByRole('button', { name: 'Speichern' }).click();
  const reset = await until(() => api('/seasons').then((r) => r.terms ?? {}), (t) => !t.season, 8000);
  check('leer lassen setzt sie zurück', !reset.season, JSON.stringify(reset));
  const plainTab = await until(() => tabLink(s, 'daten').innerText(), (t) => t.includes('Saison'), 5000);
  check('…und der Reiter heißt wieder wie ab Werk', plainTab.trim() === 'Saison & Daten', plainTab.trim());
  await s.close();

  // ======================================================================== R3 · the artist noun
  //
  // R2's twin, one level down: „Künstler" is a word the user owns too, but per season, in the
  // `labels` array. It used to be *two* words — `dash.artists` over the Übersicht's grid and
  // `artist.kicker` over an artist's H1 — sharing a default and stored apart, so renaming either
  // left the other saying „Künstler" and the rename looked broken (docs/DECISIONS.md, WP-84).
  //
  // The gesture under test is therefore the one the user has: the ✎ on the Übersicht. What is
  // asserted is every *other* place the word has to arrive, none of which has a pencil of its own —
  // if a later change re-points one of them at an id nobody renames, this goes red where a
  // typecheck cannot.
  console.log('\nR3 · Ein umbenanntes „Künstler“ trägt über die Seiten');
  const an = await open(context, '/dashboard');
  await pin(an, config.id, '/dashboard');
  const anWord = `Musiker ${RUN}`;
  const anBox = an.locator('[data-label="dash.artists"]');
  await anBox.hover().catch(() => {});
  const anOpened = await clickIfThere(anBox.getByRole('button', { name: '„Künstler“ umbenennen' }));
  await anBox.locator('input').first().fill(anWord);
  await anBox.locator('input').first().press('Enter');
  const anStored = await until(
    () => api(C('/settings')),
    (v) => (v.labels ?? []).some((r) => r.key === 'dash.artists' && r.label === anWord),
    8000,
  );
  check(
    'die ✎ auf der Übersicht schreibt genau eine Zeile, unter `dash.artists`',
    anOpened && (anStored.labels ?? []).length === 1,
    JSON.stringify(anStored.labels ?? null),
  );
  // The search sits in the header, so it is on this page already — and it is the one surface that
  // renames without being a heading at all.
  const anPlaceholder = await until(
    () => an.locator('input[role="combobox"]').getAttribute('placeholder'),
    (v) => (v ?? '').startsWith(`Suchen … (${anWord},`),
    5000,
  );
  check('…die Kopfzeilensuche nennt das neue Wort zuerst', (anPlaceholder ?? '').startsWith(`Suchen … (${anWord},`), anPlaceholder ?? 'kein Platzhalter');

  // The artist page is the half that was broken. The kicker has no ✎ of its own any more, so this
  // reads its text, not a pencil (docs/VERIFYING.md).
  const anArtist = (await api(C('/artists')))[0];
  if (check('Vorbedingung: die Saison hat einen Künstler zum Aufschlagen', anArtist != null, JSON.stringify(anArtist?.id ?? null))) {
    await an.goto(`${UI}/#/artist/${anArtist.id}`);
    await ready(an);
    // `textContent`, not `innerText`: the kicker is CSS-uppercased, so `innerText` reads
    // „MUSIKER …" and never matches the stored label (docs/VERIFYING.md).
    const anKicker = await until(
      () => an.locator('h1').locator('xpath=preceding-sibling::div[1]').first().textContent(),
      (t) => (t ?? '').trim() === anWord,
      8000,
    );
    check('…der Zeile über dem Künstlernamen folgt die Umbenennung', (anKicker ?? '').trim() === anWord, anKicker ?? 'keine Zeile');
    check('…und sie trägt kein eigenes ✎ mehr', (await an.locator('[data-label="dash.artists"]').count()) === 0);
    // The layout menu composes its heading from the same id — the one artist-page surface that
    // used to read `artist.kicker` and would silently keep doing so. „⌂ Layout" is gated on edit
    // mode (`{arranging && layoutAction?.(…)}`), so the ✎ comes first.
    await an.getByRole('button', { name: '✎ Bereiche bearbeiten' }).click();
    await an.getByRole('button', { name: 'Layout' }).first().click();
    // The menu's first div is its heading, and it is CSS-uppercased like the kicker — so this
    // reads `textContent` too rather than the `LAYOUT · MUSIKER …` that `innerText` returns.
    const anMenu = an.locator('[role="menu"]').first();
    const anHeading = (await shown(anMenu)) ? ((await anMenu.locator('div').first().textContent()) ?? '') : '';
    check('…und „Layout · …“ nennt es auch', anHeading.trim() === `Layout · ${anWord}`, anHeading.trim() || 'kein Menü');
    await an.keyboard.press('Escape');
    await an.getByRole('button', { name: '✓ Fertig' }).click();
  }

  // Leaving the override in place would hand every later case a season whose „Künstler" is not
  // „Künstler"; the empty write is also the reset path, so clearing it is a second assertion.
  await send('PATCH', C('/settings'), { labels: [] });
  const anCleared = await api(C('/settings'));
  check('eine leere Liste setzt die Umbenennung zurück', (anCleared.labels ?? []).length === 0, JSON.stringify(anCleared.labels ?? null));
  await an.close();
}
