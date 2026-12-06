import { Router, type RequestHandler } from 'express';
import { getDb } from '../db';
import { HttpError } from './query';
import { transaction, type SqlValue } from './sqlite';

type Body = Record<string, unknown>;
type Row = Record<string, unknown>;

export interface CrudOptions {
  table: string;
  /** Columns a client is allowed to set. */
  writable: string[];
  /** Columns that must be present & non-empty on create. */
  required?: string[];
  /** Query params (?x=) that become equality filters on the default list. */
  filters?: string[];
  /** The owning row, for a table that reaches its parent by one FK — see `parentTrashed` below. */
  parent?: { table: string; column: string };
  /** ORDER BY clause for the default list (without the keyword). */
  order?: string;
  /** Columns stored as JSON text; object/array values are stringified. */
  jsonColumns?: string[];
  /** Adjust the payload before write (e.g. derive erledigt_am from status). */
  transform?: (body: Body, ctx: { mode: 'create' | 'update'; existing?: Row }) => Body;
  /** Replace the default list handler (used for denormalised joins). */
  customList?: RequestHandler;
}

function pick(src: Body, keys: string[]): Body {
  const out: Body = {};
  for (const k of keys) if (k in src) out[k] = src[k];
  return out;
}

/**
 * Columns with SQLite's NUMERIC or INTEGER affinity, per table: the ones that store numeric-looking
 * text as a number. SQLite's rule — a type containing INT is INTEGER; else CHAR, CLOB or TEXT is
 * TEXT, BLOB or none is BLOB, REAL, FLOA or DOUB is REAL; anything else NUMERIC.
 */
const numericColumns = new Map<string, Set<string>>();

function numericColumnsOf(table: string): Set<string> {
  let cols = numericColumns.get(table);
  if (!cols) {
    const info = getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string }>;
    cols = new Set(
      info.filter((c) => /INT/i.test(c.type) || !/CHAR|CLOB|TEXT|BLOB|REAL|FLOA|DOUB|^$/i.test(c.type)).map((c) => c.name),
    );
    numericColumns.set(table, cols);
  }
  return cols;
}

function coerce(v: unknown, numericColumn: boolean): SqlValue {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === undefined) return null;
  // A nested object or array in a non-JSON column. better-sqlite3 refused it with a TypeError;
  // node:sqlite reads an object in *first* position as a named-parameter map instead, binds
  // nothing for it and shifts every later value one placeholder left — `{"name": [], "notes":
  // "x"}` would store an artist called „x". Refuse it the way the old driver did.
  if (typeof v === 'object' && v !== null && !ArrayBuffer.isView(v)) {
    throw new TypeError('SQLite can only bind numbers, strings, bigints, buffers, and null');
  }
  // An integer beyond 2^53 is stored as INTEGER (a numeric column turns text like "1e18" into
  // one too), and node:sqlite refuses to *read* it back — better-sqlite3 lost precision instead.
  // Stored once, every list holding the row would answer 500, with no way to repair it in the UI.
  const n = typeof v === 'number' ? v : numericColumn && typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (Number.isInteger(n) && !Number.isSafeInteger(n)) {
    throw new HttpError(400, 'Die Zahl ist zu groß.');
  }
  return v as SqlValue;
}

function applyJson(body: Body, jsonColumns: string[]): void {
  for (const c of jsonColumns) {
    if (c in body && body[c] !== null && typeof body[c] === 'object') {
      body[c] = JSON.stringify(body[c]);
    }
  }
}

function one(table: string, id: unknown): Row | undefined {
  return getDb().prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id as SqlValue) as Row | undefined;
}

