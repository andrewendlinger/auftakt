import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ID, TreePage } from '../../api/types';
import { descendants, pageColor, pageIcon, pathTo, type PageTree } from '../../lib/pageTree';
import { CodeBadge, TypeIcon } from '../page/atoms';

/** The pieces both season dialogs are built from — the mockup's `seasonDialogs.tsx` vocabulary. */

export function Check({
  on,
  onChange,
  children,
  hint,
  tag,
  disabled,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  children: ReactNode;
  hint?: ReactNode;
  tag: string;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-start gap-2 py-0.5 text-sm ${disabled ? 'text-neutral-400' : 'text-neutral-700'}`}>
      <input
        type="checkbox"
        checked={on}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        data-include={tag}
        className="mt-0.5 h-4 w-4 accent-neutral-800"
      />
      <span>
        {children}
        {hint !== undefined && hint !== '' && <span className="ml-1.5 text-xs text-neutral-400">{hint}</span>}
      </span>
    </label>
  );
}

export function DialogSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">{title}</div>
      {children}
    </div>
  );
}

export function Notice({
  children,
  tone = 'sky',
  ...rest
}: { children: ReactNode; tone?: 'sky' | 'amber' | 'red' } & Record<`data-${string}`, unknown>) {
  const tones = { sky: 'bg-sky-50 text-sky-900', amber: 'bg-amber-50 text-amber-900', red: 'bg-red-50 text-red-800' };
  return (
    <div {...rest} className={`flex items-start gap-2 rounded-lg px-3 py-2 text-sm ${tones[tone]}`}>
      {children}
    </div>
  );
}

/** Every page below the root in reading order, with its depth below the root (1 = a child of it). */
export function treeRows(tree: PageTree): Array<{ page: TreePage; depth: number }> {
  if (!tree.root) return [];
  return descendants(tree, tree.root.id).map((page) => ({ page, depth: pathTo(tree, page.id).length - 1 }));
}

/**
 * A season's pages as a pickable list — the root included, since it is a valid target — with a
 * filter field and ↑/↓/Enter. A search hit names its path, since the indentation is gone then.
 */
export function PageTreePicker({
  tree,
  selected,
  onSelect,
  maxHeight = 250,
}: {
  tree: PageTree;
  selected: ID | undefined;
  onSelect: (id: ID) => void;
  maxHeight?: number;
}) {
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = tree.root ? [{ page: tree.root, depth: 0 }, ...treeRows(tree)] : [];
    if (!query) return all;
    return all.filter(({ page }) => page.name.toLowerCase().includes(query) || page.code?.toLowerCase().includes(query));
  }, [tree, query]);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  const step = (d: number) => {
    const i = rows.findIndex((r) => r.page.id === selected);
    const next = rows[Math.max(0, Math.min(rows.length - 1, i + d))];
    if (next) onSelect(next.page.id);
  };

  return (
    <div data-page-picker>
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Seite suchen…"
        data-picker-search
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            step(e.key === 'ArrowDown' ? 1 : -1);
          } else if (e.key === 'Enter') {
            // A filter that leaves the selection hidden takes its first match instead.
            e.preventDefault();
            if (rows.length && !rows.some((r) => r.page.id === selected)) onSelect(rows[0]!.page.id);
          }
        }}
        className="mb-2 w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
      />
      <div ref={listRef} role="listbox" className="overflow-y-auto rounded-lg border border-neutral-100 p-1" style={{ maxHeight }}>
        {rows.length === 0 && <div className="px-2 py-3 text-sm text-neutral-400">Keine Seite heißt so.</div>}
        {rows.map(({ page, depth }) => {
          const type = tree.types.get(page.type_id);
          const path = query ? pathTo(tree, page.id).slice(1, -1) : [];
          const isSel = selected === page.id;
          return (
            <button
              key={page.id}
              type="button"
              role="option"
              aria-selected={isSel}
              data-pick-page={page.id}
              onClick={() => onSelect(page.id)}
              className={`flex w-full items-center gap-2 rounded-md py-1 pr-2 text-left text-sm ${
                isSel ? 'bg-neutral-900 text-white' : 'hover:bg-neutral-100'
              }`}
              style={{ paddingLeft: 8 + (query ? 0 : depth * 14) }}
            >
              <TypeIcon icon={pageIcon(tree, page)} color={type?.color ?? '#737373'} size="sm" />
              <span className="min-w-0 flex-1 truncate">
                {page.name}
                {path.length > 0 && (
                  <span className={`ml-1.5 text-xs ${isSel ? 'text-white/60' : 'text-neutral-400'}`}>
                    in {path.map((p) => p.name).join(' › ')}
                  </span>
                )}
              </span>
              {page.code && <CodeBadge code={page.code} color={pageColor(tree, page)} />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
