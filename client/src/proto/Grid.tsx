/**
 * The 12-column masonry grid, with iOS-style edit mode: wobble, drag to move with a live
 * placeholder, drag the corner to resize, (−) to remove, „⋯" for more.
 *
 * Heights are measured, not stored: a Bereich is as tall as its content (`flow` in
 * `gridLayout.ts` stacks them per column). Dragging the corner *down or up* fixes a height —
 * the content then scrolls inside — and a double-click on the corner, or the „automatisch" pill,
 * hands the height back to the content. Widths always snap to the columns.
 *
 * One move gesture, three destinations, decided by what is under the pointer:
 *  - empty grid or another Bereich → rearrange (pointer-intent rules in `gridLayout.ts`);
 *  - the body of a Gruppe → into the Gruppe, at the slot under the pointer;
 *  - a page in the sidebar or the breadcrumbs → the Bereich moves there with its content.
 * A child of a Gruppe can be lifted out the same way and dropped anywhere of the three.
 *
 * Hand-rolled with pointer events — no dnd library (the house style, cf. `lib/dragReorder.ts`):
 * native DnD gives no pointer position while the image is in flight, which is the whole feel.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BereichCard } from './bereiche';
import { setDropHover } from './dnd';
import {
  boxAt,
  bottomOf,
  columnsFor,
  deriveColumns,
  flow,
  GAP,
  insertAt,
  MIN_FIXED_H,
  moveTo,
  ranks,
  resizeTo,
  type Item,
  type Placed,
} from './gridLayout';
import { GripCornerIcon, MinusIcon } from './icons';
import { findBereich, idNoise, KINDS, ordered, type Bereich, type ID, type Page } from './model';
import { GridCtx, type GridCtxValue } from './ui';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type DropTarget =
  | { mode: 'grid' }
  | { mode: 'group'; groupId: ID; index: number; full: boolean }
  | { mode: 'page'; pageId: ID; valid: boolean }
  | { mode: 'none' };

interface Gesture {
  kind: 'move' | 'resize' | 'child';
  id: ID;
  /** For a child: the Gruppe it came from. */
  groupId: ID | null;
  sx: number;
  sy: number;
  grabX: number;
  grabY: number;
  /** Width in columns of what is being dragged (a lifted child gets its kind's start width). */
  w: number;
  snapshot: Placed[];
  originPx: Rect;
  origFixed: number | null;
  active: boolean;
  lastKey: string;
  plan: Item[] | null;
  target: DropTarget;
  fixedH: number | null;
  newW: number;
}

