import { Router, type Request } from 'express';
import { localStamp } from '../../../shared/time';
import { doneStatusValue, getDb } from '../db';
import { flatBereiche, isBereichKey } from '../lib/bereiche';
import { crudRouter } from '../lib/crud';
import { parseCustomValues } from '../lib/customValues';
import { copyRow, leadingSortOrder } from '../lib/items';
import { ensureBereich, layoutOf, livePage, pinKeys, requestScope } from '../lib/pages';
import type { ContentKind } from '../lib/bereiche';
import { listEvents, listOnPages, listTasks } from '../lib/queries';
import { transaction } from '../lib/sqlite';
import { openBatch, restoreBatch, trashRows } from '../lib/trash';
import { HttpError, belowParam, numParam as num, orderParam, scopeParam } from '../lib/query';

/*
 * The `writable`/`required` lists below are mirrored by the `…Create`/`…Update` types in
 * client/src/api/types.ts. Change one, change the other: a column added here is unreachable from
 * the client until it is added there, and a column removed here keeps compiling on the client
 * while the write silently does nothing — which is the defect CCL-24 was (`crudRouter` drops
 * anything not on the list without a word).
 */

/** The pages a list covers — `requestScope`: `?page_id=`, `&below=1` for the roll-up, none = the season. */
function pagesOf(req: Request): number[] | undefined {
  return requestScope(getDb(), num(req.query.page_id), belowParam(req.query.below));
}

const MOVE_VIA_TRANSFER = 'Ein Eintrag wechselt die Seite über „Verschieben“.';

/**
 * A created item never lands invisible: a page without a Bereich of its kind gets one, as a
 * transfer does. And no write leaves a key NULL — it is stored as the Bereich the item shows in
 * (`pinKeys`), so moving a list never moves what is in it. An unknown key stays as sent: it shows
 * in the primary and would rejoin a Bereich of that key. Returns `{}` when it wrote, so the
 * factory answers the row as stored.
 */
const placeOnWrite =
  (kind: ContentKind) =>
  ({ mode, row }: { mode: 'create' | 'update'; row: Record<string, unknown> }): Record<string, never> | undefined => {
    const db = getDb();
    if (mode === 'create') ensureBereich(db, Number(row.page_id), kind);
    if (row.bereich_key != null) return undefined;
    pinKeys(db, Number(row.page_id));
    return {};
  };

/**
 * `page_id` and `bereich_key` on an item: a live page on create (it stays — `createOnly`), and a
 * key that is NULL or could name a Bereich. A key the page's layout lacks is accepted: placement
 * puts the item in the primary Bereich of its kind (SPEC §1). NULL is stored as that primary's
 * key (`placeOnWrite`).
 */
function placeItem(body: Record<string, unknown>, mode: 'create' | 'update'): void {
  if (mode === 'create' && body.page_id != null && body.page_id !== '') {
    livePage(getDb(), body.page_id, 400, 'Die Seite gibt es nicht (mehr).');
  }
  if ('bereich_key' in body) {
    if (body.bereich_key === '') body.bereich_key = null;
    if (body.bereich_key !== null && !isBereichKey(body.bereich_key)) throw new HttpError(400, 'Ungültiger Bereich.');
  }
}

export const contactsRouter = crudRouter({
  table: 'contacts',
  writable: ['page_id', 'bereich_key', 'role', 'name', 'email', 'phone', 'notes', 'color', 'sort_order'],
  createOnly: ['page_id'],
  createOnlyMessage: MOVE_VIA_TRANSFER,
  required: ['page_id', 'name'],
  transform: (body, { mode }) => (placeItem(body, mode), body),
  afterWrite: placeOnWrite('kontakte'),
  customList: (req, res) => res.json(listOnPages(getDb(), 'contacts', pagesOf(req))),
});

export const linksRouter = crudRouter({
  table: 'links',
  writable: ['page_id', 'bereich_key', 'label', 'url', 'color', 'category', 'notes', 'sort_order'],
  createOnly: ['page_id'],
  createOnlyMessage: MOVE_VIA_TRANSFER,
  required: ['page_id', 'label'],
  transform: (body, { mode }) => (placeItem(body, mode), body),
  afterWrite: placeOnWrite('links'),
  customList: (req, res) => res.json(listOnPages(getDb(), 'links', pagesOf(req))),
});

