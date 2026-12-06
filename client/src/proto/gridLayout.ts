/**
 * The snapping grid's layout rules — pure functions, no DOM.
 *
 * Model: a Bereich is a box of whole grid units on 12 columns. A layout is always *settled*:
 * no two boxes overlap and every box sits as high as it can (gravity towards the top, the way
 * iPhone widgets and react-grid-layout's vertical compaction behave). A box never floats free.
 *
 * Every preview during a gesture is computed from the snapshot taken when the gesture began,
 * never from the previous preview — so moving the pointer back and forth cannot drift the
 * layout, and releasing exactly where you started changes nothing.
 */

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export const ROW = 40;
export const GAP = 16;

const overlaps = (a: Box, b: Box) =>
  a.id !== b.id && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Place boxes one at a time in `order`: each is pushed below anything it collides with, then
 * floats up until something stops it. A second pass floats everything once more in reading
 * order, which closes any gap the first pass left behind.
 */
function place(order: Box[]): Box[] {
  const placed: Box[] = [];
  for (const b of order) {
    const n = { ...b };
    for (let hit = placed.find((p) => overlaps(n, p)); hit; hit = placed.find((p) => overlaps(n, p))) {
      n.y = hit.y + hit.h;
    }
    while (n.y > 0 && !placed.some((p) => overlaps({ ...n, y: n.y - 1 }, p))) n.y--;
    placed.push(n);
  }
  const sorted = [...placed].sort((a, b) => a.y - b.y || a.x - b.x);
  const done: Box[] = [];
  for (const b of sorted) {
    while (b.y > 0 && !done.some((p) => overlaps({ ...b, y: b.y - 1 }, p))) b.y--;
    done.push(b);
  }
  return done;
}

function restoreOrder(original: Box[], placed: Box[]): Box[] {
  const byId = new Map(placed.map((b) => [b.id, b]));
  return original.map((b) => byId.get(b.id) ?? b);
}

/** Settle a layout without any gesture (after removing or adding a Bereich, or a column change). */
export function settle(items: Box[]): Box[] {
  const order = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  return restoreOrder(items, place(order));
}

/**
 * The layout that results from dropping `id` at (x, y), with the pointer at `pointer` (fractional
 * grid units).
 *
 * What the pointer is over decides who yields — it is where the user is looking:
 *  - a Bereich in the same row band: the two trade columns, the way two app icons swap places
 *    (Kontakte | Links → Links | Kontakte), instead of one being shoved under the other;
 *  - a Bereich that was below the dragged one: the dragged one goes right *after* it;
 *  - a Bereich that was above: the dragged one goes right *before* it and pushes it down.
 * Those last two are list semantics, so dropping the first of three stacked Bereiche onto the
 * third gives 2, 3, 1 — not a jump of the third to the top.
 *
 * Over empty grid the dragged box simply goes where it is, everything settles around it by
 * vertical centre.
 */
export function moveTo(snapshot: Box[], id: string, x: number, y: number, pointer?: { x: number; y: number }): Box[] {
  const orig = snapshot.find((b) => b.id === id);
  if (!orig) return snapshot;
  const moved: Box = { ...orig, x, y };
  const others = snapshot.filter((b) => b.id !== id).map((b) => ({ ...b }));
  const key = new Map<string, number>(others.map((b) => [b.id, b.y + b.h / 2]));
  let movedKey = moved.y + moved.h / 2;

  const over = pointer
    ? others.find((b) => pointer.x >= b.x && pointer.x < b.x + b.w && pointer.y >= b.y && pointer.y < b.y + b.h)
    : undefined;
  if (over) {
    const oKey = over.y + over.h / 2;
    if (over.y >= orig.y + orig.h) {
      moved.y = over.y + over.h;
      movedKey = oKey + 0.001;
    } else if (over.y + over.h <= orig.y) {
      moved.y = over.y;
      movedKey = oKey - 0.001;
    } else {
      const traded = { ...over, x: Math.max(0, Math.min(orig.x, 12 - over.w)) };
      if (!overlaps(traded, moved)) over.x = traded.x;
    }
  }

  const keyed = [
    ...others.map((b) => ({ b, key: key.get(b.id) ?? b.y })),
    { b: moved, key: movedKey },
  ].sort((p, q) => p.key - q.key || p.b.x - q.b.x);
  return restoreOrder(snapshot, place(keyed.map((k) => k.b)));
}

/**
 * The layout that results from resizing `id` to w × h. The resized box keeps its corner; boxes
 * fully above it stay above, anything it grows into yields downwards.
 */
export function resizeTo(snapshot: Box[], id: string, w: number, h: number): Box[] {
  const orig = snapshot.find((b) => b.id === id);
  if (!orig) return snapshot;
  const resized: Box = { ...orig, w, h };
  const keyed = [
    ...snapshot.filter((b) => b.id !== id).map((b) => ({ b: { ...b }, key: b.y + b.h / 2 })),
    { b: resized, key: orig.y - 0.001 },
  ].sort((p, q) => p.key - q.key || p.b.x - q.b.x);
  return restoreOrder(snapshot, place(keyed.map((k) => k.b)));
}

/** First position, reading order, where a w × h box fits — for a newly added Bereich. */
export function firstFit(items: Box[], w: number, h: number, cols = 12): { x: number; y: number } {
  const bottom = items.reduce((m, b) => Math.max(m, b.y + b.h), 0);
  for (let y = 0; y <= bottom; y++) {
    for (let x = 0; x + w <= cols; x++) {
      const probe: Box = { id: '__probe', x, y, w, h };
      if (!items.some((b) => overlaps(probe, b))) return { x, y };
    }
  }
  return { x: 0, y: bottom };
}

/**
 * A narrower window: 6 columns halve every box (rounding widths up so a 5-wide rail stays a
 * readable 3), then re-settle; 1 column stacks everything in reading order. Derived only — the
 * stored layout is always the 12-column one.
 */
export function deriveColumns<T extends Box>(items: T[], cols: number): T[] {
  if (cols >= 12) return items;
  if (cols === 1) {
    let y = 0;
    return [...items]
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .map((b) => {
        const n = { ...b, x: 0, w: 1, y };
        y += b.h;
        return n;
      });
  }
  const scaled = items.map((b) => {
    const w = Math.min(cols, Math.max(1, Math.round(b.w / 2)));
    const x = Math.min(cols - w, Math.floor(b.x / 2));
    return { ...b, x, w };
  });
  const settled = settle(scaled);
  return items.map((b) => ({ ...b, ...settled.find((s) => s.id === b.id) }));
}

export function columnsFor(width: number): number {
  return width >= 640 ? 12 : width >= 420 ? 6 : 1;
}

export function bottomOf(items: Box[]): number {
  return items.reduce((m, b) => Math.max(m, b.y + b.h), 0);
}
