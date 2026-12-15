import { useCallback, useEffect, useMemo, useRef } from 'react';
import { keepPreviousData, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, inSeason, surfaces, type TransferBody } from './api/client';
import type {
  AcrossResult,
  Bereich,
  Contact,
  ContentKind,
  CustomColumn,
  EventItem,
  CustomColumnOption,
  ID,
  LabelOverride,
  LandingContent,
  LandingDocInput,
  LandingPatch,
  LinkItem,
  OptionUsage,
  PageType,
  Settings,
  SettingsArrayKey,
  SettingsArrayValue,
  Task,
  TaskSortRule,
  TransferInclude,
  TransferWhat,
  WritableSettings,
} from './api/types';
import { buildTree, type PageTree } from './lib/pageTree';
import { createdNote, planTransfers, type TransferPayload } from './lib/transfer';
import { partialNote, registerTransfer, tokensOf, type TransferRun } from './lib/transferUndo';
import { postBroadcast } from './lib/broadcast';
import { retryOnConflict } from './lib/conflict';
import { errorMessage } from './lib/errors';
import { pendingKey, settlePending, trackPending } from './lib/pending';
import { LABEL_DEFAULTS, labelText, resolveLabels, type LabelKey } from './lib/labels';
import { parseLayout } from './lib/bereiche';
import { getWindowSeason } from './lib/season';
import { normalizeEventTypeOptions, normalizeSelectOptions } from './lib/selectOptions';
import {
  ALL_METRICS,
  DEFAULT_ATTENTION_DAYS,
  DEFAULT_METRICS,
  type TaskMetric,
} from './lib/taskStats';
import { useToast } from './components/Toast';
import { useUndo } from './components/UndoProvider';
import type { Page, PagePlace, TemplateAdoption, TreePage } from './api/types';
import { adoptionMessage, sameList } from './lib/arrange';
import { KIND_OF_ITEM, type ItemKind } from './lib/dragPayload';
import { queueWrite } from './lib/pending';

/**
 * Every hook in this file that hands back a *function* wraps it in `useCallback`.
 *
 * That is a correctness requirement, not a micro-optimisation. A fresh arrow per render
 * propagates: `TaskTable`'s `commit`/`commitCustom`/`requestDelete` are `useCallback`s that
 * depend on these, so an unstable value here invalidates them, which invalidates the `columns`
 * memo, which hands React a new component *type* for every cell — and React answers that by
 * unmounting and remounting every cell subtree in the table. Measured on the demo season: one
 * „＋ Unteraufgabe" click, which changes no data at all, remounted all 60 data cells, and a
 * background refetch destroyed an open Titel editor together with the text being typed into it
 * (removing a focused node fires no blur, so nothing committed it) — TTU-12, TTU-38.
 *
 * The consumers do their half (`useCallback`/`useMemo` with honest dep lists); this file has to
 * do the other half or theirs is inert.
 */

/**
 * The dataset is tiny and local, so invalidating everything on write is simplest and instant.
 * The write is also broadcast to every other window (the listener in main.tsx invalidates
 * there) — a write path that bypasses this hook opts out of cross-window freshness, which is
 * the second reason every write goes through it.
 */
export function useInvalidateAll(): () => Promise<void> {
  const qc = useQueryClient();
  return useCallback(() => {
    postBroadcast({ v: 1, type: 'invalidate' });
    return qc.invalidateQueries();
  }, [qc]);
}

/**
 * `useInvalidateAll` minus a row that just left (a delete, a move into another season): its own
 * queries go stale but are not asked for again — see `useUndoableDelete` for why. Broadcast all
 * the same; the other windows have no such row on screen.
 */
async function invalidateAllBut(qc: QueryClient, gone: readonly unknown[]): Promise<void> {
  postBroadcast({ v: 1, type: 'invalidate' });
  const isGone = (key: readonly unknown[]) => gone.every((part, i) => Object.is(key[i], part));
  await qc.invalidateQueries({ queryKey: [...gone], refetchType: 'none' });
  await qc.invalidateQueries({ predicate: (q) => !isGone(q.queryKey) });
}

/**
 * A refresh that actually goes to the server. **Reach for this, not `ensureQueryData`, wherever a
 * store is about to be read and then written back.**
 *
 * `ensureQueryData` hands back whatever is cached whenever an entry exists — `revalidateIfStale`
 * is off by default and `staleTime` does not enter into it. That is enough for the hole it was
 * added for (react-query drops a query `gcTime` after its last observer unmounts, five minutes,
 * and an undo pressed from another screen then reads the miss as an empty store), but it cannot
 * see what another *window* wrote, and the landing content is on `#/` in every one of them. Two
 * windows computing an array from the same cached read overwrote each other silently, with no
 * Papierkorb behind seasons.json (WP-53).
 *
 * `staleTime: 0` overrides the client-wide five seconds for this call only, so the request is
 * unconditional rather than „unless it looks recent enough".
 *
 * It also **rejects** where a warm-cache `ensureQueryData` could not, and that is wanted: the
 * throw lands before anything is written, so a failed refresh leaves the store untouched. An undo
 * that reports a failure beats one that writes a stale array over the truth.
 *
 * The `settlePending` wait is the other half of asking for real. A GET is authoritative about
 * other windows and *behind* on this one: `useSettingsArray.write` publishes its array before
 * awaiting the PATCH, so a refresh fired inside that gap would read the pre-write state over the
 * optimistic value — and `removalUndoEntry.revert` refreshes and then looks for the tombstone it
 * just wrote. See `lib/pending.ts`; the landing needs none of this, since its generation makes
 * the server authoritative about every window including this one.
 */
export function refetchNow<T>(
  qc: QueryClient,
  queryKey: QueryKey,
  queryFn: () => Promise<T>,
): Promise<T> {
  return settlePending(pendingKey(queryKey as readonly unknown[])).then(() =>
    qc.fetchQuery({ queryKey, queryFn, staleTime: 0 }),
  );
}

/**
 * Report a rejected call as a German toast. `errorMessage` decides the wording — the German
 * sentence leads, an ApiError's server text follows in parentheses.
 */
export function useErrorToast(): (err: unknown, fallback: string) => void {
  const toast = useToast();
  return useCallback(
    (err: unknown, fallback: string) => toast.show({ message: errorMessage(err, fallback) }),
    [toast],
  );
}

/**
 * Commit an open inline editor when it is unmounted.
 *
 * `onBlur` cannot carry this on its own. React delegates focus events at the root container, and
 * a node that is already detached never reaches the component's handler — the native `blur` does
 * fire on the removed element, but `onBlur` does not run, so anything that unmounts an editor
 * mid-edit discarded whatever had been typed, silently and with no way back (TTU-38). Verified
 * both ways on the demo season: with the editor open and text typed, a history-back navigation
 * lost it before this hook and persists it after.
 *
 * Stabilising the task table's column defs (TTU-12) removed the everyday cause — a re-render no
 * longer remounts the cell — but a column being disabled, the row leaving the list or a
 * navigation still unmount it, and those are exactly the moments a user has text in flight. The
 * same exposure applies to every inline editor on a page, which is why this lives here rather
 * than inside `TaskTable`.
 *
 * `active` is the editor's own „am I open" flag, and blur closes the editor before this can run,
 * so the two paths can never both write. Under StrictMode the mount-time cleanup finds
 * `active === false` and does nothing.
 */
export function useCommitOnUnmount(active: boolean, commit: () => void): void {
  const latest = useRef({ active, commit });
  latest.current = { active, commit };
  useEffect(
    () => () => {
      if (latest.current.active) latest.current.commit();
    },
    [],
  );
}

/**
 * Run a write and report a rejection instead of letting it vanish. **The designated catch →
 * toast path for every write in the client** — reach for this rather than a hand-written
 * try/catch, so the wording and the "did it actually happen" question stay answered in one
 * place.
 *
 * Returns whether the call resolved, because "report it" is rarely the whole job: a caller
 * that closes a dialog, clears a draft or shows a success toast has to do that *only* on the
 * resolved path, or a failure still reads as success (PGS-07, PGS-09).
 *
 *     const guard = useGuardedAction();
 *     if (await guard('Speichern fehlgeschlagen.', () => api.tasks.update(id, patch))) close();
 */
export function useGuardedAction(): (
  fallback: string,
  run: () => Promise<unknown>,
) => Promise<boolean> {
  const report = useErrorToast();
  return useCallback(
    async (fallback: string, run: () => Promise<unknown>) => {
      try {
        await run();
        return true;
      } catch (err) {
        report(err, fallback);
        return false;
      }
    },
    [report],
  );
}

export function useSettings() {
  return useQuery({ queryKey: ['settings'], queryFn: api.getSettings });
}

/**
 * The seasons.json registry — the season list, which one is active, and the renameable term.
 *
 * The single reader of `['seasons']`, the way `useSettings` is the single reader of
 * `['settings']`. The same `useQuery` literal used to be written out in six places, so giving
 * the query a `staleTime`, a `select` or a `placeholderData` — to stop the switcher flashing
 * during season activation, say — meant finding and editing all six, and missing one left that
 * component on the old behaviour (CCL-28). Returns the whole result, since the landing page
 * needs `isLoading`/`isError`/`refetch` and not just the data.
 */
