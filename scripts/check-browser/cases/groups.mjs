/**
 * BU · „Gruppieren nach" in the task table: one season-wide choice of a column with categories,
 * one heading per category (empty ones too, as drop targets), the grouping column out of the rows,
 * a subtask with its parent, a drop under another heading giving the task that category, „Erledigt"
 * folded at the end with the circle as the way in and out, a grouping by a hidden column in
 * effect nowhere, and „Kommentar hinzufügen" writing to the row it was asked on. Page 1 of its own clone, whose tasks carry the demo's „Bereich" values
 * (Technik, Logistik, none).
 */

import { dragOver, grabHandle, open, pin, ready, shown, taskAction, tile, until } from '../browser.mjs';
import { NO_MATCH } from '../config.mjs';
import { check } from '../report.mjs';
import { api, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runGroups(fixtures) {
  const { context, groupsSeason } = fixtures;
  const q = scoped(groupsSeason.id);
  console.log('\nBU · Gruppieren nach einer Spalte');

  const columns = await api(q('/custom-columns'));
  const bereich = columns.find?.((c) => c.name === 'Bereich' && c.type === 'select');
  const statusCol = columns.find?.((c) => c.key === 'status');
  const groupable = columns
    .filter((c) => !c.deleted_at && c.enabled && ['status', 'priority', 'select'].includes(c.type))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((c) => c.name);
  const options = JSON.parse(bereich?.options ?? '[]');
  const statuses = JSON.parse(statusCol?.options ?? '[]');
  const doneValue = statuses.find((o) => o.done)?.value;
  const openStatuses = statuses.filter((o) => !o.done);
  const tasksNow = () => api(q('/tasks?page_id=1'));
  const tasks = await tasksNow();
  const live = new Set(tasks.map((t) => t.id));
  const top = tasks.filter((t) => t.parent_id === null || !live.has(t.parent_id));
  const valueIn = (t) => JSON.parse(t?.custom_values || '{}')[String(bereich?.id)] ?? '';
  const valueOf = (t) => (options.some((o) => o.value === valueIn(t)) ? valueIn(t) : '');
  /** The headings the table should show: every category in its order, then „Ohne Angabe" if used. */
  const count = (v) => top.filter((t) => t.status !== doneValue && valueOf(t) === v).length;
  const want = options.map((o) => ({ key: o.value, text: `${o.label} ${count(o.value)}` }));
  if (count('') > 0) want.push({ key: '', text: `Ohne Angabe ${count('')}` });
  // For the drags, rows without a value: two of one status (a reorder between them is decided by
  // nothing but the heading), and a third to carry across headings.
  const spare = top.filter((t) => valueOf(t) === '');
  const pair = spare.filter((t) => t.status === 'active').slice(0, 2);
  const mover = spare.find((t) => !pair.includes(t));
  const filed = top.find((t) => valueOf(t) !== '');
  const task = (id) => tasks.find((t) => t.id === id) ?? {};
  check(
    'Vorbedingung: Seite 1 hat offene Aufgaben in mehreren Bereich-Kategorien und ohne, Aufgabe 2 ohne Wert unter Aufgabe 1 (Logistik), keine erledigte oben',
    !!bereich && options.length >= 2 && want.at(-1)?.key === '' && valueOf(task(1)) === 'logistik' &&
      task(2).parent_id === 1 && valueOf(task(2)) === '' && pair.length === 2 && !!mover && !!filed &&
      !!doneValue && openStatuses.length >= 2 && top.every((t) => t.status !== doneValue),
    `${JSON.stringify(want)} · Paar: ${pair.map((t) => t.id)} · dazu: ${mover?.id} · mit Wert: ${filed?.id}`,
  );

  const w = await open(context, '/');
  await pin(w, groupsSeason.id, '/p/1');
  const table = tile(w, 'aufgaben');
  const picker = table.locator('select[data-group-picker]');
  await shown(picker);
  const offered = await picker.locator('option').allInnerTexts().catch(() => []);
  check('„Gruppieren“ bietet „keine“ und die sichtbaren Spalten mit Kategorien, in Spaltenreihenfolge', JSON.stringify(offered) === JSON.stringify(['keine', ...groupable]), offered.join(', '));

  const stored = () => api(q('/settings')).then((s) => s.task_group ?? NO_MATCH);
  await picker.selectOption(`custom:${bereich?.id}`).catch(() => {});
  const saved = await until(stored, (v) => v === `custom:${bereich?.id}`, 5000);
  check('die Wahl wird für die Saison gespeichert', saved === `custom:${bereich?.id}`, String(saved));

  const headings = () =>
    table
      .locator('tbody[data-task-section]')
      .evaluateAll((els) => els.map((el) => ({ key: el.getAttribute('data-task-section'), text: el.innerText.replace(/\s+/g, ' ').trim() })))
      .catch(() => []);
  const shownHeadings = await until(headings, (h) => JSON.stringify(h) === JSON.stringify(want), 5000);
  check(
    'eine Überschrift je Kategorie, auch ohne Aufgaben, in Kategorienreihenfolge, mit Anzahl, „Ohne Angabe“ zuletzt',
    JSON.stringify(shownHeadings) === JSON.stringify(want),
    JSON.stringify(shownHeadings),
  );
  const headers = () =>
    table
      .locator('thead th')
      .allInnerTexts()
      .then((h) => h.map((x) => x.trim()).filter(Boolean))
      .catch(() => []);
  const groupedHeaders = await headers();
  check(
    'die gruppierende Spalte ist keine Spalte mehr (die Überschriften sagen es), und „Kommentar“ steht unter dem Titel statt daneben',
    !groupedHeaders.some((h) => /bereich/i.test(h)) && !groupedHeaders.some((h) => /kommentar/i.test(h)) && groupedHeaders.some((h) => /aufgabe/i.test(h)),
    groupedHeaders.join(' | '),
  );

  /** Each task group with the heading it stands under and the rows it holds, in display order. */
  const placement = () =>
    table.locator('tbody').evaluateAll((els) => {
      /** @type {string | null} */
      let section = null;
      const out = [];
      for (const el of els) {
        if (el.hasAttribute('data-task-section')) section = el.getAttribute('data-task-section');
        else if (el.hasAttribute('data-done-section')) section = 'erledigt';
        else if (el.hasAttribute('data-group-id')) {
          const rows = [...el.querySelectorAll('tr[data-task-id]')].map((r) => Number(r.getAttribute('data-task-id')));
          out.push({ id: Number(el.getAttribute('data-group-id')), section, rows });
        }
      }
      return out;
    });
  const placed = await placement();
  check(
    'jede Aufgabe steht unter der Überschrift ihrer Kategorie',
    placed.length === top.length && placed.every((g) => g.section === valueOf(task(g.id))),
    JSON.stringify(placed.map((g) => `${g.id}→${g.section}`)),
  );
  const parentGroup = placed.find((g) => g.id === 1);
  check('eine Unteraufgabe bleibt bei ihrer Aufgabe, welchen Wert sie selbst hat', parentGroup?.section === 'logistik' && !!parentGroup?.rows.includes(2), JSON.stringify(parentGroup));
  // …and since the grouping column has left the rows, the subtask carries its own value next to
  // its title, where it can still be changed; a top-level task's value is its heading.
  const titlePills = (id) => table.locator(`tr[data-task-id="${id}"] td:has([data-done-circle]) button[aria-haspopup="listbox"]`).count();
  const [subPills, topPills] = [await titlePills(2), await titlePills(1)];
  check('…und trägt ihren eigenen Wert als Auswahl neben dem Titel, die Aufgabe selbst nicht', subPills === 1 && topPills === 0, `${subPills} / ${topPills}`);

  // Season-wide: a table on another page groups by the same choice.
  const other = await open(context, '/');
  await pin(other, groupsSeason.id, '/p/10');
  check('die Wahl gilt auch für die Aufgaben auf anderen Seiten', await shown(tile(other, 'aufgaben').locator('tbody[data-task-section]').first()));
  await other.close();

  const row = (id) => table.locator(`tr[data-task-id="${id}"]`);
  const heading = (key) => table.locator(`tbody[data-task-section="${key}"]`);
  const fresh = (id) => tasksNow().then((rows) => rows.find((t) => t.id === id) ?? {});
  const order = () =>
    tasksNow().then((rows) =>
      rows
        .filter((t) => t.parent_id === null)
        .map((t) => `${t.id}:${t.sort_order}`)
        .join(' '),
    );
  const highlighted = () =>
    table
      .locator('tr')
      .evaluateAll((els) =>
        els
          .filter((el) => getComputedStyle(el).outlineStyle !== 'none')
          .map((el) => el.getAttribute('data-task-id') ?? `heading:${el.closest('tbody')?.getAttribute('data-task-section')}`),
      );

  // Onto a row under another heading: the task takes that heading's category, and no order moves.
  const before = await order();
  let lit = [];
  if (filed && mover && (await grabHandle(w, row(mover.id))) && (await dragOver(w, row(filed.id)))) {
    lit = await until(highlighted, (h) => h.includes(String(filed.id)), 3000);
    await w.mouse.up();
  }
  const took = await until(() => fresh(mover?.id).then(valueIn), (v) => v === valueOf(filed), 5000);
  const moved = await until(placement, (p) => p.find((g) => g.id === mover?.id)?.section === valueOf(filed), 5000);
  check(
    'auf eine Zeile unter einer anderen Überschrift gezogen, bekommt die Aufgabe deren Kategorie und steht dort, an der Reihenfolge ändert sich nichts',
    lit.includes(String(filed?.id)) && took === valueOf(filed) && moved.find((g) => g.id === mover?.id)?.section === valueOf(filed) && (await order()) === before,
    `${lit} · ${took} · ${(await order()) === before}`,
  );
  // Onto the „Ohne Angabe" heading: the category is emptied again.
  lit = [];
  if (mover && (await grabHandle(w, row(mover.id))) && (await dragOver(w, heading('')))) {
    lit = await until(highlighted, (h) => h.includes('heading:'), 3000);
    await w.mouse.up();
  }
  const back = await until(() => fresh(mover?.id).then(valueIn), (v) => v === '', 5000);
  check('auf eine Überschrift gezogen ebenso, hier „Ohne Angabe“: der Wert ist wieder leer', lit.includes('heading:') && back === '', `${lit} · ${JSON.stringify(back)}`);

  // Under the same heading, a drop still orders.
  let accepted = false;
  if (pair.length === 2 && (await grabHandle(w, row(pair[1].id))) && (await dragOver(w, row(pair[0].id)))) {
    accepted = (await until(highlighted, (h) => h.includes(String(pair[0].id)), 3000)).includes(String(pair[0].id));
    await w.mouse.up();
  }
  const ahead = (s) => {
    const at = (id) => Number(s.split(' ').find((x) => x.startsWith(`${id}:`))?.split(':')[1]);
    return at(pair[1]?.id) < at(pair[0]?.id);
  };
  const after = await until(order, ahead, 5000);
  check('…unter derselben Überschrift ordnet ein Ablegen weiterhin', accepted && ahead(after), `${accepted} · ${after}`);

  // The circle ticks a task off: under „Erledigt", folded, and back out the same way.
  const ticked = pair[0];
  const statusNow = (id) => fresh(id).then((t) => t.status);
  await row(ticked?.id).locator('[data-done-circle]').click({ timeout: 5000 }).catch(() => {});
  const doneNow = await until(() => statusNow(ticked?.id), (s) => s === doneValue, 5000);
  const doneHead = table.locator('tbody[data-done-section]');
  const folded = await until(
    async () => ({ head: (await doneHead.innerText({ timeout: 1000 }).catch(() => '')).replace(/\s+/g, ' ').trim(), rows: await row(ticked?.id).count() }),
    (s) => s.head === 'Erledigt 1' && s.rows === 0,
    5000,
  );
  check('der Kreis hakt ab: erledigt, und die Aufgabe steht eingeklappt unter „Erledigt 1“ am Ende', doneNow === doneValue && folded.head === 'Erledigt 1' && folded.rows === 0, `${doneNow} · ${JSON.stringify(folded)}`);
  await doneHead.locator('button').click({ timeout: 5000 }).catch(() => {});
  const unfolded = await until(placement, (p) => p.find((g) => g.id === ticked?.id)?.section === 'erledigt', 5000);
  check('ein Klick auf „Erledigt“ klappt die erledigten Aufgaben auf', unfolded.find((g) => g.id === ticked?.id)?.section === 'erledigt', JSON.stringify(unfolded.map((g) => `${g.id}→${g.section}`)));
  await row(ticked?.id).locator('[data-done-circle]').click({ timeout: 5000 }).catch(() => {});
  const reopened = await until(() => statusNow(ticked?.id), (s) => s !== doneValue, 5000);
  const home = await until(placement, (p) => p.find((g) => g.id === ticked?.id)?.section === '', 5000);
  check(
    '…und ein zweiter Klick auf den Kreis öffnet sie wieder, mit dem Status einer neuen Aufgabe, unter ihrer Überschrift',
    reopened === openStatuses[0]?.value && home.find((g) => g.id === ticked?.id)?.section === '',
    `${reopened} · ${JSON.stringify(home.find((g) => g.id === ticked?.id))}`,
  );

  // Grouped by Status, the status column leaves the rows, and a drop on another status's heading is
  // how a task gets that status.
  await picker.selectOption('status').catch(() => {});
  await until(stored, (v) => v === 'status', 5000);
  const statusKeys = await until(
    () => headings().then((h) => h.map((x) => x.key)),
    (k) => JSON.stringify(k) === JSON.stringify(openStatuses.map((o) => o.value)),
    5000,
  );
  const statusHeaders = await headers();
  check(
    'nach Status gruppiert: je offenem Status eine Überschrift, Erledigt ist keine davon, und keine Status-Spalte',
    JSON.stringify(statusKeys) === JSON.stringify(openStatuses.map((o) => o.value)) && !statusHeaders.some((h) => /^status$/i.test(h)),
    `${statusKeys} · ${statusHeaders.join(' | ')}`,
  );
  const carried = pair[1];
  const target = openStatuses.find((o) => o.value !== carried?.status);
  lit = [];
  if (carried && (await grabHandle(w, row(carried.id))) && (await dragOver(w, heading(target?.value)))) {
    lit = await until(highlighted, (h) => h.includes(`heading:${target?.value}`), 3000);
    await w.mouse.up();
  }
  const newStatus = await until(() => statusNow(carried?.id), (s) => s === target?.value, 5000);
  check('…auf eine andere Status-Überschrift gezogen, bekommt die Aufgabe diesen Status', lit.includes(`heading:${target?.value}`) && newStatus === target?.value, `${lit} · ${newStatus}`);
  await picker.selectOption(`custom:${bereich?.id}`).catch(() => {});
  await until(stored, (v) => v === `custom:${bereich?.id}`, 5000);

  // A grouping by a hidden column is in effect nowhere, and comes back with the column.
  await send('PATCH', q(`/custom-columns/${bereich?.id}`), { enabled: 0 });
  await w.reload();
  await ready(w);
  await shown(table.locator('tbody[data-group-id]').first());
  const hiddenState = { sections: await table.locator('tbody[data-task-section]').count(), picked: await picker.inputValue().catch(() => NO_MATCH), stored: await stored() };
  check(
    'ist die Spalte ausgeblendet, gruppiert nichts, und „Gruppieren“ zeigt „keine“, gespeichert bleibt die Wahl',
    hiddenState.sections === 0 && hiddenState.picked === '' && hiddenState.stored === `custom:${bereich?.id}`,
    JSON.stringify(hiddenState),
  );
  await send('PATCH', q(`/custom-columns/${bereich?.id}`), { enabled: 1 });
  await w.reload();
  await ready(w);
  check('…und wieder eingeblendet gruppiert sie wieder', await shown(table.locator('tbody[data-task-section]').first()));

  await picker.selectOption('').catch(() => {});
  const cleared = await until(stored, (v) => v === '', 5000);
  const gone = await until(() => table.locator('tbody[data-task-section]').count(), (n) => n === 0, 5000);
  check('„keine“ hebt die Gruppen auf', cleared === '' && gone === 0, `${cleared} · ${gone}`);

  // „Kommentar hinzufügen" opens the editor on the row it was asked on and only there. Asked on a
  // second row below, the first used to reopen too, take the focus back and get the typing.
  const onScreen = await table
    .locator('tbody[data-group-id]')
    .evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-group-id'))))
    .catch(() => []);
  const blank = onScreen.map(task).filter((t) => t.id && !t.comment);
  const asks = [
    [blank[0], 'Kommentar oben'],
    [blank[1], 'Kommentar unten'],
  ];
  for (const [t, text] of asks) {
    await taskAction(row(t?.id), '[aria-label="Kommentar hinzufügen"]');
    await w.locator('.rte-content.ProseMirror-focused').waitFor({ timeout: 5000 }).catch(() => {});
    await w.keyboard.type(text);
    await w.keyboard.press('ControlOrMeta+Enter');
    await until(() => fresh(t?.id).then((x) => x.comment ?? ''), (c) => c.trim() === text, 5000);
  }
  const written = await Promise.all(asks.map(([t]) => fresh(t?.id).then((x) => (x.comment ?? '').trim())));
  check(
    '„Kommentar hinzufügen“ auf einer zweiten Aufgabe schreibt in diese, nicht in die zuvor gefragte darüber',
    blank.length >= 2 && written[0] === asks[0][1] && written[1] === asks[1][1],
    `${asks.map(([t]) => t?.id)} · ${JSON.stringify(written)}`,
  );
}
