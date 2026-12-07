import { Router } from 'express';
import { ARCHIVE_AFTER_DAYS, doneStatusValue, getDb } from '../db';
import { KIND_META, findBereich, flatBereiche, withoutBereich, type BereichKind } from '../lib/bereiche';
import { copyRow, firstOpenStatus, leadingSortOrder, subtaskIds } from '../lib/items';
import { Journal, undoJournal } from '../lib/journal';
import {
  KIND_OF_TABLE,
  appendBereich,
  ensureBereich,
  ensureVisible,
  holdings,
  isWithin,
  layoutOf,
  livePage,
  liveSubtree,
  movePage,
  writeLayout,
  type ItemTable,
} from '../lib/pages';
import { HttpError } from '../lib/query';
import { transaction, type Database } from '../lib/sqlite';
import { currentSeasonId } from '../seasonContext';

/**
 * Moving and copying within the season (SPEC §2 „transfer"): a page with its subtree, a Bereich
 * with its rows, or one item. Every transfer answers an undo token (`undo_journal`); the undo is
 * refused once a row it would rewrite has changed since.
 */
export const transferRouter = Router();

type What =
  | { kind: 'page'; id: number }
  | { kind: 'bereich'; page_id: number; key: string }
  | { kind: 'task' | 'event' | 'contact' | 'link'; id: number };

const ITEM_TABLE: Record<string, ItemTable> = { task: 'tasks', event: 'events', contact: 'contacts', link: 'links' };

interface Include {
  subpages: boolean;
  texts: boolean;
  contacts: boolean;
  links: boolean;
  openTasks: boolean;
}
/** What a page copy takes unless told otherwise — the mockup's `DEFAULT_INCLUDE`. Termine never: they are dated. */
const DEFAULT_INCLUDE: Include = { subpages: true, texts: true, contacts: true, links: true, openTasks: false };

interface Outcome {
  /** The moved or new row's id (the new root page of a page copy). */
  id: number | null;
  /** The Bereich key the item or Bereich landed under on the target page. */
  key: string | null;
  /** A Bereich the target page did not have and got for this. */
  created_bereich: string | null;
  /** Page types created in the target season — only a cross-season transfer can (M3-C). */
  created_types: number[];
}

transferRouter.post('/', (req, res) => {
  const body = (req.body ?? {}) as { what?: unknown; to?: unknown; mode?: unknown; include?: unknown };
  const to = (body.to ?? {}) as { season?: unknown; page_id?: unknown; key?: unknown; index?: unknown };
  if (to.season != null && Number(to.season) !== currentSeasonId()) {
    throw new HttpError(501, 'Übertragen in eine andere Saison gibt es noch nicht.');
  }
  if (body.mode !== 'move' && body.mode !== 'copy') throw new HttpError(400, 'mode muss „move“ oder „copy“ sein.');
  const what = parseWhat(body.what);
  const db = getDb();
  const target = livePage(db, to.page_id, 400, 'Das Ziel gibt es nicht (mehr).');
  const out = transaction(db, () => {
    const journal = new Journal(db);
    let result: Outcome;
    if (what.kind === 'page') {
      result =
        body.mode === 'move'
          ? movePageTo(db, journal, what.id, target.id, to.index)
          : copyPage(db, journal, what.id, target.id, { ...DEFAULT_INCLUDE, ...includeOf(body.include) });
    } else if (what.kind === 'bereich') {
      result = transferBereich(db, journal, what.page_id, what.key, target.id, body.mode === 'copy');
    } else {
      const toKey = typeof to.key === 'string' ? to.key : null;
      result = transferItem(db, journal, ITEM_TABLE[what.kind]!, what.id, target.id, toKey, body.mode === 'copy');
    }
    return { ...result, token: journal.save() };
  })();
  res.status(201).json(out);
});

transferRouter.post('/:token/undo', (req, res) => {
  undoJournal(getDb(), String(req.params.token));
  res.json({ ok: true });
});

