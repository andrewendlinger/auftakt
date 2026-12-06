/**
 * The season's page tree, and the re-nest gesture: drag any page onto another.
 *
 * The drop target is decided by where in a row the pointer is — the top third means *before*,
 * the bottom third *after*, the middle *inside*. Before/after draw a line at the depth the page
 * will land at; inside rings the row that becomes the new home. A collapsed row opens after a
 * short hover so a page can be dropped deep into the tree in one gesture. A page can never be
 * dropped into itself or below itself, and the root has no siblings — so the only thing you can
 * do with it is drop *into* it. Every drop answers with an undo toast.
 */
import { useEffect, useRef, useState } from 'react';
import { ChevronRightIcon, PlusIcon } from '../components/icons';
import { childrenOf, isWithin, pageById, pageColor, rootPage, typeById, type ID, type Page } from './model';
import { movePage, setExpanded, useProto } from './store';
import { CodeBadge, TypeIcon, useSeason } from './ui';

interface Row {
  page: Page;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

type Pos = 'before' | 'after' | 'inside' | 'inside-first' | 'end';

interface Drop {
  targetId: ID;
  pos: Pos;
  valid: boolean;
  parentId: ID;
  index: number;
  /** The indicator line, in list coordinates (before/after only). */
  lineTop?: number;
  lineDepth?: number;
}

interface DragState {
  id: ID;
  x: number;
  y: number;
  drop: Drop | null;
}

const INDENT = 16;

export function Sidebar({ currentId }: { currentId: ID }) {
  const { season, go, openNewPage, openNewType } = useSeason();
  const { expanded } = useProto();
  const listRef = useRef<HTMLDivElement>(null);
  const rowEls = useRef(new Map<ID, HTMLDivElement>());
  const [drag, setDrag] = useState<DragState | null>(null);
  const [flash, setFlash] = useState<ID | null>(null);

  const root = rootPage(season);
  const rows: Row[] = [];
  const walk = (p: Page, depth: number) => {
    const kids = childrenOf(season, p.id);
    const open = p.parentId === null || !!expanded[p.id];
    rows.push({ page: p, depth, hasChildren: kids.length > 0, expanded: open });
    if (open) for (const k of kids) walk(k, depth + 1);
  };
  walk(root, 0);

  // Keep the current page visible: open its ancestors when it changes.
  useEffect(() => {
    let cur = pageById(season, pageById(season, currentId)?.parentId);
    while (cur) {
      setExpanded(cur.id, true);
      cur = pageById(season, cur.parentId);
    }
  }, [currentId, season]);

  useEffect(() => {
    if (!flash) return;
    const t = window.setTimeout(() => setFlash(null), 1500);
    return () => window.clearTimeout(t);
  }, [flash]);

  const live = useRef({ rows, season });
  live.current = { rows, season };

  function computeDrop(dragId: ID, y: number): Drop | null {
    const list = listRef.current;
    if (!list) return null;
    const lr = list.getBoundingClientRect();
    const { rows: rs, season: s } = live.current;
    const siblingsWithout = (parentId: ID) => childrenOf(s, parentId).filter((p) => p.id !== dragId).map((p) => p.id);
    let last: { row: Row; r: DOMRect } | null = null;
    for (const row of rs) {
      const el = rowEls.current.get(row.page.id);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      last = { row, r };
      if (y < r.top || y >= r.bottom) continue;
      const rel = (y - r.top) / r.height;
      let pos: Pos = row.page.parentId === null ? 'inside' : rel < 0.3 ? 'before' : rel > 0.7 ? 'after' : 'inside';
      if (pos === 'after' && row.expanded && row.hasChildren) pos = 'inside-first';
      const valid = !isWithin(s, row.page.id, dragId);
      const top = r.top - lr.top + list.scrollTop;
      if (pos === 'before' || pos === 'after') {
        const parentId = row.page.parentId!;
        const sib = siblingsWithout(parentId);
        const i = sib.indexOf(row.page.id);
        return {
          targetId: row.page.id,
          pos,
          valid,
          parentId,
          index: pos === 'before' ? i : i + 1,
          lineTop: pos === 'before' ? top : top + r.height,
          lineDepth: row.depth,
        };
      }
      if (pos === 'inside-first') {
        return { targetId: row.page.id, pos, valid, parentId: row.page.id, index: 0, lineTop: top + r.height, lineDepth: row.depth + 1 };
      }
      return { targetId: row.page.id, pos, valid, parentId: row.page.id, index: siblingsWithout(row.page.id).length };
    }
    // Below the last row: the end of the festival's own list.
    if (last && y >= last.r.bottom && y < last.r.bottom + 120) {
      const rootId = rootPage(s).id;
      return {
        targetId: rootId,
        pos: 'end',
        valid: true,
        parentId: rootId,
        index: siblingsWithout(rootId).length,
        lineTop: last.r.bottom - lr.top + list.scrollTop,
        lineDepth: 1,
      };
    }
    return null;
  }

  function begin(e: React.PointerEvent, page: Page) {
    if (e.button !== 0 || !e.isPrimary) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let hoverTimer: number | undefined;
    let hoverId: ID | null = null;
    let current: Drop | null = null;

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (page.parentId === null || Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        active = true;
        document.body.classList.add('proto-grabbing');
      }
      const drop = computeDrop(page.id, ev.clientY);
      current = drop;
      // Hovering over the middle of a closed row opens it after a beat.
      const wantsOpen =
        drop && drop.pos === 'inside' && drop.valid && !live.current.rows.find((r) => r.page.id === drop.targetId)?.expanded;
      const target = wantsOpen ? drop.targetId : null;
      if (target !== hoverId) {
        window.clearTimeout(hoverTimer);
        hoverId = target;
        if (target) hoverTimer = window.setTimeout(() => setExpanded(target, true), 650);
      }
      autoScroll(ev.clientY);
      setDrag({ id: page.id, x: ev.clientX, y: ev.clientY, drop });
    };
    const end = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.clearTimeout(hoverTimer);
      document.body.classList.remove('proto-grabbing');
      setDrag(null);
      if (!active) {
        if (commit) go(page.id);
        return;
      }
      if (commit && current?.valid) {
        if (movePage(live.current.season.id, page.id, current.parentId, current.index)) setFlash(page.id);
      }
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && active) {
        ev.stopPropagation();
        end(false);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  }

