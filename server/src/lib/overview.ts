import type { Database } from './sqlite';
import { getSetting } from '../db';

/*
 * The reads behind a page's overview Bereiche — Statistik, Braucht Aufmerksamkeit, the Unterseiten
 * cards and „Nächste Termine" (SPEC §1 roll-ups, §5). Every one is over a list of page ids the
 * caller scoped; all tasks in scope count whatever Bereich they sit in.
 */

/** `page_id IN (…)` over a JSON array — one bound parameter however many pages a scope spans (DBW-02). */
const ON_PAGES = (alias: string): string => `${alias}.page_id IN (SELECT value FROM json_each(?))`;

/**
 * Whole days from today to the due date, both naive local: 'localtime' because `due_date` is a day
 * the user typed in local terms (SDL-10). NULL for no or an unreadable date.
 */
const DAYS_LEFT = (alias: string): string =>
  `(julianday(substr(${alias}.due_date, 1, 10)) - julianday(date('now', 'localtime')))`;

export interface TaskStats {
  offen: number;
  ueberfaellig: number;
  /** Due within the window and not overdue — a bucket distinct from `ueberfaellig`. */
  baldfaellig: number;
  done: number;
  total: number;
  /** done / total as a whole percentage (0 without tasks). */
  pct: number;
}

/** `attention_window_days`, parsed as the client's `windowDaysOr` parses it (1…365, else 7). */
export function attentionDays(db: Database): number {
  const n = Number(getSetting(db, 'attention_window_days'));
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.round(n), 365) : 7;
}

type Counts = Omit<TaskStats, 'offen' | 'pct'>;

/**
 * Each page's own live tasks, archived ones included — counting only the live window made
 * „Fortschritt" fall as finished work aged out (CCL-04). The buckets are the client's
 * `computeStats`: overdue first, „bald fällig" only when not overdue.
 */
export function ownTaskCounts(db: Database, done: string, windowDays: number): Map<number, Counts> {
  const rows = db
    .prepare(
      `SELECT t.page_id,
              COUNT(*) AS total,
              COALESCE(SUM(t.status = ?), 0) AS done,
              COALESCE(SUM(t.status <> ? AND ${DAYS_LEFT('t')} < 0), 0) AS ueberfaellig,
              COALESCE(SUM(t.status <> ? AND ${DAYS_LEFT('t')} BETWEEN 0 AND ?), 0) AS baldfaellig
         FROM tasks t WHERE t.deleted_at IS NULL GROUP BY t.page_id`,
    )
    .all(done, done, done, windowDays) as Array<Counts & { page_id: number }>;
  return new Map(rows.map(({ page_id, ...c }) => [page_id, c]));
}

/** The stats over a scope, summed from `ownTaskCounts` — a page id twice in `pageIds` would count twice. */
export function statsOver(own: ReadonlyMap<number, Counts>, pageIds: readonly number[]): TaskStats {
  let total = 0;
  let done = 0;
  let ueberfaellig = 0;
  let baldfaellig = 0;
  for (const id of pageIds) {
    const c = own.get(id);
    if (!c) continue;
    total += c.total;
    done += c.done;
    ueberfaellig += c.ueberfaellig;
    baldfaellig += c.baldfaellig;
  }
  return { offen: total - done, ueberfaellig, baldfaellig, done, total, pct: total ? Math.round((done / total) * 100) : 0 };
}

/**
 * Braucht Aufmerksamkeit: open tasks due within the window, overdue ones included, most overdue
 * first. Unbounded — the Bereich caps the list next to its „alle anzeigen".
 */
export function attentionTasks(db: Database, pageIds: readonly number[], done: string, windowDays: number): unknown[] {
  return db
    .prepare(
      `SELECT t.* FROM tasks t
        WHERE t.deleted_at IS NULL AND ${ON_PAGES('t')} AND t.status <> ? AND ${DAYS_LEFT('t')} <= ?
        ORDER BY ${DAYS_LEFT('t')} ASC, t.id ASC`,
    )
    .all(JSON.stringify(pageIds), done, windowDays);
}

/**
 * „Nächste Termine": every event in scope that has no date yet or is not over yet.
 *
 * **No window and no LIMIT** — a 14-day window plus „the next six" once hid every later event
 * behind a single one this week (WP-33); where „Danach" begins is the client's divider.
 * `COALESCE(end_at, start_at)` keeps a running multi-day event in; „Datum offen" (`start_at IS
 * NULL`) has to be spelled out, since `date(NULL)` compares as NULL, and sorts first. 'localtime'
 * comes first: a bare `date('now')` is the UTC day and moved the edge by one around midnight
 * (SDL-10) — an offset, if ever added, goes after the modifier.
 *
 * Its own column list, without `notes`: rich text this list never renders, refetched after every
 * write (WP-33). `check:api` asserts it stays out.
 */
export function upcomingEvents(db: Database, pageIds: readonly number[]): unknown[] {
  return db
    .prepare(
      `SELECT e.id, e.page_id, e.bereich_key, e.type, e.title, e.start_at, e.end_at, e.all_day, e.location
         FROM events e
        WHERE e.deleted_at IS NULL AND ${ON_PAGES('e')}
          AND (e.start_at IS NULL OR date(COALESCE(e.end_at, e.start_at)) >= date('now', 'localtime'))
        ORDER BY e.start_at ASC, e.id ASC`,
    )
    .all(JSON.stringify(pageIds));
}
