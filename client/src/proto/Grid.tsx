/**
 * The snapping 12-column grid, with iOS-style edit mode: wobble, drag to move with a live
 * placeholder, drag the corner to resize, (−) to remove.
 *
 * Hand-rolled with pointer events — no dnd library (the house style, cf. `lib/dragReorder.ts`).
 * Native HTML5 drag-and-drop cannot do this anyway: it gives no control over the drag image and
 * no pointer position while the image is in flight, and both are the whole feel of the thing.
 *
 * A gesture is armed on pointer-down and only becomes a drag after a few pixels, so a press that
 * does not move changes nothing. Every preview is computed from the snapshot taken at pointer-down
 * (`gridLayout.ts`). Escape cancels a gesture in flight and leaves edit mode alone.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BereichCard } from './bereiche';
import { bottomOf, columnsFor, deriveColumns, GAP, moveTo, resizeTo, ROW, type Box } from './gridLayout';
import { GripCornerIcon, MinusIcon } from './icons';
import { idNoise, KINDS, type Bereich, type ID, type Page } from './model';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Gesture {
  id: ID;
  kind: 'move' | 'resize';
  sx: number;
  sy: number;
  scroll0: number;
  origin: Box;
  originPx: Rect;
  /** Where inside the tile the pointer grabbed it, in px. */
  grabX: number;
  grabY: number;
  snapshot: Box[];
  active: boolean;
  lastKey: string;
  preview: Box[];
}

