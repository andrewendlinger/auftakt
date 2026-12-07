import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { ID, TreePage } from '../../api/types';
import { pageColor, pageIcon, type PageTree } from '../../lib/pageTree';
import { useNavigate } from 'react-router-dom';
import { useMovePage, usePageRefs } from '../../hooks';
import { isNoMove, isWithin, TREE_INDENT, treeDrop, type TreeDrop, type TreeRow } from '../../lib/treeMoves';
import { AliasIcon, ChevronRightIcon, PlusIcon, XIcon } from '../icons';
import { CodeBadge, TypeIcon, useGoToPage } from './atoms';
import { useDropHover, usePageDrop } from './dropTargets';
import { MovePicker, PageMenu, RefMenu, type MovePick } from './MovePickers';

type Row =
  | { kind: 'page'; key: string; page: TreePage; depth: number; hasChildren: boolean; expanded: boolean }
  | { kind: 'ref'; key: string; page: TreePage; under: ID; depth: number };

/** One level of nesting, in px — `TREE_INDENT`, which the re-nest gesture reads depth in. */
const INDENT = TREE_INDENT;
const COLLAPSED_KEY = 'auftakt.tree.collapsed';

/** Collapsed rows, per window and season-agnostic by id — sessionStorage, like the season pin. */
function useCollapsed(): [Record<ID, boolean>, (id: ID, open: boolean) => void] {
  const [collapsed, set] = useState<Record<ID, boolean>>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(COLLAPSED_KEY) ?? '{}') as Record<ID, boolean>;
    } catch {
      return {};
    }
  });
  const setExpanded = useCallback(
    (id: ID, open: boolean) =>
      set((c) => {
        if (!!c[id] === !open) return c;
        const next = { ...c };
        if (open) delete next[id];
        else next[id] = true;
        sessionStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
        return next;
      }),
    [],
  );
  return [collapsed, setExpanded];
}

/**
 * The season's page tree: expand and collapse, type icons and colours, the pages shown somewhere
 * by reference (italic, with the alias arrow), the current page highlighted.
 *
 * Re-nesting is a pointer drag on a row (the outliner rules of `lib/treeMoves.ts`): its height
 * picks the gap, its sideways offset the depth, a row's middle drops into it, and Alt held turns
 * the drop into a reference. Every row is also a drop target for item rows and pages dragged
 * natively (`dropTargets.ts`), and for a Bereich dragged off the grid. Right-click — and the
 * pickers it opens — does all of it without a drag.
 */
