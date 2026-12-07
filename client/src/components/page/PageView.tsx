import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../api/client';
import type { ID, Page, TreePage } from '../../api/types';
import { withAlpha } from '../../lib/colors';
import { pageColor, pageIcon, pathTo, type PageTree } from '../../lib/pageTree';
import { effectiveLayout, usePage, usePageStatusOptions, useUndoablePatch } from '../../hooks';
import { AliasIcon, ArrowLeftIcon, ArrowRightIcon, PlusIcon, TrashIcon } from '../icons';
import { ColorSwatchPicker } from '../ColorSwatchPicker';
import { InlineInput } from '../InlineInput';
import { InlineNotes } from '../InlineNotes';
import { PillSelect } from '../PillSelect';
import { Btn, LoadError, Spinner } from '../ui';
import { CodeBadge, TypeIcon, useGoToPage } from './atoms';
import { BereichView } from './Bereiche';
import { Grid } from './Grid';
import { DeletePageDialog, PageTools, type PageNavState } from './PageActions';

/**
 * One page of the tree: the sticky bar with the home path, the header (type, name, code, status,
 * colour, notes, where else it appears), and its effective layout on the masonry grid. Arranging
 * — the „Bearbeiten" mode, the template menu — is M4-B's; this renders and edits content.
 */
export function PageView({
  tree,
  pageId,
  onNewPage,
}: {
  tree: PageTree;
  pageId: ID;
  onNewPage: (parentId: ID, anchor: DOMRect, typeKey?: string) => void;
}) {
  const { data: page, isError, error, refetch } = usePage(pageId);
  const treePage = tree.byId.get(pageId);
  const location = useLocation();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);
  // A page made by „+ Unterseite" lands with its name open for typing — once.
  const [renaming, setRenaming] = useState(() => !!(location.state as PageNavState | null)?.rename);
  useEffect(() => {
    if ((location.state as PageNavState | null)?.rename) navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);

  if (isError)
    return (
      <LoadError
        error={error}
        notFound="Seite nicht gefunden"
        failed="Die Seite konnte nicht geladen werden."
        onRetry={() => void refetch()}
      />
    );
  if (!page || !treePage) return <Spinner />;

  const type = tree.types.get(page.type_id);
  const layout = effectiveLayout(page, type);
  const color = pageColor(tree, treePage);

  return (
    <div className="mx-auto max-w-[1240px] px-8 pb-28" data-page={page.id}>
      <div
        className="sticky top-0 z-30 -mx-8 mb-5 flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 bg-[#f6f6f4]/90 px-8 py-2.5"
        data-page-bar
      >
        <Breadcrumbs tree={tree} trail={pathTo(tree, page.id)} />
        <div className="ml-auto flex items-center gap-2">
          <PageTools tree={tree} page={treePage} />
          <Btn
            variant="subtle"
            data-new-subpage
            onClick={(e) => onNewPage(page.id, e.currentTarget.getBoundingClientRect())}
            title={`Neue Seite unter „${page.name}“`}
          >
            <PlusIcon className="h-3.5 w-3.5" /> Unterseite
          </Btn>
          {page.parent_id !== null && (
            <Btn variant="ghost" data-delete-page title="Seite samt Unterseiten löschen" onClick={() => setDeleting(true)}>
              <TrashIcon className="h-4 w-4" />
            </Btn>
          )}
        </div>
      </div>

      <PageHeader
        tree={tree}
        page={page}
        treePage={treePage}
        color={color}
        renaming={renaming}
        onRenamed={() => setRenaming(false)}
      />

      {layout.length === 0 ? (
        <div className="rounded-2xl border-2 border-dashed border-neutral-200 p-10 text-center text-sm text-neutral-400">
          Diese Seite hat noch keine Bereiche.
        </div>
      ) : (
        <Grid
          layout={layout}
          render={(b, width) => (
            <BereichView
              b={b}
              page={page}
              layout={layout}
              tree={tree}
              width={width}
              onNewPage={(anchor, typeKey) => onNewPage(page.id, anchor, typeKey)}
            />
          )}
        />
      )}

      {deleting && <DeletePageDialog tree={tree} page={treePage} onClose={() => setDeleting(false)} />}
    </div>
  );
}

