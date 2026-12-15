/**
 * BU · „Gruppieren nach" in the task table: one season-wide choice of a column with categories,
 * one heading per category, a subtask with its parent, no drop across a heading, and a grouping by
 * a hidden column in effect nowhere. Page 1 of its own clone, whose tasks carry the demo's
 * „Bereich" values (Technik, Logistik, none).
 */

import { dragOver, grabHandle, open, pin, ready, shown, tile, until } from '../browser.mjs';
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
  const groupable = columns
    .filter((c) => !c.deleted_at && c.enabled && ['status', 'priority', 'select'].includes(c.type))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((c) => c.name);
  const options = JSON.parse(bereich?.options ?? '[]');
  const tasks = await api(q('/tasks?page_id=1'));
  const live = new Set(tasks.map((t) => t.id));
  const top = tasks.filter((t) => t.parent_id === null || !live.has(t.parent_id));
  const valueOf = (t) => {
    const v = JSON.parse(t.custom_values || '{}')[String(bereich?.id)] ?? '';
    return options.some((o) => o.value === v) ? v : '';
  };
  /** The headings the table should show: the categories in their order, then „Ohne Angabe". */
  const want = [...options, { value: '', label: 'Ohne Angabe' }]
    .map((o) => ({ key: o.value, text: `${o.label} ${top.filter((t) => valueOf(t) === o.value).length}` }))
    .filter((s) => !s.text.endsWith(' 0'));
  // For the drags: two „In Arbeit" rows without a value and one with, so under the status sort
  // only the heading can refuse the first drop.
  const loose = top.filter((t) => valueOf(t) === '' && t.status === 'active');
  const filed = top.find((t) => valueOf(t) !== '' && t.status === 'active');
  const task = (id) => tasks.find((t) => t.id === id) ?? {};
  check(
    'Vorbedingung: Seite 1 hat Aufgaben in mehreren Bereich-Kategorien und ohne, Aufgabe 2 ohne Wert unter Aufgabe 1 (Logistik)',
    !!bereich && want.length >= 3 && want.at(-1)?.key === '' && valueOf(task(1)) === 'logistik' &&
      task(2).parent_id === 1 && valueOf(task(2)) === '' && loose.length >= 2 && !!filed,
    `${JSON.stringify(want)} · ohne Wert in Arbeit: ${loose.map((t) => t.id)} · mit: ${filed?.id}`,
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
  const shownHeadings = await until(headings, (h) => h.length === want.length, 5000);
  check('eine Überschrift je Kategorie mit Aufgaben, in Kategorienreihenfolge, mit Anzahl, „Ohne Angabe“ zuletzt', JSON.stringify(shownHeadings) === JSON.stringify(want), JSON.stringify(shownHeadings));

  /** Each task group with the heading it stands under and the rows it holds, in display order. */
  const placement = () =>
    table.locator('tbody').evaluateAll((els) => {
      let section = null;
      const out = [];
      for (const el of els) {
        if (el.hasAttribute('data-task-section')) section = el.getAttribute('data-task-section');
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

  // Season-wide: a table on another page groups by the same choice.
  const other = await open(context, '/');
  await pin(other, groupsSeason.id, '/p/10');
  check('die Wahl gilt auch für die Aufgaben auf anderen Seiten', await shown(tile(other, 'aufgaben').locator('tbody[data-task-section]').first()));
  await other.close();

  const row = (id) => table.locator(`tr[data-task-id="${id}"]`);
  const order = () => api(q('/tasks?page_id=1')).then((rows) => rows.filter((t) => t.parent_id === null).map((t) => `${t.id}:${t.sort_order}`).join(' '));
  const before = await order();
  const highlighted = () =>
    table.locator('tr[data-task-id]').evaluateAll((els) => els.filter((el) => getComputedStyle(el).outlineStyle !== 'none').map((el) => el.getAttribute('data-task-id')));
  let refused = false;
  if (filed && loose.length >= 2 && (await grabHandle(w, row(loose[0].id))) && (await dragOver(w, row(filed.id)))) {
    await w.waitForTimeout(300);
    refused = (await highlighted()).length === 0;
    await w.mouse.up();
  }
  await w.waitForTimeout(500);
  check('über eine Überschrift hinweg lässt sich keine Zeile ablegen', refused && (await order()) === before, `${refused} · ${await order()}`);
  let accepted = false;
  if (loose.length >= 2 && (await grabHandle(w, row(loose[1].id))) && (await dragOver(w, row(loose[0].id)))) {
    accepted = (await until(highlighted, (h) => h.includes(String(loose[0].id)), 3000)).includes(String(loose[0].id));
    await w.mouse.up();
  }
  const ahead = (s) => {
    const at = (id) => Number(s.split(' ').find((x) => x.startsWith(`${id}:`))?.split(':')[1]);
    return at(loose[1]?.id) < at(loose[0]?.id);
  };
  const after = await until(order, ahead, 5000);
  check('…unter derselben Überschrift schon', accepted && ahead(after), `${accepted} · ${after}`);

  // A grouping by a hidden column is in effect nowhere, and comes back with the column.
  await send('PATCH', q(`/custom-columns/${bereich?.id}`), { enabled: 0 });
  await w.reload();
  await ready(w);
  await shown(table.locator('tbody[data-group-id]').first());
  const hiddenState = { sections: await table.locator('tbody[data-task-section]').count(), picked: await picker.inputValue().catch(() => NO_MATCH), stored: await stored() };
  check(
    'ist die Spalte ausgeblendet, gruppiert nichts, und „Gruppieren“ zeigt „keine“ — gespeichert bleibt die Wahl',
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
}
