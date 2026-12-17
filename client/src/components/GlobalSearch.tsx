import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { PageTree } from '../lib/pageTree';
import { buildHits, type Hit } from '../lib/searchHits';
import { findOption } from '../lib/selectOptions';
import { useEventTypeOptions, useSearch } from '../hooks';
import { anyModalOpen } from './fields';
import { pageHref } from './page/atoms';
import type { PageNavState } from './page/PageActions';

/**
 * The header's search over `/api/search`: pages by type, then tasks, Termine, contacts, documents
 * and notes; a pick opens the page the hit is on, on the tab that shows it. ⌘F/⌘K focus it (unless a dialog is open or
 * the key was already handled), ↑/↓ wrap, Enter opens, Escape closes the list and then clears.
 */
export function GlobalSearch({ tree }: { tree: PageTree }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [debounced, setDebounced] = useState('');
  const [active, setActive] = useState(0);
  const navigate = useNavigate();
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 200);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => setActive(0), [debounced]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A focused editor's own ⌘K (link) has already claimed the key.
      if (e.defaultPrevented) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if ((k !== 'f' && k !== 'k') || anyModalOpen()) return;
      e.preventDefault();
      setOpen(true);
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const { data, isFetching } = useSearch(debounced);
  const eventTypes = useEventTypeOptions();
  const hits = data ? buildHits(data, tree, (v) => findOption(eventTypes, v)?.label ?? v) : [];
  const groups = [...new Set(hits.map((h) => h.group))];
  const flatIndex = new Map(hits.map((h, i) => [h.key, i]));
  const shown = open && debounced.trim().length >= 2 && (hits.length > 0 || !isFetching);
  const at = hits.length ? Math.min(active, hits.length - 1) : -1;
  const activeId = at >= 0 && shown ? `gs-hit-${hits[at]!.key}` : undefined;

  const go = (hit: Hit) => {
    navigate(pageHref(tree, hit.pageId), hit.show ? { state: { show: hit.show } satisfies PageNavState } : undefined);
    setOpen(false);
    setQ('');
    inputRef.current?.blur();
  };

  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const move = (delta: number) => {
    if (!hits.length) return;
    setOpen(true);
    setActive((i) => (Math.min(i, hits.length - 1) + delta + hits.length) % hits.length);
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      move(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter') {
      const hit = shown ? hits[at] : undefined;
      if (!hit) return;
      e.preventDefault();
      go(hit);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (shown) setOpen(false);
      else setQ('');
    }
  };

  return (
    <div ref={boxRef} className="relative w-full max-w-md" data-global-search>
      <input
        ref={inputRef}
        value={q}
        role="combobox"
        aria-expanded={shown}
        aria-controls="gs-hits"
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder="Suchen … (Seiten, Aufgaben, Termine, Kontakte, Dokumente)"
        className="w-full rounded-xl border border-white/20 bg-white/15 px-4 py-1.5 text-sm text-white outline-none placeholder:text-white/60 focus:bg-white/25"
      />
      {shown && (
        <div
          ref={listRef}
          id="gs-hits"
          role="listbox"
          className="absolute z-50 mt-1 max-h-[28rem] w-full overflow-y-auto rounded-xl bg-white py-2 text-neutral-800 shadow-xl ring-1 ring-black/10"
        >
          {hits.length === 0 ? (
            <div className="px-4 py-3 text-sm text-neutral-400">Keine Treffer.</div>
          ) : (
            groups.map((g) => (
              <div key={g}>
                <div className="flex items-center gap-1.5 px-4 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
                  {hits.find((h) => h.group === g)?.icon && <span className="normal-case">{hits.find((h) => h.group === g)!.icon}</span>}
                  {g}
                </div>
                {hits
                  .filter((h) => h.group === g)
                  .map((h) => {
                    const i = flatIndex.get(h.key)!;
                    return (
                      <button
                        key={h.key}
                        id={`gs-hit-${h.key}`}
                        type="button"
                        role="option"
                        aria-selected={i === at}
                        data-active={i === at}
                        data-hit={h.key}
                        tabIndex={-1}
                        onMouseMove={() => setActive(i)}
                        onClick={() => go(h)}
                        className={`flex w-full items-center justify-between gap-3 px-4 py-1.5 text-left text-sm ${i === at ? 'bg-neutral-100' : ''}`}
                      >
                        <span className="truncate">{h.label}</span>
                        {h.sub && <span className="max-w-[55%] shrink-0 truncate text-xs text-neutral-400">{h.sub}</span>}
                      </button>
                    );
                  })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