function PageHeader({
  tree,
  page,
  treePage,
  color,
  renaming,
  onRenamed,
}: {
  tree: PageTree;
  page: Page;
  treePage: TreePage;
  color: string;
  renaming: boolean;
  onRenamed: () => void;
}) {
  const type = tree.types.get(page.type_id);
  const undoablePatch = useUndoablePatch();
  const statuses = usePageStatusOptions();
  const go = useGoToPage(tree);
  const [editingName, setEditingName] = useState(renaming);
  const patch = (p: Parameters<typeof api.pages.update>[1], label: string) =>
    undoablePatch({ res: api.pages, row: page, patch: p, label });

  return (
    <div
      className="mb-6 rounded-2xl shadow-sm ring-1 ring-black/5"
      style={{ background: `linear-gradient(${withAlpha(color, 0.1)}, ${withAlpha(color, 0.1)}), #fff` }}
      data-page-header
    >
      <div className="h-1.5 rounded-t-2xl" style={{ background: color }} />
      <div className="flex flex-wrap items-start justify-between gap-4 px-6 pb-5 pt-5">
        <div className="flex min-w-0 flex-1 items-start gap-4">
          <span
            className="mt-0.5 inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-2xl shadow-sm ring-2 ring-white"
            style={{ background: withAlpha(color, 0.22) }}
          >
            {pageIcon(tree, treePage)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-neutral-500" data-kicker>
              {type?.name}
              {page.code && <CodeBadge code={page.code} color={color} />}
            </div>
            {editingName ? (
              <InlineInput
                value={page.name}
                onCommit={(name) => patch({ name: name ?? page.name }, 'Umbenennen')}
                onDone={() => {
                  setEditingName(false);
                  onRenamed();
                }}
                stopClicks
                errorMessage="Der Name konnte nicht gespeichert werden."
                className="-mx-1 w-full rounded-lg bg-white px-1 text-2xl font-bold text-neutral-800 outline-none ring-2 ring-sky-400"
              />
            ) : (
              <h1
                className="-mx-1 cursor-text truncate rounded-lg px-1 text-2xl font-bold text-neutral-800 hover:bg-white/60"
                onClick={() => setEditingName(true)}
                title="Klicken zum Umbenennen"
                data-page-name
              >
                {page.name}
              </h1>
            )}
            <div className={`mt-1 ${page.notes ? '-mx-3' : ''}`}>
              <InlineNotes
                images
                value={page.notes}
                placeholder="+ Beschreibung hinzufügen"
                onSave={(notes) => patch({ notes }, 'Textänderung')}
              />
            </div>
            {treePage.refs.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-neutral-500" data-also-under-list>
                <AliasIcon className="h-3.5 w-3.5 text-sky-700" />
                Erscheint auch unter
                {treePage.refs.map((u) => {
                  const up = tree.byId.get(u);
                  if (!up) return null;
                  return (
                    <button
                      key={u}
                      type="button"
                      data-also-under={u}
                      className="rounded-full bg-white/80 px-2 py-0.5 font-medium text-neutral-700 ring-1 ring-black/5 hover:underline"
                      onClick={() => go(u)}
                    >
                      {up.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2" data-page-meta>
          {(statuses.length > 0 || page.status) && (
            <span data-page-status>
              <PillSelect
                value={page.status ?? ''}
                options={statuses}
                allowEmpty
                placeholder="Status"
                onChange={(v) => void patch({ status: v || null }, 'Statusänderung')}
              />
            </span>
          )}
          <ColorSwatchPicker value={page.color} onChange={(c) => patch({ color: c }, 'Farbänderung')} />
        </div>
      </div>
    </div>
  );
}

function Breadcrumbs({ tree, trail }: { tree: PageTree; trail: TreePage[] }) {
  const go = useGoToPage(tree);
  const iconBtn = 'rounded-lg px-1.5 py-1 text-neutral-400 transition hover:bg-neutral-200/60 hover:text-neutral-700';
  return (
    <nav className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-neutral-500" data-breadcrumbs>
      <span className="flex items-center gap-0.5">
        <button type="button" onClick={() => history.back()} title="Zurück" aria-label="Zurück" className={iconBtn}>
          <ArrowLeftIcon />
        </button>
        <button type="button" onClick={() => history.forward()} title="Vorwärts" aria-label="Vorwärts" className={iconBtn}>
          <ArrowRightIcon />
        </button>
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1">
        {trail.map((p, i) => {
          const last = i === trail.length - 1;
          const t = tree.types.get(p.type_id);
          return (
            <span key={p.id} className="flex items-center gap-1" data-crumb={p.id}>
              {last ? (
                <span className="inline-flex items-center gap-1.5 rounded-md px-1 font-medium text-neutral-800">
                  <TypeIcon icon={pageIcon(tree, p)} color={t?.color ?? '#737373'} size="sm" />
                  {p.name}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => go(p.id)}
                  className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 hover:bg-neutral-200/60 hover:text-neutral-800"
                >
                  <span className="text-xs leading-none">{pageIcon(tree, p)}</span>
                  {p.name}
                </button>
              )}
              {!last && <span className="text-neutral-300">›</span>}
            </span>
          );
        })}
      </span>
    </nav>
  );
}