function parseWhat(raw: unknown): What {
  const w = (raw ?? {}) as Record<string, unknown>;
  if (w.kind === 'page' && Number.isSafeInteger(w.id)) return { kind: 'page', id: Number(w.id) };
  if (w.kind === 'bereich' && Number.isSafeInteger(w.page_id) && typeof w.key === 'string') {
    return { kind: 'bereich', page_id: Number(w.page_id), key: w.key };
  }
  if (typeof w.kind === 'string' && ITEM_TABLE[w.kind] && Number.isSafeInteger(w.id)) {
    return { kind: w.kind as 'task', id: Number(w.id) };
  }
  throw new HttpError(400, 'Was übertragen werden soll, ist unklar.');
}

function includeOf(raw: unknown): Partial<Include> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Partial<Include> = {};
  for (const k of Object.keys(DEFAULT_INCLUDE) as Array<keyof Include>) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** Give the target a Bereich of `kind` if it has none; the layout write is journalled. */
function ensureOn(db: Database, journal: Journal, pageId: number, kind: BereichKind): string | null {
  journal.touch('pages', pageId, ['layout']);
  return ensureBereich(db, pageId, kind)?.key ?? null;
}

/** Is a task done and aged into the archive — not „open" for a copy. */
function isOpen(db: Database, id: number): boolean {
  const done = doneStatusValue(db);
  return !db
    .prepare(
      `SELECT 1 FROM tasks WHERE id = ? AND (status = ? OR (erledigt_am IS NOT NULL
         AND erledigt_am <= datetime('now', 'localtime', '-${ARCHIVE_AFTER_DAYS} days')))`,
    )
    .get(id, done);
}

/** A copied open task starts over: first open status, no due date, no completion, at the head of its page. */
function freshTask(db: Database, pageId: number): Record<string, string | number | null> {
  return { status: firstOpenStatus(db), due_date: null, erledigt_am: null, sort_order: leadingSortOrder(db, pageId) };
}

/* ---------- items ---------- */

/**
 * One item to another page. It lands in `toKey` when that is a Bereich of its kind there, else
 * in the primary (key NULL), and a page without one gets a Bereich. A task takes its subtasks
 * (any state) and leads its new list; a subtask moved alone becomes a task of its own. A copy
 * keeps the status and gets fresh ids.
 */
