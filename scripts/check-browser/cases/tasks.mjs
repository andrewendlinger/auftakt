/**
 * F, H · the two core paths: a task, and the editor.
 *
 * G (a column hidden on one page writes that page's override) is retired with the override itself:
 * per-page column visibility is gone in the page tree (SPEC §6), and hiding a column season-wide
 * is AO's.
 */

import { sleep } from '../../lib/wait.mjs';
import { LINE_END, gone, open, ready, shown, taskAction, tile, unfoldDone } from '../browser.mjs';
import { RUN, UI } from '../config.mjs';
import { check } from '../report.mjs';
import { api } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runTasks(fixtures) {
  const { context } = fixtures;
  // ======================================================================== F · a task
  console.log('\nF · Aufgabe anlegen und erledigen');
  const d = await open(context, '/p/2');
  const title = `Aufgabe ${RUN}`;
  // `input[placeholder*="Aufgabe"]` matches the global search box first, and it comes earlier in
  // the DOM — so `.first()` types into the header and the table never changes. Scoped to the tile,
  // because a page may hold more than one Aufgaben Bereich.
  const composer = tile(d, 'aufgaben').locator('input[placeholder^="Neue Aufgabe"]');
  check('page 2 has its task composer', await shown(composer));
  await composer.fill(title);
  await composer.press('Enter');
  await d.locator('td', { hasText: title }).first().waitFor({ timeout: 8000 }).catch(() => {});

  const tasksAfter = await api('/tasks?page_id=2');
  const created = tasksAfter.find((t) => t.title === title);
  check('the task exists server-side', !!created, created ? `#${created.id}` : 'nicht gefunden');
  // A new row is stamped one below its page's minimum so it lands on top. Assert the relative
  // order, never a literal ordinal.
  check(
    'and it sorts to the top of its list',
    !!created && Math.min(...tasksAfter.map((t) => t.sort_order)) === created.sort_order,
  );
  check('…on the page it was typed on', created?.page_id === 2 && created?.bereich_key === 'aufgaben', `${created?.page_id} / ${created?.bereich_key}`);

  // „Erledigt" is not a literal anywhere: the done value is whichever Status option carries the
  // `done` flag, which is what greys the row out, sinks it and eventually archives it.
  const columns = await api('/custom-columns');
  const status = columns.find((c) => c.kind === 'builtin' && c.key === 'status');
  const doneValue = JSON.parse(status?.options ?? '[]').find((o) => o.done)?.value ?? 'done';
  const row = d.locator(`[data-task-id="${created?.id ?? 0}"]`);
  // Two `listbox` triggers per row (Status and Bereich); the first is Status.
  const statusCell = row.locator('button[aria-haspopup="listbox"]').first();
  await statusCell.scrollIntoViewIfNeeded().catch(() => {}); // useAnchoredPopover closes on an outside scroll
  await statusCell.click().catch(() => {});
  const doneOption = d.locator(`[role="option"][data-value="${doneValue}"]`).first();
  await doneOption.click({ timeout: 5000 }).catch(() => {});

  // A status change re-sorts the table, so `.first()` addresses a different row afterwards:
  // assert the write, not the label.
  await sleep(600);
  const reread = (await api('/tasks?page_id=2')).find((t) => t.id === created?.id);
  check('the task is done server-side', reread?.status === doneValue, String(reread?.status));

  // ======================================================================== H · the editor
  console.log('\nH · Der Editor speichert');
  await d.goto(`${UI}/#/p/2`);
  await d.reload();
  await ready(d);

  // The page's own notes, in its header — the Projekt template's „Notizen" Bereich is a second
  // `.prose-md` further down.
  const note = d.locator('[data-page-header] .prose-md').first();
  await note.waitFor({ timeout: 8000 }).catch(() => {});
  // Click a text run, never the box: its centre may be a link or an image. And opening and
  // closing stores nothing — `commit` returns early when the draft equals the prop — so the
  // case needs a real keystroke.
  await note.locator('p').first().click().catch(() => {});
  await d.locator('.rte-content.ProseMirror-focused').waitFor({ timeout: 8000 }).catch(() => {});
  const suffix = ` Nachtrag ${RUN}.`;
  await d.keyboard.press(LINE_END);
  await d.keyboard.type(suffix);
  // ⌘↵ / Ctrl+↵ is the editor's own save: it blurs itself, and blur is what commits (WP-49).
  // Clicking some neutral spot instead would make the case depend on what that spot is.
  await d.keyboard.press('ControlOrMeta+Enter');
  // Waited for on the **editor going away**: the editable node's own class list carries
  // `prose-md`, so waiting for that is satisfied by the surface already on screen. `InlineNotes`
  // leaves edit mode only once the write resolved (RTE-01). The comment half below cannot use
  // it: `CommentCell` unmounts first and commits afterwards.
  await gone(d.locator('.rte-root'), 10_000);
  // `GET /pages` omits `notes` (WP-33); the row is `/pages/:id`.
  check(
    'a typed note is persisted on blur',
    String((await api('/pages/2')).notes ?? '').includes(suffix.trim()),
  );

  // …and once more through the door React's delegated onBlur cannot see: an editor whose node is
  // already detached never receives that event, so the task table's Kommentar rides an unmount
  // effect instead (TTU-38). Navigating away mid-edit is how a user reaches it. `InlineNotes`
  // above deliberately has no such effect — its draft is meant to survive a *failed save*, not a
  // navigation — so this case belongs on the cell that does.
  const comment = `Kommentar ${RUN}`;
  const commentRow = d.locator(`[data-task-id="${created?.id ?? 0}"]`);
  await unfoldDone(d); // F ticked it off, so it sits under the folded „Erledigt"
  await commentRow.scrollIntoViewIfNeeded().catch(() => {});
  // An empty comment takes no line under the title; it is started from the row's ⋯ actions.
  await taskAction(commentRow, '[aria-label="Kommentar hinzufügen"]');
  await d.locator('.rte-content.ProseMirror-focused').waitFor({ timeout: 8000 }).catch(() => {});
  await d.keyboard.type(comment);
  await d.goto(`${UI}/#/`); // a hash navigation unmounts the editor without a reload
  await ready(d);
  await sleep(800);
  check(
    'a comment left by navigating away still commits',
    String((await api(`/tasks/${created?.id ?? 0}`)).comment ?? '').includes(comment),
  );
  await d.close();
}
