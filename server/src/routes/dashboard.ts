import { Router } from 'express';
import { doneStatusValue, getDb } from '../db';
import { attentionDays, attentionTasks, ownTaskCounts, statsOver, upcomingEvents, type TaskStats } from '../lib/overview';
import { livePage, treeIndex } from '../lib/pages';
import { belowParam, numParam as num } from '../lib/query';

export const dashboardRouter = Router();

/** How much of a page's notes its card gets: room for its three lines, never the whole text (WP-33). */
const NOTES_HEAD = 600;

/**
 * GET /api/dashboard?page_id=&below=1 — a page's overview data (SPEC §5): Statistik, Braucht
 * Aufmerksamkeit and „Nächste Termine" over the page, or with `below` its roll-up scope; no
 * `page_id` is the root. `cards` is independent of `below`: the task stats of every page an
 * Unterseiten Bereich of this page can show (its roll-up scope), each over that page's own roll-up,
 * with the start of that page's notes (`notes_head`, raw Markdown) for its preview and `notes_cut`
 * when the notes go on past it.
 */
dashboardRouter.get('/', (req, res) => {
  const db = getDb();
  const root = (db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get() as { id: number }).id;
  const page = livePage(db, num(req.query.page_id) ?? root);
  const tree = treeIndex(db);
  const scope = belowParam(req.query.below) ? tree.scope(page.id) : [page.id];
  const done = doneStatusValue(db);
  const days = attentionDays(db);
  const own = ownTaskCounts(db, done, days);

  const cardIds = tree.scope(page.id).filter((id) => id !== page.id);
  const heads = new Map(
    (
      db
        .prepare(
          `SELECT id, substr(notes, 1, ?) AS head, length(notes) > ? AS cut FROM pages WHERE id IN (SELECT value FROM json_each(?)) AND trim(notes) <> ''`,
        )
        .all(NOTES_HEAD, NOTES_HEAD, JSON.stringify(cardIds)) as Array<{ id: number; head: string; cut: number }>
    ).map((r) => [r.id, r]),
  );
  const cards: Record<number, TaskStats & { children: number; notes_head: string | null; notes_cut: boolean }> = {};
  for (const id of cardIds) {
    const head = heads.get(id);
    cards[id] = {
      ...statsOver(own, tree.scope(id)),
      children: tree.children(id).length,
      notes_head: head?.head ?? null,
      notes_cut: !!head?.cut,
    };
  }

  res.json({
    page_id: page.id,
    scope,
    stats: statsOver(own, scope),
    attention: attentionTasks(db, scope, done, days),
    upcoming: upcomingEvents(db, scope),
    cards,
  });
});