export function useSeasons() {
  return useQuery({ queryKey: ['seasons'], queryFn: api.seasons });
}

/**
 * The season THIS WINDOW shows: the sessionStorage pin, with the registry default as the
 * pre-pin fallback (a fresh window's requests resolve the default until the first response
 * echo pins it, so the fallback names the same season). The pin only ever changes together
 * with a full document reload (switchSeason, seasonGone), so reading it during render
 * cannot go stale.
 */
export function useCurrentSeasonId(): number | undefined {
  const { data } = useSeasons();
  return getWindowSeason() ?? data?.activeId;
}

/**
 * The user-renameable word for a season („Saison"/„Saisons" by default, e.g. „Jahr"/
 * „Jahre"). Stored in the seasons.json registry — app-global, not per season — and
 * rides on the ['seasons'] query the header switcher already fetches on every page.
 */
export function useSeasonTerm(): { singular: string; plural: string } {
  const { data } = useSeasons();
  return {
    singular: data?.terms?.season?.trim() || 'Saison',
    plural: data?.terms?.seasonPlural?.trim() || 'Saisons',
  };
}

/**
 * The event-type / page-status options as coloured `{ value, label, color }[]`, normalising
 * the legacy plain-string form so every read site gets the same shape. This is the single
 * boundary where the two settings are parsed — consumers never touch the raw setting.
 */
export function useEventTypeOptions(): CustomColumnOption[] {
  const { data } = useSettings();
  return useMemo(() => normalizeEventTypeOptions(data?.event_types), [data?.event_types]);
}

export function usePageStatusOptions(): CustomColumnOption[] {
  const { data } = useSettings();
  return useMemo(() => normalizeSelectOptions(data?.page_statuses), [data?.page_statuses]);
}

/**
 * Every task column of the season — the built-ins plus the user's own. v2 has no per-page
 * columns, so this list is the whole answer for every table: keys, names, options, `enabled`.
 */
export function useTaskColumns(): CustomColumn[] {
  const { data = [] } = useQuery({
    queryKey: ['customColumns'],
    queryFn: () => api.customColumns.list(),
  });
  return data;
}

/**
 * Every task in the season, live **and** archived (`scope: 'all'`) — what the subtask tree needs,
 * because a child done longer ago than `ARCHIVE_AFTER_DAYS` is missing from a `live` list and a
 * subtree delete derived from that list would strand it (TTU-05). The overview numbers come from
 * `/api/dashboard` and never from here.
 */
export function useAllTasks(): { tasks: Task[]; loaded: boolean } {
  const { data = [], isSuccess } = useQuery({
    queryKey: ['tasks', 'scope-all'],
    queryFn: () => api.tasks.list({ scope: 'all' }),
  });
  return { tasks: data, loaded: isSuccess };
}

/**
 * How many rows still hold each option value. The single boundary for the "still in use" delete
 * guards, replacing the per-page tallies built from live-only lists — those could not see
 * soft-deleted rows (PGS-02) or tasks moved to another page (TTU-10), which is exactly the data
 * a delete would orphan. `ready` is false while the query is in flight so callers can gate the
 * save rather than let an empty map read as "unused".
 */
export function useOptionUsage(): { usage: OptionUsage | undefined; ready: boolean } {
  const { data, isSuccess } = useQuery({ queryKey: ['usage'], queryFn: api.usage });
  return { usage: data, ready: isSuccess };
}

/** Link categories (WP-P). Unset parses to `[]` — the LinkList then renders flat, no groups. */
export function useLinkCategoryOptions(): CustomColumnOption[] {
  const { data } = useSettings();
  return useMemo(() => normalizeSelectOptions(data?.link_categories), [data?.link_categories]);
}

/**
 * The task-insight preferences as a resolved `{ metrics, windowDays }` — the single boundary where
 * `task_stats` / `attention_window_days` are parsed. An unset `task_stats` falls back to the
 * defaults; an explicitly empty array is honoured (the user turned every metric off). The window
 * is stored as a scalar string and coerced/clamped here so callers never touch the raw setting.
 */
export function useTaskStatsConfig(): { metrics: TaskMetric[]; windowDays: number } {
  const { data } = useSettings();
  return useMemo(() => {
    const raw = data?.task_stats;
    const valid = new Set<string>(ALL_METRICS.map((m) => m.key));
    const metrics = Array.isArray(raw)
      ? (raw as unknown[]).filter((k): k is TaskMetric => typeof k === 'string' && valid.has(k))
      : DEFAULT_METRICS;
    return { metrics, windowDays: windowDaysOr(data?.attention_window_days, DEFAULT_ATTENTION_DAYS) };
  }, [data?.task_stats, data?.attention_window_days]);
}

/**
 * A „Zeitfenster" setting → a usable number. Both windows are stored as scalar strings and both
 * are clamped to [1, 365] here, so a hand-edited row or a value from an older build cannot escape
 * at either end. Unset falls back — the server stores no default for either (`Number(undefined)`
 * is NaN, which takes the same branch).
 */
function windowDaysOr(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.round(n), 365) : fallback;
}

/**
 * Fallbacks for the render before `['settings']` first resolves. They match server/src/db.ts
 * and exist only so the copy never says „nach undefined Tagen" for one frame — the values the
 * user sees come from the server (PGS-24).
 */
const RETENTION_FALLBACK = { archive: 30, purge: 30 };

/**
 * How long the server keeps things, in days — `ARCHIVE_AFTER_DAYS` (a done task leaves the live
 * views) and `PURGE_AFTER_DAYS` (a trashed row is hard-deleted), spliced into the settings
 * response. The single boundary for both, so no German string states a retention policy the app
 * does not follow (PGS-24).
 */
export function useRetention(): { archiveAfterDays: number; purgeAfterDays: number } {
  const { data } = useSettings();
  return {
    archiveAfterDays: data?.archive_after_days ?? RETENTION_FALLBACK.archive,
    purgeAfterDays: data?.purge_after_days ?? RETENTION_FALLBACK.purge,
  };
}

/**
 * An array-valued setting plus the write that replaces it — for the editors that save on every
 * interaction rather than behind a „Speichern" button.
 *
 * Those editors all shared one defect: the next value is computed from the array the component
 * was rendered with, and that array is only refreshed by the invalidate → refetch round trip the
 * previous write started. A second edit issued inside that window is therefore built on the
 * pre-first-edit snapshot and silently overwrites it — rename two headings quickly and the first
 * reverts to its default (CCL-21); delete two sort rules quickly and the first one comes back
 * while the second disappears, leaving every task table ordered by something the user did not
 * choose (PGS-10). Neither reports anything: the write succeeded, it just wrote the wrong array.
 *
 * The fix is to publish the new value to the `['settings']` cache *before* awaiting the request,
 * so every reader — including a second editor the user clicks 200 ms later, in a different
 * component — computes from it. The response then replaces it with the server's own answer, and
 * a failure falls back to `invalidate()`, which refetches the truth under the toast
 * `useGuardedAction` has already shown (PGS-09).
 *
 * `parse` must be module-level (it is a dep), and must read defensively: any settings value can
 * be a hand-edited or legacy shape, and a throw here blanks the page (PGS-15).
 *
 * **Two writes, and which one a caller takes is the whole cross-window story** (WP-R5).
 * `update(fn)` computes from what the server holds and sends the generation it read, so a
 * concurrent write is merged instead of destroyed; `write(next)` posts a snapshot
 * unconditionally, last writer wins. Take `update` whenever the change is a function of the
 * stored array — which is what makes it retryable — and `write` only where the next array is
 * assembled somewhere this hook cannot re-run (a controlled editor's `onChange`).
 */