  function autoScroll(y: number) {
    const list = listRef.current;
    if (!list) return;
    const r = list.getBoundingClientRect();
    if (y < r.top + 36) list.scrollTop -= 8;
    else if (y > r.bottom - 36) list.scrollTop += 8;
  }

  const dragPage = drag ? pageById(season, drag.id) : undefined;
  const drop = drag?.drop ?? null;
  const counts = season.types.map((t) => ({ t, n: season.pages.filter((p) => p.typeId === t.id).length }));

  return (
    <aside className="flex w-[288px] shrink-0 flex-col border-r border-black/[0.07] bg-[#efeeea]" data-sidebar>
      <div className="flex items-center justify-between gap-2 px-4 pb-1.5 pt-4">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Seiten</span>
        <button
          type="button"
          data-new-page
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-neutral-600 transition hover:bg-black/5 hover:text-neutral-900"
          onClick={(e) => openNewPage(currentId, e.currentTarget.getBoundingClientRect())}
          title="Neue Seite unter der aktuellen Seite"
        >
          <PlusIcon className="h-3.5 w-3.5" /> Seite
        </button>
      </div>

      <div ref={listRef} role="tree" className="proto-scroll relative min-h-0 flex-1 overflow-y-auto px-2 pb-6" data-tree>
        {rows.map((row) => {
          const p = row.page;
          const type = typeById(season, p.typeId);
          const active = p.id === currentId;
          const color = pageColor(season, p);
          const isDragged = drag?.id === p.id;
          const insideTarget = drop && drop.targetId === p.id && (drop.pos === 'inside' || drop.pos === 'inside-first');
          const invalidTarget = insideTarget && !drop.valid;
          return (
            <div
              key={p.id}
              ref={(el) => {
                if (el) rowEls.current.set(p.id, el);
                else rowEls.current.delete(p.id);
              }}
              role="treeitem"
              aria-selected={active}
              aria-expanded={row.hasChildren ? row.expanded : undefined}
              tabIndex={0}
              data-tree-row={p.id}
              data-depth={row.depth}
              onPointerDown={(e) => begin(e, p)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') go(p.id);
              }}
              className={`group relative mt-px flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-lg pr-1 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sky-400 ${
                active ? 'bg-white font-semibold text-neutral-900 shadow-sm ring-1 ring-black/5' : 'text-neutral-700 hover:bg-black/[0.045]'
              } ${isDragged ? 'opacity-35' : ''} ${
                insideTarget && drop?.pos === 'inside'
                  ? invalidTarget
                    ? 'bg-red-50 ring-2 ring-red-300'
                    : 'bg-sky-50 ring-2 ring-sky-500'
                  : ''
              } ${flash === p.id ? 'proto-row-flash' : ''}`}
              style={{ paddingLeft: 4 + row.depth * INDENT }}
            >
              {active && <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-full" style={{ background: color }} />}
              {row.hasChildren && p.parentId !== null ? (
                <button
                  type="button"
                  aria-label={row.expanded ? 'Zuklappen' : 'Aufklappen'}
                  className="inline-flex h-5 w-4 shrink-0 items-center justify-center rounded text-neutral-400 hover:text-neutral-800"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => setExpanded(p.id, !row.expanded)}
                >
                  <ChevronRightIcon className={`h-3.5 w-3.5 transition-transform ${row.expanded ? 'rotate-90' : ''}`} />
                </button>
              ) : (
                <span className="w-4 shrink-0" />
              )}
              <TypeIcon icon={type.icon} color={type.color} size="sm" />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {p.code && <CodeBadge code={p.code} color={color} />}
              <button
                type="button"
                title={`Unterseite von „${p.name}" anlegen`}
                aria-label="Unterseite anlegen"
                className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 transition hover:bg-black/5 hover:text-neutral-800 group-hover:inline-flex"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => openNewPage(p.id, e.currentTarget.getBoundingClientRect())}
              >
                <PlusIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}

        {drop && drop.lineTop !== undefined && (
          <div
            data-drop-line={drop.pos}
            className="pointer-events-none absolute right-2 z-10 h-0.5 rounded-full"
            style={{
              top: drop.lineTop - 1,
              left: 8 + 4 + (drop.lineDepth ?? 0) * INDENT + 14,
              background: drop.valid ? '#0ea5e9' : '#fca5a5',
            }}
          >
            <span
              className="absolute -left-1.5 -top-[3px] h-2 w-2 rounded-full border-2 bg-white"
              style={{ borderColor: drop.valid ? '#0ea5e9' : '#fca5a5' }}
            />
          </div>
        )}
      </div>

      <div className="border-t border-black/[0.06] px-3 py-3">
        <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Typen</div>
        <div className="flex flex-wrap gap-1">
          {counts.map(({ t, n }) => (
            <span
              key={t.id}
              className="inline-flex items-center gap-1 rounded-full bg-white/70 px-2 py-0.5 text-xs text-neutral-600 ring-1 ring-black/5"
              title={`${n} ${n === 1 ? 'Seite' : 'Seiten'} vom Typ ${t.name}`}
            >
              <span className="leading-none">{t.icon}</span>
              {t.name}
              <span className="tabular-nums text-neutral-400">{n}</span>
            </span>
          ))}
          <button
            type="button"
            data-new-type
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-neutral-500 hover:bg-black/5 hover:text-neutral-800"
            onClick={() => openNewType()}
          >
            <PlusIcon className="h-3 w-3" /> Neuer Typ…
          </button>
        </div>
      </div>

      {drag && dragPage && (
        <div
          className="pointer-events-none fixed z-[70] flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1.5 text-sm font-medium text-neutral-800 shadow-xl ring-1 ring-black/10"
          style={{ left: drag.x + 14, top: drag.y + 10 }}
          data-drag-ghost
        >
          <TypeIcon icon={typeById(season, dragPage.typeId).icon} color={typeById(season, dragPage.typeId).color} size="sm" />
          {dragPage.name}
          {drop && (
            <span className={`ml-1 text-xs font-normal ${drop.valid ? 'text-sky-600' : 'text-red-500'}`}>
              {!drop.valid
                ? 'nicht in sich selbst'
                : drop.pos === 'inside' || drop.pos === 'inside-first' || drop.pos === 'end'
                  ? `→ in „${pageById(season, drop.parentId)?.name ?? ''}"`
                  : `→ ${drop.pos === 'before' ? 'vor' : 'nach'} „${pageById(season, drop.targetId)?.name ?? ''}"`}
            </span>
          )}
        </div>
      )}
    </aside>
  );
}