/**
 * The content of a Notiz Bereich. Its key is what ties it to the Bereich, so page and key are
 * fixed at create, and a create needs the Notiz in the page's layout — a text no Bereich shows
 * would be invisible from the start.
 */
export const textsRouter = crudRouter({
  table: 'texts',
  writable: ['page_id', 'bereich_key', 'body'],
  createOnly: ['page_id', 'bereich_key'],
  createOnlyMessage: 'Eine Notiz bleibt in ihrem Bereich.',
  required: ['page_id', 'bereich_key'],
  transform: (body, { mode }) => {
    placeItem(body, mode);
    if (mode === 'create' && body.page_id != null && typeof body.bereich_key === 'string') {
      const db = getDb();
      const page = livePage(db, body.page_id, 400, 'Die Seite gibt es nicht (mehr).');
      const key = body.bereich_key;
      if (!flatBereiche(layoutOf(db, page)).some((b) => b.kind === 'notiz' && b.key === key)) {
        throw new HttpError(409, `Die Seite hat keine Notiz „${key}“.`);
      }
      if (db.prepare('SELECT 1 FROM texts WHERE page_id = ? AND bereich_key = ? AND deleted_at IS NULL').get(page.id, key)) {
        throw new HttpError(409, 'Diese Notiz hat schon einen Text.');
      }
    }
    return body;
  },
  customList: (req, res) => res.json(listOnPages(getDb(), 'texts', pagesOf(req))),
});

/** Column types whose `options` hold editable coloured categories. */
const OPTION_TYPES = new Set(['select', 'status', 'priority']);

interface ColumnOption {
  label?: unknown;
  value?: unknown;
}

/**
 * Read a request's `options` as an array. The crud factory stringifies JSON columns *after*
 * the transform, so the value here is still whatever the client sent — normally an array,
 * but a hand-rolled request may send the JSON text.
 */
function readOptions(raw: unknown): ColumnOption[] {
  if (Array.isArray(raw)) return raw as ColumnOption[];
  if (typeof raw === 'string') {
    try {
      const v: unknown = JSON.parse(raw);
      if (Array.isArray(v)) return v as ColumnOption[];
    } catch {
      /* fall through to the 400 below */
    }
  }
  throw new HttpError(400, 'Ungültige Kategorien.');
}

export const customColumnsRouter = Router();

/**
 * A built-in column is never trashed — the done rule rests on Status, and ensureBuiltinColumns
 * would only put a fresh one beside it — nor one marked not `deletable`.
 */
customColumnsRouter.delete('/:id', (req, _res, next) => {
  const col = getDb().prepare('SELECT kind, deletable FROM custom_columns WHERE id = ?').get(Number(req.params.id)) as
    | { kind: string; deletable: number }
    | undefined;
  if (col && (col.kind === 'builtin' || !col.deletable)) throw new HttpError(409, 'Diese Spalte lässt sich nicht löschen.');
  next();
});