export function Sidebar({
  tree,
  currentId,
  onNewPage,
}: {
  tree: PageTree;
  currentId: ID | undefined;
  onNewPage: (parentId: ID, anchor: DOMRect) => void;
}) {
  const go = useGoToPage(tree);
  const navigate = useNavigate();
  const [collapsed, setExpanded] = useCollapsed();
  const movePage = useMovePage();
  const refs = usePageRefs();
  const pageDrop = usePageDrop(tree);
  const hover = useDropHover();
  const listRef = useRef<HTMLDivElement>(null);
  const rowEls = useRef(new Map<string, HTMLElement>());
  const [drag, setDrag] = useState<{ id: ID; x: number; y: number; drop: TreeDrop | null } | null>(null);
  const [menu, setMenu] = useState<{ row: Row; anchor: DOMRect } | null>(null);
  const [pick, setPick] = useState<MovePick | null>(null);
  const [flash, setFlash] = useState<ID | null>(null);
  // A press that turned into a drag must not also navigate on its click.
  const dragged = useRef(false);

  const rows: Row[] = [];
  const seen = new Set<ID>();
  const walk = (p: TreePage, depth: number) => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    const kids = tree.children.get(p.id) ?? [];
    const refsHere = tree.refsUnder.get(p.id) ?? [];
    const open = p.parent_id === null || !collapsed[p.id];
    rows.push({ kind: 'page', key: String(p.id), page: p, depth, hasChildren: kids.length + refsHere.length > 0, expanded: open });
    if (!open) return;
    for (const k of kids) walk(k, depth + 1);
    for (const r of refsHere) rows.push({ kind: 'ref', key: `ref:${p.id}:${r.id}`, page: r, under: p.id, depth: depth + 1 });
  };
  if (tree.root) walk(tree.root, 0);

  // Keep the current page visible: open its ancestors when it changes.
  useEffect(() => {
    let cur = currentId == null ? undefined : tree.byId.get(currentId);
    const guard = new Set<ID>();
    while (cur && cur.parent_id !== null && !guard.has(cur.id)) {
      guard.add(cur.id);
      setExpanded(cur.parent_id, true);
      cur = tree.byId.get(cur.parent_id);
    }
  }, [currentId, tree, setExpanded]);

  useEffect(() => {
    if (flash === null) return;
    const t = window.setTimeout(() => setFlash(null), 1500);
    return () => window.clearTimeout(t);
  }, [flash]);

  // A native drag resting on a closed row opens it after a beat, so it can go deeper in one gesture.
  useEffect(() => {
    if (!hover || hover.bereichKey || !hover.ok || !collapsed[hover.pageId]) return;
    const id = hover.pageId;
    const t = window.setTimeout(() => setExpanded(id, true), 650);
    return () => window.clearTimeout(t);
  }, [hover, collapsed, setExpanded]);

  const live = useRef({ rows, tree });
  live.current = { rows, tree };

  function measure(): TreeRow[] {
    return live.current.rows.flatMap((row) => {
      const r = rowEls.current.get(row.key)?.getBoundingClientRect();
      if (!r) return [];
      return [
        {
          key: row.key,
          kind: row.kind,
          pageId: row.page.id,
          under: row.kind === 'ref' ? row.under : undefined,
          depth: row.depth,
          expanded: row.kind === 'page' && row.expanded,
          top: r.top,
          bottom: r.bottom,
        },
      ];
    });
  }

  function begin(e: ReactPointerEvent, row: Row) {
    if (e.button !== 0 || !e.isPrimary) return;
    dragged.current = false;
    if (row.kind === 'ref' || row.page.parent_id === null) return;
    const page = row.page;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let openTimer: number | undefined;
    let openId: ID | null = null;
    let current: TreeDrop | null = null;
    const last = { x: e.clientX, y: e.clientY, alt: e.altKey };

    const update = () => {
      const drop = treeDrop(live.current.tree, measure(), { id: page.id, startX, startDepth: row.depth }, last);
      current = drop;
      // Resting on the middle of a closed row opens it after a beat.
      const into =
        drop?.mode === 'move' && drop.into && !live.current.rows.find((r) => r.key === drop.into && r.kind === 'page' && r.expanded)
          ? drop.parentId
          : null;
      if (into !== openId) {
        window.clearTimeout(openTimer);
        openId = into;
        if (into !== null) openTimer = window.setTimeout(() => setExpanded(into, true), 650);
      }
      setDrag({ id: page.id, x: last.x, y: last.y, drop });
    };
    const onMove = (ev: PointerEvent) => {
      last.x = ev.clientX;
      last.y = ev.clientY;
      last.alt = ev.altKey;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        active = true;
        dragged.current = true;
        document.body.classList.add('arrange-grabbing');
      }
      const list = listRef.current;
      if (list) {
        const r = list.getBoundingClientRect();
        if (ev.clientY < r.top + 36) list.scrollTop -= 8;
        else if (ev.clientY > r.bottom - 36) list.scrollTop += 8;
      }
      update();
    };
    const end = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      window.clearTimeout(openTimer);
      document.body.classList.remove('arrange-grabbing', 'arrange-aliasing');
      setDrag(null);
      if (!active || !commit || !current) return;
      const t = live.current.tree;
      const name = (id: ID) => t.byId.get(id)?.name ?? '';
      if (current.mode === 'ref') {
        if (!current.reason) void refs.add(page.id, current.underId, `„${page.name}“ erscheint jetzt auch unter „${name(current.underId)}“`);
        return;
      }
      if (isNoMove(t, page.id, current)) return;
      const to = current.parentId;
      void movePage(page.id, { parent_id: to, index: current.index }, `„${page.name}“ liegt jetzt unter „${name(to)}“`).then((ok) => {
        if (ok) setFlash(page.id);
      });
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    // Alt pressed or released mid-drag switches between moving and referencing at once.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && active && ev.type === 'keydown') {
        ev.stopPropagation();
        end(false);
        return;
      }
      if (ev.key === 'Alt' && active) {
        ev.preventDefault();
        last.alt = ev.type === 'keydown';
        document.body.classList.toggle('arrange-aliasing', last.alt);
        update();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
  }

  const counts = [...tree.types.values()]
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((t) => ({ t, n: [...tree.byId.values()].filter((p) => p.type_id === t.id).length }))
    .filter(({ n }) => n > 0);
  const drop = drag?.drop ?? null;
  const dragPage = drag ? tree.byId.get(drag.id) : undefined;
  const listTop = listRef.current?.getBoundingClientRect().top ?? 0;
  const scrollTop = listRef.current?.scrollTop ?? 0;
  // Off the page routes (Einstellungen, Archiv, …) „+ Seite" still works: under the root.
  const newParent = currentId ?? tree.root?.id;

  return (
    <aside className="flex w-[288px] shrink-0 flex-col border-r border-black/[0.07] bg-[#efeeea]" data-sidebar>
      <div className="flex items-center justify-between gap-2 px-4 pb-1.5 pt-4">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Seiten</span>
        {newParent != null && (
          <button
            type="button"
            data-new-page
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-neutral-600 transition hover:bg-black/5 hover:text-neutral-900"
            onClick={(e) => onNewPage(newParent, e.currentTarget.getBoundingClientRect())}
            title={currentId != null ? 'Neue Seite unter der aktuellen Seite' : `Neue Seite unter „${tree.root?.name ?? ''}“`}
          >
            <PlusIcon className="h-3.5 w-3.5" /> Seite
          </button>
        )}
      </div>

      <div ref={listRef} role="tree" className="relative min-h-0 flex-1 overflow-y-auto px-2 pb-6" data-tree>
        {rows.map((row) => {
          const p = row.page;
          const isRef = row.kind === 'ref';
          const type = tree.types.get(p.type_id);
          const active = p.id === currentId;
          const color = pageColor(tree, p);
          const inDrag = drag && isWithin(tree, row.kind === 'page' ? p.id : row.under, drag.id);
          const into = drop && ((drop.mode === 'move' && drop.into === row.key) || (drop.mode === 'ref' && drop.rowKey === row.key));
          const dh = hover && !hover.bereichKey && hover.pageId === p.id && !isRef ? hover : null;
          const ring =
            into && drop
              ? drop.mode === 'ref'
                ? drop.reason
                  ? 'bg-red-50 outline-2 outline-dashed outline-red-300'
                  : 'bg-sky-50 outline-2 outline-dashed outline-sky-500'
                : 'bg-sky-50 ring-2 ring-sky-500'
              : dh
                ? dh.ok
                  ? 'bg-sky-50 ring-2 ring-sky-500'
                  : 'bg-red-50 ring-2 ring-red-300'
                : '';
          return (
            <div
              key={row.key}
              ref={(el) => {
                if (el) rowEls.current.set(row.key, el);
                else rowEls.current.delete(row.key);
              }}
              role="treeitem"
              aria-selected={active && !isRef}
              aria-expanded={row.kind === 'page' && row.hasChildren ? row.expanded : undefined}
              tabIndex={0}
              data-tree-row={isRef ? undefined : p.id}
              data-ref-row={isRef ? p.id : undefined}
              data-ref-under={isRef ? row.under : undefined}
              data-depth={row.depth}
              {...(isRef ? {} : pageDrop(p))}
              onPointerDown={(e) => begin(e, row)}
              onClick={() => {
                if (dragged.current) {
                  dragged.current = false;
                  return;
                }
                go(p.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ row, anchor: new DOMRect(e.clientX, e.clientY, 0, 0) });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') go(p.id);
                if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                  e.preventDefault();
                  setMenu({ row, anchor: e.currentTarget.getBoundingClientRect() });
                }
              }}
              title={isRef ? `Verweis — „${p.name}“ liegt unter „${tree.byId.get(p.parent_id ?? -1)?.name ?? ''}“` : undefined}
              className={`group relative mt-px flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-lg pr-1 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sky-400 ${
                active && !isRef
                  ? 'bg-white font-semibold text-neutral-900 shadow-sm ring-1 ring-black/5'
                  : active
                    ? 'bg-white/50 text-neutral-700'
                    : 'text-neutral-700 hover:bg-black/[0.045]'
              } ${inDrag ? 'opacity-35' : ''} ${ring} ${flash === p.id && !isRef ? 'arrange-row-flash' : ''}`}
              style={{ paddingLeft: 4 + row.depth * INDENT }}
            >
              {active && !isRef && <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-full" style={{ background: color }} />}
              {row.kind === 'page' && row.hasChildren && p.parent_id !== null ? (
                <button
                  type="button"
                  aria-label={row.expanded ? 'Zuklappen' : 'Aufklappen'}
                  className="inline-flex h-5 w-4 shrink-0 items-center justify-center rounded text-neutral-400 hover:text-neutral-800"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpanded(p.id, !row.expanded);
                  }}
                >
                  <ChevronRightIcon className={`h-3.5 w-3.5 transition-transform ${row.expanded ? 'rotate-90' : ''}`} />
                </button>
              ) : (
                <span className="w-4 shrink-0" />
              )}
              <span className="relative">
                <TypeIcon icon={pageIcon(tree, p)} color={type?.color ?? color} size="sm" />
                {isRef && (
                  <span className="absolute -bottom-1 -left-1 inline-flex h-3 w-3 items-center justify-center rounded-full bg-white text-sky-700 shadow ring-1 ring-black/10">
                    <AliasIcon className="h-2 w-2" />
                  </span>
                )}
              </span>
              <span className={`min-w-0 flex-1 truncate ${isRef ? 'italic text-neutral-600' : ''}`}>{p.name}</span>
              {p.code && <CodeBadge code={p.code} color={color} />}
              {dh && (
                <span
                  data-drop-hint
                  className={`pointer-events-none absolute bottom-full right-1 z-20 -mb-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium shadow-md ring-1 ring-black/5 ${
                    dh.ok ? 'bg-white text-sky-800' : 'bg-red-50 text-red-700'
                  }`}
                >
                  {dh.text}
                </span>
              )}
              {isRef ? (
                <button
                  type="button"
                  data-remove-ref={`${row.under}:${p.id}`}
                  title="Verweis entfernen — die Seite bleibt, wo sie ist"
                  aria-label="Verweis entfernen"
                  className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 transition hover:bg-black/5 hover:text-neutral-800 group-hover:inline-flex"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    const under = tree.byId.get(row.under);
                    void refs.remove(p.id, row.under, `„${p.name}“ erscheint nicht mehr unter „${under?.name ?? ''}“`);
                  }}
                >
                  <XIcon className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  data-new-subpage-of={p.id}
                  title={`Unterseite von „${p.name}“ anlegen`}
                  aria-label="Unterseite anlegen"
                  className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 transition hover:bg-black/5 hover:text-neutral-800 group-hover:inline-flex"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewPage(p.id, e.currentTarget.getBoundingClientRect());
                  }}
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          );
        })}

        {drop?.mode === 'move' && drop.lineTop !== undefined && (
          <div
            data-drop-line={drop.depth}
            className="pointer-events-none absolute right-2 z-10 h-0.5 rounded-full bg-sky-500 transition-[left] duration-75"
            style={{ top: drop.lineTop - listTop + scrollTop - 1, left: 8 + 4 + drop.depth * INDENT + 14 }}
          >
            <span className="absolute -left-1.5 -top-[3px] h-2 w-2 rounded-full border-2 border-sky-500 bg-white" />
          </div>
        )}
      </div>

      {counts.length > 0 && (
        <div className="border-t border-black/[0.06] px-3 py-3">
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Typen</span>
            <button
              type="button"
              data-edit-types
              className="rounded px-1 text-[11px] font-medium text-neutral-500 hover:bg-black/5 hover:text-neutral-800"
              onClick={() => navigate('/einstellungen/typen')}
              title="Typen und ihre Vorlagen bearbeiten"
            >
              Bearbeiten
            </button>
          </div>
          <div className="flex flex-wrap gap-1" data-type-counts>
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
          </div>
        </div>
      )}

      {drag && dragPage && (
        <div
          className="pointer-events-none fixed z-[70] flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1.5 text-sm font-medium text-neutral-800 shadow-xl ring-1 ring-black/10"
          style={{ left: drag.x + 14, top: drag.y + 10 }}
          data-drag-ghost
        >
          <span className="relative">
            <TypeIcon icon={pageIcon(tree, dragPage)} color={tree.types.get(dragPage.type_id)?.color ?? '#737373'} size="sm" />
            {drop?.mode === 'ref' && (
              <span className="absolute -bottom-1 -left-1 inline-flex h-3 w-3 items-center justify-center rounded-full bg-white text-sky-700 shadow ring-1 ring-black/10">
                <AliasIcon className="h-2 w-2" />
              </span>
            )}
          </span>
          {dragPage.name}
          {drop ? (
            <span className={`ml-1 text-xs font-normal ${drop.mode === 'ref' && drop.reason ? 'text-red-500' : 'text-sky-600'}`} data-drag-label>
              {drop.mode === 'ref' ? (drop.reason ?? `auch unter „${tree.byId.get(drop.underId)?.name ?? ''}“ zeigen`) : drop.label}
            </span>
          ) : (
            <span className="ml-1 text-xs font-normal text-neutral-400">Alt gedrückt halten: nur verweisen</span>
          )}
        </div>
      )}

      {menu &&
        (menu.row.kind === 'ref' ? (
          <RefMenu tree={tree} pageId={menu.row.page.id} underId={menu.row.under} anchor={menu.anchor} onClose={() => setMenu(null)} />
        ) : (
          <PageMenu tree={tree} pageId={menu.row.page.id} anchor={menu.anchor} onPick={setPick} onClose={() => setMenu(null)} />
        ))}
      {pick && <MovePicker tree={tree} pick={pick} onClose={() => setPick(null)} />}
    </aside>
  );
}
