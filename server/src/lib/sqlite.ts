import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { resolve } from 'node:path';

/**
 * The one door to SQLite: Node's built-in `node:sqlite` (`DatabaseSync`), plus the four things
 * better-sqlite3 used to provide on top of the raw API — and nothing more. Everything else
 * (`prepare`, `exec`, `run`/`get`/`all`, `close`) is called on the `DatabaseSync` directly, so
 * the hot path has no wrapper in it.
 *
 * Pure by construction — no file, no registry, no import of `../db` — so the check scripts' own
 * copy (`scripts/lib/sqlite.mjs`) can stay a line-for-line mirror.
 */

export type Database = DatabaseSync;
export type Statement = StatementSync;
/** What a statement accepts as a bound parameter. Unlike better-sqlite3, `undefined` is not one: it throws. */
export type SqlValue = SQLInputValue;

/**
 * better-sqlite3's default busy timeout. node:sqlite's is 0, which turns every brief overlap of
 * two connections on one file — the pooled handle and a raw open in `copySeasonData`,
 * `snapshotDb` or `withSeasonDb`, or a check script reading beside the server — into an
 * immediate SQLITE_BUSY instead of a short wait.
 */
const BUSY_TIMEOUT_MS = 5000;

/** The path each handle was opened with, resolved but *not* realpath'd — see `dbPath`. */
const paths = new WeakMap<DatabaseSync, string>();

/**
 * Open a database file with better-sqlite3's defaults: 5 s busy timeout, foreign keys on,
 * double-quoted string literals off (node:sqlite's own defaults for the last two). Like
 * `new Database(path)`, a read-write open creates a missing file; a read-only one throws.
 *
 * node:sqlite also enables SQLITE_DBCONFIG_DEFENSIVE by default (since v24.14), which
 * better-sqlite3 never did. It only refuses `writable_schema`, `journal_mode = OFF` and similar
 * deliberate-corruption features, none of which this codebase uses, so it is kept.
 */
export function openDb(path: string, opts: { readonly?: boolean } = {}): Database {
  const db = new DatabaseSync(path, { readOnly: opts.readonly ?? false, timeout: BUSY_TIMEOUT_MS });
  paths.set(db, resolve(path));
  return db;
}

/**
 * The file a handle was opened on, as given (resolved). Not `db.location()`: SQLite reports the
 * realpath there, so on macOS a data dir under `/var/folders/…` comes back as
 * `/private/var/folders/…` and never compares equal to the path the registry builds.
 */
export function dbPath(db: Database): string | undefined {
  return paths.get(db);
}

/**
 * better-sqlite3's `db.pragma(source, { simple })`: `PRAGMA <source>` as a statement, answering
 * every row, or with `simple` the first column of the first row.
 */
export function pragma(db: Database, source: string, opts: { simple?: boolean } = {}): unknown {
  const stmt = db.prepare(`PRAGMA ${source}`);
  if (!opts.simple) return stmt.all();
  stmt.setReturnArrays(true);
  return (stmt.get() as unknown as unknown[] | undefined)?.[0];
}

interface TxStatements {
  begin: StatementSync;
  commit: StatementSync;
  rollback: StatementSync;
  savepoint: StatementSync;
  release: StatementSync;
  rollbackTo: StatementSync;
}

/** Per connection, so no statement outlives the handle it was compiled against. */
const txStatements = new WeakMap<DatabaseSync, TxStatements>();

function txFor(db: Database): TxStatements {
  let s = txStatements.get(db);
  if (!s) {
    // One fixed savepoint name at every depth, as better-sqlite3 does: RELEASE / ROLLBACK TO
    // address the innermost savepoint of that name, so nesting needs no counter.
    const sp = '"_auftakt_tx"';
    s = {
      begin: db.prepare('BEGIN'),
      commit: db.prepare('COMMIT'),
      rollback: db.prepare('ROLLBACK'),
      savepoint: db.prepare(`SAVEPOINT ${sp}`),
      release: db.prepare(`RELEASE ${sp}`),
      rollbackTo: db.prepare(`ROLLBACK TO ${sp}`),
    };
    txStatements.set(db, s);
  }
  return s;
}

/**
 * better-sqlite3's `db.transaction(fn)`, with its exact semantics: the returned function runs
 * `fn` inside BEGIN…COMMIT, or — when the connection is already inside a transaction — inside a
 * SAVEPOINT…RELEASE, so a nested call commits or rolls back only its own part. A throw (including
 * a failing COMMIT, e.g. a deferred FK violation) rolls back and rethrows, but only while SQLite
 * still holds the transaction open; some errors end it on their own. `fn` must be synchronous.
 */
export function transaction<A extends unknown[], R>(db: Database, fn: (...args: A) => R): (...args: A) => R {
  return (...args: A): R => {
    const s = txFor(db);
    const nested = db.isTransaction;
    (nested ? s.savepoint : s.begin).run();
    try {
      const result = fn(...args);
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new TypeError('Transaction function cannot return a promise');
      }
      (nested ? s.release : s.commit).run();
      return result;
    } catch (err) {
      if (db.isTransaction) {
        if (nested) {
          s.rollbackTo.run();
          s.release.run();
        } else {
          s.rollback.run();
        }
      }
      throw err;
    }
  };
}

/** Extended result codes of the SQLITE_CONSTRAINT family, by better-sqlite3's names for them. */
const CONSTRAINT_CODES: Record<number, string> = {
  19: 'SQLITE_CONSTRAINT',
  275: 'SQLITE_CONSTRAINT_CHECK',
  531: 'SQLITE_CONSTRAINT_COMMITHOOK',
  787: 'SQLITE_CONSTRAINT_FOREIGNKEY',
  1043: 'SQLITE_CONSTRAINT_FUNCTION',
  1299: 'SQLITE_CONSTRAINT_NOTNULL',
  1555: 'SQLITE_CONSTRAINT_PRIMARYKEY',
  1811: 'SQLITE_CONSTRAINT_TRIGGER',
  2067: 'SQLITE_CONSTRAINT_UNIQUE',
  2323: 'SQLITE_CONSTRAINT_VTAB',
  2579: 'SQLITE_CONSTRAINT_ROWID',
  2835: 'SQLITE_CONSTRAINT_PINNED',
  3091: 'SQLITE_CONSTRAINT_DATATYPE',
};

/**
 * The better-sqlite3-style code (`SQLITE_CONSTRAINT_CHECK`, …) of a constraint violation, or
 * undefined for anything else. node:sqlite throws a plain Error with `code: 'ERR_SQLITE_ERROR'`
 * and the numeric extended result code in `errcode`; the primary code is its low byte.
 */
export function constraintCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; errcode?: unknown } | null;
  if (e?.code !== 'ERR_SQLITE_ERROR' || typeof e.errcode !== 'number') return undefined;
  if ((e.errcode & 0xff) !== 19) return undefined;
  return CONSTRAINT_CODES[e.errcode] ?? 'SQLITE_CONSTRAINT';
}