export function useSettingsArray<K extends SettingsArrayKey>(
  key: K,
  parse: (raw: unknown) => SettingsArrayValue<K>,
): {
  value: SettingsArrayValue<K>;
  /** The array as it is now, not as it was when the caller rendered — the `useLanding` twin. */
  current: () => SettingsArrayValue<K>;
  /** Re-read `['settings']` from the server first, so `current()` reads neither an eviction nor
   *  another window's leftovers. */
  refresh: () => Promise<void>;
  /**
   * Compute the next array from the one the **server** holds, and refuse to overwrite a newer
   * generation — `useLanding().update` for settings (WP-R5). Reach for this wherever the change
   * is expressible as a function of the stored array; `write` is for the editors that hand over
   * an array assembled somewhere else. `null` means „nothing to write" and skips the request.
   */
  update: (
    fn: (cur: SettingsArrayValue<K>) => SettingsArrayValue<K> | null,
  ) => Promise<boolean>;
  write: (next: SettingsArrayValue<K>) => Promise<boolean>;
} {
  const qc = useQueryClient();
  const { data } = useSettings();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const raw = data?.[key];
  const value = useMemo(() => parse(raw), [raw, parse]);
  // Same reasoning as `useLanding.current()`: an undo runs up to six seconds after the render
  // that created it, by which time `value` names an array the user has since edited. Reading
  // the cache instead is what keeps the two composable — `write` publishes there before it
  // awaits, so this also sees a write that is still in flight.
  const current = useCallback(
    () => parse(qc.getQueryData<Settings>(['settings'])?.[key]),
    [qc, key, parse],
  );
  // …and the other half of that: react-query drops a query `gcTime` after its last observer
  // unmounts (five minutes, the default — `main.tsx` sets only `staleTime`), and `current()`
  // then reads the miss as an empty array. A closure that outlives its page — the section
  // removal undo, pressed from the keyboard elsewhere in the app — awaits this first.
  //
  // **This shrinks the two-window race; `update` is what closes it** (WP-53 → WP-R5). The
  // `settings` table carries a generation since WP-R5, so a write that names it is refused
  // rather than allowed to replace a newer array — but only `update` names it. `write` still
  // posts a whole array computed by its caller, so two windows can still each replace the
  // other's `dashboard_layout`; that stays the deliberate stop it was, because an array
  // assembled in an editor is not an intent a retry could re-apply, and a lost configuration
  // edit is on screen and one gesture from being redone.
  //
  // The **within-tab** `write`-vs-`write` order is unguarded on purpose too. `write` could take the
  // `queueWrite` + latch pair (WP-87) — but it has no burst caller (one write per gesture from `TaskSortEditor` and the arrangers), and
  // `queueWrite` here *alone*, without also latching this broadly-read `value`, would trade the
  // server-ordering race for a composition one. Deferred, not half-done; see DECISIONS.md, „Only the
  // entity-layout store gets the serialized write".
  const refresh = useCallback(async () => {
    await refetchNow(qc, ['settings'], api.getSettings);
  }, [qc]);
  const write = useCallback(
    async (next: SettingsArrayValue<K>) => {
      // `{ [key]: next }` with a generic key infers a string index signature, not
      // `Pick<WritableSettings, K>` — and an index signature satisfies an all-optional target
      // vacuously, so it would compile whatever `key` held. The guarantee comes from the
      // `K extends SettingsArrayKey` constraint; the assertion is what states that shape and
      // what breaks if `Settings[K]` and `next` ever stop agreeing.
      const patch = { [key]: next } as Pick<WritableSettings, K>;
      qc.setQueryData<Settings>(['settings'], (old) => (old ? { ...old, ...patch } : old));
      // Registered while it is in flight, so a `refresh()` issued inside this round trip — an
      // undo pressed straight after the click that started it — waits rather than reading the
      // pre-write server state over the value published above (lib/pending.ts).
      return trackPending(
        pendingKey(['settings']),
        (async () => {
          const ok = await guard('Einstellung konnte nicht gespeichert werden.', async () => {
            qc.setQueryData<Settings>(['settings'], await api.patchSettings(patch));
          });
          await invalidate();
          return ok;
        })(),
      );
    },
    [qc, key, guard, invalidate],
  );
  const update = useCallback(
    (fn: (cur: SettingsArrayValue<K>) => SettingsArrayValue<K> | null) =>
      trackPending(
        pendingKey(['settings']),
        (async () => {
          const ok = await guard('Einstellung konnte nicht gespeichert werden.', () =>
            retryOnConflict(async (conflict) => {
              // The 409 carries the settings the write lost to, so a retry costs no extra GET.
              // `fetchQuery`, not `refetchNow`: this call *is* the pending write on
              // `['settings']`, and waiting for itself to settle would never return.
              const cur =
                conflictSettings(conflict) ??
                (await qc.fetchQuery<Settings>({
                  queryKey: ['settings'],
                  queryFn: api.getSettings,
                  staleTime: 0,
                }));
              const next = fn(parse(cur[key]));
              // A mutation that turns out to be a no-op writes nothing rather than storing the
              // array as itself: that would bump the generation for no reason and could refuse
              // another window's in-flight write over a change nobody made.
              if (next === null) return;
              const patch = { [key]: next } as Pick<WritableSettings, K>;
              // Published before awaiting for the same reason `write` does it (SHL-10) — though
              // here it is cosmetic, since every write reads for itself.
              qc.setQueryData<Settings>(['settings'], (old) => (old ? { ...old, ...patch } : old));
              qc.setQueryData<Settings>(['settings'], await api.patchSettings(patch, cur.rev));
            }),
          );
          // Also on the failure path: the optimistic value must not outlive a refused write.
          await invalidate();
          return ok;
        })(),
      ),
    [qc, key, parse, guard, invalidate],
  );
  return { value, current, refresh, update, write };
}

/**
 * The settings a refused write lost to, off the 409 the server answered with. `undefined` for
 * anything else, including a 409 without a body — the caller then falls back to a plain read, so
 * a server that stops sending it costs a round trip rather than correctness.
 */
function conflictSettings(err: unknown): Settings | undefined {
  return (err as { body?: { settings?: Settings } } | undefined)?.body?.settings;
}

/**
 * The cross-season landing content and the write that saves it — the `['landing']` twin of
 * `useSettingsArray`, for the same reason.
 *
 * Landing content is one blob in `seasons.json` and every key of a PATCH replaces its whole
 * array, so each write has to compute that array from somewhere. Computing it from the copy the
 * component rendered with is a lost update: that copy is only refreshed by the invalidate →
 * refetch the *previous* write started, so anything done inside that window is built on a
 * pre-edit snapshot and silently overwrites it.
 *
 * Undo made it worse than a race. `restore` used to post the captured pre-delete array back
 * verbatim, so one „Rückgängig" six seconds later rolled back every landing edit made since the
 * delete — a document added, another renamed, a second one deleted — and unlike a soft-deleted
 * row there is no Papierkorb to get any of it back from (SHL-01, SHL-02).
 *
 * `current()` is the answer for a closure that runs later: read the list as it is *now*.
 *
 * **`update` is the only way to write, and it takes a function, not an array** (WP-53). Per
 * attempt it re-reads the blob from the server, hands that to `fn`, and sends the resulting patch
 * stamped with the generation it read. If another window has written in between, the server
 * refuses with 409 and the whole thing runs again against what is actually stored — so a
 * concurrent write is merged rather than destroyed, and after `MAX_CONFLICT_ATTEMPTS` it is
 * reported rather than lost. Taking an array instead would defeat that: the retry can only
 * re-apply an *intent*, and every mutation on the landing page is already written as one
 * (`now.filter(…)`, `[...now, added]`, `arrayMoveTo(now, …)`).
 *
 * That the read is authoritative also retires a whole class rather than guarding against it: an
 * evicted `['landing']` used to read as „no documents" and then get *written back*, which is what
 * SHL-01/02/03 were, and no closure has to remember to `refresh()` first any more.
 *
 * Unlike `useSettingsArray` this **throws** instead of guarding: `useUndoableDelete`,
 * `RecordFormModal`, `InlineNotes` and `EditableText` all own a catch → German toast already,
 * and swallowing the rejection here would raise a „Rückgängig" toast for a delete that never
 * happened. An exhausted retry budget arrives there as the server's own German sentence.
 */
export function useLanding(): {
  data: LandingContent | undefined;
  /** The content as it is now, not as it was when the caller rendered. */
  current: () => LandingContent | undefined;
  /** Re-read `['landing']` from the server, so `current()` reads neither an eviction nor another
   *  window's leftovers. `update` does this itself — this is for the `LayoutStore` contract,
   *  whose undo arms read through `current()`. */
  refresh: () => Promise<void>;
  /** Compute the patch from the content as the server has it. See the note above. `null` means
   *  „nothing to write" and skips the request — a refused drag is the caller for it. */
  update: (fn: (cur: LandingContent) => LandingPatch | null) => Promise<LandingContent>;
} {
  const qc = useQueryClient();
  const invalidate = useInvalidateAll();
  const { data } = useQuery({ queryKey: ['landing'], queryFn: api.landing.get });
  const current = useCallback(() => qc.getQueryData<LandingContent>(['landing']), [qc]);
  // The `useSettingsArray.refresh` twin, and the landing needs it more: `current()` answering
  // `undefined` is not merely a refused undo there — the arranger's store adapter falls back to
  // `DEFAULT_LANDING_LAYOUT`, so a redo computed from an evicted cache would write that default
  // over the arrangement the user actually has.
  const refresh = useCallback(async () => {
    await refetchNow(qc, ['landing'], api.landing.get);
  }, [qc]);
  const update = useCallback(
    (fn: (cur: LandingContent) => LandingPatch | null) =>
      // Registered for the length of the write, so the layout store's `refresh()` — which
      // `removalUndoEntry.revert` runs before looking for the tombstone it just wrote — waits
      // instead of reading pre-write server state over the optimistic publish below. The
      // generation guard keeps the *write* safe; this keeps a concurrent *read* honest.
      trackPending(pendingKey(['landing']), landingUpdate(qc, invalidate, fn)),
    [qc, invalidate],
  );
  return { data, current, refresh, update };
}

