import { PURGE_AFTER_DAYS } from '../db';
import { KIND_META, findBereich, flatBereiche, validateLayout, type Bereich } from './bereiche';
import { CHILD_EDGES, DELETE_ORDER, TABLE_TYPE, collect, type Collected } from './cascade';
import { ITEM_TABLES, appendBereich, ensureVisible, getPage, layoutOf, pinKeys, writeLayout } from './pages';
import { HttpError } from './query';
import { transaction, type Database } from './sqlite';

/**
 * The Papierkorb by batch (SPEC §1 `trash_batches`, C4): every user action that trashes rows opens
 * one batch, stamps its rows with it, and comes back — or goes — as a whole.
 */

/** Every table whose rows carry `del_batch`, owners before what hangs off them. */
export const BATCHED_TABLES = ['pages', 'texts', 'tasks', 'events', 'contacts', 'links', 'custom_columns'] as const;
export type BatchedTable = (typeof BATCHED_TABLES)[number];

export interface Batch {
  id: number;
  at: string;
}

/**
 * Open a batch. `note` is kept as JSON; a `{bereich}` note is what a restore puts back into a
 * layout. `moved-out` is the source side of a cross-season move, its note naming the target.
 */
export function openBatch(db: Database, rootTable: string, rootId: number, note: unknown = null, reason: 'delete' | 'moved-out' = 'delete'): Batch {
  const { at } = db.prepare("SELECT datetime('now', 'localtime') AS at").get() as { at: string };
  const info = db
    .prepare(
      `INSERT INTO trash_batches (at, root_table, root_id, reason, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(at, rootTable, rootId, reason, note === null ? null : JSON.stringify(note), at, at);
  return { id: Number(info.lastInsertRowid), at };
}

/** Stamp live rows into a batch — one statement per id, never an IN-list (DBW-02). Returns the ids it took. */
export function trashRows(db: Database, batch: Batch, table: BatchedTable, ids: readonly number[]): number[] {
  const stmt = db.prepare(
    `UPDATE ${table} SET deleted_at = ?, del_batch = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
  );
  return ids.filter((id) => stmt.run(batch.at, batch.id, batch.at, id).changes > 0);
}

/** The trashed rows a batch carries, per table. */
function batchRows(db: Database, batchId: number): Map<BatchedTable, number[]> {
  const out = new Map<BatchedTable, number[]>();
  for (const t of BATCHED_TABLES) {
    const ids = (db
      .prepare(`SELECT id FROM ${t} WHERE del_batch = ? AND deleted_at IS NOT NULL ORDER BY id`)
      .all(batchId) as Array<{ id: number }>).map((r) => r.id);
    if (ids.length) out.set(t, ids);
  }
  return out;
}

interface BatchRow {
  id: number;
  at: string;
  root_table: string;
  root_id: number;
  reason: string;
  note: string | null;
}

interface BereichNote {
  bereich: Bereich;
  /** Whether the note kept the Bereich's grid place (the conversion's notes do not). */
  placed: boolean;
  /** The Gruppe it sat in, if any — it goes back there while that Gruppe exists. */
  group?: string | null;
  page_id?: number;
}

function getBatch(db: Database, id: unknown): BatchRow | undefined {
  const n = Number(id);
  if (!Number.isSafeInteger(n)) return undefined;
  return db.prepare('SELECT * FROM trash_batches WHERE id = ?').get(n) as BatchRow | undefined;
}

/** A batch note's Bereich; the conversion writes only key, kind and title (convertV2's batch notes). */
function bereichNote(batch: BatchRow): BereichNote | null {
  if (!batch.note) return null;
  try {
    const note = JSON.parse(batch.note) as { bereich?: Record<string, unknown>; group?: unknown; page_id?: unknown };
    const raw = note.bereich;
    if (!raw || typeof raw !== 'object' || typeof raw.kind !== 'string') return null;
    const kind = raw.kind as Bereich['kind'];
    const filled = { x: 0, w: KIND_META[kind]?.w ?? 4, y: 0, ...raw };
    // A Gruppe child's x/w carry no meaning and may not fit the grid on their own.
    let v = validateLayout([filled]);
    if (!v.ok) v = validateLayout([{ ...filled, x: 0, w: KIND_META[kind]?.w ?? 4 }]);
    if (!v.ok) return null;
    return {
      bereich: v.layout[0]!,
      placed: typeof raw.y === 'number' && !note.group,
      group: typeof note.group === 'string' ? note.group : null,
      page_id: typeof note.page_id === 'number' ? note.page_id : undefined,
    };
  } catch {
    return null;
  }
}

