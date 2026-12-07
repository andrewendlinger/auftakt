/**
 * The season's page tree, and the re-nest gesture: drag any page somewhere else in the tree.
 *
 * Outliner rules (Finder list view, Notion): the vertical position picks the *gap* between two
 * rows, the horizontal position picks the *depth* — move the pointer right to nest, left to come
 * out a level. So a page dropped after the last child of „Künstler A" can still land as a sibling
 * of „Künstler A", or even of „Projekt X", by moving left; and wiggling a page sideways in its own
 * place in- and outdents it. Only depths that keep the tree consistent are offered: never deeper
 * than one below the row above, never shallower than the row below. Holding a row's middle drops
 * *into* it (opens a closed one after a beat).
 *
 * With Option/Alt held, the drop does not move the page: it adds a reference — the page also
 * appears under the row you point at, with the alias arrow, like a macOS alias. Removing the
 * reference never touches the page.
 *
 * The rows are also native drop targets for content and pages dragged from a page — in this
 * window or another one (`dnd.ts`) — and for a Bereich dragged off the grid.
 */
import { useEffect, useRef, useState } from 'react';
import { ChevronRightIcon, PlusIcon, XIcon } from '../components/icons';
import { pageDropProps, useDropHover } from './dnd';
import { AliasIcon } from './icons';
import { pageMenu, refMenu } from './menus';
import { childrenOf, isWithin, pageById, pageColor, pathTo, refsUnder, rootPage, typeById, type ID, type Page } from './model';
import { overlay, pointAnchor } from './overlay';
import { addReference, canReference, movePage, removeReference, setExpanded, useUi } from './store';
import { CodeBadge, TypeIcon, useSeason } from './ui';

type Row =
  | { kind: 'page'; key: string; page: Page; depth: number; hasChildren: boolean; expanded: boolean }
  | { kind: 'ref'; key: string; page: Page; under: ID; depth: number };

type Drop =
  | { mode: 'move'; parentId: ID; index: number; lineTop?: number; lineDepth: number; inside: boolean; label: string; rowKey?: string }
  | { mode: 'ref'; targetId: ID; rowKey: string; valid: boolean; reason: string | null };

interface DragState {
  id: ID;
  x: number;
  y: number;
  drop: Drop | null;
}

