import { randomBytes } from 'node:crypto';
import { getPage, hiddenBy, layoutOf, movePage } from './pages';
import { HttpError } from './query';
import { transaction, type Database, type SqlValue } from './sqlite';
import { blockingPage, untrash } from './trash';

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
  | { op: 'place'; id: number; expect_parent: number; parent_id: number; index: number; refs: number[] }
  /** Bring a batch the change trashed back to live. */
  | { op: 'untrash'; batch: number };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export class Journal {
  private readonly touched = new Map<string, { table: string; id: number; before: Values }>();
  private readonly made: Array<{ table: string; id: number }> = [];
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

  /** A row the change created; the undo deletes it. Record parents before their children. */
  created(table: string, id: number): void {
    this.made.push({ table, id });
  }

  place(id: number, expectParent: number, parentId: number, index: number, refs: number[]): void {
    this.extra.push({ op: 'place', id, expect_parent: expectParent, parent_id: parentId, index, refs });
  }

  untrash(batch: number): void {
    this.extra.push({ op: 'untrash', batch });
  }

  /** After the writes: seal what each row must still hold and store the journal. Returns its token. */
  save(): string {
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
    ops.push(...this.extra);
    const token = randomBytes(16).toString('hex');
    this.db
      .prepare("INSERT INTO undo_journal (token, at, inverse) VALUES (?, datetime('now', 'localtime'), ?)")
      .run(token, JSON.stringify(ops));
    return token;
  }
}

const STALE = 'Seitdem wurde hier etwas geändert — Rückgängig ist nicht mehr möglich.';

/**
 * Apply a journal's inverse in one transaction. Refused (409) when a touched row moved since or
 * went to or came back from the Papierkorb, when a page it would put something back onto is
 * trashed, when a created row was edited or is referenced by something newer, or when the result
 * would leave content without a Bereich (a row added since into a Bereich the undo takes away).
 */
export function undoJournal(db: Database, token: string): void {
  const row = db.prepare('SELECT inverse FROM undo_journal WHERE token = ?').get(token) as { inverse: string } | undefined;
  if (!row) throw new HttpError(404, 'Rückgängig ist nicht mehr möglich.');
  const ops = JSON.parse(row.inverse) as JournalOp[];
  transaction(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    const pages = new Set<number>();
    const tables = new Set<string>();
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
      } else if (!db.prepare('SELECT 1 FROM trash_batches WHERE id = ?').get(op.batch) || blockingPage(db, op.batch)) {
        throw new HttpError(409, STALE);
      }
    }
    for (const op of [...ops].reverse()) {
      if (op.op === 'set') {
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
      } else {
        untrash(db, op.batch);
      }
    }
    // A row added since that references a created one (a task on a copied page) blocks its removal.
    if (tables.size && (db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length) throw new HttpError(409, STALE);
    for (const id of pages) {
      const page = getPage(db, id);
      if (page && !page.deleted_at && hiddenBy(db, id, layoutOf(db, page))) throw new HttpError(409, STALE);
    }
    db.prepare('DELETE FROM undo_journal WHERE token = ?').run(token);
  })();
}