async function landingUpdate(
  qc: QueryClient,
  invalidate: () => Promise<void>,
  fn: (cur: LandingContent) => LandingPatch | null,
): Promise<LandingContent> {
  try {
    return await retryOnConflict(async (conflict) => {
      // The 409 already carries what the write lost to, so the retry costs no extra GET;
      // the fetch is for the first attempt, and for a server too old to send the content.
      // `fetchQuery` directly and not `refetchNow`: this call *is* the pending write on
      // `['landing']`, and waiting for itself to settle would never return.
      const cur: LandingContent =
        conflictContent(conflict) ??
        (await qc.fetchQuery<LandingContent>({
          queryKey: ['landing'],
          queryFn: api.landing.get,
          staleTime: 0,
        }));
      const next = fn(cur);
      // A mutation that turns out to be a no-op writes nothing rather than storing the list as
      // itself: the write would bump the generation for no reason and could refuse an in-flight
      // write in another window over a change nobody made.
      if (next === null) return cur;
      // Publish before awaiting, so the row appears at once instead of a round trip later.
      // Purely cosmetic now — a second edit issued inside this window does its own authoritative
      // read and, if it truly races, conflicts and retries — where it used to be the only thing
      // making two quick edits compose (SHL-10). Still skipped when the patch adds a row: ids are
      // the server's to assign and rendering an id-less row would break the list keys (and the
      // ✎/🗑 that address rows by id) for one request. The published value carries `cur.rev`, one
      // generation behind, which no reader consults — `update` never takes a rev from the cache.
      if (rowsAllHaveIds(next)) {
        qc.setQueryData<LandingContent>(['landing'], { ...cur, ...next } as LandingContent);
      }
      const res = await api.landing.patch(next, cur.rev);
      qc.setQueryData<LandingContent>(['landing'], res);
      return res;
    });
  } finally {
    // Also on the failure path: the optimistic value above must not outlive a rejected write.
    await invalidate();
  }
}

/**
 * The content a refused write lost to, off the 409 the server answered with. `undefined` for
 * anything else, including a 409 without a body — the caller then falls back to a plain read, so
 * a server that stops sending it costs a round trip rather than correctness.
 */
function conflictContent(err: unknown): LandingContent | undefined {
  return (err as { body?: { landing?: LandingContent } } | undefined)?.body?.landing;
}

/** Whether every row this patch carries already has a server-assigned id. */
function rowsAllHaveIds(patch: LandingPatch): boolean {
  const docs = (list?: LandingDocInput[]) => (list ?? []).every((d) => d.id != null);
  return docs(patch.documents) && (patch.sections ?? []).every((s) => s.id != null && docs(s.documents));
}

/**
 * Read defensively — settings.ts stores any non-array as `String(v)` and `safeParse` hands the
 * raw string back, so `?? []` is not a guard (`"status" ?? []` is `"status"`), and the value then
 * reached `value.some(…)` and threw a TypeError mid-render. That blanked the Aufgaben tab *and*
 * every task table, with no way left to repair the setting from the UI (PGS-15).
 */
function parseSortRules(raw: unknown): TaskSortRule[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskSortRule[] = [];
  for (const row of raw as unknown[]) {
    if (!row || typeof row !== 'object') continue;
    const { id, dir } = row as TaskSortRule;
    if (typeof id === 'string' && id) out.push({ id, dir: dir === 'desc' ? 'desc' : 'asc' });
  }
  return out;
}

/**
 * Every well-formed override row, *including* keys this build does not know: an override written
 * by a newer version must survive a rename here rather than being dropped on the next write.
 * `useLabel` is where unknown keys stop mattering.
 */
function parseLabelOverrides(raw: unknown): LabelOverride[] {
  if (!Array.isArray(raw)) return [];
  const out: LabelOverride[] = [];
  for (const row of raw as unknown[]) {
    if (!row || typeof row !== 'object') continue;
    const { key, label } = row as LabelOverride;
    if (typeof key === 'string' && key && typeof label === 'string' && label) out.push({ key, label });
  }
  return out;
}

/**
 * The configured automatic sort hierarchy, and the write behind Settings → Automatische
 * Sortierung. The single boundary where `task_sort` is read — consumers never touch the raw
 * setting.
 */
export function useTaskSort(): { value: TaskSortRule[]; write: (next: TaskSortRule[]) => Promise<boolean> } {
  return useSettingsArray('task_sort', parseSortRules);
}

/** Read-only view of the same hierarchy, for the tables that only apply it. */
export function useTaskSortRules(): TaskSortRule[] {
  return useTaskSort().value;
}

/**
 * „Gruppieren nach", season-wide like the sort: the stored column id, `''` for none. A non-string
 * reads as none; `groupColumn` decides whether the id still names a column to group by.
 */
export function useTaskGroup(): { value: string; write: (id: string) => Promise<boolean> } {
  const { data } = useSettings();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const value = typeof data?.task_group === 'string' ? data.task_group : '';
  const write = useCallback(
    (id: string) =>
      guard('Die Gruppierung konnte nicht gespeichert werden.', async () => {
        await api.patchSettings({ task_group: id });
        await invalidate();
      }),
    [guard, invalidate],
  );
  return { value, write };
}

/**
 * Resolves a heading id to its text: the user's override if there is one, else the default
 * from `LABEL_DEFAULTS`. A key this build does not know is ignored rather than rendered — the rule
 * lives in `resolveLabels`, where `check:unit` can reach it.
 */
export function useLabel(): (key: LabelKey) => string {
  const { value } = useSettingsArray('labels', parseLabelOverrides);
  const overrides = useMemo(() => resolveLabels(value), [value]);
  return useCallback((key: LabelKey) => labelText(overrides, key), [overrides]);
}

/**
 * Renames a heading. Passing an empty string — or the default text — drops the override row
 * instead of storing a redundant one, which is what makes clearing the field a reset.
 *
 * On `update`, not `write` (WP-R5): renaming one heading is an intent over the stored array —
 * „this key, that text, everything else as it stands" — so it can be re-applied to what another
 * window wrote instead of replacing it.
 */
export function useRenameLabel(): (key: LabelKey, label: string) => Promise<void> {
  const { update } = useSettingsArray('labels', parseLabelOverrides);
  return useCallback(
    async (key: LabelKey, label: string) => {
      const trimmed = label.trim();
      await update((cur) => {
        const rest = cur.filter((r) => r.key !== key);
        return !trimmed || trimmed === LABEL_DEFAULTS[key] ? rest : [...rest, { key, label: trimmed }];
      });
    },
    [update],
  );
}

/* ---------- the page tree ---------- */

/*
 * The three reads a layout write publishes into wait for this window's writes still in flight
 * (`sendQueued`): a GET answered before the last PATCH lands would put a pre-gesture layout back
 * on screen in the middle of a burst.
 */

/** The season's live page tree — small, fetched once, the source of the sidebar and every chip. */
export function usePageTree() {
  return useQuery({ queryKey: ['pages'], queryFn: () => settlePending(pendingKey(['pages'])).then(api.pages.tree) });
}

/** The page types, in their configured order. */
export function usePageTypes(): PageType[] {
  const { data = [] } = useQuery({
    queryKey: ['types'],
    queryFn: () => settlePending(pendingKey(['types'])).then(() => api.types.list()),
  });
  return data;
}

/**
 * Marks a query that 404s once its page is gone elsewhere — no stale-data toast for it: the page
 * view leaves for an ancestor and says so (`PageRoute`).
 */
const PAGE_SCOPED = { pageScoped: true } as const;

/** One page's full row (with `notes`). The key prefix is what `useUndoableDelete`'s `gone` names. */
export function usePage(id: ID | undefined) {
  return useQuery({
    queryKey: ['page', id],
    queryFn: () => settlePending(pendingKey(['page', id])).then(() => api.pages.get(id!)),
    enabled: id != null,
    meta: PAGE_SCOPED,
  });
}

/**
 * A page's effective layout: its own, else its type's template. Parsed defensively — a bad blob
 * renders as an empty page rather than a blank screen.
 */
export function effectiveLayout(page: { layout: string | null } | undefined, type: PageType | undefined): Bereich[] {
  if (!page) return [];
  return parseLayout(page.layout ?? type?.template ?? '[]');
}

/**
 * The overview numbers for one page — the server's, displayed as they come (never recomputed
 * here). `below` is the roll-up; a page whose Bereiche differ in it asks twice.
 */
export function useDashboard(pageId: ID | undefined, below: boolean, enabled = true) {
  return useQuery({
    queryKey: ['dashboard', pageId, below],
    queryFn: () => api.dashboard(pageId!, below),
    enabled: enabled && pageId != null,
    meta: PAGE_SCOPED,
  });
}

/** The row type each content kind lists. */
export interface KindRows {
  aufgaben: Task;
  termine: EventItem;
  kontakte: Contact;
  links: LinkItem;
}

const LISTS: { [K in ContentKind]: (params: Record<string, unknown>) => Promise<KindRows[K][]> } = {
  aufgaben: (p) => api.tasks.list(p),
  termine: (p) => api.events.list(p),
  kontakte: (p) => api.contacts.list(p),
  links: (p) => api.links.list(p),
};

/** The table key each content kind's query lives under — what a blanket invalidate refreshes. */
const KIND_TABLE: Record<ContentKind, string> = { aufgaben: 'tasks', termine: 'events', kontakte: 'contacts', links: 'links' };

/**
 * One content kind's live rows on a page, or with `below` on its whole roll-up scope. Every
 * Bereich of that kind on the page reads the same query and picks its own rows by placement.
 */
