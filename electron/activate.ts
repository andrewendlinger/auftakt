/**
 * What clicking the Dock icon means (macOS). Imports nothing from `electron`, so
 * `client/src/lib/activate.test.ts` can drive the branch matrix from `check:unit` — no other
 * automated run reaches the Dock.
 */

export interface ActivatableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
}

export interface ActivatePlan<T> {
  /** Open a window: the app is running with nothing left to show. */
  create: boolean;
  /** The windows to `restore()`, in the order `getAllWindows()` handed them over. */
  restore: T[];
}

/**
 * - Nothing left → open a window.
 * - Something on screen → do nothing, as Finder and Safari do: minimizing the others was deliberate.
 * - Everything minimized → restore all of them; macOS brings back only one by itself (WP-67).
 *
 * „On screen" is read off the windows, never from the `activate` event's `hasVisibleWindows`,
 * which is `true` while every window is minimized (Electron 43.3.0 / macOS 15.6, WP-67b — see
 * docs/DECISIONS.md „`hasVisibleWindows` lügt, wenn alles minimiert ist …"). `isMinimized()`, not
 * `isVisible()`, so a window that is merely hidden (Cmd+H, or still on its way up) counts as on screen.
 *
 * Destroyed windows are dropped first: a closing window can still be in `getAllWindows()`.
 */
export function activatePlan<T extends ActivatableWindow>(windows: readonly T[]): ActivatePlan<T> {
  const live = windows.filter((w) => !w.isDestroyed());
  if (live.length === 0) return { create: true, restore: [] };
  if (live.some((w) => !w.isMinimized())) return { create: false, restore: [] };
  return { create: false, restore: live };
}