/** Every task column is season-wide (SPEC §1); `enabled` is the one visibility. */
const customColumnsCrud = crudRouter({
  table: 'custom_columns',
  writable: ['name', 'type', 'options', 'icon', 'enabled', 'deletable', 'sort_order'],
  required: ['name', 'type'],
  jsonColumns: ['options'],
  order: 'sort_order ASC, id ASC',
  /**
   * The server-side half of the option invariants the editor enforces (FIX-03) — `options` is a
   * plain writable column, so the client guard alone is not enough.
   *
   * Deliberately *not* checked: that a Status column carries a `done` flag. Legacy seasons store
   * option sets that predate it; requiring it is the editor's job (TTU-01).
   */
  transform: (body, { mode, existing }) => {
    if (!('options' in body) || body.options == null) return body;
    const type = String(body.type ?? existing?.type ?? '');
    if (!OPTION_TYPES.has(type)) return body;
    const options = readOptions(body.options);
    // A built-in option column with no categories is unrecoverable from the UI, and
    // ensureBuiltinColumns() only inserts *missing* built-ins. `kind` is not writable (TTU-02).
    const kind = mode === 'update' ? String(existing?.kind ?? 'custom') : 'custom';
    if (kind === 'builtin' && options.length === 0) {
      throw new HttpError(400, 'Diese Spalte braucht mindestens eine Kategorie.');
    }
    // `value` is the identity every consumer resolves an option by (TTU-09).
    const seen = new Set<string>();
    for (const o of options) {
      const value = typeof o.value === 'string' ? o.value.trim() : '';
      if (!value) throw new HttpError(400, 'Jede Kategorie braucht einen Wert.');
      if (seen.has(value)) throw new HttpError(400, 'Kategorie-Werte müssen eindeutig sein.');
      seen.add(value);
    }
    return body;
  },
  // When the Status column names another done option, its tasks get a stamp unless they carry one —
  // tasks trashed or not, `updated_at` untouched, since no task was edited. A settings change never
  // clears a stamp: the flag's way back must find the real completion dates, and every reader
  // ignores a stamp on a task that is not done.
  afterWrite: ({ mode, row, before }) => {
    if (mode !== 'update' || row.key !== 'status' || row.kind !== 'builtin' || row.options === before?.options) return;
    const db = getDb();
    db.prepare("UPDATE tasks SET erledigt_am = datetime('now', 'localtime') WHERE status = ? AND erledigt_am IS NULL").run(doneStatusValue(db));
  },
});
customColumnsRouter.use(customColumnsCrud);

