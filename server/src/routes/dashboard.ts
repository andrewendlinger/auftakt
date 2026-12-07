import { Router } from 'express';
import { doneStatusValue, getDb } from '../db';
import { attentionDays, attentionTasks, ownTaskCounts, statsOver, upcomingEvents, type TaskStats } from '../lib/overview';
import { livePage, treeIndex } from '../lib/pages';
import { belowParam, numParam as num } from '../lib/query';

export const dashboardRouter = Router();

/**
 * GET /api/dashboard?page_id=&below=1 — a page's overview data (SPEC §5): Statistik, Braucht
 * Aufmerksamkeit and „Nächste Termine" over the page, or with `below` its roll-up scope; no
 * `page_id` is the root. `cards` is independent of `below`: the task stats of every page an
 * Unterseiten Bereich of this page can show (its roll-up scope), each over that page's own roll-up.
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

  const cards: Record<number, TaskStats & { children: number }> = {};
  for (const id of tree.scope(page.id)) {
    if (id !== page.id) cards[id] = { ...statsOver(own, tree.scope(id)), children: tree.children(id).length };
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