/** `#rgb` / `#rrggbb`, with the `#` optional — exactly what hexToRgb (client/src/lib/colors.ts) parses. */
const HEX_COLOR = /^#?(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * Refuse a `color` that is not a hex value, on every table that has one.
 *
 * `hexToRgb` already falls back to mid grey rather than parsing `„rot"` as black (CCL-12), which
 * covers `withAlpha`/`projectShade`/`luminance`. But `artist.color` is *also* interpolated
 * straight into `style={{ background }}` in places, and there a non-hex value is simply an
 * invalid CSS declaration: no fallback, nothing painted. Guarding the render path row by row
 * chases the symptom; the value should never reach storage.
 *
 * Server-side, so it holds for any programmatic or future API caller too — none of those go
 * through the client's colour picker. Empty and null stay legal: that is how a colour is cleared.
 *
 * Deliberately not retroactive. Existing rows may already hold a bad value (a CSV cell reading
 * „rot" is where CCL-12 came from), and rejecting those on read would break pages that render
 * fine today — hexToRgb's fallback stays the guard for stored data.
 */
function checkColor(body: Body): void {
  const v = body.color;
  if (v === undefined || v === null || v === '') return;
  if (typeof v !== 'string' || !HEX_COLOR.test(v.trim())) {
    throw new HttpError(400, 'Farbe muss ein Hex-Wert sein, z. B. #4f46e5.');
  }
}

export function crudRouter(opts: CrudOptions): Router {
  const {
    table,
    writable,
    required = [],
    filters = [],
    parent,
    order,
    jsonColumns = [],
    transform,
    customList,
  } = opts;
  const r = Router();

  // Keyed off the allowlist, like the /reorder mount below: a sixth table that makes `color`
  // client-writable is validated by construction, with nothing to remember to add here.
  const validatesColor = writable.includes('color');

  /*
   * `parentLive` (lib/queries.ts), for a table that reaches its owner by a single foreign key
   * instead of the `parentJoins` pair.
   *
   * A soft delete stamps one row, so a child of a trashed parent still reads `deleted_at IS NULL`
   * and an unqualified list keeps serving it. Tasks and events leave the live lists with their
   * parent (SDL-03); projects did not, because they find their artist without a join. The result
   * was a project page that rendered — its own row is live — with no artist name and an empty task
   * table, for a project that search, „Verschieben" and the artist page all hide (WP-34).
   *
   * A NULL foreign key is *no* parent rather than a dead one, matching `parentLive`: that is what
   * keeps unowned rows visible on the tables where the FK is optional.
   *
   * **Reads only, deliberately.** PATCH/DELETE/restore stay reachable on a hidden row: restoring
   * the parent has to bring the child back exactly as it was, and `purgeExpired` still counts it
   * as a live reference that keeps the parent from being destroyed (SDL-01). Nothing in the UI can
   * reach the writes anyway once GET is a 404.
   */
  const parentLive = parent
    ? `(${table}.${parent.column} IS NULL OR EXISTS (SELECT 1 FROM ${parent.table} pl` +
      ` WHERE pl.id = ${table}.${parent.column} AND pl.deleted_at IS NULL))`
    : null;

  const parentTrashed = (row: Row): boolean => {
    if (!parent) return false;
    const fk = row[parent.column];
    if (fk === null || fk === undefined) return false;
    const live = getDb()
      .prepare(`SELECT 1 FROM ${parent.table} WHERE id = ? AND deleted_at IS NULL`)
      .get(fk as SqlValue);
    return live === undefined;
  };

  const defaultList: RequestHandler = (req, res) => {
    const db = getDb();
    const where = ['deleted_at IS NULL'];
    if (parentLive) where.push(parentLive);
    const params: SqlValue[] = [];
    for (const f of filters) {
      const val = req.query[f];
      // An empty value means "no filter", exactly as numParam (lib/query.ts) reads it. Binding
      // col = '' instead made INTEGER affinity coerce it to 0, so `?artist_id=` matched no rows
      // and the page rendered empty, while the numParam-based task/event routes returned
      // everything for the same request (SDL-09).
      if (val === undefined || val === '') continue;
      // A repeated (?f=1&f=2 → array) or nested (?f[x]= → object) param can't be an equality
      // filter — bind only a scalar, 400 otherwise (previously threw a 500 in better-sqlite3).
      if (typeof val !== 'string') throw new HttpError(400, 'Ungültiger Filterparameter');
      where.push(`${f} = ?`);
      params.push(val);
    }
    const orderBy = order ? ` ORDER BY ${order}` : '';
    const rows = db
      .prepare(`SELECT * FROM ${table} WHERE ${where.join(' AND ')}${orderBy}`)
      .all(...params);
    res.json(rows);
  };

  // Batch manual ordering: one request per drag instead of N patches, and atomic — a partial
  // apply would leave two rows sharing an ordinal. Only offered where `sort_order` is already
  // client-writable, so the allowlist stays the single authority on what a client may set.
  if (writable.includes('sort_order')) {
    r.post('/reorder', (req, res) => {
      const ids = (req.body as { ids?: unknown } | undefined)?.ids;
      // Number.isInteger(Number(id)) accepted '', null, false and whitespace-padded strings —
      // all coerce to 0, so a blank entry from a client bug passed validation, ran
      // `WHERE id = 0`, matched no row, and the endpoint still reported ok (SDL-08). Require a
      // real row id; every caller maps over rows it just rendered, so ids are always numbers.
      const isRowId = (id: unknown): id is number =>
        typeof id === 'number' && Number.isInteger(id) && id > 0;
      if (!Array.isArray(ids) || !ids.every(isRowId)) {
        return res.status(400).json({ error: 'ids must be a list of row ids' });
      }
      const db = getDb();
      // The one write in this file that deliberately leaves `updated_at` alone: a sort position
      // is not a content edit. Callers renumber a whole sibling group per drag, so stamping it
      // rewrote „Zuletzt bearbeitet" on every row the user did *not* touch — drag the last of 20
      // tasks up one slot and all 20 read today's date, a `{id:'updated'}` sort rule collapses to
      // one equal-rank block, and the real edit history is gone and not undoable (TTU-06).
      const stmt = db.prepare(
        `UPDATE ${table} SET sort_order = ? WHERE id = ? AND deleted_at IS NULL`,
      );
      transaction(db, () => {
        let changed = 0;
        ids.forEach((id, i) => {
          changed += Number(stmt.run(i, id).changes);
        });
        // A stale or since-deleted id matched nothing, so the order the client believes it saved
        // is not the order on disk. Roll the batch back rather than commit half of it — callers
        // send one sibling group per drag, so a partial apply leaves two rows sharing an ordinal.
        if (changed !== ids.length) {
          throw new HttpError(409, 'Reihenfolge konnte nicht gespeichert werden.');
        }
      })();
      res.json({ ok: true, count: ids.length });
    });
  }

  r.get('/', customList ?? defaultList);

  r.get('/:id', (req, res) => {
    const row = one(table, req.params.id);
    if (!row || row.deleted_at || parentTrashed(row)) {
      return res.status(404).json({ error: 'not found' });
    }
    res.json(row);
  });

  r.post('/', (req, res) => {
    const db = getDb();
    let body = pick((req.body ?? {}) as Body, writable);
    if (transform) body = transform(body, { mode: 'create' });
    if (validatesColor) checkColor(body);
    applyJson(body, jsonColumns);
    for (const key of required) {
      if (body[key] === undefined || body[key] === null || body[key] === '') {
        return res.status(400).json({ error: `${key} is required` });
      }
    }
    const cols = Object.keys(body);
    if (cols.length === 0) return res.status(400).json({ error: 'no fields to insert' });
    // Stamp created_at/updated_at here rather than leaving them to the column DEFAULT: SQLite
    // cannot alter a DEFAULT in place, so a database created before FIX-06 still carries
    // `datetime('now')` (UTC) on every table and would keep writing UTC forever. Neither column
    // is in `writable`, so this stays server-controlled the way derived fields must be.
    const stamped = [...cols, 'created_at', 'updated_at'];
    const values = [...cols.map(() => '?'), "datetime('now', 'localtime')", "datetime('now', 'localtime')"];
    const sql = `INSERT INTO ${table} (${stamped.join(', ')}) VALUES (${values.join(', ')})`;
    const numeric = numericColumnsOf(table);
    const info = db.prepare(sql).run(...cols.map((c) => coerce(body[c], numeric.has(c))));
    res.status(201).json(one(table, info.lastInsertRowid));
  });

  r.patch('/:id', (req, res) => {
    const db = getDb();
    const existing = one(table, req.params.id);
    if (!existing || existing.deleted_at) return res.status(404).json({ error: 'not found' });
    let body = pick((req.body ?? {}) as Body, writable);
    if (transform) body = transform(body, { mode: 'update', existing });
    if (validatesColor) checkColor(body);
    applyJson(body, jsonColumns);
    // A partial update may omit a required field, but must not blank one it does send
    // (e.g. an empty task title). Only keys present in the payload are checked.
    for (const key of required) {
      if (key in body && (body[key] === undefined || body[key] === null || body[key] === '')) {
        return res.status(400).json({ error: `${key} is required` });
      }
    }
    const cols = Object.keys(body);
    if (cols.length > 0) {
      const setClause = cols.map((c) => `${c} = ?`).join(', ');
      const numeric = numericColumnsOf(table);
      db.prepare(`UPDATE ${table} SET ${setClause}, updated_at = datetime('now', 'localtime') WHERE id = ?`).run(
        ...cols.map((c) => coerce(body[c], numeric.has(c))),
        req.params.id,
      );
    }
    res.json(one(table, req.params.id));
  });

  r.delete('/:id', (req, res) => {
    const info = getDb()
      .prepare(
        `UPDATE ${table} SET deleted_at = datetime('now', 'localtime'), updated_at = datetime('now', 'localtime') WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(req.params.id);
    res.json({ id: Number(req.params.id), deleted: info.changes > 0 });
  });

  r.post('/:id/restore', (req, res) => {
    // changes === 0 means the id doesn't exist (e.g. hard-purged since deletion) — 404
    // instead of a misleading 200 with a null body.
    const info = getDb()
      .prepare(`UPDATE ${table} SET deleted_at = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?`)
      .run(req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'not found' });
    res.json(one(table, req.params.id));
  });

  return r;
}