const INDENT = 16;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export function Sidebar({ currentId }: { currentId: ID }) {
  const { season, go, openNewPage, openNewType } = useSeason();
  const { collapsed } = useUi();
  const hover = useDropHover();
  const listRef = useRef<HTMLDivElement>(null);
  const rowEls = useRef(new Map<string, HTMLDivElement>());
  const [drag, setDrag] = useState<DragState | null>(null);
  const [flash, setFlash] = useState<ID | null>(null);

  const root = rootPage(season);
  const rows: Row[] = [];
  const walk = (p: Page, depth: number) => {
    const kids = childrenOf(season, p.id);
    const refs = refsUnder(season, p.id);
    const open = p.parentId === null || !collapsed[p.id];
    rows.push({ kind: 'page', key: p.id, page: p, depth, hasChildren: kids.length + refs.length > 0, expanded: open });
    if (!open) return;
    for (const k of kids) walk(k, depth + 1);
    for (const r of refs) rows.push({ kind: 'ref', key: `ref:${p.id}:${r.id}`, page: r, under: p.id, depth: depth + 1 });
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

  // Content dragged over a closed row opens it after a beat, so it can go deeper in one gesture.
  useEffect(() => {
    if (!hover || hover.bereichId || hover.tone === 'invalid' || !collapsed[hover.pageId]) return;
    const id = hover.pageId;
    const t = window.setTimeout(() => setExpanded(id, true), 650);
    return () => window.clearTimeout(t);
  }, [hover, collapsed]);

  const live = useRef({ rows, season });
  live.current = { rows, season };

  function computeDrop(dragId: ID, x: number, y: number, alt: boolean, startX: number, startDepth: number): Drop | null {
    const list = listRef.current;
    if (!list) return null;
    const lr = list.getBoundingClientRect();
    const { rows: rs, season: s } = live.current;
    const toList = (v: number) => v - lr.top + list.scrollTop;
    const measured = rs
      .map((row) => ({ row, r: rowEls.current.get(row.key)?.getBoundingClientRect() }))
      .filter((m): m is { row: Row; r: DOMRect } => !!m.r);

    if (alt) {
      const m = measured.find(({ r }) => y >= r.top && y < r.bottom);
      if (!m) return null;
      if (m.row.kind === 'ref') return { mode: 'ref', targetId: m.row.page.id, rowKey: m.row.key, valid: false, reason: 'ein Verweis kann nichts enthalten' };
      const reason = canReference(s, dragId, m.row.page.id);
      return { mode: 'ref', targetId: m.row.page.id, rowKey: m.row.key, valid: !reason, reason };
    }

    // The dragged page and everything shown below it are out of the list while it is in the air.
    const inDragged = (row: Row) => (row.kind === 'page' ? isWithin(s, row.page.id, dragId) : isWithin(s, row.under, dragId));
    const flat = measured.filter((m) => !inDragged(m.row));
    const siblingsWithout = (parentId: ID) => childrenOf(s, parentId).filter((p) => p.id !== dragId).map((p) => p.id);

    const gap = (above: (typeof flat)[number] | undefined, below: (typeof flat)[number] | undefined): Drop | null => {
      if (!above) return null;
      const a = above.row;
      const minDepth = Math.max(1, below ? below.row.depth : 1);
      const maxDepth = Math.max(minDepth, a.kind === 'page' ? a.depth + 1 : a.depth);
      const depth = clamp(startDepth + Math.round((x - startX) / INDENT), minDepth, maxDepth);
      // The chain of pages from the root down to the row above; a reference row ends in itself.
      const chain: (Page | null)[] = a.kind === 'page' ? pathTo(s, a.page.id) : [...pathTo(s, a.under), null];
      const parent = chain[depth - 1];
      if (!parent) return null;
      const sib = siblingsWithout(parent.id);
      let index: number;
      let after: Page | null = null;
      if (depth - 1 === a.depth) index = 0;
      else {
        const anchor = chain[depth];
        if (anchor) {
          index = sib.indexOf(anchor.id) + 1;
          after = anchor;
        } else index = sib.length;
      }
      const lineTop = below ? toList(below.r.top) : toList(above.r.bottom);
      const pos = index === 0 ? 'ganz oben' : after ? `nach „${after.name}"` : 'am Ende';
      return { mode: 'move', parentId: parent.id, index, lineTop, lineDepth: depth, inside: false, label: `→ in „${parent.name}", ${pos}` };
    };

    for (let i = 0; i < measured.length; i++) {
      const { row, r } = measured[i]!;
      if (y < r.top || y >= r.bottom) continue;
      if (inDragged(row)) {
        // Over its own old place: the gap it left — sideways movement in- and outdents in place.
        const before = flat.filter((m) => m.r.bottom <= r.top + 1).pop();
        const after = flat.find((m) => m.r.top >= r.bottom - 1);
        return gap(before, after);
      }
      const rel = (y - r.top) / r.height;
      if (row.kind === 'page' && (row.page.parentId === null || (rel >= 0.3 && rel <= 0.7))) {
        if (isWithin(s, row.page.id, dragId)) return null;
        return {
          mode: 'move',
          parentId: row.page.id,
          index: siblingsWithout(row.page.id).length,
          lineDepth: row.depth + 1,
          inside: true,
          rowKey: row.key,
          label: `→ in „${row.page.name}"`,
        };
      }
      const fi = flat.findIndex((m) => m.row.key === row.key);
      return rel < 0.5 ? gap(flat[fi - 1], flat[fi]) : gap(flat[fi], flat[fi + 1]);
    }
    const last = flat[flat.length - 1];
    if (last && y >= last.r.bottom && y < last.r.bottom + 160) return gap(last, undefined);
    return null;
  }

  function begin(e: React.PointerEvent, row: Row) {
    if (e.button !== 0 || !e.isPrimary) return;
    const page = row.page;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let hoverTimer: number | undefined;
    let hoverId: ID | null = null;
    let current: Drop | null = null;
    const last = { x: e.clientX, y: e.clientY, alt: e.altKey };

    const update = () => {
      const drop = computeDrop(page.id, last.x, last.y, last.alt, startX, row.depth);
      current = drop;
      // Hovering the middle of a closed row opens it after a beat.
      const target =
        drop?.mode === 'move' && drop.inside && !live.current.rows.find((r) => r.key === drop.rowKey && r.kind === 'page' && r.expanded)
          ? drop.parentId
          : null;
      if (target !== hoverId) {
        window.clearTimeout(hoverTimer);
        hoverId = target;
        if (target) hoverTimer = window.setTimeout(() => setExpanded(target, true), 650);
      }
      setDrag({ id: page.id, x: last.x, y: last.y, drop });
    };
    const onMove = (ev: PointerEvent) => {
      last.x = ev.clientX;
      last.y = ev.clientY;
      last.alt = ev.altKey;
      if (!active) {
        if (row.kind === 'ref' || page.parentId === null || Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        active = true;
        document.body.classList.add('proto-grabbing');
      }
      autoScroll(ev.clientY);
      update();
    };
    const end = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      window.clearTimeout(hoverTimer);
      document.body.classList.remove('proto-grabbing', 'proto-aliasing');
      setDrag(null);
      if (!active) {
        if (commit) go(page.id);
        return;
      }
      if (!commit || !current) return;
      const sid = live.current.season.id;
      if (current.mode === 'ref') {
        if (current.valid && addReference(sid, page.id, current.targetId)) setFlash(page.id);
      } else if (movePage(sid, page.id, current.parentId, current.index)) setFlash(page.id);
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    // Option/Alt pressed or released mid-drag switches between moving and referencing at once.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && active && ev.type === 'keydown') {
        ev.stopPropagation();
        end(false);
        return;
      }
      if (ev.key === 'Alt' && active) {
        ev.preventDefault();
        last.alt = ev.type === 'keydown';
        document.body.classList.toggle('proto-aliasing', last.alt);
        update();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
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
          const isRef = row.kind === 'ref';
          const type = typeById(season, p.typeId);
          const active = p.id === currentId;
          const color = pageColor(season, p);
          const inDrag = drag && (row.kind === 'page' ? isWithin(season, p.id, drag.id) : isWithin(season, row.under, drag.id));
          const into = drop && ((drop.mode === 'move' && drop.inside && drop.rowKey === row.key) || (drop.mode === 'ref' && drop.rowKey === row.key));
          const dh = hover && !hover.bereichId && hover.pageId === p.id && (!isRef || hover.tone !== 'invalid') ? hover : null;
          const ring =
            into && drop
              ? drop.mode === 'ref'
                ? drop.valid
                  ? 'bg-sky-50 outline-2 outline-dashed outline-sky-500'
                  : 'bg-red-50 outline-2 outline-dashed outline-red-300'
                : 'bg-sky-50 ring-2 ring-sky-500'
              : dh
                ? dh.tone === 'invalid'
                  ? 'bg-red-50 ring-2 ring-red-300'
                  : dh.tone === 'copy'
                    ? 'bg-emerald-50 ring-2 ring-emerald-500'
                    : 'bg-sky-50 ring-2 ring-sky-500'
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
              {...pageDropProps(season, p)}
              onPointerDown={(e) => begin(e, row)}
              onContextMenu={(e) => {
                e.preventDefault();
                overlay.open({
                  type: 'menu',
                  anchor: pointAnchor(e),
                  title: isRef ? `Verweis auf „${p.name}"` : p.name,
                  entries: isRef ? refMenu(season, p.id, row.under) : pageMenu(season, p.id),
                });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') go(p.id);
              }}
              title={isRef ? `Verweis — „${p.name}" liegt unter „${pageById(season, p.parentId)?.name ?? ''}"` : undefined}
              className={`group relative mt-px flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-lg pr-1 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sky-400 ${
                active && !isRef
                  ? 'bg-white font-semibold text-neutral-900 shadow-sm ring-1 ring-black/5'
                  : active
                    ? 'bg-white/50 text-neutral-700'
                    : 'text-neutral-700 hover:bg-black/[0.045]'
              } ${inDrag ? 'opacity-35' : ''} ${ring} ${flash === p.id && !isRef ? 'proto-row-flash' : ''}`}
              style={{ paddingLeft: 4 + row.depth * INDENT }}
            >
              {active && !isRef && <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-full" style={{ background: color }} />}
              {row.kind === 'page' && row.hasChildren && p.parentId !== null ? (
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
              <span className="relative">
                <TypeIcon icon={type.icon} color={type.color} size="sm" />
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
                    dh.tone === 'invalid' ? 'bg-red-50 text-red-700' : dh.tone === 'copy' ? 'bg-emerald-50 text-emerald-800' : 'bg-white text-sky-800'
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
                  onClick={() => removeReference(season.id, p.id, row.under)}
                >
                  <XIcon className="h-3.5 w-3.5" />
                </button>
              ) : (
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
              )}
            </div>
          );
        })}

        {drop?.mode === 'move' && drop.lineTop !== undefined && (
          <div
            data-drop-line={drop.lineDepth}
            className="pointer-events-none absolute right-2 z-10 h-0.5 rounded-full bg-sky-500 transition-[left] duration-75"
            style={{ top: drop.lineTop - 1, left: 8 + 4 + drop.lineDepth * INDENT + 14 }}
          >
            <span className="absolute -left-1.5 -top-[3px] h-2 w-2 rounded-full border-2 border-sky-500 bg-white" />
          </div>
        )}
      </div>

      <div className="border-t border-black/[0.06] px-3 py-3">
        <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Typen</div>
        <div className="flex flex-wrap gap-1" data-type-counts>
          {counts.map(({ t, n }) => (
            <span
              key={t.id}
              data-type-count={t.id}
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
          <span className="relative">
            <TypeIcon icon={typeById(season, dragPage.typeId).icon} color={typeById(season, dragPage.typeId).color} size="sm" />
            {drop?.mode === 'ref' && (
              <span className="absolute -bottom-1 -left-1 inline-flex h-3 w-3 items-center justify-center rounded-full bg-white text-sky-700 shadow ring-1 ring-black/10">
                <AliasIcon className="h-2 w-2" />
              </span>
            )}
          </span>
          {dragPage.name}
          {drop && (
            <span
              className={`ml-1 text-xs font-normal ${drop.mode === 'ref' && !drop.valid ? 'text-red-500' : 'text-sky-600'}`}
              data-drag-label
            >
              {drop.mode === 'ref'
                ? drop.valid
                  ? `↪ auch unter „${pageById(season, drop.targetId)?.name ?? ''}" zeigen`
                  : drop.reason
                : drop.label}
            </span>
          )}
          {!drop && <span className="ml-1 text-xs font-normal text-neutral-400">⌥ gedrückt halten: nur verweisen</span>}
        </div>
      )}
    </aside>
  );
}