/** A completion date the server itself wrote: `YYYY-MM-DD`, optionally with a time. */
const ERLEDIGT_AM_SHAPE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}:\d{2})?$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Whether a body's `erledigt_am` is the undo stack restoring a value the transform destroyed —
 * it always sends the agreeing pair (`useUndoablePatch`'s `DERIVED_INVERSE_KEYS`). Anything else
 * is dropped so the derivation stays the only authority (SDL-02).
 */
function acceptsErledigtAm(body: Record<string, unknown>, done: string): boolean {
  if (!('status' in body)) return false;
  const v = body.erledigt_am;
  if (v === null) return body.status !== done;
  return typeof v === 'string' && ERLEDIGT_AM_SHAPE.test(v) && body.status === done;
}

interface TaskRow {
  id: number;
  page_id: number;
  bereich_key: string | null;
  parent_id: number | null;
  deleted_at: string | null;
}

const SUBTASK_FOLLOWS = 'Eine Unteraufgabe steht immer im Bereich ihrer Aufgabe.';

/**
 * Hang a task under `body.parent_id`: two levels at most, and a subtask carries its parent's
 * page and Bereich (SPEC §1) — `body` takes both from the parent. A parent may be trashed only
 * on update: that is the undo of a promotion putting the exact `parent_id` back.
 */
function placeUnder(body: Record<string, unknown>, self: TaskRow | undefined): void {
  const db = getDb();
  const parent = db.prepare('SELECT * FROM tasks WHERE id = ?').get(Number(body.parent_id)) as TaskRow | undefined;
  if (!parent || (!self && parent.deleted_at)) throw new HttpError(400, 'Die übergeordnete Aufgabe gibt es nicht (mehr).');
  if (self && parent.id === self.id) throw new HttpError(400, 'Eine Aufgabe kann sich nicht selbst untergeordnet werden.');
  // Checked on create too, which is where the composer builds subtasks (TTU-15, TTU-37).
  if (parent.parent_id !== null) throw new HttpError(400, 'Unteraufgaben können keine weiteren Unteraufgaben haben.');
  // Any state: a trashed subtask restored later would otherwise come back as a third level.
  if (self && db.prepare('SELECT 1 FROM tasks WHERE parent_id = ? LIMIT 1').get(self.id)) {
    throw new HttpError(400, 'Eine Aufgabe mit Unteraufgaben kann keine Unteraufgabe werden.');
  }
  const pageId = self ? self.page_id : body.page_id == null || body.page_id === '' ? parent.page_id : Number(body.page_id);
  if (pageId !== parent.page_id) throw new HttpError(400, 'Eine Unteraufgabe steht auf der Seite ihrer Aufgabe.');
  body.page_id = parent.page_id;
  body.bereich_key = parent.bereich_key;
}

export const tasksRouter = crudRouter({
  table: 'tasks',
  writable: [
    'page_id',
    'bereich_key',
    'title',
    'status',
    'priority',
    'due_date',
    'comment',
    'color',
    'custom_values',
    'parent_id',
    'sort_order',
    // The one column a client may set that the transform otherwise derives: the undo stack has
    // to put the *original* completion date back, or undoing a status flip un-archives the task.
    // acceptsErledigtAm() drops anything that is not that undo (SDL-02).
    'erledigt_am',
  ],
  createOnly: ['page_id'],
  createOnlyMessage: MOVE_VIA_TRANSFER,
  required: ['page_id', 'title'],
  jsonColumns: ['custom_values'],
  transform: (body, { mode, existing }) => {
    const db = getDb();
    const self = existing as TaskRow | undefined;
    if (body.parent_id === '') body.parent_id = null;
    if (mode === 'create' && body.parent_id != null) placeUnder(body, undefined);
    placeItem(body, mode);
    if (mode === 'update' && self) {
      if ('parent_id' in body && (body.parent_id ?? null) === self.parent_id) delete body.parent_id;
      if ('parent_id' in body && body.parent_id != null) {
        placeUnder(body, self);
        delete body.page_id;
      } else if ('bereich_key' in body && self.parent_id !== null && !('parent_id' in body)) {
        if ((body.bereich_key ?? null) !== self.bereich_key) throw new HttpError(400, SUBTASK_FOLLOWS);
        delete body.bereich_key;
      }
    }
    // Object = patch of the named keys, string = whole-blob replace. The merge is here because
    // the freshest blob is the row's own: two quick cell edits from one rendered snapshot used to
    // un-tick each other (TTU-23). The string arm is the undo putting the whole blob back.
    if (mode === 'update' && existing && isPlainObject(body.custom_values)) {
      body.custom_values = { ...parseCustomValues(existing.custom_values), ...body.custom_values };
    }
    // Any blank status defaults on create and is refused on update: a task with status '' is
    // counted open forever and never archives (SRV-07, SDL-05).
    if (mode === 'create' && !body.status) body.status = 'new';
    if (mode === 'update' && 'status' in body && !body.status) {
      throw new HttpError(400, 'Status darf nicht leer sein.');
    }
    // „Eine neue Aufgabe steht ganz oben" — without it the row ties at 0 and the id tiebreak puts
    // it last (WP-32). Server-side: the client never sees archived or trashed rows.
    if (mode === 'create' && body.sort_order == null && body.page_id != null && body.page_id !== '') {
      body.sort_order = leadingSortOrder(db, Number(body.page_id));
    }
    if ('erledigt_am' in body || 'status' in body) {
      const done = doneStatusValue(db);
      if ('erledigt_am' in body) {
        if (acceptsErledigtAm(body, done)) return body;
        delete body.erledigt_am;
      }
      if ('status' in body) {
        if (body.status === done) {
          // Naive local, space format: the archive compares it as a string against
          // datetime('now', 'localtime', …) and reports its calendar day (SRV-08, SDL-07).
          // A stamp counts only while the task is done: one left on an open task by a moved done
          // flag is not this completion.
          if (mode === 'create' || existing?.status !== done || !existing.erledigt_am) body.erledigt_am = localStamp();
        } else {
          body.erledigt_am = null;
        }
      }
    }
    return body;
  },
  // A task's subtasks follow its Bereich — every state, so a restored one comes back beside it.
  afterWrite: ({ mode, row, before }) => {
    const wrote = placeOnWrite('aufgaben')({ mode, row });
    if (mode === 'create' || row.parent_id != null) return wrote;
    const db = getDb();
    // Re-read: `placeOnWrite` may just have stored the key `row` still has as NULL.
    const { bereich_key: key } = db.prepare('SELECT bereich_key FROM tasks WHERE id = ?').get(Number(row.id)) as { bereich_key: string | null };
    if (key === before?.bereich_key) return wrote;
    db.prepare('UPDATE tasks SET bereich_key = ? WHERE parent_id = ?').run(key, Number(row.id));
    return wrote;
  },
  customList: (req, res) => {
    res.json(
      listTasks(getDb(), {
        pageIds: pagesOf(req),
        scope: scopeParam(req.query.scope),
        order: orderParam(req.query.order),
      }),
    );
  },
});

/* ---------- subtree operations ---------- */

/**
 * A task plus its live subtasks. Archived ones are included — they are live data that left the
 * default view, and leaving them behind strands them (TTU-05); trashed ones are not.
 */
function liveSubtreeIds(rootId: number): number[] {
  const kids = getDb()
    .prepare('SELECT id FROM tasks WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id')
    .all(rootId) as Array<{ id: number }>;
  return [rootId, ...kids.map((k) => k.id)];
}

/**
 * Soft-delete a task and its live subtasks as one batch — one Papierkorb entry, one restore.
 * `{deleted: false}` rather than a 404 on a no-op: `useUndoableDelete`'s `nothingDeleted()`.
 */
tasksRouter.delete('/:id/tree', (req, res) => {
  const db = getDb();
  const rootId = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NULL').get(rootId)) {
    return res.json({ ids: [], deleted: false, batch: null });
  }
  const out = transaction(db, () => {
    const batch = openBatch(db, 'tasks', rootId);
    return { ids: trashRows(db, batch, 'tasks', liveSubtreeIds(rootId)), batch: batch.id };
  })();
  res.json({ ...out, deleted: out.ids.length > 0 });
});

