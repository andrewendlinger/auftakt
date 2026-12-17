import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../../api/client';
import type { ID, Page, TreePage } from '../../api/types';
import {
  effectiveLayout,
  fetchHoldings,
  useAdoptTemplate,
  useCurrentSeasonId,
  useDropNavState,
  useErrorToast,
  useLayoutWriter,
  useMoveBereich,
  usePage,
  usePageRefs,
  usePageStatusOptions,
  useRemoveBereich,
  useUndoablePatch,
} from '../../hooks';
import { findKey, holdingCounts, removalOf, withoutKey, type Held } from '../../lib/arrange';
import { bereichTitle } from '../../lib/bereiche';
import { withAlpha } from '../../lib/colors';
import { isNotFound } from '../../lib/errors';
import { OVERVIEW, pageTabs, resolveTab, tabLayout, tabOf, type PageTab } from '../../lib/pageTabs';
import { writeDragPayload } from '../../lib/dragPayload';
import { pageColor, pageIcon, pathTo, type PageTree } from '../../lib/pageTree';
import { rovingItem, useRovingFocus } from '../../lib/rovingFocus';
import { AliasIcon, ArrowLeftIcon, ArrowRightIcon, MoreIcon, PencilIcon, PlusIcon, ResetIcon, TemplateIcon, TrashIcon, XIcon } from '../icons';
import { ColorSwatchPicker } from '../ColorSwatchPicker';
import { InlineInput } from '../InlineInput';
import { InlineNotes } from '../InlineNotes';
import { PillSelect } from '../PillSelect';
import { TRANSFERABLE_BEREICHE } from '../season/TransferDialog';
import { Btn, LoadError, Spinner } from '../ui';
import { EditCtx, ItemMoveCtx, type ItemMoveRequest } from './arrangeCtx';
import { AdoptTemplateDialog, MenuItem, MenuSeparator, Panel, RemoveBereichDialog } from './ArrangeDialogs';
import { CodeBadge, TypeIcon, useGoToPage } from './atoms';
import { BereichView } from './Bereiche';
import { usePageDrop, useDropHover } from './dropTargets';
import { Grid } from './Grid';
import { MovePicker, PageMenu, type MovePick } from './MovePickers';
import { DeletePageDialog, type PageNavState } from './PageActions';
import { useArranger } from './useArranger';

/** The tab last shown per season and page, so coming back to a page reopens it. */
const lastTab = new Map<string, string>();

