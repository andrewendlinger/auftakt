import { doneStatusValue, type ColumnOption } from '../db';
import type { ItemTable } from './pages';
import type { Database, SqlValue } from './sqlite';

/** Item-row helpers shared by the item routes and the transfer. */

/**
 * One below the lowest `sort_order` on the page, so a created or arriving task leads its list
 * (WP-32). The page, not the Bereich: every list on it is a subset, so the page's minimum is a
 * lower bound for whichever list the task renders in. Trashed and archived rows count — both come
 * back with their old ordinal, and must not come back tied with the new task.
 */
export function leadingSortOrder(db: Database, pageId: number): number {
  const row = db.prepare('SELECT MIN(sort_order) AS m FROM tasks WHERE page_id = ?').get(pageId) as { m: number | null };
  return row.m == null ? 0 : row.m - 1;
}

/** The first Status option that is not „done" — where a copied task starts (SPEC §4 „fresh"). */
export function firstOpenStatus(db: Database): string {
  const done = doneStatusValue(db);
  const row = db
    .prepare("SELECT options FROM custom_columns WHERE key = 'status' AND deleted_at IS NULL LIMIT 1")
    .get() as { options: string | null } | undefined;
  try {
    const opts = JSON.parse(row?.options ?? '[]') as ColumnOption[];
    return opts.find((o) => !o.done && o.value !== done)?.value ?? 'new';
  } catch {
    return 'new';
  }
}

/** A task's subtasks, in any state — they share its page and Bereich, trashed or not. */
export function subtaskIds(db: Database, id: number): number[] {
  return (db.prepare('SELECT id FROM tasks WHERE parent_id = ? ORDER BY id').all(id) as Array<{ id: number }>).map((r) => r.id);
}

const NOT_COPIED = new Set(['id', 'created_at', 'updated_at', 'deleted_at', 'del_batch']);

/** Insert a copy of a row with `set` applied over it; a fresh id and fresh stamps. Returns the new id. */
export function copyRow(db: Database, table: ItemTable | 'texts' | 'pages', id: number, set: Record<string, SqlValue | null>): number {
  const src = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, SqlValue | null>;
  const row: Record<string, SqlValue | null> = {};
  for (const [k, v] of Object.entries(src)) if (!NOT_COPIED.has(k)) row[k] = v;
  Object.assign(row, set);
  const cols = Object.keys(row);
  const info = db
    .prepare(
      `INSERT INTO ${table} (${cols.join(', ')}, created_at, updated_at)
       VALUES (${cols.map(() => '?').join(', ')}, datetime('now', 'localtime'), datetime('now', 'localtime'))`,
    )
    .run(...cols.map((c) => row[c] ?? null));
  return Number(info.lastInsertRowid);
}