export function usePageItems<K extends ContentKind>(kind: K, pageId: ID, below: boolean): { rows: KindRows[K][]; loaded: boolean } {
  const { data, isSuccess } = useQuery({
    queryKey: [KIND_TABLE[kind], 'page', pageId, below],
    queryFn: () => LISTS[kind]({ page_id: pageId, below: below ? 1 : undefined }),
  });
  return { rows: data ?? EMPTY_ROWS, loaded: isSuccess };
}
const EMPTY_ROWS: never[] = [];

/** A page's Notiz texts, one per Notiz Bereich key. */
export function usePageTexts(pageId: ID) {
  return useQuery({
    queryKey: ['texts', 'page', pageId],
    queryFn: () => api.texts.list({ page_id: pageId }),
  });
}

/**
 * Columns the server derives, so the inverse has to carry them even though the forward patch
 * never named them — keyed by the resource they belong to.
 *
 * Only `tasks` has one: `erledigt_am` is stamped from `status`, and the server cannot
 * reconstruct the old value, so undoing a status flip without it re-stamps today's date and
 * silently un-archives a task that had aged past ARCHIVE_AFTER_DAYS. That knowledge used to sit
 * in an `extraKeys` argument every caller had to remember; nothing in the types warned a new
 * „als erledigt markieren" button that it was missing it (CCL-30).
 */
const DERIVED_INVERSE_KEYS = new Map<unknown, string[]>([[api.tasks, ['erledigt_am']]]);

export interface UndoablePatchArgs<T extends { id: ID }, U> {
  /** Any `resource()` from api/client.ts — `U` is its write type, inferred from `update`. */
  res: { update: (id: ID, data: U) => Promise<unknown> };
  /** The row as it was *before* the edit — the inverse is picked off it. */
  row: T;
  /**
   * `NoInfer` so the resource decides `U`, not the patch: the payload is then checked against
   * the server's `writable` allowlist for that table rather than bidding for a type of its own
   * (CCL-24).
   */
  patch: NoInfer<U>;
  /** German, names the change: „Statusänderung“. */
  label: string;
}

/**
 * Apply a field edit and record its inverse on the undo stack.
 *
 * PATCH is column-set semantics server-side (only supplied columns reach the SET clause), so the
 * inverse of `update(id, patch)` is just the same keys picked off the pre-edit row — no per-field
 * code. That also handles `tasks.custom_values`: the row holds the raw JSON *string* and the
 * server passes strings through untouched, so putting it back verbatim restores the whole blob.
 * Rebuilding a single key instead would wipe the task's other custom columns.
 */
export function useUndoablePatch(): <T extends { id: ID }, U>(
  args: UndoablePatchArgs<T, U>,
) => Promise<void> {
  const { push } = useUndo();
  const invalidate = useInvalidateAll();
  return useCallback(
    async <T extends { id: ID }, U>({ res, row, patch, label }: UndoablePatchArgs<T, U>) => {
      // The walk is by key, which no generic signature can follow — `Object.keys` is `string[]`
      // and the row is only as typed as the row. Three untyped views over objects this function
      // never constructs, and one assertion on the result. Sound because every `…Update` type
      // widens its row type (api/types.ts), so a set of raw row values is always a legal patch
      // for that resource — the invariant to preserve when editing those types.
      const before = row as Record<string, unknown>;
      const after = patch as Record<string, unknown>;
      const patchKeys = Object.keys(after);
      const derived = (DERIVED_INVERSE_KEYS.get(res) ?? []).filter((k) => k in row);
      const inverse: Record<string, unknown> = {};
      for (const k of [...new Set([...patchKeys, ...derived])]) inverse[k] = before[k];

      const apply = async () => {
        await res.update(row.id, patch);
        await invalidate();
      };
      const revert = async () => {
        await res.update(row.id, inverse as U);
        await invalidate();
      };

      await apply();
      // Saving a dialog without touching anything shouldn't consume an undo step.
      if (patchKeys.some((k) => !Object.is(before[k], after[k]))) push({ label, apply, revert });
    },
    [push, invalidate],
  );
}

export interface UndoableDeleteArgs {
  label: string;
  remove: () => Promise<unknown>;
  restore: () => Promise<unknown>;
  /**
   * Query-key prefix of the row itself — `['page', 7]` — for a row that has a page of its own.
   * Those queries are marked stale but **not asked for again**: see the settle step below for
   * why refetching a row we just deleted is never right.
   */
  gone?: readonly unknown[];
}

/**
 * Soft-delete something, record it on the shared undo stack and surface an undo toast — both
 * wired to the same entry, so Cmd+Z and the toast's „Rückgängig" revert the same operation.
 *
 * The stack half is what makes a delete behave like every other edit (CCL-02): before, a
 * deletion left `undoStack` untouched, so the reflex Cmd+Z after a mis-click silently reverted
 * whatever the user had edited *before* — the deleted row stayed gone and an edit they meant to
 * keep was rolled back. The failure arm of the restore lives in `UndoProvider` now, next to the
 * one the keyboard path already had.
 *
 * Returns whether the row is actually gone, mirroring `useGuardedAction` — a failed or empty
 * delete gets a German toast and no undo affordance, never the „gelöscht" one (CCL-03).
 */
export function useUndoableDelete(): (args: UndoableDeleteArgs) => Promise<boolean> {
  const { pushWithToast } = useUndo();
  const toast = useToast();
  const report = useErrorToast();
  const qc = useQueryClient();
  const invalidate = useInvalidateAll();
  return useCallback(
    async ({ label, remove, restore, gone }: UndoableDeleteArgs) => {
      /**
       * Refresh everything the delete could have changed — except the row it deleted.
       *
       * A record delete redirects off the page it happened on, but `navigate()` is a React
       * Router transition and does not commit before this runs: the DELETE round trip to
       * localhost is a couple of milliseconds and the unmount loses that race often enough to
       * be a bug report. A blanket invalidate then refetches the page's own `['page', 7]`
       * while it is still mounted, the server answers 404 — correctly, the row is in the
       * Papierkorb — and `QueryCache.onError` (main.tsx) turns that into „Daten konnten nicht
       * aktualisiert werden. (not found)" next to the „gelöscht" toast. Nothing is wrong, and
       * the user is told something is.
       *
       * So the row's own keys are marked stale and left alone: nothing asks for a row we just
       * deleted. Stale rather than untouched matters — a later mount from a bookmark or the
       * history must still refetch and land on the `LoadError` panel (PGS-05) rather than
       * render a deleted record out of the cache.
       *
       * The redirect is still worth doing first (it is what keeps the page from flashing that
       * panel on the way out); it is just not a guarantee, and this does not depend on it.
       */
      const settle = () => (gone ? invalidateAllBut(qc, gone) : invalidate());

      let result: unknown;
      try {
        result = await remove();
      } catch (err) {
        // Every call site floats this promise, so without the catch a failed DELETE — a
        // restarting server, a 500 mid-backup — surfaced as nothing at all: the row stayed on
        // screen, no toast appeared, and the click read as missed (CCL-03).
        report(err, `${label} konnte nicht gelöscht werden.`);
        await invalidate();
        return false;
      }
      await settle();
      if (nothingDeleted(result)) {
        toast.show({ message: `${label} war bereits gelöscht` });
        return false;
      }
      pushWithToast(
        {
          label: `Löschen von ${label}`,
          // Redo re-deletes, and settles the same way — the row is gone again, so asking for it
          // again is the same mistake. Both halves refresh even when the call fails, so a list
          // can never keep showing a row the server no longer has. Restore takes the blanket
          // invalidate: the row is back and every list that dropped it needs it again.
          apply: async () => {
            try {
              await remove();
            } finally {
              await settle();
            }
          },
          revert: async () => {
            try {
              await restore();
            } finally {
              await invalidate();
            }
          },
        },
        `${label} gelöscht`,
      );
      return true;
    },
    [pushWithToast, toast, report, qc, invalidate],
  );
}

/**
 * Whether the server reports that it deleted nothing. `crudRouter`'s DELETE never 404s — it
 * answers 200 with `{ deleted: false }` when the row was already gone — so a list still showing
 * a row deleted seconds ago in another view (`staleTime: 5_000`, no refetch on focus) would
 * otherwise produce a „… gelöscht" toast plus a „Rückgängig" for a delete that never happened;
 * pressing it then 404s on `/restore` and contradicts the first toast.
 *
 * Both shapes count: one response, or the `Promise.all([…])` of a task plus its subtasks.
 * Delete paths that answer with something else entirely (the landing snapshot patches) have no
 * `deleted` key and are never mistaken for an empty delete.
 */
function nothingDeleted(result: unknown): boolean {
  const rows = Array.isArray(result) ? result : [result];
  return (
    rows.length > 0 &&
    rows.every(
      (r) => typeof r === 'object' && r !== null && (r as { deleted?: unknown }).deleted === false,
    )
  );
}

/** Small helper to build the delete/restore pair for a resource id. */
export function resourceUndo(
  res: { remove: (id: ID) => Promise<unknown>; restore: (id: ID) => Promise<unknown> },
  id: ID,
): Pick<UndoableDeleteArgs, 'remove' | 'restore'> {
  return { remove: () => res.remove(id), restore: () => res.restore(id) };
}