/** The page a Bereich note belongs to: named in the note, else the root of a converted batch. */
function notePage(db: Database, batch: BatchRow, note: BereichNote): number | null {
  if (note.page_id !== undefined) return note.page_id;
  if (batch.root_table === 'bereich') return batch.root_id;
  if (batch.root_table === 'texts') {
    return (db.prepare('SELECT page_id FROM texts WHERE id = ?').get(batch.root_id) as { page_id: number } | undefined)?.page_id ?? null;
  }
  return null;
}

/**
 * The trashed page a batch's top rows hang off, if one does — restoring under it would bring rows
 * back onto a page nobody can see. Pages of the same batch are fine: they come back together.
 */
export function blockingPage(db: Database, batchId: number): { id: number; name: string } | null {
  const sqls = [
    `SELECT pp.id, pp.name FROM pages r JOIN pages pp ON pp.id = r.parent_id
      WHERE r.del_batch = ?1 AND pp.deleted_at IS NOT NULL AND pp.del_batch IS NOT ?1 LIMIT 1`,
    ...['texts', 'tasks', 'events', 'contacts', 'links'].map(
      (t) => `SELECT pp.id, pp.name FROM ${t} r JOIN pages pp ON pp.id = r.page_id
               WHERE r.del_batch = ?1 AND pp.deleted_at IS NOT NULL AND pp.del_batch IS NOT ?1 LIMIT 1`,
    ),
  ];
  for (const sql of sqls) {
    const hit = db.prepare(sql).get(batchId) as { id: number; name: string } | undefined;
    if (hit) return hit;
  }
  const batch = getBatch(db, batchId);
  const note = batch && bereichNote(batch);
  const pageId = batch && note ? notePage(db, batch, note) : null;
  const page = pageId !== null ? getPage(db, pageId) : undefined;
  return page?.deleted_at ? { id: page.id, name: page.name } : null;
}

/** The batch's texts whose Notiz key a live text on the same page holds now. */
function displacedTexts(db: Database, batchId: number): Array<{ id: number; page_id: number; bereich_key: string }> {
  return db
    .prepare(
      `SELECT t.id, t.page_id, t.bereich_key FROM texts t
        WHERE t.del_batch = ? AND EXISTS (SELECT 1 FROM texts o
          WHERE o.page_id = t.page_id AND o.bereich_key = t.bereich_key AND o.deleted_at IS NULL)
        ORDER BY t.id`,
    )
    .all(batchId) as Array<{ id: number; page_id: number; bereich_key: string }>;
}

/** Clear a batch's rows back to live and drop the batch — no layout work; `restoreBatch` is the user's restore. */
export function untrash(db: Database, batchId: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of BATCHED_TABLES) {
    const n = db
      .prepare(`UPDATE ${t} SET deleted_at = NULL, del_batch = NULL, updated_at = datetime('now', 'localtime') WHERE del_batch = ?`)
      .run(batchId).changes;
    if (n) counts[TABLE_TYPE[t]!] = Number(n);
  }
  db.prepare('DELETE FROM trash_batches WHERE id = ?').run(batchId);
  return counts;
}

/**
 * The pages a batch's rows come back onto, and the parents of its pages — the root must list a
 * child that comes back. Whoever untrashes the batch runs `ensureVisible` on them afterwards.
 */
export function batchPages(db: Database, batchId: number): Set<number> {
  const touched = new Set<number>();
  for (const t of BATCHED_TABLES) {
    if (t === 'custom_columns') continue;
    const cols = t === 'pages' ? ['id', 'parent_id'] : ['page_id'];
    for (const col of cols) {
      for (const r of db.prepare(`SELECT ${col} AS p FROM ${t} WHERE del_batch = ?`).all(batchId) as Array<{ p: number | null }>) {
        if (r.p !== null) touched.add(r.p);
      }
    }
  }
  return touched;
}

