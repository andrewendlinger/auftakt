import { useCallback, useMemo, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ID, TreePage } from '../../api/types';
import { contrastText, withAlpha } from '../../lib/colors';
import { buildTree, pageColor, pageIcon, type PageTree } from '../../lib/pageTree';
import { findOption } from '../../lib/selectOptions';
import { usePageStatusOptions, usePageTree, usePageTypes } from '../../hooks';

/** The tree index over `['pages']` and `['types']` — both queries are shared, so this is cheap to call anywhere. */
export function useTreeIndex(): { tree: PageTree; ready: boolean; isError: boolean; refetch: () => void } {
  const { data: pages, isSuccess, isError, refetch } = usePageTree();
  const types = usePageTypes();
  const tree = useMemo(() => buildTree(pages ?? [], types), [pages, types]);
  return { tree, ready: isSuccess && types.length > 0, isError, refetch: () => void refetch() };
}

/** A page's route: the root is the season's home, `#/`. */
export function pageHref(tree: PageTree, id: ID): string {
  return tree.root?.id === id ? '/' : `/p/${id}`;
}

export function useGoToPage(tree: PageTree): (id: ID) => void {
  const navigate = useNavigate();
  return useCallback((id: ID) => navigate(pageHref(tree, id)), [navigate, tree]);
}

export function CodeBadge({ code, color, onClick }: { code: string; color: string; onClick?: () => void }) {
  const cls = 'inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-bold leading-none';
  const style = { background: color, color: contrastText(color) };
  return onClick ? (
    <button type="button" className={`${cls} hover:opacity-85`} style={style} onClick={onClick}>
      {code}
    </button>
  ) : (
    <span className={cls} style={style}>
      {code}
    </span>
  );
}

export function TypeIcon({ icon, color, size = 'md' }: { icon: string; color: string; size?: 'sm' | 'md' | 'lg' }) {
  const box = size === 'sm' ? 'h-5 w-5 text-[11px]' : size === 'lg' ? 'h-9 w-9 text-lg' : 'h-6 w-6 text-[13px]';
  return (
    <span
      className={`inline-flex ${box} shrink-0 items-center justify-center rounded-md leading-none`}
      style={{ background: withAlpha(color, 0.16), boxShadow: `inset 0 0 0 1px ${withAlpha(color, 0.22)}` }}
      aria-hidden
    >
      {icon}
    </span>
  );
}

/** A page named in someone else's list: its code badge, else icon + name — a link to it (SPEC §5 PageChip). */
export function PageChip({ tree, page }: { tree: PageTree; page: TreePage }) {
  const go = useGoToPage(tree);
  const color = pageColor(tree, page);
  if (page.code) return <CodeBadge code={page.code} color={color} onClick={() => go(page.id)} />;
  return (
    <button
      type="button"
      onClick={() => go(page.id)}
      className="inline-flex max-w-40 shrink-0 items-center gap-1 rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] font-medium text-neutral-600 hover:bg-neutral-200"
      title={page.name}
      data-page-chip={page.id}
    >
      <span className="leading-none">{pageIcon(tree, page)}</span>
      <span className="truncate">{page.name}</span>
    </button>
  );
}

/** A `pageChip` render prop for the lists, resolving ids through the tree. */
export function usePageChip(tree: PageTree): (id: ID) => ReactNode {
  return useCallback(
    (id: ID) => {
      const p = tree.byId.get(id);
      return p ? <PageChip tree={tree} page={p} /> : null;
    },
    [tree],
  );
}

export function Toggle({
  on,
  onChange,
  label,
  title,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      title={title}
      onClick={() => onChange(!on)}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full py-0.5 pl-0.5 pr-1.5 text-[11px] font-medium text-neutral-500 transition hover:bg-neutral-100 hover:text-neutral-800"
    >
      <span className={`relative inline-block h-3.5 w-6 rounded-full transition ${on ? 'bg-neutral-800' : 'bg-neutral-300'}`}>
        {/* `left` only: `transition-all` also transitions `visibility` when the boot unhides #root (check:boot B). */}
        <span
          className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white shadow transition-[left] ${on ? 'left-3' : 'left-0.5'}`}
        />
      </span>
      {label}
    </button>
  );
}

/**
 * A page's status as its coloured pill. Colour and label come from `page_statuses`, looked up by
 * the stored value; an unknown value falls back to a grey pill so a legacy status never vanishes.
 */
export function StatusPill({ status, className = '' }: { status: string; className?: string }) {
  const options = usePageStatusOptions();
  const opt = findOption(options, status);
  const base = 'rounded-full px-2 py-0.5 text-xs font-medium';
  if (opt?.color) {
    return (
      <span className={`${base} ${className}`} style={{ background: opt.color, color: contrastText(opt.color) }}>
        {opt.label}
      </span>
    );
  }
  return <span className={`${base} bg-neutral-100 text-neutral-600 ${className}`}>{opt?.label ?? status}</span>;
}

export function EmptyLine({ children }: { children: ReactNode }) {
  return <div className="py-2 text-sm text-neutral-400">{children}</div>;
}
