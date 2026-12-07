import { randomBytes } from 'node:crypto';
import { seasonById, seasonDb } from '../db';
import { flatBereiche, withoutBereich } from './bereiche';
import { ensureVisible, freezeFollowers, getPage, hiddenBy, layoutOf, movePage, parseLayout, pinKeys, writeLayout, type PageRef } from './pages';
import { HttpError } from './query';
import { transaction, type Database, type SqlValue } from './sqlite';
import { BATCHED_TABLES, batchItemPages, batchPages, blockingPage, untrash } from './trash';

/**
 * `undo_journal`: the inverse of a multi-row change, stored under a token the client's undo sends
 * back (SPEC §2 `/transfer/:token/undo`). Each touched row records the columns the change wrote, as
 * they were before and as the change left them; the undo is refused (409) when any of those
 * columns moved since — an edit elsewhere on the row is no conflict, because the undo never writes
 * it. A row the change created must be exactly as created, or the undo would destroy later work.
 */

type Values = Record<string, SqlValue | null>;

export type JournalOp =
  /** Put `set` back where the row still holds `expect`. */
  | { op: 'set'; table: string; id: number; expect: Values; set: Values }
  /** Delete a row the change created, if it is still exactly `expect`. */
  | { op: 'remove'; table: string; id: number; expect: Values }
  /** Move a page back to where it was (the move renumbered its siblings, which this redoes). */
  | { op: 'place'; id: number; expect_parent: number; parent_id: number; index: number; refs: PageRef[] }
  /** Bring a batch the change trashed back to live. */
  | { op: 'untrash'; batch: number }
  /** Delete setup the change created (a type, a column, its batch) if it is unchanged and nothing uses it — else keep it. */
  | { op: 'drop'; table: string; id: number; expect: Values }
  /** Take Bereiche the change appended to a page away again, each only while that hides nothing. */
  | { op: 'unappend'; page: number; keys: string[] }
  /**
   * A cross-season transfer journals in both files under one token; this names the other season
   * and this file's side, so an undo arriving in either window finds both.
   */
  | { op: 'peer'; season: number; side: 'source' | 'target' };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export const newToken = (): string => randomBytes(16).toString('hex');

export class Journal {
  private readonly touched = new Map<string, { table: string; id: number; before: Values }>();
  private readonly made: Array<{ table: string; id: number }> = [];
  private readonly setup: Array<{ table: string; id: number }> = [];
  private readonly extra: JournalOp[] = [];

  constructor(private readonly db: Database) {}

  /** Call before writing a row: remembers `cols` as they are now. A second call adds columns. */
  touch(table: string, id: number, cols: readonly string[]): void {
    const key = `${table}:${id}`;
    const row = this.db.prepare(`SELECT ${cols.join(', ')} FROM ${table} WHERE id = ?`).get(id) as Values | undefined;
    if (!row) return;
    const seen = this.touched.get(key);
    if (!seen) {
      this.touched.set(key, { table, id, before: { ...row } });
      return;
    }
    for (const c of cols) if (!(c in seen.before)) seen.before[c] = row[c] ?? null;
  }

  /** As `touch`, for a row the caller has already written: `before` holds the columns as they were. */
  touchWritten(table: string, id: number, before: Values): void {
    this.touched.set(`${table}:${id}`, { table, id, before: { ...before } });
  }

  /** A row the change created; the undo deletes it. Record parents before their children. */
  created(table: string, id: number): void {
    this.made.push({ table, id });
  }

  /** Setup the change created that a later change may come to use; the undo keeps it then (`drop`). */
  createdSetup(table: string, id: number): void {
    this.setup.push({ table, id });
  }

  /** Bereiche the change appended to a page that existed before it. */
  unappend(page: number, keys: string[]): void {
    if (keys.length) this.extra.push({ op: 'unappend', page, keys });
  }

  place(id: number, expectParent: number, parentId: number, index: number, refs: PageRef[]): void {
    this.extra.push({ op: 'place', id, expect_parent: expectParent, parent_id: parentId, index, refs });
  }

  untrash(batch: number): void {
    this.extra.push({ op: 'untrash', batch });
  }

  peer(season: number, side: 'source' | 'target'): void {
    this.extra.push({ op: 'peer', season, side });
  }

  /**
   * After the writes: seal what each row must still hold and store the journal. Returns its token —
   * `token` when given, which is how both sides of a cross-season transfer share one.
   */
  save(token: string = newToken()): string {
    const ops: JournalOp[] = [];
    for (const { table, id, before } of this.touched.values()) {
      const cols = Object.keys(before);
      const now = this.db.prepare(`SELECT ${cols.join(', ')}, deleted_at FROM ${table} WHERE id = ?`).get(id) as Values | undefined;
      if (!now) continue;
      const changed = cols.filter((c) => !same(before[c], now[c]));
      if (!changed.length) continue;
      ops.push({
        op: 'set',
        table,
        id,
        // The trash state too, which the undo never writes: a row trashed or restored since is
        // not the row this change left.
        expect: { ...Object.fromEntries(changed.map((c) => [c, now[c] ?? null])), deleted_at: now.deleted_at ?? null },
        set: Object.fromEntries(changed.map((c) => [c, before[c] ?? null])),
      });
    }
    for (const { table, id } of this.made) {
      const row = this.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Values | undefined;
      if (row) ops.push({ op: 'remove', table, id, expect: row });
    }
    for (const { table, id } of this.setup) {
      const row = this.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Values | undefined;
      if (row) ops.push({ op: 'drop', table, id, expect: row });
    }
    ops.push(...this.extra);
    this.db
      .prepare("INSERT INTO undo_journal (token, at, inverse) VALUES (?, datetime('now', 'localtime'), ?)")
      .run(token, JSON.stringify(ops));
    return token;
  }
}

