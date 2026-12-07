/**
 * The grid's layout rules — pure functions, no DOM. Taken over unchanged from the mockup
 * (`proto/gridLayout.ts`); the gesture half (`moveTo`, `insertAt`, `resizeTo`, `shortestFit`) is
 * what the arranging mode builds on.
 *
 * Masonry. Widths snap to 12 columns; heights are whatever the content needs (or a
 * fixed height the user dragged). A layout is an *order* plus columns: boxes are placed one by
 * one in order, each as high as the boxes already placed in its columns allow (a skyline). So a
 * short Bereich in the right rail is followed directly by the next one in that rail, whatever
 * happens in the left column — no holes, no row grid.
 *
 * Every preview during a gesture is computed from the snapshot taken when the gesture began, never
 * from the previous preview — moving the pointer back and forth cannot drift the layout, and
 * releasing exactly where you started changes nothing.
 */

export const GAP = 16;
/** A fixed height never goes below this — a header and one line. */
export const MIN_FIXED_H = 88;

/** A box to place: columns, an order key, a height in px. */
export interface Item {
  id: string;
  x: number;
  w: number;
  key: number;
  h: number;
}

export interface Placed extends Item {
  top: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const centre = (b: Placed) => b.top + b.h / 2;

/** Place in key order; each box sits right under the lowest box already placed in its columns. */
export function flow(items: Item[], cols = 12): Placed[] {
  const order = [...items].sort((a, b) => a.key - b.key || a.x - b.x);
  const sky = new Array<number>(cols).fill(0);
  const out = new Map<string, Placed>();
  for (const b of order) {
    const w = Math.min(b.w, cols);
    const x = clamp(b.x, 0, cols - w);
    let top = 0;
    for (let c = x; c < x + w; c++) top = Math.max(top, sky[c]!);
    out.set(b.id, { ...b, x, w, top });
    for (let c = x; c < x + w; c++) sky[c] = top + b.h + GAP;
  }
  return items.map((b) => out.get(b.id)!);
}

/** Order keys 0, 1, 2 … in the order the boxes ended up in (top, then column). */
export function ranks(placed: Placed[]): Map<string, number> {
  const sorted = [...placed].sort((a, b) => a.top - b.top || a.x - b.x);
  return new Map(sorted.map((b, i) => [b.id, i]));
}

const hit = (b: Placed, p: { x: number; y: number }) => p.x >= b.x && p.x < b.x + b.w && p.y >= b.top && p.y < b.top + b.h;

/** Which box of `snap` the pointer (x in fractional columns, y in px) is over. */
export function boxAt(snap: Placed[], p: { x: number; y: number }, except?: string): Placed | undefined {
  return snap.find((b) => b.id !== except && hit(b, p));
}

/**
 * The order that results from dropping `id` at column `x` with its top at `ghostTop`.
 *
 * What the pointer is over decides who yields — it is where the user is looking:
 *  - a Bereich in the same band: the two trade places (Kontakte | Links → Links | Kontakte);
 *  - a Bereich that was below the dragged one: the dragged one goes right *after* it;
 *  - a Bereich that was above: the dragged one goes right *before* it.
 * Over empty grid, the dragged box goes where its centre is.
 */
export function moveTo(snap: Placed[], id: string, x: number, ghostTop: number, pointer: { x: number; y: number }): Item[] {
  const orig = snap.find((b) => b.id === id);
  if (!orig) return snap;
  const others: Item[] = snap.filter((b) => b.id !== id).map((b) => ({ id: b.id, x: b.x, w: b.w, h: b.h, key: centre(b) }));
  const moved: Item = { id, x, w: orig.w, h: orig.h, key: ghostTop + orig.h / 2 };
  const over = boxAt(snap, pointer, id);
  if (over) {
    const o = others.find((b) => b.id === over.id)!;
    if (over.top >= orig.top + orig.h) moved.key = o.key + 0.001;
    else if (over.top + over.h <= orig.top) moved.key = o.key - 0.001;
    else {
      // Same band: swap within the span the two cover.
      let mx: number;
      let ox: number;
      if (orig.x > over.x) {
        mx = over.x;
        ox = orig.x + orig.w - over.w;
      } else {
        ox = orig.x;
        mx = over.x + over.w - orig.w;
      }
      const fits = ox >= 0 && ox + over.w <= 12 && mx >= 0 && mx + orig.w <= 12;
      if (fits && (mx + orig.w <= ox || ox + over.w <= mx)) {
        moved.x = mx;
        o.x = ox;
        moved.key = centre(orig);
      }
    }
  }
  return [...others, moved];
}

/** A box that is not in the layout yet (a Bereich lifted out of a Gruppe) dropped into it. */
export function insertAt(
  base: Placed[],
  item: { id: string; w: number; h: number },
  x: number,
  ghostTop: number,
  pointer: { x: number; y: number },
): Item[] {
  const others: Item[] = base.map((b) => ({ id: b.id, x: b.x, w: b.w, h: b.h, key: centre(b) }));
  const moved: Item = { id: item.id, x, w: item.w, h: item.h, key: ghostTop + item.h / 2 };
  const over = boxAt(base, pointer);
  if (over) moved.key = pointer.y < centre(over) ? centre(over) - 0.001 : centre(over) + 0.001;
  return [...others, moved];
}

/** Resize keeps the box's place in the order; whatever it grows into yields downwards. */
export function resizeTo(snap: Placed[], id: string, w: number, h: number): Item[] {
  const orig = snap.find((b) => b.id === id);
  if (!orig) return snap;
  return snap.map((b) =>
    b.id === id ? { id, x: b.x, w, h, key: orig.top - 0.001 } : { id: b.id, x: b.x, w: b.w, h: b.h, key: centre(b) },
  );
}

/** The column where a new box of width `w` would sit highest — for a newly added Bereich. */
export function shortestFit(placed: Placed[], w: number, cols = 12): number {
  const sky = new Array<number>(cols).fill(0);
  for (const b of placed) for (let c = b.x; c < b.x + b.w && c < cols; c++) sky[c] = Math.max(sky[c]!, b.top + b.h + GAP);
  let best = 0;
  let bestTop = Infinity;
  for (let x = 0; x + w <= cols; x++) {
    let top = 0;
    for (let c = x; c < x + w; c++) top = Math.max(top, sky[c]!);
    if (top < bestTop) {
      bestTop = top;
      best = x;
    }
  }
  return best;
}

/**
 * A narrower window: 6 columns halve every box (rounding widths so a 5-wide rail stays a readable
 * 3), 1 column stacks everything in order. Derived only — the stored layout is the 12-column one.
 */
export function deriveColumns(items: Item[], cols: number): Item[] {
  if (cols >= 12) return items;
  if (cols === 1) return items.map((b) => ({ ...b, x: 0, w: 1 }));
  return items.map((b) => {
    const w = Math.min(cols, Math.max(1, Math.round(b.w / 2)));
    return { ...b, w, x: Math.min(cols - w, Math.floor(b.x / 2)) };
  });
}

export function columnsFor(width: number): number {
  return width >= 640 ? 12 : width >= 420 ? 6 : 1;
}

export function bottomOf(placed: Placed[]): number {
  return placed.reduce((m, b) => Math.max(m, b.top + b.h), 0);
}
