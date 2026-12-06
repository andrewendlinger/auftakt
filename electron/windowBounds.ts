import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Rect, Size } from './cascade';

/**
 * Where the first window of a launch was when it closed (WP-55). Only that window writes it and
 * only the next launch's first window reads it; secondary windows cascade (`cascade.ts`).
 * Imports nothing from `electron`, so `client/src/lib/windowBounds.test.ts` reaches
 * `usableBounds` from `check:unit`.
 *
 * Per-machine state, so it lives in userData and deliberately not in `seasons.json`: the registry
 * is exported and backed up, and a monitor layout must not travel with the data.
 */

export const WINDOW_BOUNDS_NAME = 'window-bounds.json';

/** A remembered window: the rectangle it would restore to, plus whether it was maximized. */
export interface SavedWindow extends Rect {
  maximized: boolean;
}

/** Pure: is this parsed JSON a rectangle at all? */
function isRect(v: unknown): v is Rect {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (['x', 'y', 'width', 'height'] as const).every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]));
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function overlap(r: Rect, wa: Rect): number {
  const w = Math.min(r.x + r.width, wa.x + wa.width) - Math.max(r.x, wa.x);
  const h = Math.min(r.y + r.height, wa.y + wa.height) - Math.max(r.y, wa.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * The bounds to open at, or `null` to fall back to `fittedSize` and Electron's centring.
 *
 * Bounds saved on an unplugged external monitor would open the window where no screen is, and
 * the app would seem not to start. So the work area with the largest overlap wins and no overlap
 * refuses. Anything less is clamped, not refused (half off an edge is often deliberate), and the
 * size is clamped up to `minimum`, which Electron enforces anyway.
 */
export function usableBounds(
  saved: SavedWindow | null,
  workAreas: readonly Rect[],
  minimum: Size,
): SavedWindow | null {
  if (!saved || workAreas.length === 0) return null;

  let best = workAreas[0]!;
  let bestOverlap = 0;
  for (const wa of workAreas) {
    const area = overlap(saved, wa);
    if (area > bestOverlap) {
      best = wa;
      bestOverlap = area;
    }
  }
  if (bestOverlap === 0) return null;

  // A work area below the minimum keeps the minimum and overflows, as fittedSize does — the two
  // must agree on the window's size.
  const width = clamp(Math.round(saved.width), minimum.width, Math.max(minimum.width, best.width));
  const height = clamp(Math.round(saved.height), minimum.height, Math.max(minimum.height, best.height));
  return {
    x: clamp(Math.round(saved.x), best.x, Math.max(best.x, best.x + best.width - width)),
    y: clamp(Math.round(saved.y), best.y, Math.max(best.y, best.y + best.height - height)),
    width,
    height,
    maximized: saved.maximized,
  };
}

/** The saved window, or null when there is none, it is unreadable, or it is not a rectangle. */
export function readWindowBounds(dir: string): SavedWindow | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dir, WINDOW_BOUNDS_NAME), 'utf8'));
    if (!isRect(raw)) return null;
    const { x, y, width, height } = raw;
    if (width <= 0 || height <= 0) return null;
    return { x, y, width, height, maximized: (raw as { maximized?: unknown }).maximized === true };
  } catch {
    /* no file yet, unreadable userData, torn write — the launch goes on centred */
    return null;
  }
}

/**
 * Temp file + rename, like `saveRegistry()` in server/src/db.ts: this runs on `close`, while the
 * app is on its way out, and a torn file is worse than none.
 */
export function writeWindowBounds(dir: string, saved: SavedWindow): void {
  const target = join(dir, WINDOW_BOUNDS_NAME);
  const tmp = `${target}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(saved), 'utf8');
    renameSync(tmp, target);
  } catch {
    /* unwritable userData — the window position is not worth a dialog on the way out */
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean up */
    }
  }
}
