import type { Database, SqlValue } from './sqlite';
import { ARCHIVE_AFTER_DAYS, doneStatusValue } from '../db';
import type { TaskOrder, TaskScope } from './query';

/*
 * The page-scoped list reads every route shares. A soft delete stamps a page's subtree and its rows
 * as one batch (C4), so `deleted_at IS NULL` is the whole liveness test — no parent joins.
 */

/**
 * The baseline order: open first, then the order the user dragged the rows into. Done sinks to
 * the bottom against the editable Status column's own „done" value, which is the one bound param.
 *
 * **This is the ordering in effect whenever no sort rule is** — the client short-circuits on an
 * empty rule list and keeps what came back (`sortTasks`, TaskTable.tsx). So every key here is a
 * rule the user cannot see in Einstellungen and cannot switch off. It used to rank by priority
 * and due date, and both columns are hidden ab Werk: an invisible column decided where a new task
 * landed, which is the whole of WP-32. What is left is `sort_order` — the one ordering the user
 * sets by hand, and the one a newly created task is stamped to lead (routes/entities.ts).
 *
 * `rankRules` in TaskTable.tsx measures drops against this — with no rule in effect every
 * same-doneness pair is a tie — and the two are kept in step by comment only. Keep the leading
 * done key: with no rules in effect it is the only thing sinking finished rows.
 */
const TASK_ORDER = 'ORDER BY (t.status = ?) ASC, t.sort_order ASC, t.id ASC';

/**
 * For the readers that never apply a sort rule and are not the task table: the Archiv page, the
 * .xlsx export and the print sheets all render `listTasks` output verbatim.
 *
 * `sort_order` is meaningful only *inside* one page's list — a hand-dragged list holds 0..n-1
 * while a composer-only one holds 0, -1, -2 — so a reader that spans several pages gets them
 * interleaved by position-within-their-own-list, which on the one-pager and in the export put a
 * task due tomorrow below one due in six months. Those readers ask for a deadline order instead,
 * which is what they had before WP-32 took the due keys out of the baseline.
 *
 * Priority stays out: it is a hidden column, and „unsichtbare Spalte sortiert nicht" is the rule
 * this ordering exists under too.
 */
const TASK_ORDER_DUE =
  'ORDER BY (t.status = ?) ASC, (t.due_date IS NULL) ASC, t.due_date ASC, t.sort_order ASC, t.id ASC';

/** 'localtime' because erledigt_am is a naive local stamp — a UTC cutoff compares two clocks. */
const archivedCond = (): string =>
  `(t.status = ? AND t.erledigt_am IS NOT NULL AND t.erledigt_am <= datetime('now', 'localtime', '-${ARCHIVE_AFTER_DAYS} days'))`;

const EVENT_ORDER = 'ORDER BY e.start_at ASC, e.id ASC';

/** `page_id IN (…)` over a JSON array — one bound parameter however many pages a roll-up spans (DBW-02). */
export const ON_PAGES = (alias: string): string => `${alias}.page_id IN (SELECT value FROM json_each(?))`;

export interface TaskQuery {
  /** The pages whose tasks to list; absent = every live task of the season. */
  pageIds?: readonly number[];
  scope?: TaskScope;
  /** 'table' (default) is the manual order the task table re-sorts; 'due' is by deadline. */
  order?: TaskOrder;
}

/** Plain task rows — a roll-up names each row's page by `page_id`, which the client has in its tree. */
export function listTasks(db: Database, q: TaskQuery = {}): unknown[] {
  const done = doneStatusValue(db);
  const where = ['t.deleted_at IS NULL'];
  const params: SqlValue[] = [];
  if (q.pageIds) {
    where.push(ON_PAGES('t'));
    params.push(JSON.stringify(q.pageIds));
  }
  // Exhaustive by construction: anything that is not exactly 'archive' or 'all' hides the archive (SDL-04).
  const scope: TaskScope = q.scope === 'archive' || q.scope === 'all' ? q.scope : 'live';
  if (scope === 'live') {
    where.push(`NOT ${archivedCond()}`);
    params.push(done);
  } else if (scope === 'archive') {
    where.push(archivedCond());
    params.push(done);
  }
  params.push(done);
  const order = q.order === 'due' ? TASK_ORDER_DUE : TASK_ORDER;
  return db.prepare(`SELECT t.* FROM tasks t WHERE ${where.join(' AND ')} ${order}`).all(...params);
}

export function listEvents(db: Database, pageIds?: readonly number[]): unknown[] {
  const where = ['e.deleted_at IS NULL'];
  const params: SqlValue[] = [];
  if (pageIds) {
    where.push(ON_PAGES('e'));
    params.push(JSON.stringify(pageIds));
  }
  return db.prepare(`SELECT e.* FROM events e WHERE ${where.join(' AND ')} ${EVENT_ORDER}`).all(...params);
}

/** Live rows of a page-owned table in their manual order. `table` is always a literal from a route. */
export function listOnPages(db: Database, table: string, pageIds?: readonly number[]): unknown[] {
  const where = ['r.deleted_at IS NULL'];
  const params: SqlValue[] = [];
  if (pageIds) {
    where.push(ON_PAGES('r'));
    params.push(JSON.stringify(pageIds));
  }
  const order = table === 'texts' ? 'r.page_id, r.id' : 'r.sort_order ASC, r.id ASC';
  return db.prepare(`SELECT r.* FROM ${table} r WHERE ${where.join(' AND ')} ORDER BY ${order}`).all(...params);
}
