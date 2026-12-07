/**
 * One page: breadcrumbs, the header (type kicker, name, colour, notes), the template marker, and
 * the grid of Bereiche with its edit mode.
 *
 * Edit mode is explicit — „Bearbeiten" in the sticky bar, „Fertig" or Escape to leave. Outside
 * it nothing on the page can be moved. The first change to a page that follows its type's
 * template gives the page its own layout; a change that makes it equal to the template again
 * hands it back to the template.
 *
 * The page itself can be picked up by the icon in its header — onto a page in the sidebar (move
 * it there) or into another window's sidebar (copy or move it to that window's season).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { withAlpha } from '../lib/colors';
import { ArrowLeftIcon, ArrowRightIcon, PencilIcon, PlusIcon, XIcon } from '../components/icons';
import { Catalog, AdoptTemplateDialog } from './dialogs';
import { beginDrag, pageDropProps, useDropHover } from './dnd';
import { flow, shortestFit } from './gridLayout';
import { Grid } from './Grid';
import { AliasIcon, ResetIcon, TemplateIcon } from './icons';
import { contentMenu, pageMenu } from './menus';
import {
  bereichTitle,
  cloneLayout,
  KINDS,
  layoutOf,
  ordered,
  pageById,
  pageColor,
  pathTo,
  renumbered,
  typeById,
  uid,
  type Bereich,
  type BereichKind,
  type ID,
  type Page,
} from './model';
import { overlay } from './overlay';
import {
  adoptAsTemplate,
  holdings,
  moveBereichToPage,
  patchPage,
  removeReference,
  renameBereich,
  resetToTemplate,
  setLayout,
  setLayoutUndoable,
} from './store';
import { Btn, CodeBadge, EditCtx, MenuItem, Popover, TypeIcon, useSeason } from './ui';

export function PageView({ page, scroller }: { page: Page; scroller: HTMLElement | null }) {
  const { season, go, renameNext, setRenameNext } = useSeason();
  const type = typeById(season, page.typeId);
  const color = pageColor(season, page);
  const layout = layoutOf(season, page);
  const deviates = page.layout !== null;

  const [editing, setEditing] = useState(false);
  const [cols, setCols] = useState(12);
  const [catalog, setCatalog] = useState<{ groupId: ID | null } | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [tplMenu, setTplMenu] = useState<DOMRect | null>(null);
  const [highlight, setHighlight] = useState<ID | null>(null);
  const [renaming, setRenaming] = useState<ID | null>(null);

  // Escape leaves edit mode — unless a dialog, a popover or a gesture owns the key.
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('[data-proto-modal]')) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      setEditing(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing]);

  useEffect(() => {
    if (cols < 12) setEditing(false);
  }, [cols]);

  useEffect(() => {
    if (!highlight) return;
    const el = document.querySelector(`[data-tile="${highlight}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const t = window.setTimeout(() => setHighlight(null), 2400);
    return () => window.clearTimeout(t);
  }, [highlight]);

  const commit = (next: Bereich[]) => setLayout(season.id, page.id, next);

  // A Bereich that still holds entries asks first where they go; an empty one just goes (with undo).
  const asksFirst = (id: ID) => {
    if (!holdings(season, page, id).length) return false;
    overlay.open({ type: 'remove-bereich', seasonId: season.id, pageId: page.id, bereichId: id });
    return true;
  };

  const remove = (id: ID) => {
    if (asksFirst(id)) return;
    const b = layout.find((x) => x.id === id);
    const next = renumbered(layout.filter((x) => x.id !== id));
    setLayoutUndoable(season.id, page.id, next, `„${b ? bereichTitle(season, b) : 'Bereich'}" entfernt`);
  };

  const add = (kind: BereichKind) => {
    const m = KINDS[kind];
    const fresh: Bereich = {
      id: uid('b'),
      kind,
      x: 0,
      y: 0,
      w: m.w,
      title: kind === 'notiz' ? 'Neue Notiz' : kind === 'gruppe' ? 'Neue Gruppe' : undefined,
      config: kind === 'aufmerksamkeit' || kind === 'statistik' ? { rollup: true } : {},
      children: kind === 'gruppe' ? [] : undefined,
    };
    if (catalog?.groupId) {
      const next = cloneLayout(layout);
      const g = next.find((x) => x.id === catalog.groupId);
      if (g) g.children = [...(g.children ?? []), { ...fresh, x: 0, y: 0, w: 0, children: undefined }];
      commit(next);
      setHighlight(catalog.groupId);
    } else {
      // Where it would sit highest, by the heights the tiles have on screen right now.
      const placed = flow(
        ordered(layout).map((b, i) => ({
          id: b.id,
          x: b.x,
          w: b.w,
          key: i,
          h: document.querySelector<HTMLElement>(`[data-tile="${b.id}"]`)?.offsetHeight ?? KINDS[b.kind].est,
        })),
      );
      const x = shortestFit(placed, fresh.w);
      commit([...layout, { ...fresh, x, y: layout.length }]);
      setHighlight(fresh.id);
      if (kind === 'notiz' || kind === 'gruppe') setRenaming(fresh.id);
    }
    setCatalog(null);
  };

  const bereichMenu = (id: ID, anchor: DOMRect) => {
    const b = layout.find((x) => x.id === id);
    if (!b) return;
    overlay.open({
      type: 'menu',
      anchor,
      title: bereichTitle(season, b),
      entries: [
        ...contentMenu({ kind: 'bereich', seasonId: season.id, pageId: page.id, id }),
        ...(b.fixedH !== undefined
          ? [
              {
                label: 'Höhe automatisch',
                hint: 'So hoch wie der Inhalt',
                tag: 'auto-height',
                separator: true,
                run: () => commit(layout.map((x) => (x.id === id ? { ...x, fixedH: undefined } : x))),
              },
            ]
          : []),
        { label: 'Entfernen', tag: 'remove', separator: b.fixedH === undefined, run: () => remove(id) },
      ],
    });
  };

  const removeFromGroup = (groupId: ID, childId: ID) => {
    if (asksFirst(childId)) return;
    const next = cloneLayout(layout);
    const g = next.find((x) => x.id === groupId);
    const child = g?.children?.find((c) => c.id === childId);
    if (g) g.children = (g.children ?? []).filter((c) => c.id !== childId);
    setLayoutUndoable(season.id, page.id, next, `„${child ? bereichTitle(season, child) : 'Bereich'}" aus der Gruppe entfernt`);
  };

  const bereichMenuRef = useRef(bereichMenu);
  bereichMenuRef.current = bereichMenu;
  const editCtx = useMemo(
    () => ({
      renaming,
      setRenaming,
      rename: (bereichId: ID, title: string) => renameBereich(season.id, page.id, bereichId, title),
      menu: (bereichId: ID, anchor: DOMRect) => bereichMenuRef.current(bereichId, anchor),
    }),
    [renaming, season.id, page.id],
  );

  const groupName = catalog?.groupId ? bereichTitle(season, layout.find((b) => b.id === catalog.groupId)!) : null;

  return (
    <div className="mx-auto max-w-[1240px] px-8 pb-28">
      {/* Sticky bar: where you are, and the page's one mode switch. */}
      <div
        className={`sticky top-0 z-40 -mx-8 mb-5 flex min-h-[52px] flex-wrap items-center gap-x-3 gap-y-2 px-8 py-2.5 transition-colors ${
          editing ? 'bg-white/90 shadow-sm ring-1 ring-black/5 backdrop-blur' : 'bg-[#f6f6f4]/85 backdrop-blur'
        }`}
        data-page-bar
      >
        <Breadcrumbs trail={pathTo(season, page.id)} onGo={go} />
        <div className="ml-auto flex items-center gap-2">
          {editing ? (
            <>
              <span className="hidden text-xs text-neutral-400 2xl:inline">
                Ziehen verschiebt · auf eine Seite im Baum ziehen bringt ihn dorthin · Ecke: Breite, nach unten: feste Höhe · Esc beendet
              </span>
              <Btn variant="subtle" onClick={() => setCatalog({ groupId: null })} data-add-bereich>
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
                variant="ghost"
                className="px-2.5!"
                data-page-menu
                title="Verschieben, auch zeigen, in andere Saison …"
                onClick={(e) =>
                  overlay.open({ type: 'menu', anchor: e.currentTarget.getBoundingClientRect(), title: page.name, entries: pageMenu(season, page.id) })
                }
              >
                ⋯
              </Btn>
            </>
          )}
        </div>
      </div>

      {/* Header */}
      <div
        className="mb-6 overflow-hidden rounded-2xl shadow-sm ring-1 ring-black/5"
        style={{ background: `linear-gradient(${withAlpha(color, 0.1)}, ${withAlpha(color, 0.1)}), #fff` }}
        data-page-header
      >
        <div className="h-1.5" style={{ background: color }} />
        <div className="flex flex-wrap items-start justify-between gap-4 px-6 pb-5 pt-5">
          <div className="flex min-w-0 flex-1 items-start gap-4">
            <span
              draggable={page.parentId !== null}
              data-page-drag={page.id}
              onDragStart={(e) => beginDrag(e, { kind: 'page', seasonId: season.id, id: page.id, pageId: page.id, label: page.name, icon: type.icon })}
              title={
                page.parentId !== null
                  ? 'Ziehen: auf eine Seite im Baum (verschieben) oder in ein Fenster mit einer anderen Saison (kopieren/verschieben)'
                  : undefined
              }
              className={`mt-0.5 inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-2xl shadow-sm ring-2 ring-white ${
                page.parentId !== null ? 'cursor-grab active:cursor-grabbing' : ''
              }`}
              style={{ background: withAlpha(color, 0.22) }}
            >
              {type.icon}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-neutral-500" data-kicker>
                {type.name}
                {page.code && <CodeBadge code={page.code} color={color} />}
              </div>
              <PageName
                key={page.id}
                name={page.name}
                startEditing={renameNext === page.id}
                onSave={(name) => {
                  patchPage(season.id, page.id, { name });
                  setRenameNext(null);
                }}
              />
              <PageNotes notes={page.notes ?? ''} onSave={(notes) => patchPage(season.id, page.id, { notes })} />
              {page.alsoUnder.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-neutral-500" data-also-under-list>
                  <AliasIcon className="h-3.5 w-3.5 text-sky-700" />
                  Erscheint auch unter
                  {page.alsoUnder.map((u) => {
                    const up = pageById(season, u);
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
                          className="rounded-full p-0.5 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700"
                          onClick={() => removeReference(season.id, page.id, u)}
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
          <TemplateMarker
            typeName={type.name}
            deviates={deviates}
            onOpen={(r) => setTplMenu(r)}
          />
        </div>
      </div>

      <EditCtx.Provider value={editCtx}>
        <Grid
          items={layout}
          page={page}
          editing={editing}
          scroller={scroller}
          highlight={highlight}
          onCommit={commit}
          onRemove={remove}
          onAddToGroup={(groupId) => setCatalog({ groupId })}
          onRemoveFromGroup={removeFromGroup}
          onToPage={(id, pageId) => moveBereichToPage(season.id, page.id, id, pageId)}
          onColumns={setCols}
        />
      </EditCtx.Provider>

      {layout.length === 0 && !editing && (
        <div className="rounded-2xl border-2 border-dashed border-neutral-200 p-10 text-center text-sm text-neutral-400">
          Diese Seite hat noch keine Bereiche.{' '}
          <button type="button" className="font-medium text-neutral-600 underline" onClick={() => setEditing(true)}>
            Bearbeiten
          </button>{' '}
          und „+ Bereich" wählen.
        </div>
      )}

      {catalog && <Catalog inGroup={groupName} onPick={add} onClose={() => setCatalog(null)} />}
      {tplMenu && (
        <Popover anchor={tplMenu} onClose={() => setTplMenu(null)} width={300} align="right">
          <div className="px-2.5 pb-1.5 pt-1.5 text-xs text-neutral-500">
            {deviates ? (
              <>
                „{page.name}" hat ein <b className="text-neutral-700">eigenes Layout</b> und folgt der Vorlage für {type.plural} nicht mehr.
              </>
            ) : (
              <>
                „{page.name}" folgt der <b className="text-neutral-700">Vorlage für {type.plural}</b>. Die erste Änderung am Layout macht es zum eigenen.
              </>
            )}
          </div>
          <div className="my-1 border-t border-neutral-100" />
          <MenuItem
            disabled={!deviates}
            onClick={() => {
              setTplMenu(null);
              setAdopting(true);
            }}
            hint="Neue und folgende Seiten übernehmen dieses Layout"
          >
            <span data-adopt-template>Als Vorlage für alle {type.plural} übernehmen…</span>
          </MenuItem>
          <MenuItem
            disabled={!deviates}
            onClick={() => {
              setTplMenu(null);
              resetToTemplate(season.id, page.id);
            }}
            hint="Eigenes Layout verwerfen, Texte bleiben"
          >
            <span className="inline-flex items-center gap-1.5">
              <ResetIcon /> Auf Vorlage zurücksetzen
            </span>
          </MenuItem>
        </Popover>
      )}
      {adopting && (
        <AdoptTemplateDialog
          season={season}
          page={page}
          onClose={() => setAdopting(false)}
          onConfirm={() => {
            setAdopting(false);
            adoptAsTemplate(season.id, page.id);
          }}
        />
      )}
    </div>
  );
}

function TemplateMarker({
  typeName,
  deviates,
  onOpen,
}: {
  typeName: string;
  deviates: boolean;
  onOpen: (r: DOMRect) => void;
}) {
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

function Breadcrumbs({ trail, onGo }: { trail: Page[]; onGo: (id: ID) => void }) {
  const { season } = useSeason();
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
          const t = typeById(season, p.typeId);
          return (
            <span
              key={p.id}
              className={`flex items-center gap-1 rounded-md ${
                hover?.pageId === p.id && !hover.bereichId ? (hover.tone === 'invalid' ? 'ring-2 ring-red-300' : 'bg-sky-50 ring-2 ring-sky-500') : ''
              }`}
              data-crumb={p.id}
              {...pageDropProps(season, p)}
            >
              {last ? (
                <span className="inline-flex items-center gap-1.5 rounded-md px-1 font-medium text-neutral-800">
                  <TypeIcon icon={t.icon} color={t.color} size="sm" />
                  {p.name}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onGo(p.id)}
                  className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 hover:bg-neutral-200/60 hover:text-neutral-800"
                >
                  <span className="text-xs leading-none">{t.icon}</span>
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

function PageName({ name, startEditing, onSave }: { name: string; startEditing: boolean; onSave: (v: string) => void }) {
  const [draft, setDraft] = useState<string | null>(startEditing ? name : null);
  const ref = useRef<HTMLInputElement>(null);
  const open = draft !== null;
  useEffect(() => {
    if (open) ref.current?.select();
  }, [open]);
  if (draft !== null) {
    return (
      <input
        ref={ref}
        autoFocus
        value={draft}
        data-page-name-input
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          onSave(draft.trim() || name);
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className="-mx-1 w-full rounded-lg bg-white px-1 text-2xl font-bold text-neutral-800 outline-none ring-2 ring-sky-400"
      />
    );
  }
  return (
    <h1
      className="-mx-1 cursor-text truncate rounded-lg px-1 text-2xl font-bold text-neutral-800 hover:bg-white/60"
      onClick={() => setDraft(name)}
      title="Klicken zum Umbenennen"
      data-page-name
    >
      {name}
    </h1>
  );
}

function PageNotes({ notes, onSave }: { notes: string; onSave: (v: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft !== null) {
    return (
      <textarea
        autoFocus
        rows={2}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          onSave(draft.trim());
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className="-mx-1 mt-1 w-full resize-none rounded-lg bg-white px-1 py-0.5 text-sm text-neutral-600 outline-none ring-2 ring-sky-400"
      />
    );
  }
  return (
    <p
      className="-mx-1 mt-1 cursor-text rounded-lg px-1 text-sm text-neutral-600 hover:bg-white/60"
      onClick={() => setDraft(notes)}
      title="Klicken zum Bearbeiten"
    >
      {notes || <span className="text-neutral-400">Kurze Notiz hinzufügen…</span>}
    </p>
  );
}