/* ---------- arrange and move (M4-B) ---------- */

const ITEM_RES = { task: api.tasks, event: api.events, contact: api.contacts, link: api.links } as const;

/** What one item resource offers a move — the four differ only in their row types. */
type ItemRes = {
  get: (id: ID) => Promise<{ id: ID; bereich_key: string | null }>;
  update: (id: ID, data: { bereich_key?: string | null }) => Promise<unknown>;
};

/** Layout writes per page still waiting for their answer — the refetch waits for the last one. */
const layoutsInFlight = new Map<string, number>();

/** Where a layout write goes: its queue, and the reads that must wait for it. */
type LayoutTarget = { queue: readonly unknown[]; reads: ReadonlyArray<readonly unknown[]> };

const pageTarget = (pageId: ID): LayoutTarget => ({ queue: ['page', pageId], reads: [['page', pageId], ['pages']] });
const templateTarget = (typeId: ID): LayoutTarget => ({ queue: ['types', typeId], reads: [['types']] });

/**
 * Publish a layout (or a template) to its caches, then send it through `queueWrite` so a burst of
 * gestures reaches the server in the order they were made (WP-87). The next gesture composes on
 * the published value, so it never undoes the one still in flight; a refetch already running is
 * cancelled, and the target's reads wait for the write. The refetch that replaces the optimistic
 * value with the server's (NULL for „equals the template") runs after the *last* queued write only.
 */
async function sendQueued<T>(
  target: LayoutTarget,
  publish: () => void,
  run: () => Promise<T>,
  invalidate: () => Promise<void>,
): Promise<T> {
  const k = pendingKey(target.queue);
  publish();
  layoutsInFlight.set(k, (layoutsInFlight.get(k) ?? 0) + 1);
  try {
    const sent = queueWrite(k, run);
    for (const r of target.reads) trackPending(pendingKey(r), sent);
    return await sent;
  } finally {
    const n = (layoutsInFlight.get(k) ?? 1) - 1;
    if (n > 0) layoutsInFlight.set(k, n);
    else {
      layoutsInFlight.delete(k);
      void invalidate();
    }
  }
}

const rawLayout = (layout: Bereich[] | string | null): string | null =>
  layout === null || typeof layout === 'string' ? layout : JSON.stringify(layout);

function publishPageLayout(qc: QueryClient, pageId: ID, layout: Bereich[] | string | null) {
  const raw = rawLayout(layout);
  // Synchronous: the cancelled fetch reverts before the publish below, never after it.
  void qc.cancelQueries({ queryKey: ['page', pageId], exact: true });
  void qc.cancelQueries({ queryKey: ['pages'], exact: true });
  qc.setQueryData<Page>(['page', pageId], (old) => (old ? { ...old, layout: raw } : old));
  qc.setQueryData<TreePage[]>(['pages'], (old) => old?.map((p) => (p.id === pageId ? { ...p, layout: raw } : p)));
}

/**
 * The write behind every arranging gesture on a page: its whole layout, one PATCH per gesture,
 * undone by the layout before it. `null` hands the page back to its type's template („Auf
 * Vorlage zurücksetzen"). The server refuses (409) a layout that would hide entries; the
 * refusal is the toast, and the refetch puts the page back as it is.
 */
export function useLayoutWriter(): (pageId: ID, next: Bereich[] | null, label: string) => Promise<boolean> {
  const qc = useQueryClient();
  const { push } = useUndo();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  return useCallback(
    async (pageId: ID, next: Bereich[] | null, label: string) => {
      const before =
        qc.getQueryData<Page>(['page', pageId])?.layout ??
        qc.getQueryData<TreePage[]>(['pages'])?.find((p) => p.id === pageId)?.layout ??
        null;
      if (rawLayout(next) === before) return true;
      const send = (layout: Bereich[] | string | null) =>
        sendQueued(
          pageTarget(pageId),
          () => publishPageLayout(qc, pageId, layout),
          () => api.pages.update(pageId, { layout }),
          invalidate,
        );
      const ok = await guard('Das Layout konnte nicht gespeichert werden.', () => send(next));
      if (ok) push({ label, apply: () => send(next).then(() => undefined), revert: () => send(before).then(() => undefined) });
      return ok;
    },
    [qc, push, guard, invalidate],
  );
}

/**
 * The same for a type's template, edited in Einstellungen › Typen. A template edit reaches every
 * page that follows it, except those it would hide entries on: the server freezes them to an own
 * layout first, names them (`frozen`) and answers one token that undoes template and freezes
 * together — refused (409, its message the toast) once such a page was arranged since.
 */
export function useTemplateWriter(): (typeId: ID, next: Bereich[], label: string) => Promise<boolean> {
  const qc = useQueryClient();
  const { push } = useUndo();
  const guard = useGuardedAction();
  const toast = useToast();
  const invalidate = useInvalidateAll();
  return useCallback(
    async (typeId: ID, next: Bereich[], label: string) => {
      const before = qc.getQueryData<PageType[]>(['types'])?.find((t) => t.id === typeId)?.template ?? '[]';
      if (rawLayout(next) === before) return true;
      const publish = (template: Bereich[] | string) => () => {
        void qc.cancelQueries({ queryKey: ['types'], exact: true });
        qc.setQueryData<PageType[]>(['types'], (old) =>
          old?.map((t) => (t.id === typeId ? { ...t, template: rawLayout(template) ?? '[]' } : t)),
        );
      };
      const send = () =>
        sendQueued(
          templateTarget(typeId),
          publish(next),
          () => api.types.update(typeId, { template: next }) as Promise<PageType & { frozen?: ID[]; token?: string | null }>,
          invalidate,
        );
      let answer: (PageType & { frozen?: ID[]; token?: string | null }) | undefined;
      const ok = await guard('Die Vorlage konnte nicht gespeichert werden.', async () => {
        answer = await send();
      });
      if (!ok || !answer) return false;
      const frozen = answer.frozen ?? [];
      if (frozen.length) {
        toast.show({
          message: `${frozen.length === 1 ? 'Eine Seite behält' : `${frozen.length} Seiten behalten`} ihr bisheriges Layout — sonst wären dort Einträge verschwunden.`,
        });
      }
      // No token: the server normalised the write back to the stored template, so nothing changed.
      if (!answer.token) return true;
      let token: string | null = answer.token;
      push({
        label,
        apply: async () => {
          token = (await send()).token ?? null;
        },
        revert: async () => {
          const t = token;
          if (!t) throw new Error('Rückgängig ist nicht mehr möglich.');
          await sendQueued(templateTarget(typeId), publish(before), () => api.undoToken(t), invalidate);
        },
      });
      return true;
    },
    [qc, push, guard, toast, invalidate],
  );
}

/**
 * Offer the undo of a journalled action — a transfer, a Bereich removal, a template adoption —
 * on the stack and as a toast (TTU-13). Redo runs the action again and keeps its fresh token.
 */
export function useTokenUndo(): (args: { label: string; message: string; token: string; redo: () => Promise<string> }) => void {
  const { pushWithToast } = useUndo();
  const invalidate = useInvalidateAll();
  return useCallback(
    ({ label, message, token, redo }: { label: string; message: string; token: string; redo: () => Promise<string> }) => {
      let current = token;
      pushWithToast(
        {
          label,
          revert: async () => {
            try {
              await api.undoToken(current);
            } finally {
              await invalidate();
            }
          },
          apply: async () => {
            try {
              current = await redo();
            } finally {
              await invalidate();
            }
          },
        },
        message,
      );
    },
    [pushWithToast, invalidate],
  );
}

/** Re-nest or reorder a page in the tree; the undo posts the answer's `before` back. */
export function useMovePage(): (id: ID, to: { parent_id: ID; index: number }, message: string) => Promise<boolean> {
  const { pushWithToast } = useUndo();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  return useCallback(
    async (id: ID, to: { parent_id: ID; index: number }, message: string) => {
      let before: PagePlace | null = null;
      const move = async (place: { parent_id: ID; index: number; refs?: PagePlace['refs'] }) => {
        try {
          return await api.pages.move(id, place);
        } finally {
          await invalidate();
        }
      };
      const ok = await guard('Die Seite konnte nicht verschoben werden.', async () => {
        before = (await move(to)).before;
      });
      if (!ok || !before) return false;
      const was: PagePlace = before;
      if (was.parent_id === to.parent_id && was.index === to.index) return true;
      pushWithToast(
        {
          label: 'Verschieben der Seite',
          apply: async () => {
            before = (await move(to)).before;
          },
          revert: async () => {
            if (before) await move(before);
          },
        },
        message,
      );
      return true;
    },
    [pushWithToast, guard, invalidate],
  );
}

