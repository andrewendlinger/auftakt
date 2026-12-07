import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Bereich } from '../../api/types';
import { bottomOf, columnsFor, deriveColumns, flow, GAP, type Item } from '../../lib/gridLayout';

/** What a Bereich is assumed to measure before its first layout pass. */
const EST_HEIGHT = 200;

/**
 * The 12-column masonry grid the mockup's `Grid` draws, minus its arranging gestures: widths snap
 * to columns, heights are measured from the content (or the Bereich's fixed `h`), and `flow`
 * stacks each column in reading order.
 *
 * Tiles are placed with `left`/`top`, not a `transform` like the mockup: a transformed ancestor
 * becomes the containing block of every `position: fixed` descendant, and the app's `Modal`
 * (RecordFormModal, EventEditor, the task delete dialog) is rendered in place rather than in a
 * portal — inside a transformed tile it would open clipped to the tile.
 */
export function Grid({
  layout,
  render,
}: {
  layout: Bereich[];
  /** One tile's content; `width` is the tile's rendered pixel width (a Gruppe stacks below 560). */
  render: (b: Bereich, width: number) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const heightsRef = useRef(heights);
  heightsRef.current = heights;
  const els = useRef(new Map<string, HTMLElement>());
  const ro = useRef<ResizeObserver | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new ResizeObserver(() => setWidth(el.clientWidth));
    obs.observe(el);
    setWidth(el.clientWidth);
    return () => obs.disconnect();
  }, []);

  // Measured synchronously after every render, so the first paint already has the right heights,
  // and by a ResizeObserver for changes inside a tile that come without a re-render here.
  const measure = () => {
    const next: Record<string, number> = {};
    let changed = false;
    for (const [key, el] of els.current) {
      const h = Math.ceil(el.offsetHeight);
      next[key] = h;
      if (heightsRef.current[key] !== h) changed = true;
    }
    if (changed) setHeights((prev) => ({ ...prev, ...next }));
  };
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    ro.current = new ResizeObserver(() => measure());
    for (const el of els.current.values()) ro.current.observe(el);
    return () => ro.current?.disconnect();
  }, []);
  const measureRef = (key: string) => (el: HTMLElement | null) => {
    const prev = els.current.get(key);
    if (prev && prev !== el) ro.current?.unobserve(prev);
    if (el) {
      els.current.set(key, el);
      ro.current?.observe(el);
    } else els.current.delete(key);
  };

  const cols = width ? columnsFor(width) : 12;
  const colW = width ? (width - (cols - 1) * GAP) / cols : 0;
  const order = new Map([...layout].sort((a, b) => a.y - b.y || a.x - b.x).map((b, i) => [b.key, i]));
  const items: Item[] = layout.map((b) => ({
    id: b.key,
    x: b.x,
    w: b.w,
    key: order.get(b.key) ?? 0,
    h: b.h ?? heights[b.key] ?? EST_HEIGHT,
  }));
  const placed = flow(cols === 12 ? items : deriveColumns(items, cols), cols);
  const at = new Map(placed.map((p) => [p.id, p]));

  return (
    <div ref={ref} data-grid data-cols={cols} className="relative" style={{ height: bottomOf(placed) }}>
      {width > 0 &&
        layout.map((b) => {
          const box = at.get(b.key);
          if (!box) return null;
          const w = box.w * colW + (box.w - 1) * GAP;
          const fixed = b.h ?? null;
          return (
            <div
              key={b.key}
              data-tile={b.key}
              data-kind={b.kind}
              className="absolute"
              style={{ left: box.x * (colW + GAP), top: box.top, width: w, height: fixed ?? undefined }}
            >
              <div ref={measureRef(b.key)} className={`w-full ${fixed !== null ? 'h-full' : ''}`}>
                {render(b, w)}
              </div>
            </div>
          );
        })}
    </div>
  );
}
