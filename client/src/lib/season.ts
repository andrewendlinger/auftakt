/**
 * The window's season pin, in sessionStorage (per window, survives a reload, dies with the window);
 * http() (api/client.ts) sends it as X-Auftakt-Season. Nothing else reads the key or calls
 * api.activateSeason: switching goes through switchSeason(), and a pin whose season was deleted
 * comes back through seasonGone() → the landing page. See docs/ARCHITECTURE.md „Client contracts".
 */

// Deliberate import cycle with api/client.ts (which imports the pin accessors): both sides
// touch the other only inside function bodies, never during module evaluation.
import { api } from '../api/client';
import { postBroadcast } from './broadcast';

/**
 * Also read by `windowSeason()` in `electron/main.ts` via `executeJavaScript`, across a boundary no
 * typecheck spans — grep is the whole coupling. Renamed here alone, a destructive menu import goes
 * to the default season while the confirmation names the window's (PR50-10).
 */
const KEY = 'auftakt-season';
/** Relay for the „Saison wurde gelöscht" toast — a toast cannot survive the reload. */
const GONE_KEY = 'auftakt-season-gone';

function storage(): Storage | null {
  // Absent in node-env unit tests that transitively import this module; try/catch for the
  // (configurable) browser states where touching sessionStorage itself throws.
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The pinned season id, or null when unpinned (garbage tolerated as unpinned). */
export function getWindowSeason(): number | null {
  const raw = storage()?.getItem(KEY);
  if (!raw) return null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function setWindowSeason(id: number): void {
  storage()?.setItem(KEY, String(id));
}

export function clearWindowSeason(): void {
  storage()?.removeItem(KEY);
}

/**
 * Adopt the server's echo, only when unpinned: a fresh window's first response pins it without an
 * extra request. If another window moves the default mid-burst, the first echo to land wins and the
 * blanket invalidate refetches under it (PR50-08). Once pinned, echoes must not overwrite a switch
 * in flight.
 */
export function pinFromResponse(header: string | null): void {
  if (header === null || getWindowSeason() !== null) return;
  const id = Number(header);
  if (Number.isInteger(id) && id > 0) setWindowSeason(id);
}

/**
 * Set by seasonGone() in the document it is leaving; module state, so the reloaded document starts
 * false. sessionStorage is shared by both documents, so it cannot tell them apart.
 */
let leaving = false;

/**
 * This window's season no longer exists (a 410 — deleted, possibly from another window):
 * drop the pin, leave the toast relay flag and start over on the landing page, where the
 * next requests resolve the default season.
 */
export function seasonGone(): void {
  const s = storage();
  // A dashboard refetches ~10 queries at once, so the 410s land as a burst and every one
  // of them calls this; the flag makes the burst one reload instead of a navigation storm.
  if (s?.getItem(GONE_KEY)) return;
  clearWindowSeason();
  s?.setItem(GONE_KEY, '1');
  leaving = true;
  window.location.replace('#/saisons');
  window.location.reload();
}

/**
 * Read-and-clear the relay flag; true exactly once after a seasonGone() reload — never in the
 * document seasonGone() just left, where the hash change mounts LandingPage a beat before the
 * reload and would spend the flag (an effect-flush race that sometimes swallowed the toast).
 */
export function consumeSeasonGone(): boolean {
  if (leaving) return false;
  const s = storage();
  if (!s?.getItem(GONE_KEY)) return false;
  s.removeItem(GONE_KEY);
  return true;
}

/**
 * The whole database changed — reload at the season's root page so every view refetches against
 * the new season; the server keeps running. `replace`, not assigning `location.hash`, which pushes a history
 * entry: one Back then re-resolved the old deep link against the new database (SHL-09). Both calls
 * are needed — replacing a hash-only URL does not reload.
 */
export function reloadToDashboard(): void {
  // Never over a recovery: seasonGone() has sent this document to the landing page, and replacing
  // that left the relay flag unconsumed and later 410s swallowed by the burst guard (PR50-01).
  if (leaving) return;
  window.location.replace('#/');
  window.location.reload();
}

/**
 * Switch THIS window to another season — the only legal way from the client. Other windows keep
 * their pins and are only nudged to refresh their season lists. The reload is mandatory: a fresh
 * document means a fresh QueryClient, so per-window caches need no season-prefixed keys.
 */
export async function switchSeason(id: number): Promise<void> {
  setWindowSeason(id);
  // Moving the DEFAULT (new windows, headerless callers) is best-effort: the pin IS the switch,
  // so a rejected activate (a server mid-restart) must not block it. Awaited, because the
  // reload would cancel the fetch.
  try {
    await api.activateSeason(id);
  } catch {
    /* keep the local switch */
  }
  // Unless a 410 landed meanwhile (this activate's, or a racing query's): seasonGone() is already
  // heading for the landing page, and a broadcast plus a dashboard reload would talk over that recovery
  // (PR50-01). Keyed on the recovery, because the 410 need not be ours.
  if (leaving) return;
  // Other windows refresh their ['seasons'] markers (the default moved); their pins stay.
  postBroadcast({ v: 1, type: 'invalidate' });
  reloadToDashboard();
}