function transferItem(db: Database, journal: Journal, table: ItemTable, id: number, pageId: number, toKey: string | null, copy: boolean): Outcome {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`).get(id) as
    | { page_id: number; parent_id?: number | null }
    | undefined;
  if (!row) throw new HttpError(404, 'not found');
  if (!copy && row.page_id === pageId) throw new HttpError(400, 'Der Eintrag liegt schon auf dieser Seite — Bereiche wechselt er per Bearbeiten.');
  const kind = KIND_OF_TABLE[table];
  const created = ensureOn(db, journal, pageId, kind);
  const layout = layoutOf(db, livePage(db, pageId));
  const key = toKey && flatBereiche(layout).some((b) => b.key === toKey && b.kind === kind) ? toKey : null;
  const lead: Record<string, number> = table === 'tasks' ? { sort_order: leadingSortOrder(db, pageId) } : {};

  if (copy) {
    const newId = copyRow(db, table, id, { page_id: pageId, bereich_key: key, ...(table === 'tasks' ? { parent_id: null } : {}), ...lead });
    journal.created(table, newId);
    if (table === 'tasks') {
      for (const kid of subtaskIds(db, id)) {
        if (!db.prepare('SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NULL').get(kid)) continue;
        journal.created('tasks', copyRow(db, 'tasks', kid, { page_id: pageId, bereich_key: key, parent_id: newId }));
      }
    }
    return { id: newId, key, created_bereich: created, created_types: [] };
  }

  const cols = table === 'tasks' ? ['page_id', 'bereich_key', 'parent_id', 'sort_order'] : ['page_id', 'bereich_key'];
  journal.touch(table, id, cols);
  const set = table === 'tasks' ? ', parent_id = NULL, sort_order = ?' : '';
  db.prepare(`UPDATE ${table} SET page_id = ?, bereich_key = ?${set}, updated_at = datetime('now', 'localtime') WHERE id = ?`).run(
    ...(table === 'tasks' ? [pageId, key, lead.sort_order ?? 0, id] : [pageId, key, id]),
  );
  if (table === 'tasks') {
    for (const kid of subtaskIds(db, id)) {
      journal.touch('tasks', kid, ['page_id', 'bereich_key']);
      db.prepare('UPDATE tasks SET page_id = ?, bereich_key = ? WHERE id = ?').run(pageId, key, kid);
    }
  }
  return { id, key, created_bereich: created, created_types: [] };
}

/* ---------- Bereiche ---------- */

/**
 * A Bereich to another page as a Bereich of its own — never merged into one of its kind there.
 * Its key is kept unless the target uses it, then renamed (`appendBereich`) and its rows follow.
 * It carries what it shows on its page (NULL-keyed items too, when it is the primary) and its
 * Notiz text. A copy takes open tasks only, fresh; a move leaves the source without it.
 */
function transferBereich(db: Database, journal: Journal, fromId: number, key: string, toId: number, copy: boolean): Outcome {
  const from = livePage(db, fromId, 404);
  if (from.id === toId) throw new HttpError(400, 'Der Bereich ist schon auf dieser Seite.');
  const layout = layoutOf(db, from);
  const found = findBereich(layout, key);
  if (!found) throw new HttpError(404, 'Diesen Bereich gibt es auf der Seite nicht.');
  const held = holdings(db, from.id, layout, found.b);

  journal.touch('pages', toId, ['layout']);
  const b = found.group ? { ...found.b, x: 0, w: KIND_META[found.b.kind].w } : found.b;
  const { placed, keys } = appendBereich(db, toId, b);
  const done = doneStatusValue(db);

  for (const h of held) {
    const newKey = keys.get(h.part.key) ?? h.part.key;
    for (const id of h.ids) {
      if (h.table === 'tasks') {
        // A subtask goes with its parent, placed in the same Bereich; one whose parent is trashed
        // travels alone and becomes a task (its parent stays behind on the old page).
        const { parent_id: parentId } = db.prepare('SELECT parent_id FROM tasks WHERE id = ?').get(id) as { parent_id: number | null };
        if (parentId !== null && h.ids.includes(parentId)) continue;
        if (copy) {
          if (!isOpen(db, id)) continue;
          const newId = copyRow(db, 'tasks', id, { page_id: toId, bereich_key: newKey, parent_id: null, ...freshTask(db, toId) });
          journal.created('tasks', newId);
          for (const kid of subtaskIds(db, id)) {
            if (!db.prepare('SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NULL AND status <> ?').get(kid, done)) continue;
            journal.created('tasks', copyRow(db, 'tasks', kid, { page_id: toId, bereich_key: newKey, parent_id: newId, ...freshTask(db, toId) }));
          }
          continue;
        }
        for (const x of [id, ...subtaskIds(db, id)]) {
          journal.touch('tasks', x, ['page_id', 'bereich_key', ...(x === id ? ['parent_id'] : [])]);
          db.prepare(`UPDATE tasks SET page_id = ?, bereich_key = ?${x === id ? ', parent_id = NULL' : ''} WHERE id = ?`).run(toId, newKey, x);
        }
        continue;
      }
      if (copy) {
        journal.created(h.table, copyRow(db, h.table, id, { page_id: toId, bereich_key: newKey }));
        continue;
      }
      journal.touch(h.table, id, ['page_id', 'bereich_key']);
      db.prepare(`UPDATE ${h.table} SET page_id = ?, bereich_key = ? WHERE id = ?`).run(toId, newKey, id);
    }
  }
  if (!copy) {
    journal.touch('pages', from.id, ['layout']);
    writeLayout(db, from.id, withoutBereich(layout, key));
  }
  return { id: null, key: placed.key, created_bereich: placed.key, created_types: [] };
}

/* ---------- pages ---------- */

function movePageTo(db: Database, journal: Journal, id: number, toId: number, index: unknown): Outcome {
  const at = index == null ? Number.POSITIVE_INFINITY : Number(index);
  journal.touch('pages', toId, ['layout']);
  const before = movePage(db, id, toId, Number.isNaN(at) ? Number.POSITIVE_INFINITY : at);
  journal.place(id, toId, before.parent_id, before.index, before.refs);
  return { id, key: null, created_bereich: null, created_types: [] };
}

/**
 * A copy of a page — with its subpages unless told otherwise — under `toId`, last among its new
 * siblings. Fresh ids, no `origin`; references only where both ends were copied; texts and notes
 * with `texts`; contacts and links keep their keys; open tasks start over; Termine never come.
 */
function copyPage(db: Database, journal: Journal, id: number, toId: number, include: Include): Outcome {
  const src = livePage(db, id, 404);
  if (src.parent_id === null) throw new HttpError(409, 'Die Festivalseite lässt sich nicht kopieren.');
  if (isWithin(db, toId, id)) throw new HttpError(409, 'Eine Seite lässt sich nicht in sich selbst kopieren.');
  const ids = include.subpages ? liveSubtree(db, id) : [id];
  const map = new Map<number, number>();
  const parentOf = db.prepare('SELECT parent_id FROM pages WHERE id = ?');
  for (const old of ids) {
    const parent = old === id ? toId : map.get((parentOf.get(old) as { parent_id: number }).parent_id)!;
    const sort =
      old === id
        ? (db.prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS n FROM pages WHERE parent_id = ? AND deleted_at IS NULL').get(toId) as { n: number }).n
        : (db.prepare('SELECT sort_order FROM pages WHERE id = ?').get(old) as { sort_order: number }).sort_order;
    const newId = copyRow(db, 'pages', old, {
      parent_id: parent,
      origin: null,
      sort_order: sort,
      ...(include.texts ? {} : { notes: null }),
    } as Record<string, number | null>);
    map.set(old, newId);
    journal.created('pages', newId);
  }
  const refs = db.prepare('SELECT page_id, under_id FROM page_refs').all() as Array<{ page_id: number; under_id: number }>;
  for (const r of refs) {
    if (map.has(r.page_id) && map.has(r.under_id)) {
      db.prepare('INSERT INTO page_refs (page_id, under_id) VALUES (?, ?)').run(map.get(r.page_id)!, map.get(r.under_id)!);
    }
  }
  const tables: Array<'texts' | 'contacts' | 'links'> = [];
  if (include.texts) tables.push('texts');
  if (include.contacts) tables.push('contacts');
  if (include.links) tables.push('links');
  for (const [old, neu] of map) {
    for (const t of tables) {
      for (const r of db.prepare(`SELECT id FROM ${t} WHERE page_id = ? AND deleted_at IS NULL ORDER BY id`).all(old) as Array<{ id: number }>) {
        journal.created(t, copyRow(db, t, r.id, { page_id: neu }));
      }
    }
    if (!include.openTasks) continue;
    const done = doneStatusValue(db);
    const tops = db
      .prepare('SELECT id FROM tasks WHERE page_id = ? AND parent_id IS NULL AND deleted_at IS NULL ORDER BY sort_order DESC, id DESC')
      .all(old) as Array<{ id: number }>;
    for (const t of tops) {
      if (!isOpen(db, t.id)) continue;
      const newTask = copyRow(db, 'tasks', t.id, { page_id: neu, ...freshTask(db, neu) });
      journal.created('tasks', newTask);
      for (const kid of subtaskIds(db, t.id)) {
        if (!db.prepare('SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NULL AND status <> ?').get(kid, done)) continue;
        journal.created('tasks', copyRow(db, 'tasks', kid, { page_id: neu, parent_id: newTask, ...freshTask(db, neu) }));
      }
    }
  }
  journal.touch('pages', toId, ['layout']);
  ensureVisible(db, toId);
  return { id: map.get(id)!, key: null, created_bereich: null, created_types: [] };
}