interface DragView {
  id: ID;
  kind: 'move' | 'resize';
  ghost: Rect;
  preview: Box[];
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export function Grid({
  items,
  page,
  editing,
  scroller,
  highlight,
  onCommit,
  onRemove,
  onAddToGroup,
  onRemoveFromGroup,
  onColumns,
}: {
  items: Bereich[];
  page: Page;
  editing: boolean;
  scroller: HTMLElement | null;
  highlight: ID | null;
  onCommit: (next: Bereich[]) => void;
  onRemove: (id: ID) => void;
  onAddToGroup: (groupId: ID, anchor: DOMRect) => void;
  onRemoveFromGroup: (groupId: ID, childId: ID) => void;
  onColumns: (cols: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [drag, setDrag] = useState<DragView | null>(null);
  const g = useRef<Gesture | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const cols = width ? columnsFor(width) : 12;
  const colW = width ? (width - (cols - 1) * GAP) / cols : 0;
  const stepX = colW + GAP;
  const stepY = ROW + GAP;
  useEffect(() => onColumns(cols), [cols, onColumns]);

  // The live geometry and callbacks, for the window listeners a gesture installs.
  const live = useRef({ colW, stepX, items, onCommit, scroller });
  live.current = { colW, stepX, items, onCommit, scroller };

  // Leaving edit mode (Fertig / Escape) or the page mid-gesture drops the gesture.
  useEffect(() => {
    if (!editing) cleanup.current?.();
  }, [editing]);
  useEffect(() => () => cleanup.current?.(), []);

  const toPx = (b: Box): Rect => ({
    left: b.x * stepX,
    top: b.y * stepY,
    width: b.w * colW + (b.w - 1) * GAP,
    height: b.h * ROW + (b.h - 1) * GAP,
  });

  const boxes: Box[] = items.map(({ id, x, y, w, h }) => ({ id, x, y, w, h }));
  const display: Box[] = drag ? drag.preview : cols === 12 ? boxes : deriveColumns(boxes, cols);

  function begin(e: React.PointerEvent, id: ID, kind: 'move' | 'resize') {
    if (e.button !== 0 || !e.isPrimary || !editing || cols !== 12) return;
    const origin = boxes.find((b) => b.id === id);
    if (!origin) return;
    e.preventDefault();
    e.stopPropagation();
    cleanup.current?.();
    const sc = live.current.scroller;
    const originPx = toPx(origin);
    const gridRect = ref.current?.getBoundingClientRect();
    g.current = {
      id,
      kind,
      sx: e.clientX,
      sy: e.clientY,
      scroll0: sc?.scrollTop ?? 0,
      origin,
      originPx,
      grabX: gridRect ? e.clientX - gridRect.left - originPx.left : 0,
      grabY: gridRect ? e.clientY - gridRect.top - originPx.top : 0,
      snapshot: boxes,
      active: false,
      lastKey: '',
      preview: boxes,
    };
    const last = { x: e.clientX, y: e.clientY };
    let raf = 0;

    const update = () => {
      const G = g.current;
      if (!G) return;
      const { stepX: sX, colW: cW } = live.current;
      const scNow = live.current.scroller?.scrollTop ?? 0;
      const dx = last.x - G.sx;
      const dy = last.y - G.sy + (scNow - G.scroll0);
      if (!G.active) {
        if (Math.hypot(dx, dy) < 5) return;
        G.active = true;
        document.body.classList.add(G.kind === 'move' ? 'proto-grabbing' : 'proto-resizing');
        raf = requestAnimationFrame(tick);
      }
      if (G.kind === 'move') {
        const ghost = { ...G.originPx, left: G.originPx.left + dx, top: G.originPx.top + dy };
        const x = clamp(Math.round(ghost.left / sX), 0, 12 - G.origin.w);
        const y = Math.max(0, Math.round(ghost.top / stepY));
        // The pointer in fractional grid units — what it is over decides who yields (gridLayout.ts).
        const pointer = {
          x: (ghost.left + G.grabX + GAP / 2) / sX,
          y: (ghost.top + G.grabY + GAP / 2) / stepY,
        };
        const over = G.snapshot.find(
          (b) => b.id !== G.id && pointer.x >= b.x && pointer.x < b.x + b.w && pointer.y >= b.y && pointer.y < b.y + b.h,
        );
        const key = `${x},${y},${over?.id ?? ''}`;
        if (key !== G.lastKey) {
          G.lastKey = key;
          G.preview = moveTo(G.snapshot, G.id, x, y, pointer);
        }
        setDrag({ id: G.id, kind: 'move', ghost, preview: G.preview });
      } else {
        const item = live.current.items.find((b) => b.id === G.id);
        const meta = KINDS[item?.kind ?? 'notiz'];
        const maxW = 12 - G.origin.x;
        const wPx = clamp(G.originPx.width + dx, meta.minW * cW + (meta.minW - 1) * GAP, maxW * cW + (maxW - 1) * GAP);
        const hPx = Math.max(meta.minH * ROW + (meta.minH - 1) * GAP, G.originPx.height + dy);
        const w = clamp(Math.round((wPx + GAP) / sX), meta.minW, maxW);
        const h = Math.max(meta.minH, Math.round((hPx + GAP) / stepY));
        const key = `${w}x${h}`;
        if (key !== G.lastKey) {
          G.lastKey = key;
          G.preview = resizeTo(G.snapshot, G.id, w, h);
        }
        setDrag({ id: G.id, kind: 'resize', ghost: { ...G.originPx, width: wPx, height: hPx }, preview: G.preview });
      }
    };

    // Auto-scroll while the pointer rests near the top or bottom edge of the page.
    const tick = () => {
      const G = g.current;
      const sc2 = live.current.scroller;
      if (!G?.active || !sc2) return;
      const r = sc2.getBoundingClientRect();
      const edge = 72;
      let v = 0;
      if (last.y < r.top + edge) v = -Math.ceil((r.top + edge - last.y) / 4);
      else if (last.y > r.bottom - edge) v = Math.ceil((last.y - (r.bottom - edge)) / 4);
      if (v) {
        const before = sc2.scrollTop;
        sc2.scrollTop += v;
        if (sc2.scrollTop !== before) update();
      }
      raf = requestAnimationFrame(tick);
    };

    const onMove = (ev: PointerEvent) => {
      last.x = ev.clientX;
      last.y = ev.clientY;
      update();
    };
    const finish = (commit: boolean) => {
      const G = g.current;
      if (commit && G?.active) {
        const changed = G.preview.some((p) => {
          const o = G.snapshot.find((s) => s.id === p.id);
          return !o || o.x !== p.x || o.y !== p.y || o.w !== p.w || o.h !== p.h;
        });
        if (changed) {
          live.current.onCommit(
            live.current.items.map((b) => {
              const p = G.preview.find((x) => x.id === b.id);
              return p ? { ...b, x: p.x, y: p.y, w: p.w, h: p.h } : b;
            }),
          );
        }
      }
      cleanup.current?.();
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        ev.preventDefault();
        finish(false);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    cleanup.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      cancelAnimationFrame(raf);
      document.body.classList.remove('proto-grabbing', 'proto-resizing');
      g.current = null;
      cleanup.current = null;
      setDrag(null);
    };
  }

  const rows = bottomOf(display);
  let height = rows ? rows * stepY - GAP : 0;
  if (editing) height += stepY * 2; // room to drop below the last row
  if (drag) height = Math.max(height, drag.ghost.top + drag.ghost.height + stepY);

  const dragged = drag ? display.find((b) => b.id === drag.id) : undefined;

  return (
    <div
      ref={ref}
      data-grid
      data-cols={cols}
      className={`relative ${editing ? 'select-none' : ''}`}
      style={{ height: Math.max(height, editing ? stepY * 3 : 0) }}
    >
      {editing && cols === 12 && <GridDots rows={Math.ceil(height / stepY)} colW={colW} />}

      {dragged && (
        <div
          data-placeholder
          className="proto-placeholder pointer-events-none absolute left-0 top-0 rounded-2xl"
          style={{
            transform: `translate3d(${toPx(dragged).left}px, ${toPx(dragged).top}px, 0)`,
            width: toPx(dragged).width,
            height: toPx(dragged).height,
          }}
        />
      )}

      {items.map((b) => {
        const box = display.find((d) => d.id === b.id);
        if (!box || !width) return null;
        const isDragged = drag?.id === b.id;
        let r = toPx(box);
        if (isDragged && drag) r = drag.kind === 'move' ? drag.ghost : { ...r, width: drag.ghost.width, height: drag.ghost.height };
        const deg = clamp((2.4 / (Math.max(r.width, r.height) / 2)) * 57.3, 0.2, 1.1);
        return (
          <div
            key={b.id}
            data-tile={b.id}
            data-kind={b.kind}
            className={`absolute left-0 top-0 ${editing ? (isDragged ? 'cursor-grabbing' : 'cursor-grab') : ''}`}
            style={{
              transform: `translate3d(${r.left}px, ${r.top}px, 0)`,
              width: r.width,
              height: r.height,
              zIndex: isDragged ? 30 : 1,
              touchAction: editing ? 'none' : undefined,
              transition: isDragged
                ? 'none'
                : 'transform 260ms cubic-bezier(.2,.8,.2,1), width 260ms cubic-bezier(.2,.8,.2,1), height 260ms cubic-bezier(.2,.8,.2,1)',
            }}
            onPointerDown={(e) => begin(e, b.id, 'move')}
          >
            <div
              className={`relative h-full w-full ${editing && !isDragged ? 'proto-wobble' : ''} ${editing ? 'proto-edit-tile' : ''}`}
              style={
                {
                  '--wob': `${deg.toFixed(2)}deg`,
                  '--wob-dur': `${(0.25 + idNoise(b.id, 1) * 0.07).toFixed(3)}s`,
                  '--wob-delay': `-${(idNoise(b.id, 2) * 0.6).toFixed(3)}s`,
                } as React.CSSProperties
              }
            >
              <div
                className={`h-full w-full rounded-2xl transition-[transform,box-shadow] duration-150 ${
                  isDragged ? (drag?.kind === 'move' ? 'proto-lifted' : 'shadow-xl') : ''
                } ${highlight === b.id ? 'proto-flash' : ''}`}
              >
                <BereichCard
                  b={b}
                  page={page}
                  editing={editing}
                  width={r.width}
                  onAddToGroup={b.kind === 'gruppe' ? (anchor) => onAddToGroup(b.id, anchor) : undefined}
                  onRemoveChild={b.kind === 'gruppe' ? (cid) => onRemoveFromGroup(b.id, cid) : undefined}
                />
              </div>
              {editing && (
                <>
                  <button
                    type="button"
                    data-remove={b.id}
                    title="Bereich entfernen"
                    aria-label="Bereich entfernen"
                    className="absolute -left-2.5 -top-2.5 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full bg-neutral-500 text-white shadow-md ring-2 ring-white transition hover:scale-110 hover:bg-red-600"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => onRemove(b.id)}
                  >
                    <MinusIcon />
                  </button>
                  {cols === 12 && (
                    <span
                      data-resize={b.id}
                      title="Größe ändern"
                      className="absolute -bottom-2 -right-2 z-10 inline-flex h-6 w-6 cursor-nwse-resize items-center justify-center rounded-full bg-white text-neutral-500 shadow-md ring-1 ring-black/10 transition hover:scale-110 hover:text-neutral-800"
                      onPointerDown={(e) => begin(e, b.id, 'resize')}
                    >
                      <GripCornerIcon />
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Faint column guides behind the tiles while arranging — the grid you are snapping to. */
function GridDots({ rows, colW }: { rows: number; colW: number }) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {Array.from({ length: 12 }, (_, i) => (
        <div
          key={i}
          className="absolute top-0 rounded-xl bg-neutral-900/[0.025]"
          style={{ left: i * (colW + GAP), width: colW, height: Math.max(rows, 1) * (ROW + GAP) }}
        />
      ))}
    </div>
  );
}