/**
 * One page of the tree: the sticky bar with the home path, the header (type, name, code, status,
 * colour, notes, where else it appears), and its effective layout on the masonry grid — behind
 * tabs when it has Gruppen (`pageTabs`): „Überblick" for the rest, one tab per Gruppe.
 *
 * Arranging is explicit — „Bearbeiten" in the sticky bar, „Fertig" or Escape to leave; outside it
 * nothing on the page moves. Every gesture is one layout write: the first gives a page that
 * follows its type's template an own layout („Eigenes Layout"), one that makes it equal to the
 * template again hands it back (the server stores NULL). The marker in the header says which, and
 * its menu resets to the template or adopts this layout for the whole type. Arranging shows the
 * whole layout without tabs: a gesture moves Bereiche between what would be different tabs.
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
  const qc = useQueryClient();
  // A 404 here means the page went elsewhere (another window moved or deleted it): ask the tree
  // again, and once the page is out of it `PageRoute` leaves for an ancestor. Only a tree that
  // still lists the page makes this „nicht gefunden".
  const gone = isError && isNotFound(error);
  const [stillListed, setStillListed] = useState(false);
  useEffect(() => {
    if (!gone) return;
    let live = true;
    void qc.refetchQueries({ queryKey: ['pages'], exact: true }).then(() => {
      if (live && qc.getQueryData<TreePage[]>(['pages'])?.some((p) => p.id === pageId)) setStillListed(true);
    });
    return () => {
      live = false;
    };
  }, [gone, qc, pageId]);
  const location = useLocation();
  const navState = location.state as PageNavState | null;
  const [deleting, setDeleting] = useState(false);
  // A page made by „+ Unterseite" lands with its name open for typing — once.
  const [renaming, setRenaming] = useState(() => !!navState?.rename);
  // A search hit opens the tab that shows it — once, then the tabs are the user's again. A hit on
  // the page already open arrives without a remount, hence the effect.
  const [show, setShow] = useState(() => navState?.show ?? null);
  useEffect(() => {
    if (navState?.show) setShow(navState.show);
  }, [navState?.show]);
  useDropNavState(!!navState?.rename || !!navState?.show);
  // Here, not in the header: „Kürzel hinzufügen" in the page menu opens the header's editor.
  const [editingCode, setEditingCode] = useState(false);

  const type = page ? tree.types.get(page.type_id) : undefined;
  const layout = useMemo(() => effectiveLayout(page, type), [page, type]);
  const types = useMemo(() => [...tree.types.values()], [tree]);
  const write = useLayoutWriter();
  const removeBereich = useRemoveBereich();
  const moveBereich = useMoveBereich();
  const adopt = useAdoptTemplate();
  const report = useErrorToast();
  const [cols, setCols] = useState(12);
  const [removing, setRemoving] = useState<{ key: string; held: Held[]; canMove: boolean } | null>(null);
  const [tplMenu, setTplMenu] = useState<DOMRect | null>(null);
  const [pageMenu, setPageMenu] = useState<DOMRect | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [pick, setPick] = useState<MovePick | null>(null);
  const season = useCurrentSeasonId();
  const tabMemo = `${season ?? ''}:${pageId}`;
  const [chosenTab, setChosenTab] = useState(() => lastTab.get(tabMemo));
  const tabs = useMemo(() => pageTabs(layout, types), [layout, types]);
  const shownTab = show && page ? tabOf(layout, show.kind, show.key) : null;
  const tab = resolveTab(tabs, shownTab ?? chosenTab);
  useEffect(() => {
    if (tabs.length) lastTab.set(tabMemo, tab);
  }, [tabMemo, tab, tabs.length]);
  const pickTab = useCallback((key: string) => {
    setShow(null);
    setChosenTab(key);
  }, []);

  const startRemove = useCallback(
    async (key: string) => {
      const found = findKey(layout, key);
      if (!found) return;
      let counts: Map<string, number>;
      try {
        const h = await fetchHoldings(pageId);
        counts = holdingCounts(layout, h.rows, h.texts);
      } catch (err) {
        report(err, 'Der Bereich konnte nicht entfernt werden.');
        return;
      }
      const r = removalOf(layout, key, counts);
      if (!r) return;
      if (r.held.length === 0) {
        void removeBereich(pageId, key, {}, `„${bereichTitle(found.b, types)}“ entfernt`, withoutKey(layout, key));
      } else setRemoving({ key, held: r.held, canMove: r.canMove });
    },
    [layout, pageId, report, removeBereich, types],
  );
  const arranger = useArranger({
    layout,
    types,
    commit: (next, label) => void write(pageId, next, label),
    remove: (key) => void startRemove(key),
    moveTo: (key) => setPick({ kind: 'move-bereich', pageId, key }),
    season: (b) =>
      TRANSFERABLE_BEREICHE.includes(b.kind)
        ? { kind: 'bereich', pageId, key: b.key, title: bereichTitle(b, types), bereichKind: b.kind }
        : null,
  });
  const { editing, setEditing } = arranger;
  // A narrow window derives its columns from the 12 stored ones; arranging needs the real grid.
  useEffect(() => {
    if (cols < 12) setEditing(false);
  }, [cols, setEditing]);
  const openItemMove = useCallback((req: ItemMoveRequest) => setPick({ kind: 'move-item', req }), []);

  if (isError && (!gone || stillListed))
    return (
      <LoadError
        error={error}
        notFound="Seite nicht gefunden"
        failed="Die Seite konnte nicht geladen werden."
        onRetry={() => void refetch()}
      />
    );
  if (!page || !treePage) return <Spinner />;

  const color = pageColor(tree, treePage);
  const deviates = page.layout !== null;
  const tabbed = tabs.length > 0 && !editing;
  const shownLayout = tabbed ? tabLayout(layout, tab) : layout;
  const removingB = removing ? findKey(layout, removing.key)?.b : undefined;

  return (
    <div className="mx-auto max-w-[1240px] px-8 pb-28" data-page={page.id}>
      <div
        className={`sticky top-0 z-30 -mx-8 mb-5 flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 px-8 py-2.5 transition-colors ${
          editing ? 'bg-white/95 shadow-sm ring-1 ring-black/5' : 'bg-[#f6f6f4]/90'
        }`}
        data-page-bar
      >
        <Breadcrumbs tree={tree} trail={pathTo(tree, page.id)} />
        <div className="ml-auto flex items-center gap-2">
          {editing ? (
            <>
              <span className="hidden text-xs text-neutral-400 2xl:inline">
                Ziehen verschiebt · auf eine Seite im Baum ziehen bringt ihn dorthin · Ecke: Breite, nach unten: Höchsthöhe · Esc beendet
              </span>
              <Btn variant="subtle" onClick={() => arranger.openCatalog(null)} data-add-bereich>
                <PlusIcon className="h-4 w-4" /> Bereich
              </Btn>
              <Btn variant="ghost" onClick={(e) => setTplMenu(e.currentTarget.getBoundingClientRect())} data-template-menu>
                <TemplateIcon /> Vorlage
              </Btn>
              <Btn variant="primary" onClick={() => setEditing(false)} data-done>
                Fertig
              </Btn>
            </>
          ) : (
            <>
              <Btn
                variant="subtle"
                onClick={() => setEditing(true)}
                disabled={cols < 12}
                title={cols < 12 ? 'Zum Anordnen das Fenster breiter ziehen' : 'Bereiche anordnen, hinzufügen, entfernen'}
                data-edit
              >
                <PencilIcon className="h-3.5 w-3.5" /> Bearbeiten
              </Btn>
              <Btn
                variant="subtle"
                data-new-subpage
                onClick={(e) => onNewPage(page.id, e.currentTarget.getBoundingClientRect())}
                title={`Neue Seite unter „${page.name}“`}
              >
                <PlusIcon className="h-3.5 w-3.5" /> Unterseite
              </Btn>
              <Btn
                variant="ghost"
                className="px-2.5!"
                data-page-menu
                title="Verschieben, auch zeigen unter …"
                aria-label="Weitere Aktionen"
                onClick={(e) => setPageMenu(e.currentTarget.getBoundingClientRect())}
              >
                <MoreIcon />
              </Btn>
              {page.parent_id !== null && (
                <Btn variant="ghost" data-delete-page title="Seite samt Unterseiten löschen" onClick={() => setDeleting(true)}>
                  <TrashIcon className="h-4 w-4" />
                </Btn>
              )}
            </>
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
        editingCode={editingCode}
        onEditCode={setEditingCode}
        marker={
          <TemplateMarker
            typeName={type?.name ?? ''}
            deviates={deviates}
            onOpen={(r) => setTplMenu(r)}
          />
        }
      />

      {tabs.length > 0 &&
        (editing ? (
          <p className="-mt-2 mb-4 text-xs text-neutral-500" data-tabs-editing>
            Beim Bearbeiten stehen alle Gruppen untereinander. Mit „Fertig“ kommen die Reiter zurück.
          </p>
        ) : (
          <PageTabs tabs={tabs} current={tab} onPick={pickTab} />
        ))}

      <ItemMoveCtx.Provider value={openItemMove}>
        <EditCtx.Provider value={arranger.ctx}>
          {layout.length === 0 && !editing ? (
            <div className="rounded-2xl border-2 border-dashed border-neutral-200 p-10 text-center text-sm text-neutral-400">
              Diese Seite hat noch keine Bereiche.{' '}
              <button type="button" className="font-medium text-neutral-600 underline" onClick={() => setEditing(true)}>
                Bearbeiten
              </button>{' '}
              und „+ Bereich“ wählen.
            </div>
          ) : (
            <Grid
              layout={shownLayout}
              editing={editing}
              highlight={arranger.highlight}
              pageId={page.id}
              onCommit={(next, label) => void write(page.id, next, label)}
              onRemove={(key) => void startRemove(key)}
              onToPage={(key, to) => {
                const b = findKey(layout, key)?.b;
                const title = b ? bereichTitle(b, types) : 'Bereich';
                void moveBereich(page.id, key, to, `„${title}“ verschoben nach „${tree.byId.get(to)?.name ?? ''}“`, withoutKey(layout, key));
              }}
              onColumns={setCols}
              render={(b, width, auto) => (
                <BereichView
                  b={b}
                  page={page}
                  layout={layout}
                  tree={tree}
                  width={width}
                  auto={auto}
                  asTab={tabbed && tab !== OVERVIEW}
                  onNewPage={(anchor, typeKey) => onNewPage(page.id, anchor, typeKey)}
                />
              )}
            />
          )}
        </EditCtx.Provider>
      </ItemMoveCtx.Provider>

      {arranger.overlays}
      {removing && removingB && (
        <RemoveBereichDialog
          b={removingB}
          pageName={page.name}
          held={removing.held}
          canMove={removing.canMove}
          types={types}
          onClose={() => setRemoving(null)}
          onConfirm={(entries, to) => {
            const key = removing.key;
            setRemoving(null);
            void removeBereich(
              page.id,
              key,
              { entries, to: entries === 'move' ? to : undefined },
              entries === 'move' ? `„${bereichTitle(removingB, types)}“ entfernt, Einträge verschoben` : `„${bereichTitle(removingB, types)}“ mit Einträgen gelöscht`,
              withoutKey(layout, key),
            );
          }}
        />
      )}
      {tplMenu && type && (
        <Panel anchor={tplMenu} width={300} align="right" onClose={() => setTplMenu(null)} label="template-menu">
          <div className="px-2.5 pb-1.5 pt-1.5 text-xs text-neutral-500">
            {deviates ? (
              <>
                „{page.name}“ hat ein <b className="text-neutral-700">eigenes Layout</b> und folgt der Vorlage für {type.plural} nicht mehr.
              </>
            ) : (
              <>
                „{page.name}“ folgt der <b className="text-neutral-700">Vorlage für {type.plural}</b>. Die erste Änderung am Layout macht es zum
                eigenen.
              </>
            )}
          </div>
          <MenuSeparator />
          <MenuItem
            tag="adopt-template"
            disabled={!deviates}
            hint="Neue und folgende Seiten übernehmen dieses Layout"
            onClick={() => {
              setTplMenu(null);
              setAdopting(true);
            }}
          >
            Als Vorlage für alle {type.plural} übernehmen …
          </MenuItem>
          <MenuItem
            tag="reset-template"
            disabled={!deviates}
            hint="Eigenes Layout verwerfen — Einträge und Texte bleiben"
            onClick={() => {
              setTplMenu(null);
              void write(page.id, null, 'Auf Vorlage zurücksetzen');
            }}
          >
            <span className="inline-flex items-center gap-1.5">
              <ResetIcon /> Auf Vorlage zurücksetzen
            </span>
          </MenuItem>
        </Panel>
      )}
      {adopting && type && (
        <AdoptTemplateDialog
          tree={tree}
          page={treePage}
          type={type}
          onClose={() => setAdopting(false)}
          onConfirm={() => {
            setAdopting(false);
            void adopt(type.id, page.id, `Vorlage für alle ${type.plural} übernommen`);
          }}
        />
      )}
      {pageMenu && (
        <PageMenu
          tree={tree}
          pageId={page.id}
          anchor={pageMenu}
          onPick={setPick}
          onAddCode={() => setEditingCode(true)}
          onClose={() => setPageMenu(null)}
        />
      )}
      {pick && <MovePicker tree={tree} pick={pick} onClose={() => setPick(null)} />}
      {deleting && <DeletePageDialog tree={tree} page={treePage} onClose={() => setDeleting(false)} />}
    </div>
  );
}

/**
 * The tabs over a page with Gruppen. One tab stop, the arrows walk it (`useRovingFocus`), and a
 * pick stays with click, Enter or Space, as everywhere else in the app.
 */