/** „Auch zeigen unter …" and its removal — each the other's undo. */
export function usePageRefs(): {
  add: (pageId: ID, underId: ID, message: string) => Promise<boolean>;
  remove: (pageId: ID, underId: ID, message: string) => Promise<boolean>;
} {
  const { pushWithToast } = useUndo();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  return useMemo(() => {
    const add = async (pageId: ID, underId: ID) => {
      try {
        await api.pages.addRef(pageId, underId);
      } finally {
        await invalidate();
      }
    };
    const remove = async (pageId: ID, underId: ID) => {
      try {
        await api.pages.removeRef(pageId, underId);
      } finally {
        await invalidate();
      }
    };
    const run =
      (forward: typeof add, back: typeof add, label: string, fallback: string) =>
      async (pageId: ID, underId: ID, message: string) => {
        if (!(await guard(fallback, () => forward(pageId, underId)))) return false;
        pushWithToast({ label, apply: () => forward(pageId, underId), revert: () => back(pageId, underId) }, message);
        return true;
      };
    return {
      add: run(add, remove, 'Verweis', 'Der Verweis konnte nicht angelegt werden.'),
      remove: run(remove, add, 'Entfernen des Verweises', 'Der Verweis konnte nicht entfernt werden.'),
    };
  }, [pushWithToast, guard, invalidate]);
}

/**
 * Move an item row. Within its page it only changes Bereich — a PATCH of `bereich_key` (a task's
 * subtasks follow server-side), undone by the key it had. To another page it is a transfer
 * (`to.key` picks the list there, else the primary), undone by the journal token.
 */
export function useMoveItem(): (
  what: { kind: ItemKind; id: ID },
  fromPage: ID,
  to: { page_id: ID; key?: string },
  message: string,
) => Promise<boolean> {
  const qc = useQueryClient();
  const { pushWithToast } = useUndo();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const tokenUndo = useTokenUndo();
  return useCallback(
    async (what: { kind: ItemKind; id: ID }, fromPage: ID, to: { page_id: ID; key?: string }, message: string) => {
      if (to.page_id === fromPage) {
        const res = ITEM_RES[what.kind] as unknown as ItemRes;
        let was: string | null = null;
        let moved = false;
        const set = async (key: string | null) => {
          try {
            await res.update(what.id, { bereich_key: key });
          } finally {
            await invalidate();
          }
        };
        const ok = await guard('Der Eintrag konnte nicht verschoben werden.', async () => {
          was = (await res.get(what.id)).bereich_key;
          if (sameList(cachedLayout(qc, fromPage), KIND_OF_ITEM[what.kind], was, to.key ?? null)) return;
          await set(to.key ?? null);
          moved = true;
        });
        if (ok && moved) pushWithToast({ label: 'Verschieben', apply: () => set(to.key ?? null), revert: () => set(was) }, message);
        return ok;
      }
      const transfer = async () => {
        try {
          return (await api.transfer({ what, to, mode: 'move' })).token;
        } finally {
          await invalidate();
        }
      };
      let token = '';
      const ok = await guard('Der Eintrag konnte nicht verschoben werden.', async () => {
        token = await transfer();
      });
      if (ok) tokenUndo({ label: 'Verschieben', message, token, redo: transfer });
      return ok;
    },
    [qc, pushWithToast, guard, invalidate, tokenUndo],
  );
}

/** A page's effective layout as this window has it — the page's own row, else the tree's. */
function cachedLayout(qc: QueryClient, pageId: ID): Bereich[] {
  const page = qc.getQueryData<Page>(['page', pageId]) ?? qc.getQueryData<TreePage[]>(['pages'])?.find((p) => p.id === pageId);
  return effectiveLayout(page, page && qc.getQueryData<PageType[]>(['types'])?.find((t) => t.id === page.type_id));
}

/**
 * Run a server-composed change to a page's layout (a Bereich removed or moved away) behind the
 * layout writes already queued for that page, so a gesture still in flight cannot land after it
 * and put the Bereich back — and counted with them, so the refetch waits for the last of either.
 * `optimistic` is published first, like a gesture.
 */
function inLayoutQueue<T>(
  qc: QueryClient,
  pageId: ID,
  optimistic: Bereich[] | undefined,
  run: () => Promise<T>,
  invalidate: () => Promise<void>,
): Promise<T> {
  return sendQueued(pageTarget(pageId), () => optimistic && publishPageLayout(qc, pageId, optimistic), run, invalidate);
}

/** Move a Bereich with its entries to another page, where it is appended as itself (no merge). */
export function useMoveBereich(): (pageId: ID, key: string, toPage: ID, message: string, optimistic?: Bereich[]) => Promise<boolean> {
  const qc = useQueryClient();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const tokenUndo = useTokenUndo();
  return useCallback(
    async (pageId: ID, key: string, toPage: ID, message: string, optimistic?: Bereich[]) => {
      const transfer = (published?: Bereich[]) =>
        inLayoutQueue(
          qc,
          pageId,
          published,
          async () => (await api.transfer({ what: { kind: 'bereich', page_id: pageId, key }, to: { page_id: toPage }, mode: 'move' })).token,
          invalidate,
        );
      let token = '';
      const ok = await guard('Der Bereich konnte nicht verschoben werden.', async () => {
        token = await transfer(optimistic);
      });
      if (ok) tokenUndo({ label: 'Verschieben des Bereichs', message, token, redo: () => transfer() });
      return ok;
    },
    [qc, guard, invalidate, tokenUndo],
  );
}

/** Remove a Bereich that holds entries — moved to `to` or trashed with it, one token (SPEC §1). */
export function useRemoveBereich(): (
  pageId: ID,
  key: string,
  body: { entries?: 'move' | 'delete'; to?: Record<string, string> },
  message: string,
  optimistic?: Bereich[],
) => Promise<boolean> {
  const qc = useQueryClient();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const tokenUndo = useTokenUndo();
  return useCallback(
    async (
      pageId: ID,
      key: string,
      body: { entries?: 'move' | 'delete'; to?: Record<string, string> },
      message: string,
      optimistic?: Bereich[],
    ) => {
      const remove = (published?: Bereich[]) =>
        inLayoutQueue(qc, pageId, published, async () => (await api.pages.removeBereich(pageId, key, body)).token, invalidate);
      let token = '';
      const ok = await guard('Der Bereich konnte nicht entfernt werden.', async () => {
        token = await remove(optimistic);
      });
      if (ok) tokenUndo({ label: 'Entfernen des Bereichs', message, token, redo: () => remove() });
      return ok;
    },
    [qc, guard, invalidate, tokenUndo],
  );
}

/** „Als Vorlage für alle <Typ>": the page's layout becomes its type's template, one token. */
export function useAdoptTemplate(): (typeId: ID, pageId: ID, message: string) => Promise<boolean> {
  const qc = useQueryClient();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const tokenUndo = useTokenUndo();
  return useCallback(
    async (typeId: ID, pageId: ID, message: string) => {
      // Behind the page's queued gestures: the server reads its layout as the new template.
      const adopt = () => inLayoutQueue(qc, pageId, undefined, () => api.types.adopt(typeId, pageId), invalidate);
      let result: TemplateAdoption | null = null;
      const ok = await guard('Die Vorlage konnte nicht übernommen werden.', async () => {
        result = await adopt();
      });
      const done = result as TemplateAdoption | null;
      if (ok && done)
        tokenUndo({
          label: 'Vorlage übernehmen',
          message: adoptionMessage(message, done, pageId),
          token: done.token,
          redo: async () => (await adopt()).token,
        });
      return ok;
    },
    [qc, guard, invalidate, tokenUndo],
  );
}

/**
 * Entries per Bereich key on a page, read fresh from the server for the removal question —
 * archived tasks included, which no list on the page shows (`holdingCounts` counts them).
 */
export async function fetchHoldings(pageId: ID): Promise<{
  rows: { [K in ContentKind]: Array<{ bereich_key: string | null }> };
  texts: Array<{ bereich_key: string; body: string | null }>;
}> {
  const [aufgaben, termine, kontakte, links, texts] = await Promise.all([
    api.tasks.list({ page_id: pageId, scope: 'all' }),
    api.events.list({ page_id: pageId }),
    api.contacts.list({ page_id: pageId }),
    api.links.list({ page_id: pageId }),
    api.texts.list({ page_id: pageId }),
  ]);
  return { rows: { aufgaben, termine, kontakte, links }, texts };
}

export type { Settings };

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Seasons and surfaces (M4-C): another season's tree and content, search, the Papierkorb and the
 * Archiv, and the one transfer runner every „nach Saison …" goes through.
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

/**
 * A season's page tree — this window's or another's. Keyed under `['season', id]`, so the blanket
 * invalidate refreshes it with everything else, and a target's tree is fresh after a transfer.
 */
export function useSeasonTree(seasonId: ID | undefined): { tree: PageTree | undefined; error: unknown } {
  const enabled = seasonId !== undefined;
  const pages = useQuery({ queryKey: ['season', seasonId, 'pages'], queryFn: () => inSeason(seasonId!).tree(), enabled });
  const types = useQuery({ queryKey: ['season', seasonId, 'types'], queryFn: () => inSeason(seasonId!).types(), enabled });
  const tree = useMemo(() => (pages.data && types.data ? buildTree(pages.data, types.data) : undefined), [pages.data, types.data]);
  return { tree, error: pages.error ?? types.error };
}

