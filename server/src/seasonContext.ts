import { AsyncLocalStorage } from 'node:async_hooks';
import type { Season } from './db';

/**
 * The request's season, carried implicitly so getDb()'s call sites stay season-blind. The store
 * survives `await`s; anything outside a request (boot warm, seed/demo, in-process check calls)
 * has none and resolves the registry default. It holds the resolved registry row, not just the
 * id, so getDb() never re-reads seasons.json within a request (PR50-09).
 *
 * Dependency-free: db.ts imports this, so it must never import db.ts at runtime (the
 * `import type` above is erased).
 */
const als = new AsyncLocalStorage<{ season: Season }>();

/** The season established by the /api middleware, or null outside a request. */
export function currentSeasonId(): number | null {
  return als.getStore()?.season.id ?? null;
}

/**
 * The registry row the /api middleware resolved, or null outside a request. `id` and `file` are
 * immutable per season, but `label` can go stale within the request — never read it off this.
 */
export function currentSeasonRef(): Season | null {
  return als.getStore()?.season ?? null;
}

export function runWithSeason<T>(season: Season, fn: () => T): T {
  return als.run({ season }, fn);
}