/**
 * The undo of a tree delete: restores the batch the posted ids went with — the one the tree
 * delete opened for exactly them. A subtask trashed on its own before stays in the Papierkorb;
 * ids that are gone or live are skipped, so an undo after a purge still works.
 */
tasksRouter.post('/:id/tree/restore', (req, res) => {
  const ids = (req.body as { ids?: unknown } | undefined)?.ids;
  const isRowId = (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0;
  if (!Array.isArray(ids) || !ids.every(isRowId)) throw new HttpError(400, 'ids must be a list of row ids');
  const db = getDb();
  const of = db.prepare('SELECT del_batch FROM tasks WHERE id = ? AND deleted_at IS NOT NULL');
  const batches = new Set<number>();
  const restored: number[] = [];
  for (const id of ids) {
    const b = (of.get(id) as { del_batch: number | null } | undefined)?.del_batch;
    if (b == null) continue;
    batches.add(b);
    restored.push(id);
  }
  transaction(db, () => {
    for (const b of batches) restoreBatch(db, b);
  })();
  res.json({ ids: restored });
});

export const eventsRouter = crudRouter({
  table: 'events',
  writable: ['page_id', 'bereich_key', 'type', 'title', 'start_at', 'end_at', 'all_day', 'location', 'notes', 'sort_order'],
  createOnly: ['page_id'],
  createOnlyMessage: MOVE_VIA_TRANSFER,
  // start_at is optional: NULL means "Datum offen" (TBD), rendered as a label client-side.
  required: ['page_id', 'type', 'title'],
  transform: (body, { mode }) => (placeItem(body, mode), body),
  afterWrite: placeOnWrite('termine'),
  customList: (req, res) => res.json(listEvents(getDb(), pagesOf(req))),
});

// "Termin duplizieren" — same page, Bereich and times, with a "(Kopie)" title suffix.
eventsRouter.post('/:id/duplicate', (req, res) => {
  const db = getDb();
  const src = db.prepare('SELECT title FROM events WHERE id = ? AND deleted_at IS NULL').get(req.params.id) as
    | { title: string }
    | undefined;
  if (!src) return res.status(404).json({ error: 'Der Termin existiert nicht mehr.' });
  const id = copyRow(db, 'events', Number(req.params.id), { title: `${src.title} (Kopie)` });
  res.status(201).json(db.prepare('SELECT * FROM events WHERE id = ?').get(id));
});