/** What a season's setup is — types, columns, settings — as „Einrichtung übernehmen" shows it. */
export function useSeasonSetup(seasonId: ID | undefined) {
  const enabled = seasonId !== undefined;
  // The types' key is `useSeasonTree`'s: one request, and the preview need not wait for the pages.
  const types = useQuery({ queryKey: ['season', seasonId, 'types'], queryFn: () => inSeason(seasonId!).types(), enabled });
  const columns = useQuery({ queryKey: ['season', seasonId, 'columns'], queryFn: () => inSeason(seasonId!).columns(), enabled });
  const settings = useQuery({ queryKey: ['season', seasonId, 'settings'], queryFn: () => inSeason(seasonId!).settings(), enabled });
  return { types: types.data, columns: columns.data, settings: settings.data };
}

/**
 * Every live row of a season that a page copy can take, for the include options' counts. A few
 * hundred rows at most, and only while a dialog that counts is open.
 */
export function useSeasonContent(seasonId: ID | undefined, enabled = true) {
  const on = enabled && seasonId !== undefined;
  const s = seasonId ?? 0;
  const [tasks, archived, contacts, links, texts, events, columns] = useQueries({
    queries: [
      { queryKey: ['season', seasonId, 'tasks'], queryFn: () => inSeason(s).tasks(), enabled: on },
      { queryKey: ['season', seasonId, 'tasks', 'archive'], queryFn: () => inSeason(s).archivedTasks(), enabled: on },
      { queryKey: ['season', seasonId, 'contacts'], queryFn: () => inSeason(s).contacts(), enabled: on },
      { queryKey: ['season', seasonId, 'links'], queryFn: () => inSeason(s).links(), enabled: on },
      { queryKey: ['season', seasonId, 'texts'], queryFn: () => inSeason(s).texts(), enabled: on },
      { queryKey: ['season', seasonId, 'events'], queryFn: () => inSeason(s).events(), enabled: on },
      { queryKey: ['season', seasonId, 'columns'], queryFn: () => inSeason(s).columns(), enabled: on },
    ] as const,
  });
  return {
    rows: { tasks: tasks.data, archived: archived.data, contacts: contacts.data, links: links.data, texts: texts.data, events: events.data },
    columns: columns.data ?? EMPTY_COLUMNS,
  };
}
const EMPTY_COLUMNS: CustomColumn[] = [];

/** `GET /api/search`, debounced by the caller; the previous answer stays up while the next loads. */
export function useSearch(q: string) {
  return useQuery({
    queryKey: ['search', q],
    queryFn: () => surfaces.search(q),
    enabled: q.trim().length >= 2,
    placeholderData: keepPreviousData,
  });
}

/** The Papierkorb, one entry per batch, newest first. */
export function useTrash() {
  return useQuery({ queryKey: ['deleted'], queryFn: api.trash.list });
}

/** The Archiv: tasks done longer ago than `ARCHIVE_AFTER_DAYS`, by deadline. */
export function useArchive() {
  return useQuery({ queryKey: ['tasks', 'archive'], queryFn: surfaces.archive });
}

export interface TransferRequest {
  /** The season the content is in — every request runs there; the window's own for a dialog. */
  source: ID;
  whats: TransferWhat[];
  to: TransferBody['to'] & { season: ID };
  mode: 'move' | 'copy';
  include?: Partial<TransferInclude>;
  /** The toast's sentence, from what the server answered — async, to name what the target created. */
  describe: (results: AcrossResult[]) => string | Promise<string>;
  /** The undo entry's name: „Kopie nach Festival 2027". */
  label: string;
  /** Query-key prefixes of a moved page that may still be on screen — `useUndoableDelete`'s `gone`. */
  gone?: readonly unknown[];
  /**
   * Runs before the requests, on the first run and on every redo: takes the user off a page that
   * is about to leave, as a delete does. Returns the way back, taken when nothing left after all.
   */
  leave?: () => (() => void) | void;
}

/** What ran: `error` stopped it (what ran before stays, undoable); `sourceError` is a move now in both seasons. */
export type TransferOutcome = TransferRun;

/**
 * Run transfers and make them one undoable step: a toast with „Rückgängig", and the same entry on
 * the ⌘Z stack (`registerTransfer`). A run that stops partway keeps what went, undoable, and says
 * so. The two-window drop is the second caller (`TransferPayload` → `planTransfers` → this).
 */
export function useTransferRunner(): (req: TransferRequest) => Promise<TransferOutcome> {
  const { pushWithToast } = useUndo();
  const toast = useToast();
  const invalidate = useInvalidateAll();
  const qc = useQueryClient();
  return useCallback(
    async (req: TransferRequest) => {
      // A moved page is not asked for again: its 404 would toast „nicht aktualisiert".
      const settle = () => (req.gone ? invalidateAllBut(qc, req.gone) : invalidate());
      const requests = async (): Promise<TransferOutcome> => {
        const results: AcrossResult[] = [];
        for (const what of req.whats) {
          try {
            const r = await inSeason(req.source).transfer({ what, to: req.to, mode: req.mode, include: req.include });
            results.push(r);
            if (r.sourceError) return { results, sourceError: r.sourceError };
          } catch (error) {
            return { results, error };
          }
        }
        return { results };
      };
      const runAll = async (): Promise<TransferOutcome> => {
        const back = req.leave?.();
        const out = await requests();
        // Nothing went, or it is in both seasons: the page is still here.
        if (back && (out.sourceError || out.results.length === 0)) back();
        return out;
      };
      const out = await runAll();
      await settle();
      const tokens = tokensOf(out.results);
      if (!tokens.length) return out;
      const described = await req.describe(out.results);
      registerTransfer(
        {
          label: req.label,
          total: req.whats.length,
          rerun: async () => {
            const again = await runAll();
            await settle();
            return again;
          },
          undoToken: api.undoToken,
          settle: invalidate,
          onUndoFailed: (err) => toast.show({ message: errorMessage(err, 'Rückgängig ist nicht möglich.') }),
          register: pushWithToast,
        },
        tokens,
        out.error ? `${described} — ${partialNote(out.results.length, req.whats.length)}` : described,
      );
      return out;
    },
    [pushWithToast, toast, invalidate, qc],
  );
}

const PAYLOAD_NOUN: Record<TransferPayload['kind'], [string, string]> = {
  page: ['Seite', 'Seiten'],
  bereich: ['Bereich', 'Bereiche'],
  task: ['Aufgabe', 'Aufgaben'],
  event: ['Termin', 'Termine'],
  contact: ['Kontakt', 'Kontakte'],
  link: ['Dokument', 'Dokumente'],
};

/** The names behind the ids a transfer created in the target, read back from there. */
export async function createdNames(season: ID, typeIds: readonly ID[], columnIds: readonly ID[]): Promise<string> {
  if (!typeIds.length && !columnIds.length) return '';
  try {
    const [types, columns] = await Promise.all([
      typeIds.length ? inSeason(season).types() : Promise.resolve([]),
      columnIds.length ? inSeason(season).columns() : Promise.resolve([]),
    ]);
    return createdNote(
      types.filter((t) => typeIds.includes(t.id)).map((t) => t.name),
      columns.filter((c) => columnIds.includes(c.id)).map((c) => c.name),
    );
  } catch {
    // The transfer stands either way; the toast just says less.
    return '';
  }
}

/**
 * The two-window drop's whole transfer, without a dialog: a drag payload from another window, the
 * place it was dropped, copy or move — with the dialog's toast and undo.
 */
export function useTransferPayload(): (
  payload: TransferPayload,
  to: TransferRequest['to'],
  mode: 'move' | 'copy',
  include?: Partial<TransferInclude>,
) => Promise<TransferOutcome> {
  const run = useTransferRunner();
  const { data: registry } = useSeasons();
  return useCallback(
    async (payload, to, mode, include) => {
      const s = payload.source.season;
      // Nested pages are only told apart with the source's tree.
      const tree =
        payload.kind === 'page' && payload.ids.length > 1
          ? buildTree(await inSeason(s).tree(), await inSeason(s).types())
          : undefined;
      const whats = planTransfers(payload, tree);
      const label = registry?.seasons.find((x) => x.id === to.season)?.label ?? 'die andere Saison';
      const [one, many] = PAYLOAD_NOUN[payload.kind];
      return run({
        source: s,
        whats,
        to,
        mode,
        include,
        label: `${mode === 'copy' ? 'Kopieren' : 'Verschieben'} nach ${label}`,
        describe: async (results) => {
          const thing =
            results.length !== 1 ? `${results.length} ${many}` : payload.label ? (payload.kind === 'page' ? `„${payload.label}“` : `${one} „${payload.label}“`) : one;
          const note = await createdNames(
            to.season,
            results.flatMap((r) => r.created_types),
            results.flatMap((r) => r.created_columns),
          );
          return `${thing} nach ${label} ${mode === 'copy' ? 'kopiert' : 'verschoben'}${note ? ` — ${note}` : ''}`;
        },
      });
    },
    [run, registry],
  );
}

/**
 * Drop a navigation's one-shot state (`{ rename: true }`, `{ columns: true }`) once its view has
 * read it, so a reload or Back onto that entry does not act on it again.
 */
export function useDropNavState(present: boolean): void {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    // The router commits a navigation as a transition, so the window may already be on a newer
    // entry; replacing that one by this path would pull the user back here.
    if (present && (window.history.state as { key?: string } | null)?.key === location.key) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [present, location, navigate]);
}