const STALE = 'Seitdem wurde hier etwas geändert — Rückgängig ist nicht mehr möglich.';

/**
 * Apply a journal's inverse in one transaction — in both files for a cross-season transfer, both
 * or neither (a `peer` op names the other season). Refused (409) when a touched row moved since or
 * went to or came back from the Papierkorb, when a page it would put something back onto is
 * trashed, when a created row was edited or is referenced by something newer, or when the result
 * would leave content without a Bereich (a row added since into a Bereich the undo takes away) or
 * break the task rules (`settleTasks`).
 */
export function undoJournal(db: Database, token: string): void {
  const ops = journalOps(db, token);
  if (!ops) throw new HttpError(404, 'Rückgängig ist nicht mehr möglich.');
  const peer = ops.find((op) => op.op === 'peer');
  if (!peer) {
    transaction(db, () => applyInverse(db, token, ops))();
    return;
  }
  const season = seasonById(peer.season);
  if (!season) throw new HttpError(409, 'Die andere Saison gibt es nicht mehr — Rückgängig ist nicht mehr möglich.');
  const other = seasonDb(season);
  const otherOps = journalOps(other, token);
  if (!otherOps) throw new HttpError(409, STALE);
  // Two files cannot commit as one. The source side brings back what the move trashed, the target
  // side removes what it created: the source commits first, so a failure between the two commits
  // leaves the content in both seasons — never in neither.
  const [source, sourceOps, target, targetOps] = peer.side === 'source' ? [db, ops, other, otherOps] : [other, otherOps, db, ops];
  transaction(target, () => {
    applyInverse(target, token, targetOps);
    transaction(source, () => applyInverse(source, token, sourceOps))();
  })();
}

function journalOps(db: Database, token: string): JournalOp[] | null {
  const row = db.prepare('SELECT inverse FROM undo_journal WHERE token = ?').get(token) as { inverse: string } | undefined;
  return row ? (JSON.parse(row.inverse) as JournalOp[]) : null;
}

