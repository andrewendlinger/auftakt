// The gates' raw door into a season file: a plain-JS mirror of two helpers in
// `server/src/lib/sqlite.ts`, with the server's `openDb` defaults so a gate waits on a lock the
// way the server's own second connections do.
import { DatabaseSync } from 'node:sqlite';

/**
 * better-sqlite3's `new Database(path, { readonly })` on node:sqlite. Typed `any`: the gates read
 * rows by shape, and one passes a path out of a fixture object built up from `{}`.
 * @param {any} path
 * @param {{ readonly?: boolean }} [opts]
 * @returns {any}
 */
export function openDb(path, opts = {}) {
  return new DatabaseSync(path, { readOnly: opts.readonly ?? false, timeout: 5000 });
}

/**
 * better-sqlite3's `db.pragma(source, { simple })`.
 * @param {DatabaseSync} db
 * @param {string} source
 * @param {{ simple?: boolean }} [opts]
 * @returns {any}
 */
export function pragma(db, source, opts = {}) {
  const stmt = db.prepare(`PRAGMA ${source}`);
  if (!opts.simple) return stmt.all();
  stmt.setReturnArrays(true);
  return /** @type {unknown[] | undefined} */ (/** @type {unknown} */ (stmt.get()))?.[0];
}
