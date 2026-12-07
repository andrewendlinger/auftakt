/**
 * Polling. The gates wait for a *condition*, never a duration (docs/VERIFYING.md): a fixed sleep is
 * a flake on a loaded CI runner and dead time everywhere else.
 */

/** @param {number} ms */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll `ready` until it returns something truthy, or give up. A throw is „not up yet" (a `fetch`
 * against a port nothing listens on yet), so it is caught.
 *
 * `dead` ends the wait at once when the child has already exited — a failed seed, a taken port —
 * instead of reporting „kam nicht hoch" after the full timeout. Both messages are the caller's
 * own diagnosis, naming what failed and carrying its log tail.
 *
 * @param {() => unknown | Promise<unknown>} ready
 * @param {{
 *   timeoutMs: number,
 *   intervalMs: number,
 *   dead?: () => string | null | undefined,
 *   onTimeout: () => string,
 * }} opts
 * @returns {Promise<void>}
 */
export async function waitUntil(ready, { timeoutMs, intervalMs, dead, onTimeout }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const obituary = dead?.();
    if (obituary) throw new Error(obituary);
    try {
      if (await ready()) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(onTimeout());
    await sleep(intervalMs);
  }
}
