import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { ID, TreePage } from '../../api/types';
import { pickArtistColor } from '../../lib/colors';
import { cascadeText } from '../../lib/deletedTypes';
import { POPOVER_LAYER, useAnchoredPopover } from '../../lib/popover';
import type { PageTree } from '../../lib/pageTree';
import { useGuardedAction, useInvalidateAll, useSeasonTerm, useUndoableDelete } from '../../hooks';
import { openTransfer, useHasOtherSeasons } from '../season/TransferDialog';
import { Modal } from '../fields';
import { Btn } from '../ui';
import { pageHref, TypeIcon } from './atoms';

/** What a freshly created page asks of its view: open the name for typing. */
export interface PageNavState {
  rename?: boolean;
}

/**
 * „+ Unterseite": a page of the picked type under `parentId`, named so the user sees what it is
 * and then lands on it with the name open for typing (the mockup's flow). A direct child of the
 * root gets a colour of its own, picked away from its siblings', as v1 did for a new artist.
 */
export function useCreatePage(tree: PageTree): (parentId: ID, typeId: ID) => Promise<void> {
  const navigate = useNavigate();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  return async (parentId, typeId) => {
    const type = tree.types.get(typeId);
    if (!type) return;
    const siblings = tree.children.get(parentId) ?? [];
    const color = parentId === tree.root?.id ? pickArtistColor(siblings.map((p) => p.color ?? '')) : null;
    let created: { id: ID } | undefined;
    const ok = await guard('Die Seite konnte nicht angelegt werden.', async () => {
      created = await api.pages.create({ type_id: typeId, parent_id: parentId, name: `Neue Seite (${type.name})`, color });
    });
    await invalidate();
    if (ok && created) navigate(pageHref(tree, created.id), { state: { rename: true } satisfies PageNavState });
  };
}

/** The type pick of „+ Unterseite", anchored at the button that opened it. */
export function NewPageMenu({
  tree,
  parentId,
  anchor,
  onClose,
}: {
  tree: PageTree;
  parentId: ID;
  anchor: DOMRect;
  onClose: () => void;
}) {
  const create = useCreatePage(tree);
  const parent = tree.byId.get(parentId);
  const types = [...tree.types.values()].filter((t) => t.key !== 'festival').sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  const width = 280;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  const top = Math.min(anchor.bottom + 6, window.innerHeight - 80);
  return createPortal(
    <>
      <div className={`fixed inset-0 ${POPOVER_LAYER}`} onClick={onClose} />
      <div
        role="menu"
        data-new-page-menu
        className={`fixed ${POPOVER_LAYER} overflow-y-auto rounded-xl bg-white p-1 shadow-xl ring-1 ring-black/10`}
        style={{ left, top, width, maxHeight: window.innerHeight - top - 8 }}
      >
        <div className="px-2.5 pb-1.5 pt-1 text-xs text-neutral-500">
          Neue Seite unter „{parent?.name ?? ''}"
        </div>
        {types.map((t) => (
          <button
            key={t.id}
            type="button"
            role="menuitem"
            data-new-page-type={t.key}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-neutral-700 hover:bg-neutral-100"
            onClick={() => {
              onClose();
              void create(parentId, t.id);
            }}
          >
            <TypeIcon icon={t.icon ?? '📄'} color={t.color} size="sm" />
            {t.name}
          </button>
        ))}
      </div>
    </>,
    document.body,
  );
}

/**
 * Delete a page with its whole subtree — one batch, so one „Rückgängig" brings all of it back.
 * The confirmation says what goes with it, counted by the server over live rows.
 */
export function DeletePageDialog({ tree, page, onClose }: { tree: PageTree; page: TreePage; onClose: () => void }) {
  const del = useUndoableDelete();
  const navigate = useNavigate();
  const { data: dependents, isPending } = useQuery({
    queryKey: ['page', page.id, 'dependents'],
    queryFn: () => api.pages.dependents(page.id),
    staleTime: 0,
  });
  const [busy, setBusy] = useState(false);
  const what = dependents ? cascadeText(dependents) : '';
  const confirm = async () => {
    setBusy(true);
    // Off the page first, so nothing on screen keeps asking for a row in the Papierkorb.
    if (page.parent_id !== null) navigate(pageHref(tree, page.parent_id), { replace: true });
    onClose();
    await del({
      label: `Seite „${page.name}“`,
      remove: () => api.pages.remove(page.id),
      restore: () => api.pages.restore(page.id),
      gone: ['page', page.id],
    });
  };
  return (
    <Modal
      title={`Seite „${page.name}“ löschen`}
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>Abbrechen</Btn>
          <Btn variant="danger" disabled={busy || isPending} onClick={() => void confirm()} data-confirm-delete>
            In den Papierkorb
          </Btn>
        </>
      }
    >
      <p className="text-sm text-neutral-600">
        {isPending
          ? 'Einen Moment …'
          : what
            ? `Mit der Seite gehen ${what} in den Papierkorb.`
            : 'Die Seite ist leer.'}
      </p>
      <p className="mt-2 text-sm text-neutral-500">Gleich danach lässt sich das mit „Rückgängig“ zurückholen.</p>
    </Modal>
  );
}

