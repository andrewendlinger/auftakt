import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Bereich, BereichKind, PageType } from '../../api/types';
import type { TransferTarget } from '../season/TransferDialog';
import { addToGroup, addTop, findKey, freeColumn, freshKey, KIND_SIZE, layoutKeys, newBereich, patchBereich, rerank } from '../../lib/arrange';
import { topModalDepth } from '../fields';
import type { EditCtxValue } from './arrangeCtx';
import { BereichSettings, Catalog } from './ArrangeDialogs';
import { bereichTitle } from '../../lib/bereiche';

/**
 * The arranging mode's state and dialogs, shared by a page and the type editor's template: the
 * edit context the Bereiche read, the catalog, a Bereich's settings, renaming, and the flash on
 * what was just added. Each gesture is one `commit` (a page's layout write, or the template's);
 * removing and moving away differ between the two and come in as callbacks.
 */
export function useArranger({
  layout,
  types,
  commit,
  remove,
  moveTo,
  season,
}: {
  layout: Bereich[];
  types: readonly PageType[];
  commit: (next: Bereich[], label: string) => void;
  remove: (key: string) => void;
  /** A page's Bereich onto another page; absent for a template. */
  moveTo?: (key: string) => void;
  /** What a page's Bereich sends to another season; absent for a template. */
  season?: (b: Bereich) => TransferTarget | null;
}): {
  editing: boolean;
  setEditing: (v: boolean) => void;
  ctx: EditCtxValue;
  highlight: string | null;
  openCatalog: (groupKey: string | null) => void;
  overlays: ReactNode;
} {
  const [editing, setEditing] = useState(false);
  const [catalog, setCatalog] = useState<{ groupKey: string | null } | null>(null);
  const [settings, setSettings] = useState<{ key: string; anchor: DOMRect } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  // Escape leaves edit mode — unless a dialog, a panel or a gesture has the key (they stop it first).
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || topModalDepth() > 0) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      setEditing(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing]);

  useEffect(() => {
    if (!highlight) return;
    document.querySelector(`[data-tile="${CSS.escape(highlight)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const t = window.setTimeout(() => setHighlight(null), 2400);
    return () => window.clearTimeout(t);
  }, [highlight]);

  // The callbacks below run from listeners and dialogs that outlive a render — read the layout live.
  const live = useRef({ layout, commit });
  live.current = { layout, commit };

  const ctx = useMemo<EditCtxValue>(
    () => ({
      editing,
      renaming,
      setRenaming,
      rename: (key, title) => live.current.commit(patchBereich(live.current.layout, key, { title }), 'Umbenennen'),
      settings: (key, anchor) => setSettings({ key, anchor }),
      addToGroup: (groupKey) => setCatalog({ groupKey }),
      removeChild: (_groupKey, childKey) => remove(childKey),
    }),
    [editing, renaming, remove],
  );

  const add = (kind: BereichKind) => {
    const { layout: cur, commit: write } = live.current;
    const fresh = newBereich(kind, freshKey(kind, layoutKeys(cur)));
    const groupKey = catalog?.groupKey ?? null;
    setCatalog(null);
    if (groupKey) {
      const next = addToGroup(cur, groupKey, fresh);
      if (!next) return;
      write(rerank(next), `„${bereichTitle(fresh, types)}“ hinzugefügt`);
      setHighlight(groupKey);
      return;
    }
    // Where it sits highest, by the heights the tiles have on screen right now.
    const heightOf = (b: Bereich) =>
      document.querySelector<HTMLElement>(`[data-tile="${CSS.escape(b.key)}"]`)?.offsetHeight ?? KIND_SIZE[b.kind].est;
    write(addTop(cur, fresh, freeColumn(cur, fresh.w, heightOf)), `„${bereichTitle(fresh, types)}“ hinzugefügt`);
    setHighlight(fresh.key);
    if (kind === 'notiz' || kind === 'gruppe') setRenaming(fresh.key);
  };

  const open = settings ? findKey(layout, settings.key)?.b : undefined;
  const groupName = catalog?.groupKey ? findKey(layout, catalog.groupKey)?.b : undefined;
  const overlays = (
    <>
      {catalog && <Catalog inGroup={groupName ? bereichTitle(groupName, types) : null} onPick={add} onClose={() => setCatalog(null)} />}
      {settings && open && (
        <BereichSettings
          key={open.key}
          b={open}
          types={types}
          anchor={settings.anchor}
          onPatch={(patch, label) => live.current.commit(patchBereich(live.current.layout, open.key, patch), label)}
          onMoveTo={
            moveTo
              ? () => {
                  setSettings(null);
                  moveTo(open.key);
                }
              : undefined
          }
          season={season?.(open)}
          onRemove={() => {
            setSettings(null);
            remove(open.key);
          }}
          onClose={() => setSettings(null)}
        />
      )}
    </>
  );

  return { editing, setEditing, ctx, highlight, openCatalog: (groupKey) => setCatalog({ groupKey }), overlays };
}
