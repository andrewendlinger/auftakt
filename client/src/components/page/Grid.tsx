import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { Bereich, ID } from '../../api/types';
import { findKey, GROUP_MAX, KIND_SIZE, landGesture, moveIntoGroup, patchBereich } from '../../lib/arrange';
import { KIND_META, readingOrder } from '../../lib/bereiche';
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
  resizeTo,
  type Item,
  type Placed,
} from '../../lib/gridLayout';
import { BoxIcon, GripCornerIcon, MinusIcon } from '../icons';
import { GridCtx, type GridCtxValue } from './arrangeCtx';
import { setDropHover } from './dropTargets';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type DropTarget =
  | { mode: 'grid' }
  | { mode: 'group'; groupKey: string; index: number; full: boolean }
  | { mode: 'page'; pageId: ID; valid: boolean };

interface Gesture {
  kind: 'move' | 'resize' | 'child';
  key: string;
  sx: number;
  sy: number;
  grabX: number;
  grabY: number;
  /** Width in columns of what is dragged (a lifted child gets its kind's start width). */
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
  key: string;
  ghost: Rect;
  plan: Item[] | null;
  target: DropTarget;
  fixedH: number | null;
  newW: number;
  pointer: { x: number; y: number };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
/** A Gruppe's header — the body below it is where a Bereich drops in. */
const HEADER = 44;
/** A Gruppe lays its children side by side from this width on, else stacks them. */
export const GROUP_ROW_MIN = 560;

/** A stable 0..1 per key and salt — each tile jiggles a little differently. */
function noise(key: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * The 12-column masonry grid (the mockup's `Grid`): widths snap to columns, heights are measured
 * from the content (or the Bereich's fixed `h`), and `flow` stacks each column in reading order.
 *
 * With `editing`, the tiles jiggle and arrange by pointer gestures — drag to move with a live
 * placeholder, the corner to resize (sideways: width; down or up: a fixed height, double-click
 * hands it back), (−) to remove. One move gesture has three destinations, by what is under the
 * pointer: the grid (rearrange), the body of a Gruppe (into it, at the slot under the pointer),
 * a page in the sidebar or the breadcrumbs (`data-drop-page`: the Bereich moves there with its
 * entries). A Gruppe's child can be lifted out the same way. Every preview is computed from the
 * gesture's snapshot, never from the previous preview, so releasing where it began writes nothing.
 *
 * Tiles are placed with `left`/`top`, never a `transform`, and the jiggle sits on an inner wrapper
 * in edit mode only: a transformed ancestor becomes the containing block of every fixed-position
 * descendant, and the app's dialogs (RecordFormModal, EventEditor, the task delete dialog) are
 * rendered in place, not portalled — inside a transformed tile they would open clipped to it.
 */
export function Grid({
  layout,
  render,
  editing = false,
  highlight = null,
  pageId,
  onCommit,
  onRemove,
  onToPage,
  onColumns,
}: {
  layout: Bereich[];
  /** One tile's content; `width` is the tile's pixel width, `auto` false for a fixed height. */
  render: (b: Bereich, width: number, auto: boolean) => ReactNode;
  editing?: boolean;
  /** A Bereich to flash — the one just added or moved. */
  highlight?: string | null;
  /** The page shown — a Bereich dropped onto it in the sidebar is „schon hier". */
  pageId?: ID;
  onCommit?: (next: Bereich[], label: string) => void;
  onRemove?: (key: string) => void;
  /** A Bereich dropped onto another page; absent (the type editor) = no page targets. */
  onToPage?: (key: string, pageId: ID) => void;
  onColumns?: (cols: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [ready, setReady] = useState(false);
  const [drag, setDrag] = useState<DragView | null>(null);
  const [hidden, setHidden] = useState<string | null>(null);
  const g = useRef<Gesture | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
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
    const t = requestAnimationFrame(() => setReady(true));
    return () => {
      cancelAnimationFrame(t);
      ro.current?.disconnect();
    };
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
  const stepX = colW + GAP;
  useEffect(() => onColumns?.(cols), [cols, onColumns]);

  const rank = useMemo(() => new Map(readingOrder(layout).map((b, i) => [b.key, i])), [layout]);
  // A fixed `h` is a cap: below it the box is as tall as its content, which is what was measured.
  const hOf = (b: Bereich) =>
    b.h === undefined ? (heights[b.key] ?? KIND_SIZE[b.kind].est) : Math.min(b.h, heights[b.key] ?? b.h);
  const base: Item[] = layout.map((b) => ({ id: b.key, x: b.x, w: b.w, key: rank.get(b.key) ?? 0, h: hOf(b) }));

  // The live height of anything in a plan — the resized Bereich follows the gesture.
  const liveH = (key: string): number => {
    if (drag?.kind === 'resize' && drag.key === key) {
      const measured = heights[key] ?? 200;
      return drag.fixedH === null ? measured : Math.min(drag.fixedH, measured);
    }
    const b = layout.find((x) => x.key === key);
    if (b) return hOf(b);
    return heights[key] ?? 160;
  };

  // What a gesture's window listeners read: always this render's values.
  const live = useRef({ colW, stepX, layout, base, onCommit, onToPage, pageId, liveH });
  live.current = { colW, stepX, layout, base, onCommit, onToPage, pageId, liveH };

  // Leaving edit mode (Fertig / Escape) or the page mid-gesture drops the gesture.
  useEffect(() => {
    if (!editing) cleanup.current?.();
  }, [editing]);
  useEffect(() => () => cleanup.current?.(), []);

  const pxOf = (b: Placed): Rect => ({ left: b.x * stepX, top: b.top, width: b.w * colW + (b.w - 1) * GAP, height: b.h });

  // On screen: the gesture's plan if it has one; while a Bereich hovers a Gruppe or a page, the
  // layout as the gesture found it (its slot stays reserved); else the page as it is.
  let planned: Item[] = base;
  if (drag?.plan) planned = drag.plan.map((p) => ({ ...p, h: liveH(p.id) }));
  else if (drag && drag.kind !== 'child' && g.current) planned = g.current.snapshot.map((b) => ({ ...b, h: liveH(b.id) }));
  const display = flow(cols === 12 ? planned : deriveColumns(planned, cols), cols);
  const at = new Map(display.map((b) => [b.id, b]));

  function startGesture(e: ReactPointerEvent, G: Omit<Gesture, 'sx' | 'sy' | 'active' | 'lastKey' | 'plan' | 'target'>) {
    e.preventDefault();
    e.stopPropagation();
    cleanup.current?.();
    g.current = { ...G, sx: e.clientX, sy: e.clientY, active: false, lastKey: '', plan: null, target: { mode: 'grid' } };
    const last = { x: e.clientX, y: e.clientY };
    const scroller = ref.current?.closest<HTMLElement>('[data-main]') ?? null;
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
        document.body.classList.add(G.kind === 'resize' ? 'arrange-resizing' : 'arrange-grabbing');
        if (G.kind === 'child') setHidden(G.key);
        raf = requestAnimationFrame(tick);
      }
      const gx = last.x - gr.left - G.grabX;
      const gy = last.y - gr.top - G.grabY;
      const pointer = { x: (last.x - gr.left + GAP / 2) / L.stepX, y: last.y - gr.top };

      if (G.kind === 'resize') {
        const b = L.layout.find((x) => x.key === G.key);
        const minW = KIND_SIZE[b?.kind ?? 'notiz'].minW;
        const maxW = 12 - G.snapshot.find((x) => x.id === G.key)!.x;
        const wPx = clamp(G.originPx.width + dx, minW * L.colW + (minW - 1) * GAP, maxW * L.colW + (maxW - 1) * GAP);
        const w = clamp(Math.round((wPx + GAP) / L.stepX), minW, maxW);
        let fixedH: number | null = null;
        // A box below its cap shows its content, so a sideways drag keeps the cap instead of lowering it to that.
        if (G.origFixed !== null && G.originPx.height < G.origFixed && Math.abs(dy) < 20) fixedH = G.origFixed;
        else if (G.origFixed !== null || Math.abs(dy) >= 20) {
          let h = Math.max(MIN_FIXED_H, Math.round((G.originPx.height + dy) / 8) * 8);
          // A fixed height snaps to a neighbour's bottom edge when close — rails line up.
          for (const o of G.snapshot) {
            if (o.id === G.key) continue;
            const edge = o.top + o.h - G.originPx.top;
            if (edge >= MIN_FIXED_H && Math.abs(edge - h) <= 10) h = edge;
          }
          fixedH = h;
        }
        const key = `${w}:${fixedH}`;
        if (key !== G.lastKey) {
          G.lastKey = key;
          G.plan = resizeTo(G.snapshot, G.key, w, fixedH ?? L.liveH(G.key));
        }
        G.fixedH = fixedH;
        G.newW = w;
        setDrag({ kind: 'resize', key: G.key, ghost: { ...G.originPx, width: wPx }, plan: G.plan, target: { mode: 'grid' }, fixedH, newW: w, pointer });
        return;
      }

      const ghost: Rect = { left: gx, top: gy, width: G.w * L.colW + (G.w - 1) * GAP, height: G.originPx.height };
      // 1. Over a page outside the grid (a sidebar row, a breadcrumb)?
      const pageEl = L.onToPage
        ? (document.elementFromPoint(last.x, last.y) as HTMLElement | null)?.closest<HTMLElement>('[data-drop-page]')
        : null;
      if (pageEl && !grid.contains(pageEl)) {
        const pageId = Number(pageEl.dataset.dropPage);
        const valid = pageId !== L.pageId;
        G.target = { mode: 'page', pageId, valid };
        G.plan = null;
        G.lastKey = '';
        setDropHover({ pageId, ok: valid, text: valid ? 'Bereich hierher verschieben' : 'ist schon hier' });
        setDrag({ kind: G.kind, key: G.key, ghost, plan: null, target: G.target, fixedH: null, newW: G.w, pointer: { x: last.x, y: last.y } });
        return;
      }
      setDropHover(null);

      // Hit-testing against a fixed reference, so a preview can never move the target away from
      // the pointer: the gesture's snapshot, or — for a lifted child — the layout without it.
      const ref0: Placed[] = G.kind === 'child' ? flow(L.base) : G.snapshot;
      const dragged = findKey(L.layout, G.key)?.b;

      // 2. Over the body of a Gruppe?
      const group =
        dragged?.kind === 'gruppe'
          ? undefined
          : ref0.find((b) => {
              if (b.id === G.key) return false;
              const it = L.layout.find((x) => x.key === b.id);
              return it?.kind === 'gruppe' && pointer.x >= b.x && pointer.x < b.x + b.w && pointer.y >= b.top + HEADER && pointer.y < b.top + b.h;
            });
      if (group) {
        const gi = L.layout.find((x) => x.key === group.id)!;
        const n = (gi.children ?? []).filter((c) => c.key !== G.key).length;
        const gw = group.w * L.colW + (group.w - 1) * GAP;
        const index =
          gw >= GROUP_ROW_MIN
            ? Math.round((last.x - gr.left - group.x * L.stepX - 16) / ((gw - 32) / Math.max(n, 1)))
            : Math.round((pointer.y - group.top - HEADER) / ((group.h - HEADER - 12) / Math.max(n, 1)));
        G.target = { mode: 'group', groupKey: group.id, index: clamp(index, 0, n), full: n >= GROUP_MAX };
        G.plan = null;
        G.lastKey = '';
        setDrag({ kind: G.kind, key: G.key, ghost, plan: null, target: G.target, fixedH: null, newW: G.w, pointer });
        return;
      }

      // 3. Rearrange on the grid.
      const x = clamp(Math.round(gx / L.stepX), 0, 12 - G.w);
      const over = boxAt(ref0, pointer, G.key);
      const key = `${x},${Math.round(gy / 24)},${over?.id ?? ''}`;
      if (key !== G.lastKey || G.target.mode !== 'grid') {
        G.lastKey = key;
        G.plan =
          G.kind === 'move'
            ? moveTo(G.snapshot, G.key, x, gy, pointer)
            : insertAt(ref0, { id: G.key, w: G.w, h: L.liveH(G.key) }, x, gy, pointer);
      }
      G.target = { mode: 'grid' };
      setDrag({ kind: G.kind, key: G.key, ghost, plan: G.plan, target: G.target, fixedH: null, newW: G.w, pointer });
    };

    // Auto-scroll while the pointer rests near the top or bottom edge of the page.
    const tick = () => {
      const G = g.current;
      if (!G?.active || !scroller) return;
      const r = scroller.getBoundingClientRect();
      const edge = 72;
      let v = 0;
      if (last.x >= r.left) {
        if (last.y < r.top + edge) v = -Math.ceil((r.top + edge - last.y) / 4);
        else if (last.y > r.bottom - edge) v = Math.ceil((last.y - (r.bottom - edge)) / 4);
      }
      if (v) {
        const before = scroller.scrollTop;
        scroller.scrollTop += v;
        if (scroller.scrollTop !== before) update();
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
      document.body.classList.remove('arrange-grabbing', 'arrange-resizing');
      setDropHover(null);
      g.current = null;
      cleanup.current = null;
      setDrag(null);
      setHidden(null);
    };
  }

  /** Turn a finished gesture into the next layout — or a move to another page. */
  function apply(G: Gesture) {
    const L = live.current;
    const t = G.target;
    if (t.mode === 'page') {
      if (t.valid) L.onToPage?.(G.key, t.pageId);
      return;
    }
    if (t.mode === 'group') {
      if (t.full) return;
      const next = moveIntoGroup(L.layout, G.key, t.groupKey, t.index);
      if (next) L.onCommit?.(next, 'In die Gruppe gelegt');
      return;
    }
    if (!G.plan) return;
    const placed = flow(G.plan.map((p) => ({ ...p, h: L.liveH(p.id) })));
    const next = landGesture(L.layout, {
      placed,
      resized: G.kind === 'resize' ? { key: G.key, w: G.newW, h: G.fixedH } : undefined,
      lifted: G.kind === 'child' ? G.key : undefined,
    });
    if (next) L.onCommit?.(next, G.kind === 'resize' ? 'Größe geändert' : G.kind === 'child' ? 'Aus der Gruppe genommen' : 'Bereich verschoben');
  }

  function begin(e: ReactPointerEvent, key: string, kind: 'move' | 'resize') {
    if (e.button !== 0 || !e.isPrimary || !editing || cols !== 12) return;
    const snap = flow(base);
    const origin = snap.find((b) => b.id === key);
    const grid = ref.current;
    if (!origin || !grid) return;
    const gr = grid.getBoundingClientRect();
    const originPx = pxOf(origin);
    const b = layout.find((x) => x.key === key)!;
    startGesture(e, {
      kind,
      key,
      grabX: e.clientX - gr.left - originPx.left,
      grabY: e.clientY - gr.top - originPx.top,
      w: origin.w,
      snapshot: snap,
      originPx,
      origFixed: b.h ?? null,
      fixedH: b.h ?? null,
      newW: origin.w,
    });
  }

  const autoHeight = (key: string) => onCommit?.(patchBereich(layout, key, { h: undefined }), 'Höhe automatisch');

  const gridCtx: GridCtxValue = {
    hiddenChild: hidden,
    groupDrop: drag?.target.mode === 'group' ? drag.target : null,
    beginChild: (e, _groupKey, childKey) => {
      if (e.button !== 0 || !e.isPrimary || !editing || cols !== 12) return;
      const grid = ref.current;
      const child = findKey(layout, childKey)?.b;
      if (!grid || !child) return;
      const gr = grid.getBoundingClientRect();
      const slot = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const w = KIND_SIZE[child.kind].w;
      const wPx = w * colW + (w - 1) * GAP;
      startGesture(e, {
        kind: 'child',
        key: childKey,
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

  const lifted = drag?.kind === 'child' ? findKey(layout, drag.key)?.b : undefined;
  let height = bottomOf(display);
  if (editing) height += 140; // room to drop below the last Bereich
  if (drag) height = Math.max(height, drag.ghost.top + drag.ghost.height + 40);
  const draggedBox = drag && drag.target.mode === 'grid' ? at.get(drag.key) : undefined;
  const originBox =
    drag && drag.kind === 'move' && drag.target.mode !== 'grid' ? g.current?.snapshot.find((b) => b.id === drag.key) : undefined;
  const dragged = drag ? findKey(layout, drag.key)?.b : undefined;

  return (
    <GridCtx.Provider value={gridCtx}>
      <div
        ref={ref}
        data-grid
        data-cols={cols}
        data-editing={editing || undefined}
        className={`relative ${editing ? 'select-none' : ''}`}
        style={{ height: Math.max(height, editing ? 200 : 0) }}
      >
        {editing && cols === 12 && <GridColumns height={height} colW={colW} />}

        {drag && draggedBox && drag.kind !== 'resize' && (
          <div
            data-placeholder
            className="arrange-placeholder pointer-events-none absolute rounded-2xl"
            style={{ left: pxOf(draggedBox).left, top: draggedBox.top, width: pxOf(draggedBox).width, height: liveH(drag.key) }}
          />
        )}
        {originBox && (
          <div
            data-placeholder="origin"
            className="pointer-events-none absolute rounded-2xl border-2 border-dashed border-neutral-300/70"
            style={{ left: pxOf(originBox).left, top: originBox.top, width: pxOf(originBox).width, height: originBox.h }}
          />
        )}

        {width > 0 &&
          layout.map((b) => {
            const box = at.get(b.key);
            if (!box) return null;
            const isDragged = drag?.key === b.key && drag.kind !== 'child';
            let r = pxOf(box);
            if (isDragged && drag) r = drag.kind === 'resize' ? { ...r, width: drag.ghost.width } : { ...drag.ghost, width: r.width };
            const fixed = isDragged && drag?.kind === 'resize' ? drag.fixedH : (b.h ?? null);
            const deg = clamp((2.4 / (Math.max(r.width, liveH(b.key)) / 2)) * 57.3, 0.2, 1.1);
            const dropInto = drag?.target.mode === 'group' && drag.target.groupKey === b.key ? drag.target : null;
            return (
              <div
                key={b.key}
                data-tile={b.key}
                data-kind={b.kind}
                data-fixed={fixed ?? undefined}
                className={`absolute ${editing ? (isDragged ? 'cursor-grabbing' : 'cursor-grab') : ''}`}
                style={{
                  left: r.left,
                  top: r.top,
                  width: r.width,
                  // No z-index at rest: one would make every tile a stacking context, and a dialog
                  // opened inside it (modals are not portalled) would sit under the sticky page bar.
                  zIndex: isDragged ? 30 : undefined,
                  touchAction: editing ? 'none' : undefined,
                  pointerEvents: isDragged && drag?.kind === 'move' ? 'none' : undefined,
                  opacity: isDragged && drag?.target.mode === 'page' ? 0 : 1,
                  transition:
                    isDragged || !ready || !editing
                      ? 'none'
                      : 'left 260ms cubic-bezier(.2,.8,.2,1), top 260ms cubic-bezier(.2,.8,.2,1), width 260ms cubic-bezier(.2,.8,.2,1), height 260ms cubic-bezier(.2,.8,.2,1)',
                }}
                onPointerDown={editing ? (e) => begin(e, b.key, 'move') : undefined}
              >
                <div
                  className={`relative w-full ${editing && !isDragged ? 'arrange-wobble' : ''} ${editing ? 'arrange-edit-tile' : ''}`}
                  style={
                    editing
                      ? ({
                          '--wob': `${deg.toFixed(2)}deg`,
                          '--wob-dur': `${(0.25 + noise(b.key, 1) * 0.07).toFixed(3)}s`,
                          '--wob-delay': `-${(noise(b.key, 2) * 0.6).toFixed(3)}s`,
                        } as CSSProperties)
                      : undefined
                  }
                >
                  <div
                    ref={measureRef(b.key)}
                    // The cap: the Frame inside shrinks into it and scrolls its body.
                    style={fixed !== null ? { maxHeight: fixed } : undefined}
                    className={`w-full rounded-2xl transition-[transform,box-shadow] duration-150 ${fixed !== null ? 'flex flex-col' : ''} ${
                      isDragged ? (drag?.kind === 'move' ? 'arrange-lifted' : 'shadow-xl') : ''
                    } ${highlight === b.key ? 'arrange-flash' : ''} ${dropInto ? (dropInto.full ? 'ring-4 ring-red-300' : 'ring-4 ring-sky-400') : ''}`}
                  >
                    {render(b, r.width, fixed === null)}
                  </div>
                  {editing && (
                    <EditChrome
                      b={b}
                      fixed={fixed}
                      resizing={isDragged && drag?.kind === 'resize' ? drag : null}
                      dragged={isDragged}
                      canResize={cols === 12}
                      onRemove={onRemove}
                      onResize={(e) => begin(e, b.key, 'resize')}
                      onAutoHeight={() => autoHeight(b.key)}
                    />
                  )}
                </div>
              </div>
            );
          })}

        {/* A child lifted out of its Gruppe floats on its own until it lands. */}
        {lifted && drag && (
          <div
            className="pointer-events-none absolute"
            style={{ left: drag.ghost.left, top: drag.ghost.top, width: drag.ghost.width, zIndex: 40, opacity: drag.target.mode === 'page' ? 0 : 1 }}
            data-lifted={lifted.key}
          >
            <div ref={measureRef(lifted.key)} className="arrange-lifted rounded-2xl">
              {render(lifted, drag.ghost.width, true)}
            </div>
          </div>
        )}
      </div>

      {/* Over the sidebar the tile is clipped by the page — a chip says where it goes. */}
      {drag && drag.target.mode === 'page' && dragged && (
        <div
          data-bereich-drop-chip
          className={`pointer-events-none fixed z-[70] rounded-lg px-2.5 py-1.5 text-sm font-medium shadow-xl ring-1 ${
            drag.target.valid ? 'bg-white text-neutral-800 ring-black/10' : 'bg-red-50 text-red-700 ring-red-200'
          }`}
          style={{ left: drag.pointer.x + 14, top: drag.pointer.y + 10 }}
        >
          <BoxIcon className="mr-1 inline h-3.5 w-3.5 align-[-2px]" />
          {dragged.title ?? KIND_META[dragged.kind].label}
          <span className="ml-1.5 text-xs font-normal text-neutral-500">
            {drag.target.valid ? 'mit Inhalt verschieben' : 'ist schon auf dieser Seite'}
          </span>
        </div>
      )}
    </GridCtx.Provider>
  );
}

/** A tile's handles while arranging: (−) to remove, the corner to resize, „automatisch" for a height cap. */
function EditChrome({
  b,
  fixed,
  resizing,
  dragged,
  canResize,
  onRemove,
  onResize,
  onAutoHeight,
}: {
  b: Bereich;
  fixed: number | null;
  resizing: DragView | null;
  dragged: boolean;
  canResize: boolean;
  onRemove?: (key: string) => void;
  onResize: (e: ReactPointerEvent) => void;
  onAutoHeight: () => void;
}) {
  return (
    <>
      {onRemove && (
        <button
          type="button"
          data-remove={b.key}
          title="Bereich entfernen"
          aria-label="Bereich entfernen"
          className="absolute -left-2.5 -top-2.5 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full bg-neutral-500 text-white shadow-md ring-2 ring-white transition hover:scale-110 hover:bg-red-600"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => onRemove(b.key)}
        >
          <MinusIcon />
        </button>
      )}
      {canResize && (
        <span
          data-resize={b.key}
          title={
            fixed !== null
              ? 'Ziehen ändert die Größe · Doppelklick: Höhe wieder automatisch'
              : 'Seitlich ziehen ändert die Breite · nach unten/oben ziehen legt eine Höchsthöhe fest'
          }
          className="absolute -bottom-2 -right-2 z-10 inline-flex h-6 w-6 cursor-nwse-resize items-center justify-center rounded-full bg-white text-neutral-500 shadow-md ring-1 ring-black/10 transition hover:scale-110 hover:text-neutral-800"
          onPointerDown={onResize}
          onDoubleClick={() => {
            if (b.h !== undefined) onAutoHeight();
          }}
        >
          <GripCornerIcon />
        </span>
      )}
      {fixed !== null && !dragged && (
        <button
          type="button"
          data-auto-height={b.key}
          title="Die Höhe wieder dem Inhalt überlassen"
          className="absolute -bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-neutral-600 shadow-md ring-1 ring-black/10 hover:text-neutral-900"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onAutoHeight}
        >
          Höhe begrenzt · <span className="text-sky-700">↕ automatisch</span>
        </button>
      )}
      {resizing && (
        <span
          data-resize-label
          className="pointer-events-none absolute bottom-3 right-6 z-20 whitespace-nowrap rounded-full bg-neutral-900/85 px-2.5 py-1 text-[11px] font-medium text-white shadow"
        >
          {resizing.newW} {resizing.newW === 1 ? 'Spalte' : 'Spalten'} ·{' '}
          {resizing.fixedH === null ? 'Höhe automatisch' : `Höhe bis ${resizing.fixedH} px`}
        </span>
      )}
    </>
  );
}

/** Faint column guides behind the tiles while arranging — the grid being snapped to. */
function GridColumns({ height, colW }: { height: number; colW: number }) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} className="absolute top-0 rounded-xl bg-neutral-900/[0.025]" style={{ left: i * (colW + GAP), width: colW, height: Math.max(height, 1) }} />
      ))}
    </div>
  );
}