function PageTabs({ tabs, current, onPick }: { tabs: PageTab[]; current: string; onPick: (key: string) => void }) {
  const roving = useRovingFocus();
  return (
    <div
      ref={roving.ref}
      onKeyDown={roving.onKeyDown}
      role="tablist"
      aria-label="Themen der Seite"
      className="mb-5 flex flex-wrap gap-2"
      data-page-tabs
    >
      {tabs.map((t) => {
        const on = t.key === current;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={on}
            data-page-tab={t.key === OVERVIEW ? 'ueberblick' : t.key}
            {...rovingItem(on)}
            onClick={() => onPick(t.key)}
            className={`min-h-11 rounded-xl px-4 text-sm font-semibold shadow-sm ring-1 transition ${
              on ? 'bg-neutral-900 text-white ring-neutral-900' : 'bg-white text-neutral-700 ring-black/5 hover:bg-neutral-50 hover:text-neutral-900'
            }`}
          >
            {t.title}
          </button>
        );
      })}
    </div>
  );
}

/** Whether the page follows its type's template or has its own layout — and the way to its menu. */
function TemplateMarker({ typeName, deviates, onOpen }: { typeName: string; deviates: boolean; onOpen: (r: DOMRect) => void }) {
  return (
    <button
      type="button"
      data-template-marker={deviates ? 'eigen' : 'vorlage'}
      onClick={(e) => onOpen(e.currentTarget.getBoundingClientRect())}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition ${
        deviates
          ? 'bg-amber-50 text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100'
          : 'bg-white/70 text-neutral-500 ring-1 ring-black/5 hover:bg-white hover:text-neutral-700'
      }`}
      title={deviates ? `Weicht von der Vorlage für ${typeName} ab` : `Folgt der Vorlage für ${typeName}`}
    >
      {deviates ? <span className="h-1.5 w-1.5 rounded-full bg-amber-500" /> : <TemplateIcon />}
      {deviates ? 'Eigenes Layout' : `Vorlage: ${typeName}`}
    </button>
  );
}

function PageHeader({
  tree,
  page,
  treePage,
  color,
  renaming,
  onRenamed,
  editingCode,
  onEditCode,
  marker,
}: {
  tree: PageTree;
  page: Page;
  treePage: TreePage;
  color: string;
  renaming: boolean;
  onRenamed: () => void;
  editingCode: boolean;
  onEditCode: (on: boolean) => void;
  marker: ReactNode;
}) {
  const type = tree.types.get(page.type_id);
  const season = useCurrentSeasonId() ?? null;
  const refs = usePageRefs();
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
          {/* The page itself is picked up by its icon — onto a page in the sidebar, a crumb or a card. */}
          <span
            draggable={page.parent_id !== null}
            data-page-drag={page.id}
            onDragStart={(e) =>
              writeDragPayload(
                e.dataTransfer,
                { v: 1, what: { kind: 'page', id: page.id }, season, page_id: page.id, bereich_key: null, label: page.name },
                pageIcon(tree, treePage),
              )
            }
            // No dragend leave: its `dropEffect` is „move" for a same-season window's drop too, where
            // the page stays. A page that went to another season is left by `PageRoute` once it is gone.
            title={page.parent_id !== null ? 'Ziehen: auf eine Seite im Baum, um die Seite dorthin zu verschieben' : undefined}
            className={`mt-0.5 inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-2xl shadow-sm ring-2 ring-white ${
              page.parent_id !== null ? 'cursor-grab active:cursor-grabbing' : ''
            }`}
            style={{ background: withAlpha(color, 0.22) }}
          >
            {pageIcon(tree, treePage)}
          </span>
          <div className="min-w-0 flex-1">
            {/* The root is the season itself, not a page of its type: no type label above its name. */}
            {(page.parent_id !== null || page.code || editingCode) && (
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-neutral-500" data-kicker>
                {page.parent_id !== null && type?.name}
                {editingCode ? (
                  <InlineInput
                    value={page.code ?? ''}
                    empty="clear"
                    // Trimmed here as well as on the server, so blanks alone are no change and push no undo step.
                    onCommit={(code) => patch({ code: code?.trim() || null }, 'Kürzeländerung')}
                    onDone={() => onEditCode(false)}
                    placeholder="z. B. K3a"
                    title="Enter übernimmt, Esc bricht ab — leer entfernt das Kürzel"
                    errorMessage="Das Kürzel konnte nicht gespeichert werden."
                    className="w-28 rounded-md bg-white px-1.5 py-0.5 text-[11px] font-bold normal-case leading-none tracking-normal text-neutral-800 outline-none ring-2 ring-sky-400"
                  />
                ) : (
                  page.code && (
                    // `uppercase`: a button resets text-transform, and the badge keeps the kicker's.
                    <button
                      type="button"
                      className="flex rounded-md uppercase hover:opacity-85"
                      onClick={() => onEditCode(true)}
                      title="Klicken zum Ändern des Kürzels"
                      data-page-code
                    >
                      <CodeBadge code={page.code} color={color} />
                    </button>
                  )
                )}
              </div>
            )}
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
                    <span key={u} data-also-under={u} className="inline-flex items-center gap-1 rounded-full bg-white/80 py-0.5 pl-2 pr-1 ring-1 ring-black/5">
                      <button type="button" className="font-medium text-neutral-700 hover:underline" onClick={() => go(u)}>
                        {up.name}
                      </button>
                      <button
                        type="button"
                        data-remove-ref={u}
                        title="Verweis entfernen — die Seite bleibt, wo sie ist"
                        aria-label={`Verweis unter „${up.name}“ entfernen`}
                        className="rounded-full p-0.5 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700"
                        onClick={() => void refs.remove(page.id, u, `„${page.name}“ erscheint nicht mehr unter „${up.name}“`)}
                      >
                        <XIcon className="h-3 w-3" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2" data-page-meta>
          {marker}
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
  const pageDrop = usePageDrop(tree);
  const hover = useDropHover();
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
            <span
              key={p.id}
              className={`flex items-center gap-1 rounded-md ${
                hover?.pageId === p.id && !hover.bereichKey ? (hover.ok ? 'bg-sky-50 ring-2 ring-sky-500' : 'ring-2 ring-red-300') : ''
              }`}
              data-crumb={p.id}
              title={hover?.pageId === p.id && !hover.bereichKey ? hover.text : undefined}
              {...pageDrop(p)}
            >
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