/** One file's side of an undo, inside the caller's transaction. */
function applyInverse(db: Database, token: string, ops: readonly JournalOp[]): void {
  db.exec('PRAGMA defer_foreign_keys = ON');
  const pages = new Set<number>();
  const tables = new Set<string>();
  const untrashed = new Set<number>();
  const landing = new Set<number>();
  // Every page the undo puts something back onto must still be live: a row brought back onto a
  // trashed page would be live content nobody can see, outside that page's batch.
  const live = (id: unknown): boolean => getPage(db, id)?.deleted_at === null;
  for (const op of ops) {
    if (op.op === 'set') {
      const cols = Object.keys(op.expect);
      const now = db.prepare(`SELECT ${cols.join(', ')} FROM ${op.table} WHERE id = ?`).get(op.id) as Values | undefined;
      if (!now || cols.some((c) => !same(now[c], op.expect[c]))) throw new HttpError(409, STALE);
      if (op.table !== 'pages' && typeof op.set.page_id === 'number' && !live(op.set.page_id)) throw new HttpError(409, STALE);
    } else if (op.op === 'remove') {
      const now = db.prepare(`SELECT * FROM ${op.table} WHERE id = ?`).get(op.id) as Values | undefined;
      if (!now || !same(now, op.expect)) throw new HttpError(409, STALE);
    } else if (op.op === 'place') {
      if (!live(op.id) || getPage(db, op.id)?.parent_id !== op.expect_parent || !live(op.parent_id)) throw new HttpError(409, STALE);
    } else if (op.op === 'untrash' && (!db.prepare('SELECT 1 FROM trash_batches WHERE id = ?').get(op.batch) || blockingPage(db, op.batch))) {
      throw new HttpError(409, STALE);
    }
  }
  for (const op of [...ops].reverse()) {
    if (op.op === 'set') {
      if (op.table === 'page_types' && typeof op.set.template === 'string') {
        // The template rule, as for any template edit: a follower the old template would hide
        // content on — whether it followed all along or was made since — keeps the current one.
        const now = db.prepare('SELECT template FROM page_types WHERE id = ?').get(op.id) as { template: string };
        freezeFollowers(db, op.id, parseLayout(now.template), parseLayout(op.set.template));
      }
      const cols = Object.keys(op.set);
      db.prepare(
        `UPDATE ${op.table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now', 'localtime') WHERE id = ?`,
      ).run(...cols.map((c) => op.set[c] ?? null), op.id);
      tables.add(op.table);
      if (op.table === 'pages') pages.add(op.id);
      for (const v of [op.set.page_id, op.expect.page_id]) if (typeof v === 'number') pages.add(v);
    } else if (op.op === 'remove') {
      db.prepare(`DELETE FROM ${op.table} WHERE id = ?`).run(op.id);
      tables.add(op.table);
      if (typeof op.expect.page_id === 'number') pages.add(op.expect.page_id);
    } else if (op.op === 'place') {
      movePage(db, op.id, op.parent_id, op.index, op.refs);
    } else if (op.op === 'untrash') {
      for (const id of batchPages(db, op.batch)) untrashed.add(id);
      for (const id of batchItemPages(db, op.batch)) landing.add(id);
      untrash(db, op.batch);
    }
  }
  settleTasks(db, ops.flatMap((op) => (op.op === 'set' && op.table === 'tasks' ? [op.id] : [])));
  // After the layouts are back: what came out of the Papierkorb gets a Bereich where it has none,
  // and a key naming none is pinned, as a restore does (`batchItemPages`).
  for (const id of untrashed) if (getPage(db, id)?.deleted_at === null) ensureVisible(db, id);
  for (const id of landing) pinKeys(db, id, { stale: true });
  // Last, once the rows the change made are gone: only then is it known what still needs them.
  for (const op of ops) if (op.op === 'unappend') unappend(db, op.page, op.keys);
  for (const op of ops) {
    if (op.op !== 'drop') continue;
    const now = db.prepare(`SELECT * FROM ${op.table} WHERE id = ?`).get(op.id) as Values | undefined;
    if (now && same(now, op.expect) && !db.prepare(IN_USE[op.table]!).get(op.id)) {
      db.prepare(`DELETE FROM ${op.table} WHERE id = ?`).run(op.id);
    }
  }
  // A row added since that references a created one (a task on a copied page) blocks its removal.
  if (tables.size && (db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length) throw new HttpError(409, STALE);
  for (const id of pages) {
    const page = getPage(db, id);
    if (page && !page.deleted_at && hiddenBy(db, id, layoutOf(db, page))) throw new HttpError(409, STALE);
  }
  db.prepare('DELETE FROM undo_journal WHERE token = ?').run(token);
}

/** What still uses a row a `drop` would delete. */
const IN_USE: Record<string, string> = {
  page_types: 'SELECT 1 FROM pages WHERE type_id = ?',
  custom_columns: `SELECT 1 FROM tasks t, json_each(CASE WHEN json_valid(t.custom_values) THEN t.custom_values ELSE '{}' END) v
                    WHERE v.key = CAST(? AS TEXT) AND v.value IS NOT NULL AND v.value <> ''`,
  trash_batches: `SELECT 1 FROM (${BATCHED_TABLES.map((t) => `SELECT del_batch FROM ${t}`).join(' UNION ALL ')}) WHERE del_batch = ?`,
};

function unappend(db: Database, pageId: number, keys: readonly string[]): void {
  const page = getPage(db, pageId);
  if (!page || page.deleted_at) return;
  let layout = layoutOf(db, page);
  for (const key of keys) {
    if (!flatBereiche(layout).some((b) => b.key === key)) continue;
    const next = withoutBereich(layout, key);
    if (!hiddenBy(db, pageId, next)) layout = next;
  }
  writeLayout(db, pageId, layout, false);
}

interface TaskPlace {
  id: number;
  parent_id: number | null;
  page_id: number;
  bereich_key: string | null;
}

/**
 * The task rules `placeUnder` holds a PATCH to, after an undo rewrote tasks: a task takes its
 * subtasks (any state, ones added since included) to its page and key; a subtask sits under a
 * task, not a subtask, on its page and key, and has none of its own. The journal saw the tree as
 * it was, so a parent moved or re-parented since makes the undo stale (409).
 */
function settleTasks(db: Database, ids: readonly number[]): void {
  const get = db.prepare('SELECT id, parent_id, page_id, bereich_key FROM tasks WHERE id = ?');
  const rows = ids.map((id) => get.get(id) as TaskPlace | undefined).filter((t): t is TaskPlace => !!t);
  const follow = db.prepare('UPDATE tasks SET page_id = ?, bereich_key = ? WHERE parent_id = ?');
  for (const t of rows) if (t.parent_id === null) follow.run(t.page_id, t.bereich_key, t.id);
  const hasSubtasks = db.prepare('SELECT 1 FROM tasks WHERE parent_id = ? LIMIT 1');
  for (const t of rows) {
    if (t.parent_id === null) continue;
    const parent = get.get(t.parent_id) as TaskPlace | undefined;
    if (
      !parent ||
      parent.parent_id !== null ||
      parent.page_id !== t.page_id ||
      parent.bereich_key !== t.bereich_key ||
      hasSubtasks.get(t.id)
    ) {
      throw new HttpError(409, STALE);
    }
  }
}