interface DragView {
  kind: Gesture['kind'];
  id: ID;
  ghost: Rect;
  plan: Item[] | null;
  target: DropTarget;
  fixedH: number | null;
  newW: number;
  pointer: { x: number; y: number };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const HEADER = 44;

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
  onToPage,
  onColumns,
}: {
  items: Bereich[];
  page: Page;
  editing: boolean;
  scroller: HTMLElement | null;
  highlight: ID | null;
  onCommit: (next: Bereich[]) => void;
  onRemove: (id: ID) => void;
  onAddToGroup: (groupId: ID) => void;
  onRemoveFromGroup: (groupId: ID, childId: ID) => void;
  onToPage: (bereichId: ID, pageId: ID) => void;
  onColumns: (cols: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [heights, setHeights] = useState<Record<ID, number>>({});
  const [ready, setReady] = useState(false);
  const [drag, setDrag] = useState<DragView | null>(null);
  const [hidden, setHidden] = useState<ID | null>(null);
  const g = useRef<Gesture | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const els = useRef(new Map<ID, HTMLElement>());
  const ro = useRef<ResizeObserver | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new ResizeObserver(() => setWidth(el.clientWidth));
    obs.observe(el);
    setWidth(el.clientWidth);
    return () => obs.disconnect();
  }, []);

  // Content heights: measured synchronously after every render (so the first paint is already
  // right), and by a ResizeObserver for changes that happen inside a card without a re-render.
  const measure = () => {
    const next: Record<ID, number> = {};
    let changed = false;
    for (const [id, el] of els.current) {
      const h = Math.ceil(el.offsetHeight);
      next[id] = h;
      if (heightsRef.current[id] !== h) changed = true;
    }
    if (changed) setHeights((prev) => ({ ...prev, ...next }));
  };
  const heightsRef = useRef(heights);
  heightsRef.current = heights;
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    ro.current = new ResizeObserver(() => measure());
    for (const el of els.current.values()) ro.current.observe(el);
    const t = requestAnimationFrame(() => setReady(true));
    return () => {
      cancelAnimationFrame(t);
      ro.current?.disconnect();
    };
  }, []);
  const measureRef = (id: ID) => (el: HTMLElement | null) => {
    const prev = els.current.get(id);
    if (prev && prev !== el) ro.current?.unobserve(prev);
    if (el) {
      els.current.set(id, el);
      ro.current?.observe(el);
    } else els.current.delete(id);
  };

  const cols = width ? columnsFor(width) : 12;
  const colW = width ? (width - (cols - 1) * GAP) / cols : 0;
  const stepX = colW + GAP;
  useEffect(() => onColumns(cols), [cols, onColumns]);

  const rank = useMemo(() => new Map(ordered(items).map((b, i) => [b.id, i])), [items]);
  const hOf = (b: Bereich) => b.fixedH ?? heights[b.id] ?? KINDS[b.kind].est;
  const base: Item[] = items.map((b) => ({ id: b.id, x: b.x, w: b.w, key: rank.get(b.id) ?? 0, h: hOf(b) }));

  // The live height of anything that might be in a plan — the resized Bereich follows the gesture.
  const liveH = (id: ID): number => {
    if (drag?.kind === 'resize' && drag.id === id) return drag.fixedH ?? heights[id] ?? 200;
    const b = items.find((x) => x.id === id);
    if (b) return hOf(b);
    return heights[id] ?? 160;
  };

  // The live geometry and callbacks, for the window listeners a gesture installs.
  const live = useRef({ colW, stepX, items, base, onCommit, onToPage, scroller, page, liveH });
  live.current = { colW, stepX, items, base, onCommit, onToPage, scroller, page, liveH };

  // Leaving edit mode (Fertig / Escape) or the page mid-gesture drops the gesture.
  useEffect(() => {
    if (!editing) cleanup.current?.();
  }, [editing]);
  useEffect(() => () => cleanup.current?.(), []);

  const pxOf = (b: Placed): Rect => ({ left: b.x * stepX, top: b.top, width: b.w * colW + (b.w - 1) * GAP, height: b.h });

  // What is on screen: the gesture's plan if it has one; while a Bereich hovers a Gruppe or a
  // page, the layout as it was when the gesture began (its slot stays reserved); else the page.
  let planned: Item[] = base;
  if (drag?.plan) planned = drag.plan.map((p) => ({ ...p, h: liveH(p.id) }));
  else if (drag && drag.kind !== 'child' && g.current) planned = g.current.snapshot.map((b) => ({ ...b, h: liveH(b.id) }));
  const display = flow(cols === 12 ? planned : deriveColumns(planned, cols), cols);
  const at = new Map(display.map((b) => [b.id, b]));

  function startGesture(e: React.PointerEvent, G: Omit<Gesture, 'sx' | 'sy' | 'active' | 'lastKey' | 'plan' | 'target'>) {
    e.preventDefault();
    e.stopPropagation();
    cleanup.current?.();
    g.current = { ...G, sx: e.clientX, sy: e.clientY, active: false, lastKey: '', plan: null, target: { mode: 'grid' } };
    const last = { x: e.clientX, y: e.clientY };
    let raf = 0;

    const update = () => {
      const G = g.current;
      const grid = ref.current;
      if (!G || !grid) return;
      const L = live.current;
      const gr = grid.getBoundingClientRect();
      const dx = last.x - G.sx;
      const dy = last.y - G.sy;
      if (!G.active) {
        if (Math.hypot(dx, dy) < 5) return;
        G.active = true;
        document.body.classList.add(G.kind === 'resize' ? 'proto-resizing' : 'proto-grabbing');
        if (G.kind === 'child') setHidden(G.id);
        raf = requestAnimationFrame(tick);
      }
      const gx = last.x - gr.left - G.grabX;
      const gy = last.y - gr.top - G.grabY;
      const pointer = { x: (last.x - gr.left + GAP / 2) / L.stepX, y: last.y - gr.top };

      if (G.kind === 'resize') {
        const b = L.items.find((x) => x.id === G.id);
        const meta = KINDS[b?.kind ?? 'notiz'];
        const maxW = 12 - G.snapshot.find((x) => x.id === G.id)!.x;
        const wPx = clamp(G.originPx.width + dx, meta.minW * L.colW + (meta.minW - 1) * GAP, maxW * L.colW + (maxW - 1) * GAP);
        const w = clamp(Math.round((wPx + GAP) / L.stepX), meta.minW, maxW);
        let fixedH: number | null = null;
        if (G.origFixed !== null || Math.abs(dy) >= 20) {
          let h = Math.max(MIN_FIXED_H, Math.round((G.originPx.height + dy) / 8) * 8);
          // A fixed height snaps to the bottom edge of a neighbour when close — rails line up.
          for (const o of G.snapshot) {
            if (o.id === G.id) continue;
            const edge = o.top + o.h - G.originPx.top;
            if (edge >= MIN_FIXED_H && Math.abs(edge - h) <= 10) h = edge;
          }
          fixedH = h;
        }
        const key = `${w}:${fixedH}`;
        if (key !== G.lastKey) {
          G.lastKey = key;
          G.plan = resizeTo(G.snapshot, G.id, w, fixedH ?? L.liveH(G.id));
        }
        G.fixedH = fixedH;
        G.newW = w;
        setDrag({ kind: 'resize', id: G.id, ghost: { ...G.originPx, width: wPx }, plan: G.plan, target: { mode: 'grid' }, fixedH, newW: w, pointer });
        return;
      }

      const ghost: Rect = { left: gx, top: gy, width: G.w * L.colW + (G.w - 1) * GAP, height: G.originPx.height };
      // 1. Over a page outside the grid (sidebar row, breadcrumb)?
      const hitEl = document.elementFromPoint(last.x, last.y) as HTMLElement | null;
      const pageEl = hitEl?.closest<HTMLElement>('[data-drop-page]');
      if (pageEl && !grid.contains(pageEl)) {
        const pageId = pageEl.dataset.dropPage!;
        const valid = pageId !== L.page.id;
        G.target = { mode: 'page', pageId, valid };
        G.plan = null;
        G.lastKey = '';
        setDropHover({ pageId, tone: valid ? 'move' : 'invalid', text: valid ? 'Bereich hierher verschieben' : 'ist schon hier' });
        setDrag({ kind: G.kind, id: G.id, ghost, plan: null, target: G.target, fixedH: null, newW: G.w, pointer: { x: last.x, y: last.y } });
        return;
      }
      setDropHover(null);

      // Hit-testing uses a fixed reference so a preview can never move the target away from the
      // pointer: the gesture's snapshot, or — for a lifted child — the layout without it.
      const ref0: Placed[] = G.kind === 'child' ? flow(L.base) : G.snapshot;
      const dragged = G.kind === 'child' ? findBereich(L.items, G.id)?.b : L.items.find((x) => x.id === G.id);

      // 2. Over the body of a Gruppe?
      const group = dragged?.kind === 'gruppe' ? undefined : ref0.find((b) => {
        if (b.id === G.id) return false;
        const it = L.items.find((x) => x.id === b.id);
        return it?.kind === 'gruppe' && pointer.x >= b.x && pointer.x < b.x + b.w && pointer.y >= b.top + HEADER && pointer.y < b.top + b.h;
      });
      if (group) {
        const gi = L.items.find((x) => x.id === group.id)!;
        const kids = (gi.children ?? []).filter((c) => c.id !== G.id);
        const n = kids.length;
        const gw = group.w * L.colW + (group.w - 1) * GAP;
        let index: number;
        if (gw >= 560) index = Math.round((last.x - gr.left - group.x * L.stepX - 16) / ((gw - 32) / Math.max(n, 1)));
        else index = Math.round((pointer.y - group.top - HEADER) / ((group.h - HEADER - 12) / Math.max(n, 1)));
        G.target = { mode: 'group', groupId: group.id, index: clamp(index, 0, n), full: n >= 4 };
        G.plan = null;
        G.lastKey = '';
        setDrag({ kind: G.kind, id: G.id, ghost, plan: null, target: G.target, fixedH: null, newW: G.w, pointer });
        return;
      }

      // 3. Rearrange on the grid.
      const x = clamp(Math.round(gx / L.stepX), 0, 12 - G.w);
      const over = boxAt(ref0, pointer, G.id);
      const key = `${x},${Math.round(gy / 24)},${over?.id ?? ''}`;
      if (key !== G.lastKey || G.target.mode !== 'grid') {
        G.lastKey = key;
        G.plan =
          G.kind === 'move'
            ? moveTo(G.snapshot, G.id, x, gy, pointer)
            : insertAt(ref0, { id: G.id, w: G.w, h: L.liveH(G.id) }, x, gy, pointer);
      }
      G.target = { mode: 'grid' };
      setDrag({ kind: G.kind, id: G.id, ghost, plan: G.plan, target: G.target, fixedH: null, newW: G.w, pointer });
    };

    // Auto-scroll while the pointer rests near the top or bottom edge of the page.
    const tick = () => {
      const G = g.current;
      const sc = live.current.scroller;
      if (!G?.active || !sc) return;
      const r = sc.getBoundingClientRect();
      const edge = 72;
      let v = 0;
      if (last.x >= r.left) {
        if (last.y < r.top + edge) v = -Math.ceil((r.top + edge - last.y) / 4);
        else if (last.y > r.bottom - edge) v = Math.ceil((last.y - (r.bottom - edge)) / 4);
      }
      if (v) {
        const before = sc.scrollTop;
        sc.scrollTop += v;
        if (sc.scrollTop !== before) update();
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
      if (commit && G?.active) apply(G);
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
      setDropHover(null);
      g.current = null;
      cleanup.current = null;
      setDrag(null);
      setHidden(null);
    };
  }

  /** Turn a finished gesture into the page's next layout. */
  function apply(G: Gesture) {
    const L = live.current;
    const t = G.target;
    if (t.mode === 'page') {
      if (t.valid) L.onToPage(G.id, t.pageId);
      return;
    }
    if (t.mode === 'none') return;

    // Take the dragged Bereich out of wherever it is.
    const found = findBereich(L.items, G.id);
    if (!found) return;
    const lifted: Bereich = { ...found.b };
    const without = (list: Bereich[]): Bereich[] =>
      list
        .filter((b) => b.id !== G.id)
        .map((b) => (b.children ? { ...b, children: b.children.filter((c) => c.id !== G.id) } : b));

    if (t.mode === 'group') {
      if (t.full) return;
      const rest = without(L.items);
      const next = rest.map((b) => {
        if (b.id !== t.groupId) return b;
        const kids = [...(b.children ?? [])];
        kids.splice(t.index, 0, { ...lifted, x: 0, w: 0, y: 0, fixedH: undefined, children: undefined });
        return { ...b, children: kids };
      });
      const same = JSON.stringify(next) === JSON.stringify(L.items);
      if (!same) L.onCommit(rerank(next));
      return;
    }

    // grid
    if (!G.plan) return;
    const placed = flow(G.plan.map((p) => ({ ...p, h: L.liveH(p.id) })));
    const order = ranks(placed);
    const pos = new Map(placed.map((p) => [p.id, p]));
    let next: Bereich[];
    if (G.kind === 'child') {
      const p = pos.get(G.id)!;
      next = [...without(L.items), { ...lifted, x: p.x, w: p.w, y: 0, children: undefined }];
    } else next = L.items.map((b) => b);
    next = next.map((b) => {
      const p = pos.get(b.id);
      if (!p) return b;
      const r: Bereich = { ...b, x: p.x, y: order.get(b.id) ?? b.y };
      if (G.kind === 'resize' && b.id === G.id) {
        r.w = G.newW;
        if (G.fixedH === null) delete r.fixedH;
        else r.fixedH = G.fixedH;
      }
      return r;
    });
    const changed = JSON.stringify(ordered(next)) !== JSON.stringify(ordered(L.items));
    if (changed) L.onCommit(next);
  }

  function begin(e: React.PointerEvent, id: ID, kind: 'move' | 'resize') {
    if (e.button !== 0 || !e.isPrimary || !editing || cols !== 12) return;
    const snap = flow(base);
    const origin = snap.find((b) => b.id === id);
    const grid = ref.current;
    if (!origin || !grid) return;
    const gr = grid.getBoundingClientRect();
    const originPx = pxOf(origin);
    const b = items.find((x) => x.id === id)!;
    startGesture(e, {
      kind,
      id,
      groupId: null,
      grabX: e.clientX - gr.left - originPx.left,
      grabY: e.clientY - gr.top - originPx.top,
      w: origin.w,
      snapshot: snap,
      originPx,
      origFixed: b.fixedH ?? null,
      fixedH: b.fixedH ?? null,
      newW: origin.w,
    });
  }

  const gridCtx: GridCtxValue = {
    hiddenChild: hidden,
    groupDrop: drag?.target.mode === 'group' ? drag.target : null,
    beginChild: (e, groupId, childId) => {
      if (e.button !== 0 || !e.isPrimary || !editing || cols !== 12) return;
      const grid = ref.current;
      const child = findBereich(items, childId)?.b;
      if (!grid || !child) return;
      const gr = grid.getBoundingClientRect();
      const slot = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const w = KINDS[child.kind].w;
      const wPx = w * colW + (w - 1) * GAP;
      startGesture(e, {
        kind: 'child',
        id: childId,
        groupId,
        grabX: clamp(e.clientX - slot.left, 12, wPx - 12),
        grabY: clamp(e.clientY - slot.top, 8, 40),
        w,
        snapshot: flow(base),
        originPx: { left: slot.left - gr.left, top: slot.top - gr.top, width: wPx, height: slot.height },
        origFixed: null,
        fixedH: null,
        newW: w,
      });
    },
  };

  const lifted = drag?.kind === 'child' ? findBereich(items, drag.id)?.b : undefined;
  let height = bottomOf(display);
  if (editing) height += 140; // room to drop below the last Bereich
  if (drag) height = Math.max(height, drag.ghost.top + drag.ghost.height + 40);
  const draggedBox = drag && drag.target.mode === 'grid' ? at.get(drag.id) : undefined;
  const originBox = drag && drag.kind === 'move' && drag.target.mode !== 'grid' ? g.current?.snapshot.find((b) => b.id === drag.id) : undefined;

  return (
    <GridCtx.Provider value={gridCtx}>
      <div
        ref={ref}
        data-grid
        data-cols={cols}
        className={`relative ${editing ? 'select-none' : ''}`}
        style={{ height: Math.max(height, editing ? 200 : 0) }}
      >
        {editing && cols === 12 && <GridDots height={height} colW={colW} />}

        {drag && draggedBox && drag.kind !== 'resize' && (
          <div
            data-placeholder
            className="proto-placeholder pointer-events-none absolute left-0 top-0 rounded-2xl"
            style={{
              transform: `translate3d(${pxOf(draggedBox).left}px, ${draggedBox.top}px, 0)`,
              width: pxOf(draggedBox).width,
              height: liveH(drag.id),
            }}
          />
        )}
        {originBox && (
          <div
            data-placeholder="origin"
            className="pointer-events-none absolute left-0 top-0 rounded-2xl border-2 border-dashed border-neutral-300/70"
            style={{ transform: `translate3d(${pxOf(originBox).left}px, ${originBox.top}px, 0)`, width: pxOf(originBox).width, height: originBox.h }}
          />
        )}

        {items.map((b) => {
          const box = at.get(b.id);
          if (!box || !width) return null;
          const isDragged = drag?.id === b.id && drag.kind !== 'child';
          let r = pxOf(box);
          if (isDragged && drag) {
            if (drag.kind === 'resize') r = { ...r, width: drag.ghost.width };
            else r = { ...drag.ghost, width: r.width };
          }
          const fixed = isDragged && drag?.kind === 'resize' ? drag.fixedH : (b.fixedH ?? null);
          const deg = clamp((2.4 / (Math.max(r.width, liveH(b.id)) / 2)) * 57.3, 0.2, 1.1);
          const dropInto = drag?.target.mode === 'group' && drag.target.groupId === b.id ? drag.target : null;
          return (
            <div
              key={b.id}
              data-tile={b.id}
              data-kind={b.kind}
              data-fixed={fixed ?? undefined}
              className={`absolute left-0 top-0 ${editing ? (isDragged ? 'cursor-grabbing' : 'cursor-grab') : ''}`}
              style={{
                transform: `translate3d(${r.left}px, ${r.top}px, 0)`,
                width: r.width,
                height: fixed ?? undefined,
                zIndex: isDragged ? 30 : 1,
                touchAction: editing ? 'none' : undefined,
                pointerEvents: isDragged && drag?.kind === 'move' ? 'none' : undefined,
                opacity: isDragged && drag?.target.mode === 'page' ? 0 : 1,
                transition:
                  isDragged || !ready
                    ? 'none'
                    : 'transform 260ms cubic-bezier(.2,.8,.2,1), width 260ms cubic-bezier(.2,.8,.2,1), height 260ms cubic-bezier(.2,.8,.2,1)',
              }}
              onPointerDown={(e) => begin(e, b.id, 'move')}
            >
              <div
                className={`relative w-full ${fixed !== null ? 'h-full' : ''} ${editing && !isDragged ? 'proto-wobble' : ''} ${editing ? 'proto-edit-tile' : ''}`}
                style={
                  {
                    '--wob': `${deg.toFixed(2)}deg`,
                    '--wob-dur': `${(0.25 + idNoise(b.id, 1) * 0.07).toFixed(3)}s`,
                    '--wob-delay': `-${(idNoise(b.id, 2) * 0.6).toFixed(3)}s`,
                  } as React.CSSProperties
                }
              >
                <div
                  ref={measureRef(b.id)}
                  className={`w-full rounded-2xl transition-[transform,box-shadow] duration-150 ${fixed !== null ? 'h-full' : ''} ${
                    isDragged ? (drag?.kind === 'move' ? 'proto-lifted' : 'shadow-xl') : ''
                  } ${highlight === b.id ? 'proto-flash' : ''} ${
                    dropInto ? (dropInto.full ? 'ring-4 ring-red-300' : 'ring-4 ring-sky-400') : ''
                  }`}
                >
                  <BereichCard
                    b={b}
                    page={page}
                    editing={editing}
                    width={r.width}
                    auto={fixed === null}
                    onAddToGroup={b.kind === 'gruppe' ? () => onAddToGroup(b.id) : undefined}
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
                        title={
                          fixed !== null
                            ? 'Ziehen ändert die Größe · Doppelklick: Höhe wieder automatisch'
                            : 'Seitlich ziehen ändert die Breite · nach unten/oben ziehen legt eine feste Höhe fest'
                        }
                        className="absolute -bottom-2 -right-2 z-10 inline-flex h-6 w-6 cursor-nwse-resize items-center justify-center rounded-full bg-white text-neutral-500 shadow-md ring-1 ring-black/10 transition hover:scale-110 hover:text-neutral-800"
                        onPointerDown={(e) => begin(e, b.id, 'resize')}
                        onDoubleClick={() => {
                          if (b.fixedH !== undefined) onCommit(items.map((x) => (x.id === b.id ? { ...x, fixedH: undefined } : x)));
                        }}
                      >
                        <GripCornerIcon />
                      </span>
                    )}
                    {fixed !== null && !isDragged && (
                      <button
                        type="button"
                        data-auto-height={b.id}
                        title="Die Höhe wieder dem Inhalt überlassen"
                        className="absolute -bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-neutral-600 shadow-md ring-1 ring-black/10 hover:text-neutral-900"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => onCommit(items.map((x) => (x.id === b.id ? { ...x, fixedH: undefined } : x)))}
                      >
                        Feste Höhe · <span className="text-sky-700">↕ automatisch</span>
                      </button>
                    )}
                    {isDragged && drag?.kind === 'resize' && (
                      <span
                        data-resize-label
                        className="pointer-events-none absolute bottom-3 right-6 z-20 whitespace-nowrap rounded-full bg-neutral-900/85 px-2.5 py-1 text-[11px] font-medium text-white shadow"
                      >
                        {drag.newW} {drag.newW === 1 ? 'Spalte' : 'Spalten'} ·{' '}
                        {drag.fixedH === null ? 'Höhe automatisch' : `Höhe fest ${drag.fixedH} px`}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}

        {/* A child lifted out of its Gruppe floats on its own until it lands. */}
        {lifted && drag && (
          <div
            className="pointer-events-none absolute left-0 top-0"
            style={{
              transform: `translate3d(${drag.ghost.left}px, ${drag.ghost.top}px, 0)`,
              width: drag.ghost.width,
              zIndex: 40,
              opacity: drag.target.mode === 'page' ? 0 : 1,
            }}
            data-lifted={lifted.id}
          >
            <div ref={measureRef(lifted.id)} className="proto-lifted rounded-2xl">
              <BereichCard b={lifted} page={page} editing width={drag.ghost.width} auto />
            </div>
          </div>
        )}
      </div>

      {/* Over the sidebar the tile itself is clipped by the page — a chip says where it goes. */}
      {drag && drag.target.mode === 'page' && (
        <div
          data-bereich-drop-chip
          className={`pointer-events-none fixed z-[70] rounded-lg px-2.5 py-1.5 text-sm font-medium shadow-xl ring-1 ${
            drag.target.valid ? 'bg-white text-neutral-800 ring-black/10' : 'bg-red-50 text-red-700 ring-red-200'
          }`}
          style={{ left: drag.pointer.x + 14, top: drag.pointer.y + 10 }}
        >
          ▦ {(findBereich(items, drag.id)?.b.title ?? KINDS[findBereich(items, drag.id)?.b.kind ?? 'notiz'].label)}
          <span className="ml-1.5 text-xs font-normal text-neutral-500">
            {drag.target.valid ? 'mit Inhalt verschieben' : 'ist schon auf dieser Seite'}
          </span>
        </div>
      )}
    </GridCtx.Provider>
  );
}

/** Order keys after a Bereich went into a Gruppe: everything else keeps its order. */
function rerank(next: Bereich[]): Bereich[] {
  return ordered(next).map((b, i) => ({ ...b, y: i }));
}

/** Faint column guides behind the tiles while arranging — the grid you are snapping to. */
function GridDots({ height, colW }: { height: number; colW: number }) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {Array.from({ length: 12 }, (_, i) => (
        <div
          key={i}
          className="absolute top-0 rounded-xl bg-neutral-900/[0.025]"
          style={{ left: i * (colW + GAP), width: colW, height: Math.max(height, 1) }}
        />
      ))}
    </div>
  );
}
