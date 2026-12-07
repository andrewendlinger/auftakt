import { useCallback, useEffect, useState } from 'react';
import type { ID, TreePage } from '../../api/types';
import { pageColor, pageIcon, type PageTree } from '../../lib/pageTree';
import { AliasIcon, ChevronRightIcon, PlusIcon } from '../icons';
import { CodeBadge, TypeIcon, useGoToPage } from './atoms';

type Row =
  | { kind: 'page'; key: string; page: TreePage; depth: number; hasChildren: boolean; expanded: boolean }
  | { kind: 'ref'; key: string; page: TreePage; under: ID; depth: number };

const INDENT = 16;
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
 * by reference (italic, with the alias arrow), the current page highlighted. Re-nesting by drag
 * and editing references are the arranging milestone's (M4-B); the mockup's `Sidebar` has both.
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
  const [collapsed, setExpanded] = useCollapsed();

  const rows: Row[] = [];
  const seen = new Set<ID>();
  const walk = (p: TreePage, depth: number) => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    const kids = tree.children.get(p.id) ?? [];
    const refs = tree.refsUnder.get(p.id) ?? [];
    const open = p.parent_id === null || !collapsed[p.id];
    rows.push({ kind: 'page', key: String(p.id), page: p, depth, hasChildren: kids.length + refs.length > 0, expanded: open });
    if (!open) return;
    for (const k of kids) walk(k, depth + 1);
    for (const r of refs) rows.push({ kind: 'ref', key: `ref:${p.id}:${r.id}`, page: r, under: p.id, depth: depth + 1 });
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

  const counts = [...tree.types.values()]
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((t) => ({ t, n: [...tree.byId.values()].filter((p) => p.type_id === t.id).length }))
    .filter(({ n }) => n > 0);

  return (
    <aside className="flex w-[288px] shrink-0 flex-col border-r border-black/[0.07] bg-[#efeeea]" data-sidebar>
      <div className="flex items-center justify-between gap-2 px-4 pb-1.5 pt-4">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Seiten</span>
        {currentId != null && (
          <button
            type="button"
            data-new-page
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-neutral-600 transition hover:bg-black/5 hover:text-neutral-900"
            onClick={(e) => onNewPage(currentId, e.currentTarget.getBoundingClientRect())}
            title="Neue Seite unter der aktuellen Seite"
          >
            <PlusIcon className="h-3.5 w-3.5" /> Seite
          </button>
        )}
      </div>

      <div role="tree" className="min-h-0 flex-1 overflow-y-auto px-2 pb-6" data-tree>
        {rows.map((row) => {
          const p = row.page;
          const isRef = row.kind === 'ref';
          const type = tree.types.get(p.type_id);
          const active = p.id === currentId;
          const color = pageColor(tree, p);
          return (
            <div
              key={row.key}
              role="treeitem"
              aria-selected={active && !isRef}
              aria-expanded={row.kind === 'page' && row.hasChildren ? row.expanded : undefined}
              tabIndex={0}
              data-tree-row={isRef ? undefined : p.id}
              data-ref-row={isRef ? p.id : undefined}
              data-depth={row.depth}
              onClick={() => go(p.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') go(p.id);
              }}
              title={isRef ? `Verweis — „${p.name}“ liegt unter „${tree.byId.get(p.parent_id ?? -1)?.name ?? ''}“` : undefined}
              className={`group relative mt-px flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-lg pr-1 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sky-400 ${
                active && !isRef
                  ? 'bg-white font-semibold text-neutral-900 shadow-sm ring-1 ring-black/5'
                  : active
                    ? 'bg-white/50 text-neutral-700'
                    : 'text-neutral-700 hover:bg-black/[0.045]'
              }`}
              style={{ paddingLeft: 4 + row.depth * INDENT }}
            >
              {active && !isRef && <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-full" style={{ background: color }} />}
              {row.kind === 'page' && row.hasChildren && p.parent_id !== null ? (
                <button
                  type="button"
                  aria-label={row.expanded ? 'Zuklappen' : 'Aufklappen'}
                  className="inline-flex h-5 w-4 shrink-0 items-center justify-center rounded text-neutral-400 hover:text-neutral-800"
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
              {!isRef && (
                <button
                  type="button"
                  title={`Unterseite von „${p.name}“ anlegen`}
                  aria-label="Unterseite anlegen"
                  className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 transition hover:bg-black/5 hover:text-neutral-800 group-hover:inline-flex"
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
      </div>

      {counts.length > 0 && (
        <div className="border-t border-black/[0.06] px-3 py-3">
          <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Typen</div>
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
    </aside>
  );
}