/**
 * The pages a batch's items land on — read before `untrash` clears `del_batch`. Whoever untrashes
 * the batch pins their stale keys after `ensureVisible`, once the batch's own Bereiche are back: a
 * key still naming no Bereich of its kind (a template dropped it meanwhile, and repinFollowers
 * reaches live rows only) goes to the primary it shows in, or the next Bereich arriving above that
 * would take the row along.
 */
export function batchItemPages(db: Database, batchId: number): Set<number> {
  return new Set(
    ITEM_TABLES.flatMap((t) =>
      (db.prepare(`SELECT DISTINCT page_id AS p FROM ${t} WHERE del_batch = ?`).all(batchId) as Array<{ p: number }>).map((r) => r.p),
    ),
  );
}

/**
 * Drop batches that can restore nothing: no row carries them any more, and they hold no Bereich
 * to put back — or one for a page that is gone. Every such batch, not only those whose rows the
 * purge took: a Bereich batch without rows of its own goes with its page.
 */
function dropEmptyBatches(db: Database): void {
  const carried = BATCHED_TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t} WHERE del_batch = trash_batches.id)`).join(' OR ');
  const rowless = db.prepare(`SELECT * FROM trash_batches WHERE NOT (${carried})`).all() as unknown as BatchRow[];
  const pageExists = db.prepare('SELECT 1 FROM pages WHERE id = ?');
  const drop = db.prepare('DELETE FROM trash_batches WHERE id = ?');
  for (const b of rowless) {
    const note = bereichNote(b);
    const page = note ? notePage(db, b, note) : null;
    if (page === null || !pageExists.get(page)) drop.run(b.id);
  }
}

/**
 * Restore a whole batch: refused (409, naming the page) while its top rows hang off a trashed
 * page. A batch carrying a Bereich (a removed Bereich, a trashed text or link list) puts it back
 * into its page's layout — into its Gruppe if that still exists, under a new key if the page
 * meanwhile uses the old one (the batch's rows follow). Rows that come back to a page lacking a
 * Bereich of their kind get one appended, so a restore never brings back something invisible; a
 * text whose Notiz holds a newer one since gets a Notiz of its own.
 */
export function restoreBatch(db: Database, batchId: unknown): { restored: Record<string, number>; bereich: { page_id: number; key: string } | null } {
  const batch = getBatch(db, batchId);
  if (!batch) throw new HttpError(404, 'Nicht (mehr) im Papierkorb');
  const blocker = blockingPage(db, batch.id);
  if (blocker) {
    throw new HttpError(409, `„${blocker.name}“ liegt im Papierkorb — bitte zuerst die Seite wiederherstellen.`);
  }
  return transaction(db, () => {
    const touched = batchPages(db, batch.id);

    let bereich: { page_id: number; key: string } | null = null;
    const titles = new Map<string, string>();
    const note = bereichNote(batch);
    const pageId = note ? notePage(db, batch, note) : null;
    if (note && pageId !== null && getPage(db, pageId)) {
      const b = note.bereich;
      if (b.title) titles.set(b.key, b.title);
      const layout = layoutOf(db, getPage(db, pageId)!);
      const present = findBereich(layout, b.key);
      // A Notiz that meanwhile holds a newer text cannot take this one back: one text per Notiz.
      const occupied = b.kind === 'notiz' && !!db.prepare('SELECT 1 FROM texts WHERE page_id = ? AND bereich_key = ? AND deleted_at IS NULL').get(pageId, b.key);
      if (present?.b.kind === b.kind && !occupied) {
        bereich = { page_id: pageId, key: b.key };
      } else {
        const group = note.group ? findBereich(layout, note.group) : undefined;
        const named = ['texts', 'tasks', 'events', 'contacts', 'links'].some(
          (t) => !!db.prepare(`SELECT 1 FROM ${t} WHERE page_id = ? AND bereich_key = ? AND del_batch IS NOT ?`).get(pageId, b.key, batch.id),
        );
        if (group && group.b.kind === 'gruppe' && !present && !named) {
          // Back into its Gruppe, under its old key — nothing on the page names it but its own rows.
          const next = layout.map((x) => (x.key === group.b.key ? { ...x, children: [...(x.children ?? []), b] } : x));
          writeLayout(db, pageId, next, false);
          bereich = { page_id: pageId, key: b.key };
        } else {
          // Back where it stood when the note remembers it — a restored Bereich at the end of the
          // page is the jump the v0.8.1 complaint was about.
          const { placed, keys } = appendBereich(db, pageId, b, { exceptBatch: batch.id, keepPlace: note.placed });
          for (const [from, to] of keys) {
            if (from === to) continue;
            for (const t of ['texts', 'tasks', 'events', 'contacts', 'links']) {
              db.prepare(`UPDATE ${t} SET bereich_key = ? WHERE del_batch = ? AND page_id = ? AND bereich_key = ?`).run(to, batch.id, pageId, from);
            }
          }
          bereich = { page_id: pageId, key: placed.key };
        }
      }
      touched.add(pageId);
    }

    // A text whose Notiz holds a newer one since comes back in a Notiz of its own, under the title
    // it had — never stuck in the Papierkorb behind the one-text-per-Notiz key.
    for (const t of displacedTexts(db, batch.id)) {
      const holder = flatBereiche(layoutOf(db, getPage(db, t.page_id)!)).find((x) => x.key === t.bereich_key && x.kind === 'notiz');
      const title = titles.get(t.bereich_key) ?? holder?.title;
      const { placed } = appendBereich(
        db,
        t.page_id,
        { key: t.bereich_key, kind: 'notiz', x: 0, w: KIND_META.notiz.w, y: 0, ...(title ? { title } : {}) },
        { exceptBatch: batch.id },
      );
      db.prepare('UPDATE texts SET bereich_key = ? WHERE id = ?').run(placed.key, t.id);
      if (title) titles.set(placed.key, title);
      bereich ??= { page_id: t.page_id, key: placed.key };
    }

    const landing = batchItemPages(db, batch.id);
    const restored = untrash(db, batch.id);
    for (const id of touched) if (getPage(db, id)?.deleted_at === null) ensureVisible(db, id, titles);
    for (const id of landing) pinKeys(db, id, { stale: true });
    return { restored, bereich };
  })();
}

/**
 * „Endgültig löschen": the batch's rows and everything that still references them — live orphan
 * subtasks, rows of an older batch on a page this one takes — children first. Returns what it
 * destroyed, by type.
 */
export function purgeBatch(db: Database, batchId: unknown): Record<string, number> {
  const batch = getBatch(db, batchId);
  if (!batch) throw new HttpError(404, 'Nicht (mehr) im Papierkorb');
  const closure = batchClosure(db, batch.id);
  const removed = countByType(closure);
  transaction(db, () => {
    // Pages and tasks reference their own table; checked at commit, rows can go in any order.
    db.exec('PRAGMA defer_foreign_keys = ON');
    for (const t of DELETE_ORDER) {
      const ids = closure.get(t);
      if (!ids?.size) continue;
      const del = db.prepare(`DELETE FROM ${t} WHERE id = ?`);
      for (const id of ids) del.run(id);
    }
    db.prepare('DELETE FROM trash_batches WHERE id = ?').run(batch.id);
    dropEmptyBatches(db);
  })();
  return removed;
}

function batchClosure(db: Database, batchId: number): Collected {
  const out: Collected = new Map();
  for (const [table, ids] of batchRows(db, batchId)) {
    for (const id of ids) {
      for (const [t, set] of collect(db, table, id)) {
        let into = out.get(t);
        if (!into) out.set(t, (into = new Set()));
        for (const x of set) into.add(x);
      }
    }
  }
  return out;
}

function countByType(rows: ReadonlyMap<string, Iterable<number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [t, ids] of rows) {
    const n = [...ids].length;
    if (n && TABLE_TYPE[t]) out[TABLE_TYPE[t]!] = (out[TABLE_TYPE[t]!] ?? 0) + n;
  }
  return out;
}

/**
 * Whether a live row still references one of the batch's rows — then the startup purge parks it
 * (SDL-01) and a purge date would be a promise it never keeps. Only an orphan subtask under a
 * singly trashed task can do that: a page delete takes its whole live subtree.
 */
function purgeBlocked(db: Database, batchId: number): boolean {
  for (const [table, edges] of Object.entries(CHILD_EDGES)) {
    for (const [child, fk] of edges) {
      const hit = db
        .prepare(
          `SELECT 1 FROM ${child} c JOIN ${table} t ON t.id = c.${fk}
            WHERE t.del_batch = ? AND t.deleted_at IS NOT NULL AND c.deleted_at IS NULL LIMIT 1`,
        )
        .get(batchId);
      if (hit) return true;
    }
  }
  return false;
}

export interface BatchView {
  id: number;
  at: string;
  /**
   * NULL for a batch the sweep never takes: one the conversion marked `expires = 0` (v1 would have
   * kept it until deleted by hand), or one a live row still references.
   */
  purge_at: string | null;
  reason: string;
  note: unknown;
  root: { table: string; id: number; type: string; label: string; page: { id: number; name: string } | null; page_type: string | null };
  /** The batch's own rows by type — what a restore brings back. */
  counts: Record<string, number>;
  /** What „Endgültig löschen" destroys, by type: the rows plus anything still referencing them. */
  destroys: Record<string, number>;
  /** The trashed page a restore waits for, if any. */
  blocked_by: { id: number; name: string } | null;
}

const LABEL_SQL: Record<string, string> = {
  pages: "SELECT CASE WHEN code IS NOT NULL AND code <> '' THEN code || ' · ' || name ELSE name END AS label, parent_id AS page FROM pages WHERE id = ?",
  tasks: 'SELECT title AS label, page_id AS page FROM tasks WHERE id = ?',
  events: 'SELECT title AS label, page_id AS page FROM events WHERE id = ?',
  contacts: 'SELECT name AS label, page_id AS page FROM contacts WHERE id = ?',
  links: 'SELECT label, page_id AS page FROM links WHERE id = ?',
  texts: 'SELECT NULL AS label, page_id AS page FROM texts WHERE id = ?',
  custom_columns: 'SELECT name AS label, NULL AS page FROM custom_columns WHERE id = ?',
};

/** The Papierkorb: one entry per batch that still carries rows (or a Bereich to put back), newest first. */
export function listBatches(db: Database): BatchView[] {
  const batches = db
    .prepare(
      `SELECT *, CASE WHEN expires = 1 THEN datetime(at, '+${PURGE_AFTER_DAYS} days') END AS purge_at
         FROM trash_batches ORDER BY at DESC, id DESC`,
    )
    .all() as unknown as Array<BatchRow & { purge_at: string | null }>;
  const out: BatchView[] = [];
  for (const b of batches) {
    const rows = batchRows(db, b.id);
    const note = bereichNote(b);
    if (!rows.size && !note) continue;
    // A built-in column comes back on its own (ensureBuiltinColumns); offering it would shadow the fresh row.
    if (b.root_table === 'custom_columns' && db.prepare("SELECT 1 FROM custom_columns WHERE id = ? AND kind = 'builtin'").get(b.root_id)) continue;
    const labelRow = LABEL_SQL[b.root_table]
      ? (db.prepare(LABEL_SQL[b.root_table]!).get(b.root_id) as { label: string | null; page: number | null } | undefined)
      : undefined;
    const pageId = b.root_table === 'bereich' ? b.root_id : (labelRow?.page ?? (note ? notePage(db, b, note) : null));
    const page = pageId !== null ? getPage(db, pageId) : undefined;
    const label =
      labelRow?.label ??
      (note ? (note.bereich.title ?? KIND_META[note.bereich.kind].label) : b.root_table === 'texts' ? 'Notiz' : b.root_table);
    const pageType =
      b.root_table === 'pages'
        ? ((db.prepare('SELECT t.key FROM pages p JOIN page_types t ON t.id = p.type_id WHERE p.id = ?').get(b.root_id) as { key: string } | undefined)?.key ?? null)
        : null;
    let parsedNote: unknown = null;
    try {
      parsedNote = b.note ? JSON.parse(b.note) : null;
    } catch {
      parsedNote = null;
    }
    out.push({
      id: b.id,
      at: b.at,
      purge_at: purgeBlocked(db, b.id) ? null : b.purge_at,
      reason: b.reason,
      note: parsedNote,
      root: {
        table: b.root_table,
        id: b.root_id,
        type: TABLE_TYPE[b.root_table] ?? b.root_table,
        label,
        page: page ? { id: page.id, name: page.name } : null,
        page_type: pageType,
      },
      counts: countByType(rows),
      destroys: countByType(batchClosure(db, b.id)),
      blocked_by: blockingPage(db, b.id),
    });
  }
  return out;
}