/* ---------- the page's own tools: Ein-Pager, Excel, „nach Saison …" (M4-C) ---------- */

export interface MenuEntry {
  key: string;
  label: string;
  onSelect: () => void;
  /** Starts a new group with a divider above. */
  divided?: boolean;
}

/** A button that opens a short list of entries — the page bar's ⋯ and Excel's two scopes. */
function MenuButton({
  label,
  title,
  entries,
  ...rest
}: { label: ReactNode; title: string; entries: MenuEntry[] } & Record<`data-${string}`, unknown>) {
  const { open, pos, anchorRef, menuRef, toggle, closePopover } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>();
  return (
    <>
      <button
        {...rest}
        ref={anchorRef}
        type="button"
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-neutral-600 transition hover:bg-neutral-100"
      >
        {label}
      </button>
      {open &&
        pos &&
        createPortal(
          <>
            <div className={`fixed inset-0 ${POPOVER_LAYER}`} onClick={closePopover} />
            <div
              ref={menuRef}
              role="menu"
              className={`fixed ${POPOVER_LAYER} overflow-y-auto rounded-xl bg-white p-1 shadow-xl ring-1 ring-black/10`}
              style={{ left: pos.left, top: pos.top, minWidth: Math.max(pos.minWidth, 220), maxHeight: pos.maxHeight }}
            >
              {entries.map((e) => (
                <div key={e.key}>
                  {e.divided && <div className="my-1 border-t border-neutral-100" />}
                  <button
                    type="button"
                    role="menuitem"
                    data-menu-entry={e.key}
                    className="w-full rounded-lg px-2.5 py-1.5 text-left text-sm text-neutral-700 hover:bg-neutral-100"
                    onClick={() => {
                      closePopover();
                      e.onSelect();
                    }}
                  >
                    {e.label}
                  </button>
                </div>
              ))}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

/**
 * The page bar's tools: the Ein-Pager, the Excel export (with „inkl. Unterseiten" where there are
 * any) and a ⋯ menu whose entries are a list, so arranging can add its own.
 */
export function PageTools({ tree, page }: { tree: PageTree; page: TreePage }) {
  const navigate = useNavigate();
  const guard = useGuardedAction();
  const term = useSeasonTerm();
  const others = useHasOtherSeasons();
  const [busy, setBusy] = useState(false);
  const hasSub = (tree.children.get(page.id)?.length ?? 0) > 0;

  // Disabled while out: the server builds the workbook synchronously and that stalls every
  // window, so a second click would queue a second stall with nothing on screen.
  const exportTasks = async (below: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      await guard('Der Export konnte nicht erstellt werden.', () =>
        api.exportTasks({ page_id: page.id, ...(below ? { below: 1 as const } : {}) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const more: MenuEntry[] =
    others && page.parent_id !== null
      ? [
          { key: 'copy-season', label: `Kopieren nach ${term.singular}…`, onSelect: () => openTransfer({ kind: 'page', id: page.id }, 'copy') },
          { key: 'move-season', label: `Verschieben nach ${term.singular}…`, onSelect: () => openTransfer({ kind: 'page', id: page.id }, 'move') },
        ]
      : [];

  return (
    <>
      <Btn variant="ghost" data-print-page title="Ein-Pager drucken oder als PDF speichern" onClick={() => navigate(`/print/p/${page.id}`)}>
        🖨 Ein-Pager
      </Btn>
      {hasSub ? (
        <MenuButton
          data-export-page
          title="Aufgaben als Excel-Datei"
          label={busy ? 'Export …' : '⬇ Excel'}
          entries={[
            { key: 'export-page', label: 'Nur diese Seite', onSelect: () => void exportTasks(false) },
            { key: 'export-below', label: 'inkl. Unterseiten', onSelect: () => void exportTasks(true) },
          ]}
        />
      ) : (
        <Btn variant="ghost" data-export-page title="Aufgaben als Excel-Datei" disabled={busy} onClick={() => void exportTasks(false)}>
          {busy ? 'Export …' : '⬇ Excel'}
        </Btn>
      )}
      {more.length > 0 && <MenuButton data-page-more title="Weitere Aktionen" label="⋯" entries={more} />}
    </>
  );
}
