/**
 * Writes that have published optimistically and not yet been answered, by query key. `refetchNow`
 * (hooks.ts) reads past the cache for what another window wrote — but a GET can be *behind* what
 * this window wrote a moment ago. `useSettingsArray.write` publishes into the cache, then awaits the
 * PATCH (SHL-10), and `removalUndoEntry.revert` refreshes before reading `current()`: 🗑 then Cmd+Z
 * could GET the pre-removal layout and throw „layout entry … is no longer hidden" for a removal that
 * happened.
 *
 * So a refresh waits for this window's own writes registered before it started (later ones are a
 * later state). All three stores register, the landing too — its generation guard makes the write
 * safe, but `revert` reads first. `landingUpdate` must not go through `refetchNow` for its own read:
 * it is the pending write on `['landing']` and would wait for itself.
 *
 * Module state, because writer and reader are often different components (an undo arm runs from a
 * page the store no longer lives on). `queueWrite` below orders the writes themselves (WP-82).
 */

const pending = new Map<string, Set<Promise<unknown>>>();

/** Query keys are arrays; this is their identity for the map. */
export function pendingKey(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey);
}

/** Register an in-flight write and hand its promise straight back, so callers can `return` it. */
export function trackPending<T>(key: string, run: Promise<T>): Promise<T> {
  let set = pending.get(key);
  if (!set) pending.set(key, (set = new Set()));
  set.add(run);
  // Settled either way: a rejected write is no longer in flight, and leaving it in the set would
  // make every later refresh await a promise that can never clear.
  const done = () => {
    const current = pending.get(key);
    if (!current) return;
    current.delete(run);
    if (!current.size) pending.delete(key);
  };
  void run.then(done, done);
  return run;
}

/** Resolve once every write registered *now* has settled. Resolves immediately when there are none. */
export async function settlePending(key: string): Promise<void> {
  const set = pending.get(key);
  if (!set?.size) return;
  await Promise.allSettled([...set]);
}

/**
 * The promise a *new* write on this key has to wait behind — the tail of its queue. Empty for a
 * key with nothing in flight, so the common case queues behind nothing and costs one microtask.
 */
const tails = new Map<string, Promise<unknown>>();

const noop = () => {};

/**
 * Send one key's writes one at a time, in the order they were made (WP-82). The optimistic stores
 * persist their whole value on every change, so concurrent PATCHes are decided by whichever the
 * server applies last — measured in docs/VERIFYING.md „Die Spaltentypen (#114)". The caller still
 * composes and publishes optimistically; this fixes only the arrival order: write n+1 waits until
 * write n's whole `run` has settled.
 *
 * What `run` covers is the caller's choice: `useEntityColumns` puts its `invalidate()` inside, so a
 * burst also serialises the refetches (which would otherwise `cancelRefetch` each other); keep the
 * refetch outside to order only the write.
 *
 * The price: `fetch` has no timeout, so a write the server never answers parks this key's queue
 * while the cache says the writes worked — accepted, as a hung local socket means the app is already
 * broken. Its own map, keyed like `trackPending`: only writes of the same value need ordering.
 */
export function queueWrite<T>(key: string, run: () => Promise<T>): Promise<T> {
  const mine = (tails.get(key) ?? Promise.resolve()).then(run);
  // The stored tail is the *swallowed* promise: a write that rejected is still finished, and a
  // queue that stalled on one failure would strand every write made after it.
  const tail = mine.then(noop, noop);
  tails.set(key, tail);
  void tail.then(() => {
    // The identity test is load-bearing: an unconditional delete lets a write registered after an
    // early one settled race a sibling still in flight — WP-82's bug again. Covered by „still
    // queues behind a write in flight, even after an earlier one has drained".
    if (tails.get(key) === tail) tails.delete(key);
  });
  return mine;
}

/** Test seam — both maps are module state and would otherwise leak between cases. */
export function clearPending(): void {
  pending.clear();
  tails.clear();
}
