import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api/client';
import type { Bereich, BereichConfig, ContentKind, DashboardData, ID, Page, TreePage } from '../../api/types';
import { GROUP_MAX } from '../../lib/arrange';
import { bereichTitle, KIND_META, placementKey, readingOrder, withConfig } from '../../lib/bereiche';
import { daysUntil } from '../../lib/dates';
import { useFitCount } from '../../lib/fitCount';
import { notesPreview } from '../../lib/notesPreview';
import { descendants, pageColor, pathTo, type PageTree } from '../../lib/pageTree';
import { colId } from '../../lib/taskColumns';
import { groupColumn, groupableColumns } from '../../lib/taskGroups';
import { duePhrase } from '../../lib/taskStats';
import {
  useDashboard,
  useEventTypeOptions,
  useInvalidateAll,
  useLayoutWriter,
  usePageItems,
  usePageTexts,
  useTaskColumns,
  useTaskGroup,
  useUndoablePatch,
  type KindRows,
} from '../../hooks';
import { AliasIcon, ChevronRightIcon, ListIcon, MoreIcon, PencilIcon, PlusIcon, SlidersIcon } from '../icons';
import { Btn, ProgressBar } from '../ui';
import { ContactList } from '../ContactList';
import { EventList } from '../EventList';
import { InlineNotes } from '../InlineNotes';
import { LinkList } from '../LinkList';
import { TaskStatChips } from '../TaskStatChips';
import { TaskTable } from '../TaskTable';
import { useEditCtx, useGridCtx } from './arrangeCtx';
import { CodeBadge, EmptyLine, PageChip, StatusPill, Toggle, useGoToPage, usePageChip } from './atoms';
import { useBereichDrop, usePageDrop, useDropHover, type DropHover } from './dropTargets';
import { GROUP_ROW_MIN } from './Grid';

/** What every Bereich is handed: where it sits, and the layout it sits in (for placement). */
export interface BereichProps {
  b: Bereich;
  page: Page;
  layout: Bereich[];
  tree: PageTree;
  /** Rendered pixel width — a Gruppe lays its children side by side only when there is room. */
  width: number;
  inGroup?: boolean;
  /** False while the tile has a height cap (the grid knows it before the layout does). */
  auto?: boolean;
  /** A Gruppe shown as the page's tab: the tab names it, so the card drops its heading. */
  asTab?: boolean;
  /** Opens „+ Unterseite" anchored at a button — the Unterseiten empty state offers it. */
  onNewPage: (anchor: DOMRect, typeKey?: string) => void;
}

/** Rows past this collapse behind „alle N anzeigen" in the read-only roll-up lists. */
const PREVIEW_ROWS = 8;

/**
 * A Bereich config change (the „inkl. Unterseiten" toggle, the Unterseiten type filter) is a
 * layout write like any arranging gesture — same queue, same undo (the layout as it was, NULL
 * included, which puts a page that followed its template back to following it).
 */
function useSetConfig(page: Page, layout: Bereich[]): (key: string, config: BereichConfig) => Promise<void> {
  const write = useLayoutWriter();
  return (key, config) => write(page.id, withConfig(layout, key, config), 'Bereich-Einstellung').then(() => undefined);
}

/** The drop hover a content Bereich paints (`useBereichDrop`). */
export interface FrameDrop {
  props: Record<string, unknown>;
  hover: DropHover | null;
}

/**
 * The card around every Bereich — or, inside a Gruppe, just a heading over the content. While
 * arranging (`EditCtx`), the heading offers rename and the settings „⋯", the toggles step aside
 * and the content takes no pointer: a press anywhere on the card is the grid's drag.
 */
export function Frame({
  b,
  title,
  controls,
  inGroup,
  auto,
  drop,
  heading: showHeading = true,
  children,
}: {
  b: Bereich;
  title: string;
  controls?: ReactNode;
  inGroup?: boolean;
  /** False while the tile has a height cap — during a resize gesture that differs from `b.h`. */
  auto?: boolean;
  drop?: FrameDrop;
  /** False: no heading row — the page's tab already names the Bereich. */
  heading?: boolean;
  children: ReactNode;
}) {
  const edit = useEditCtx();
  const editing = !!edit?.editing;
  const fixed = auto === undefined ? b.h !== undefined : !auto;
  const hover = editing ? null : (drop?.hover ?? null);
  const dropProps = editing ? {} : (drop?.props ?? {});
  const ring = hover ? (hover.ok ? 'ring-2 ring-sky-500 bg-sky-50/40' : 'ring-2 ring-red-300') : '';
  const hint = hover && (
    <span
      data-drop-hint
      className={`pointer-events-none absolute right-3 top-2 z-10 rounded-full px-2 py-0.5 text-[11px] font-medium shadow-sm ${
        hover.ok ? 'bg-sky-600 text-white' : 'bg-red-50 text-red-700 ring-1 ring-red-200'
      }`}
    >
      {hover.text}
    </span>
  );
  const heading = (cls: string) =>
    edit && edit.renaming === b.key ? (
      <TitleInput
        initial={title}
        onDone={(v) => {
          if (v !== null && v !== title) edit.rename(b.key, v);
          edit.setRenaming(null);
        }}
      />
    ) : (
      <h2 className={`flex min-w-0 items-center gap-2 ${cls}`}>
        <span className="truncate">{title}</span>
        {b.kind === 'gruppe' && (
          <span className="rounded bg-neutral-200/70 px-1 py-px text-[10px] font-semibold tracking-wider text-neutral-500">GRUPPE</span>
        )}
        {editing && edit && (
          <>
            <button
              type="button"
              data-rename={b.key}
              title="Bereich umbenennen"
              className="pointer-events-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => edit.setRenaming(b.key)}
            >
              <PencilIcon className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-bereich-settings={b.key}
              title="Einstellungen, verschieben, entfernen"
              aria-label="Einstellungen des Bereichs"
              className="pointer-events-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => edit.settings(b.key, e.currentTarget.getBoundingClientRect())}
            >
              <MoreIcon className="h-4 w-4" />
            </button>
          </>
        )}
      </h2>
    );
  const body = (padding: string) => (
    <div
      className={`${padding} ${fixed ? 'min-h-0 flex-1' : ''} ${editing ? `pointer-events-none ${fixed ? 'overflow-hidden' : ''}` : fixed ? 'overflow-y-auto' : ''}`}
      data-fit-scroll={fixed || undefined}
    >
      {children}
    </div>
  );
  if (inGroup) {
    return (
      <div
        {...dropProps}
        className={`relative -m-1.5 flex min-w-0 flex-1 flex-col rounded-xl p-1.5 ${fixed ? 'min-h-0' : ''} ${ring}`}
        data-bereich={b.key}
      >
        {hint}
        <div className="mb-2 flex items-center justify-between gap-2">
          {heading('text-xs font-semibold uppercase tracking-wide text-neutral-400')}
          {!editing && <div className="flex items-center gap-1">{controls}</div>}
        </div>
        {body('')}
      </div>
    );
  }
  return (
    <section
      {...dropProps}
      data-bereich={b.key}
      className={`relative flex flex-col rounded-2xl shadow-sm ring-1 ring-black/5 ${b.kind === 'gruppe' ? 'bg-neutral-50' : 'bg-white'} ${
        fixed ? 'min-h-0' : ''
      } ${ring}`}
    >
      {hint}
      {showHeading && (
        <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3">
          {heading('text-sm font-semibold uppercase tracking-wide text-neutral-500')}
          {!editing && <div className="flex shrink-0 items-center gap-1">{controls}</div>}
        </div>
      )}
      {body(showHeading ? 'px-4 pb-3' : 'p-4')}
    </section>
  );
}

function TitleInput({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  return (
    <input
      autoFocus
      value={v}
      data-title-input
      onFocus={(e) => e.currentTarget.select()}
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => onDone(v.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          e.stopPropagation();
          onDone(null);
        }
      }}
      className="pointer-events-auto min-w-0 flex-1 rounded-md bg-white px-1.5 py-0.5 text-sm font-semibold uppercase tracking-wide text-neutral-700 outline-none ring-2 ring-sky-400"
    />
  );
}

/** „inkl. Unterseiten" — on Unterseiten „alle Ebenen". */
function RollupToggle({ b, page, layout }: Pick<BereichProps, 'b' | 'page' | 'layout'>) {
  const setConfig = useSetConfig(page, layout);
  if (!KIND_META[b.kind].rollup) return null;
  const sub = b.kind === 'unterseiten';
  return (
    <Toggle
      on={!!b.config?.rollup}
      onChange={(v) => void setConfig(b.key, { ...b.config, rollup: v })}
      label={sub ? 'alle Ebenen' : 'inkl. Unterseiten'}
      title={sub ? 'Auch Seiten tiefer im Baum zeigen, nicht nur die direkt darunter' : 'Auch Einträge aller Seiten unter dieser zeigen'}
    />
  );
}

function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Btn variant="subtle" className="px-2! py-0.5! text-xs!" onClick={onClick}>
      <PlusIcon className="h-3.5 w-3.5" /> {label}
    </Btn>
  );
}

export function BereichView(props: BereichProps) {
  switch (props.b.kind) {
    case 'aufgaben':
      return <Aufgaben {...props} />;
    case 'termine':
      return <Termine {...props} />;
    case 'kontakte':
      return <Kontakte {...props} />;
    case 'links':
      return <Links {...props} />;
    case 'notiz':
      return <Notiz {...props} />;
    case 'unterseiten':
      return <Unterseiten {...props} />;
    case 'aufmerksamkeit':
      return <Aufmerksamkeit {...props} />;
    case 'statistik':
      return <Statistik {...props} />;
    case 'gruppe':
      return <Gruppe {...props} />;
  }
}

/**
 * A content Bereich's rows: the page's own items placed here (SPEC §1 placement), and with
 * „inkl. Unterseiten" every item of its kind from the rest of the roll-up scope, whatever its key.
 */
function useBereichRows<K extends ContentKind>(kind: K, { b, page, layout }: BereichProps) {
  const rollup = !!b.config?.rollup;
  const { rows, loaded } = usePageItems(kind, page.id, rollup);
  return useMemo(() => {
    const own: KindRows[K][] = [];
    const rolledUp: KindRows[K][] = [];
    for (const r of rows) {
      if (r.page_id !== page.id) rolledUp.push(r);
      else if (placementKey(layout, kind, r.bereich_key) === b.key) own.push(r);
    }
    return { own, rolledUp: rollup ? rolledUp : [], loaded };
  }, [rows, loaded, page.id, layout, kind, b.key, rollup]);
}

/**
 * The way from a task table to its columns. They are season-wide and managed in Einstellungen, so
 * this opens the manager there; `state.columns` is what `SettingsTasksTab` opens it on.
 */
function ColumnsDoor() {
  const navigate = useNavigate();
  return (
    <Btn
      variant="subtle"
      className="px-2! py-0.5! text-xs!"
      title="Spalten verwalten…"
      data-columns-door
      onClick={() => navigate('/einstellungen/aufgaben', { state: { columns: true } })}
    >
      <SlidersIcon className="h-3.5 w-3.5" /> Spalten
    </Btn>
  );
}

/**
 * „Gruppieren nach", one choice for every task table of the season, like the sort. A native
 * `<select>`, like the sort editor's column picker; offered while a column has categories.
 */
function GroupPicker() {
  const columns = useTaskColumns();
  const group = useTaskGroup();
  const choices = groupableColumns(columns);
  if (choices.length === 0) return null;
  const active = groupColumn(group.value, columns);
  return (
    <label
      className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-lg bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-700 transition hover:bg-neutral-200"
      title="Aufgaben nach einer Spalte gruppieren – gilt für alle Aufgaben-Listen dieser Saison"
    >
      <ListIcon className="h-3.5 w-3.5 shrink-0" />
      <span className="shrink-0">Gruppieren:</span>
      <select
        data-group-picker
        value={active ? colId(active) : ''}
        onChange={(e) => void group.write(e.target.value)}
        className="field-sizing-content min-w-0 cursor-pointer appearance-none bg-transparent outline-none"
      >
        <option value="">keine</option>
        {choices.map((c) => (
          <option key={c.id} value={colId(c)}>
            {c.name}
          </option>
        ))}
      </select>
      <ChevronRightIcon className="h-3 w-3 shrink-0 rotate-90 opacity-60" />
    </label>
  );
}

function Aufgaben(props: BereichProps) {
  const { b, page, tree, inGroup, auto } = props;
  const columns = useTaskColumns();
  const chip = usePageChip(tree);
  const drop = useBereichDrop(tree, page, b);
  const { own, rolledUp } = useBereichRows('aufgaben', props);
  const tasks = useMemo(() => [...own, ...rolledUp], [own, rolledUp]);
  return (
    <Frame
      b={b}
      inGroup={inGroup}
      auto={auto}
      drop={drop}
      title={bereichTitle(b, [...tree.types.values()])}
      controls={
        <>
          <RollupToggle {...props} />
          <GroupPicker />
          <ColumnsDoor />
        </>
      }
    >
      {/* The table brings its own horizontal padding; the card's would double it. */}
      <div className={inGroup ? '' : '-mx-4'}>
        <TaskTable
          tasks={tasks}
          customColumns={columns}
          target={{ page_id: page.id, bereich_key: b.key }}
          titleAside={(t) => (t.page_id !== page.id ? chip(t.page_id) : null)}
        />
      </div>
    </Frame>
  );
}

function Termine(props: BereichProps) {
  const { b, page, tree, inGroup, auto } = props;
  const drop = useBereichDrop(tree, page, b);
  const eventTypes = useEventTypeOptions();
  const chip = usePageChip(tree);
  const [creating, setCreating] = useState(false);
  // Own rows come from the events list — all of them, past included, with notes, editable. The
  // roll-up adds the other pages' rows from `/api/dashboard`'s `upcoming`, read-only (SPEC §5).
  const rollup = !!b.config?.rollup;
  const { own } = useBereichRows('termine', { ...props, b: { ...b, config: { ...b.config, rollup: false } } });
  const { data } = useDashboard(page.id, true, rollup);
  const rolledUp = useMemo(() => (rollup ? (data?.upcoming ?? []).filter((e) => e.page_id !== page.id) : []), [rollup, data, page.id]);
  return (
    <Frame
      b={b}
      inGroup={inGroup}
      auto={auto}
      drop={drop}
      title={bereichTitle(b, [...tree.types.values()])}
      controls={
        <>
          <RollupToggle {...props} />
          <AddButton label="Termin" onClick={() => setCreating(true)} />
        </>
      }
    >
      <EventList
        events={own}
        rolledUp={rolledUp}
        target={{ page_id: page.id, bereich_key: b.key }}
        eventTypes={eventTypes}
        creating={creating}
        onCreatingDone={() => setCreating(false)}
        pageChip={chip}
      />
    </Frame>
  );
}

function Kontakte(props: BereichProps) {
  const { b, page, tree, inGroup, auto } = props;
  const drop = useBereichDrop(tree, page, b);
  const chip = usePageChip(tree);
  const [creating, setCreating] = useState(false);
  const { own, rolledUp } = useBereichRows('kontakte', props);
  return (
    <Frame
      b={b}
      inGroup={inGroup}
      auto={auto}
      drop={drop}
      title={bereichTitle(b, [...tree.types.values()])}
      controls={
        <>
          <RollupToggle {...props} />
          <AddButton label="Kontakt" onClick={() => setCreating(true)} />
        </>
      }
    >
      <ContactList
        contacts={own}
        rolledUp={rolledUp}
        target={{ page_id: page.id, bereich_key: b.key }}
        creating={creating}
        onCreatingDone={() => setCreating(false)}
        pageChip={chip}
      />
    </Frame>
  );
}

function Links(props: BereichProps) {
  const { b, page, tree, inGroup, auto } = props;
  const drop = useBereichDrop(tree, page, b);
  const chip = usePageChip(tree);
  const [creating, setCreating] = useState(false);
  const { own, rolledUp } = useBereichRows('links', props);
  return (
    <Frame
      b={b}
      inGroup={inGroup}
      auto={auto}
      drop={drop}
      title={bereichTitle(b, [...tree.types.values()])}
      controls={
        <>
          <RollupToggle {...props} />
          <AddButton label="Link" onClick={() => setCreating(true)} />
        </>
      }
    >
      <LinkList
        links={own}
        rolledUp={rolledUp}
        target={{ page_id: page.id, bereich_key: b.key }}
        creating={creating}
        onCreatingDone={() => setCreating(false)}
        pageChip={chip}
      />
    </Frame>
  );
}

/**
 * A Notiz: the `texts` row keyed by this Bereich. The first save creates it (the server refuses a
 * text for a Notiz the layout lacks), every later one patches it with undo.
 */
function Notiz({ b, page, tree, inGroup, auto }: BereichProps) {
  const { data: texts = [] } = usePageTexts(page.id);
  const undoablePatch = useUndoablePatch();
  const invalidate = useInvalidateAll();
  const row = texts.find((t) => t.bereich_key === b.key);
  return (
    <Frame b={b} inGroup={inGroup} auto={auto} title={bereichTitle(b, [...tree.types.values()])}>
      {/* The rendered text sits in a padded box; pull it back so it lines up with the heading. */}
      <div className={row?.body ? '-mx-3' : ''}>
        <InlineNotes
          images
          value={row?.body ?? null}
          placeholder="+ Text hinzufügen"
          onSave={async (body) => {
            if (row) await undoablePatch({ res: api.texts, row, patch: { body }, label: 'Textänderung' });
            else {
              await api.texts.create({ page_id: page.id, bereich_key: b.key, body });
              await invalidate();
            }
          }}
        />
      </div>
    </Frame>
  );
}

function FilterChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition ${
        active ? 'bg-neutral-800 text-white' : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200'
      }`}
    >
      {children}
    </button>
  );
}

/**
 * Cards of the pages below: direct children, or with „alle Ebenen" the whole home subtree; pages
 * shown here by reference („Erscheint auch hier") join them, marked as such. The type filter holds
 * type *keys*. Every number on a card is the server's (`cards` of `/api/dashboard`).
 */
function Unterseiten(props: BereichProps) {
  const { b, page, layout, tree, inGroup, auto, onNewPage } = props;
  const go = useGoToPage(tree);
  const setConfig = useSetConfig(page, layout);
  const pageDrop = usePageDrop(tree);
  const hover = useDropHover();
  const { data } = useDashboard(page.id, false);
  const rollup = !!b.config?.rollup;
  const real = rollup ? descendants(tree, page.id) : (tree.children.get(page.id) ?? []);
  const realIds = new Set(real.map((p) => p.id));
  const hosts = rollup ? [page.id, ...realIds] : [page.id];
  const refs = [
    ...new Map(hosts.flatMap((h) => tree.refsUnder.get(h) ?? []).map((p) => [p.id, p])).values(),
  ].filter((p) => !realIds.has(p.id) && p.id !== page.id);
  const candidates = [...real, ...refs];
  const filter = b.config?.typeFilter ?? [];
  const keyOf = (p: TreePage) => tree.types.get(p.type_id)?.key ?? '';
  const shown = filter.length ? candidates.filter((p) => filter.includes(keyOf(p))) : candidates;
  const present = [...new Set(candidates.map((p) => p.type_id))]
    .map((id) => tree.types.get(id))
    .filter((t) => t !== undefined);
  const single = filter.length === 1 ? [...tree.types.values()].find((t) => t.key === filter[0]) : undefined;
  const setFilter = (keys: string[]) => void setConfig(b.key, { ...b.config, typeFilter: keys });

  return (
    <Frame b={b} inGroup={inGroup} auto={auto} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
      {present.length > 1 && (
        <div className="mb-2.5 flex flex-wrap gap-1">
          <FilterChip active={filter.length === 0} onClick={() => setFilter([])}>
            Alle
          </FilterChip>
          {present.map((t) => (
            <FilterChip key={t.id} active={filter.includes(t.key)} onClick={() => setFilter([t.key])}>
              {t.icon} {t.plural}
            </FilterChip>
          ))}
        </div>
      )}
      {shown.length === 0 ? (
        <div className="flex flex-wrap items-center gap-3 py-1">
          <span className="text-sm text-neutral-400">
            {single ? `Noch keine ${single.plural}.` : 'Noch keine Unterseiten.'}
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-lg bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-600 hover:bg-neutral-200"
            onClick={(e) => onNewPage(e.currentTarget.getBoundingClientRect(), single?.key)}
          >
            <PlusIcon className="h-3.5 w-3.5" />
            {single ? `${single.name} anlegen` : 'Seite anlegen'}
          </button>
        </div>
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
          {shown.map((p) => (
            <SubpageCard
              key={p.id}
              tree={tree}
              page={p}
              from={page.id}
              showPath={rollup}
              alias={!realIds.has(p.id)}
              stats={data?.cards[String(p.id)]}
              onGo={go}
              dropProps={pageDrop(p)}
              hover={hover?.pageId === p.id && !hover.bereichKey ? hover : null}
            />
          ))}
        </div>
      )}
    </Frame>
  );
}

function SubpageCard({
  tree,
  page,
  from,
  showPath,
  alias,
  stats,
  onGo,
  dropProps,
  hover,
}: {
  tree: PageTree;
  page: TreePage;
  from: ID;
  dropProps: Record<string, unknown>;
  hover: DropHover | null;
  showPath: boolean;
  /** Shown here by reference — it lives somewhere else. */
  alias: boolean;
  stats: DashboardData['cards'][string] | undefined;
  onGo: (id: ID) => void;
}) {
  const type = tree.types.get(page.type_id);
  const color = pageColor(tree, page);
  const ring = hover ? (hover.ok ? 'ring-2 ring-sky-500' : 'ring-2 ring-red-300') : alias ? 'ring-1 ring-black/10' : 'ring-1 ring-black/5';
  const path = pathTo(tree, page.id);
  const between = path.slice(path.findIndex((p) => p.id === from) + 1, -1);
  const home = page.parent_id === null ? undefined : tree.byId.get(page.parent_id);
  const kids = stats?.children ?? tree.children.get(page.id)?.length ?? 0;
  const notes = useMemo(() => notesPreview(stats?.notes_head, 3, stats?.notes_cut), [stats?.notes_head, stats?.notes_cut]);
  return (
    <button
      type="button"
      onClick={() => onGo(page.id)}
      data-subpage-card={page.id}
      data-alias={alias || undefined}
      {...dropProps}
      title={hover?.text}
      className={`group flex flex-col overflow-hidden rounded-xl bg-white text-left shadow-sm transition hover:-translate-y-px hover:shadow-md ${ring}`}
    >
      <div
        className="h-1.5 w-full shrink-0"
        style={{ background: alias ? `repeating-linear-gradient(90deg, ${color} 0 8px, transparent 8px 12px)` : color }}
      />
      {/* `flex-1` and the footer's `mt-auto`: the cards of a grid row are one height, footers aligned. */}
      <div className="flex w-full flex-1 flex-col p-3">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
          <span className="text-xs leading-none">{page.icon || type?.icon}</span>
          {type?.name}
          {alias && (
            <span className="inline-flex items-center gap-0.5 normal-case tracking-normal text-sky-700" title="Verweis — die Seite liegt woanders">
              <AliasIcon className="h-3 w-3" /> Verweis
            </span>
          )}
          {page.code && (
            <span className="ml-auto">
              <CodeBadge code={page.code} color={color} />
            </span>
          )}
        </div>
        <div className="mt-1 truncate font-semibold text-neutral-800">{page.name}</div>
        {alias && home ? (
          <div className="truncate text-[11px] text-neutral-400">liegt unter {home.name}</div>
        ) : (
          showPath &&
          between.length > 0 && <div className="truncate text-[11px] text-neutral-400">in {between.map((p) => p.name).join(' › ')}</div>
        )}
        {notes && (
          <p data-card-notes className="mt-1.5 line-clamp-3 whitespace-pre-line break-words text-xs leading-snug text-neutral-500">
            {notes}
          </p>
        )}
        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-2 text-[11px]">
          {page.status && <StatusPill status={page.status} className="px-1.5! py-px! text-[10px]!" />}
          {stats && stats.total > 0 && (
            <span className="rounded-full bg-neutral-100 px-2 py-0.5 font-medium text-neutral-600">{stats.offen} offen</span>
          )}
          {stats && stats.ueberfaellig > 0 && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-700">⚠ {stats.ueberfaellig} überfällig</span>
          )}
          {kids > 0 && (
            <span className="text-neutral-400">
              {kids} {kids === 1 ? 'Unterseite' : 'Unterseiten'}
            </span>
          )}
        </div>
        {stats && stats.total > 0 && (
          <div data-card-progress className="mt-2 flex items-center gap-2 text-[11px]">
            <ProgressBar pct={stats.pct} className="min-w-0 flex-1" />
            <span className="shrink-0 tabular-nums text-neutral-500">
              {stats.done}/{stats.total} erledigt
            </span>
          </div>
        )}
      </div>
    </button>
  );
}

/** Overdue and due-soon open tasks — the server's list, in its order; read-only, linking to the page. */
function Aufmerksamkeit(props: BereichProps) {
  const { b, page, tree, inGroup, auto } = props;
  const { data } = useDashboard(page.id, !!b.config?.rollup);
  const [expanded, setExpanded] = useState(false);
  const items = data?.attention ?? [];
  const cappable = items.length > PREVIEW_ROWS;
  const fit = useFitCount<HTMLUListElement>(PREVIEW_ROWS, cappable && !expanded);
  const shown = items.slice(0, fit.limit);
  return (
    <Frame b={b} inGroup={inGroup} auto={auto} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
      {!data ? null : items.length === 0 ? (
        <EmptyLine>Nichts Dringendes.</EmptyLine>
      ) : (
        <ul ref={fit.ref} className="space-y-1.5">
          {shown.map((t) => {
            const late = (daysUntil(t.due_date) ?? 0) < 0;
            const owner = tree.byId.get(t.page_id);
            return (
              <li key={t.id} className="flex items-center gap-2.5 rounded-lg bg-neutral-50 px-2.5 py-2" data-attention={t.id}>
                <span className={`h-2 w-2 shrink-0 rounded-full ${late ? 'bg-amber-500' : 'bg-neutral-300'}`} />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-800">{t.title}</span>
                {owner && owner.id !== page.id && <PageChip tree={tree} page={owner} />}
                <span className={`shrink-0 text-right text-xs font-medium ${late ? 'text-amber-700' : 'text-neutral-500'}`}>
                  {duePhrase(t.due_date)}
                </span>
              </li>
            );
          })}
          {cappable && (expanded || shown.length < items.length) && (
            <li>
              <button
                type="button"
                data-show-all
                onClick={() => setExpanded((x) => !x)}
                className="px-2.5 py-1 text-xs font-medium text-neutral-500 transition hover:text-neutral-800"
              >
                {expanded ? 'Weniger anzeigen' : `alle ${items.length} anzeigen`}
              </button>
            </li>
          )}
        </ul>
      )}
    </Frame>
  );
}

function Statistik(props: BereichProps) {
  const { b, page, tree, inGroup, auto } = props;
  const { data } = useDashboard(page.id, !!b.config?.rollup);
  return (
    <Frame b={b} inGroup={inGroup} auto={auto} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
      {data && <TaskStatChips stats={data.stats} variant="tiles" />}
    </Frame>
  );
}

/** A Gruppe: its children side by side when there is room, else stacked. */
function Gruppe(props: BereichProps) {
  const { b, width, tree, auto, asTab } = props;
  return (
    <Frame b={b} auto={auto} title={bereichTitle(b, [...tree.types.values()])} heading={!asTab}>
      <GroupBody
        b={b}
        width={width}
        auto={auto ?? b.h === undefined}
        renderChild={(c, w) => <BereichView {...props} b={c} width={w} auto inGroup asTab={false} />}
      />
    </Frame>
  );
}

/**
 * A Gruppe's children, side by side from `GROUP_ROW_MIN` on, else stacked — shared by pages and the
 * type editor's template. While arranging each child can be lifted out (the grid takes over the
 * gesture) or removed, „+ in Gruppe" adds one, and a Bereich hovering the Gruppe shows its slot.
 */
export function GroupBody({
  b,
  width,
  auto,
  renderChild,
}: {
  b: Bereich;
  width: number;
  auto: boolean;
  renderChild: (c: Bereich, width: number) => ReactNode;
}) {
  const grid = useGridCtx();
  const edit = useEditCtx();
  const editing = !!edit?.editing;
  const children = readingOrder(b.children ?? []).filter((c) => c.key !== grid?.hiddenChild);
  const row = width >= GROUP_ROW_MIN;
  const drop = grid?.groupDrop?.groupKey === b.key ? grid.groupDrop : null;
  const bar = (where: 'before' | 'after') => (
    <span
      data-group-insert
      className={`pointer-events-none absolute z-20 rounded-full ${drop?.full ? 'bg-red-400' : 'bg-sky-500'} ${
        row
          ? `bottom-0 top-0 w-1 ${where === 'before' ? '-left-[10px]' : '-right-[10px]'}`
          : `left-0 right-0 h-1 ${where === 'before' ? '-top-2.5' : '-bottom-2'}`
      }`}
    />
  );
  const addButton = editing && edit && (b.children ?? []).length < GROUP_MAX && !drop && (
    <button
      type="button"
      data-add-to-group={b.key}
      className="pointer-events-auto inline-flex shrink-0 items-center justify-center gap-1 self-stretch rounded-xl border-2 border-dashed border-neutral-300 px-3 py-2 text-xs font-medium text-neutral-500 hover:border-neutral-400 hover:text-neutral-700"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => edit.addToGroup(b.key)}
    >
      <PlusIcon className="h-3.5 w-3.5" /> in Gruppe
    </button>
  );
  if (children.length === 0) {
    return (
      <div
        className={`flex h-full min-h-20 flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed text-sm ${
          drop ? 'border-sky-400 bg-sky-50 text-sky-700' : 'border-neutral-200 text-neutral-400'
        }`}
      >
        {drop ? 'Hier ablegen' : 'Leere Gruppe'}
        {!drop && (
          <span className="text-xs">{editing ? 'Einen Bereich hierher ziehen oder „+ in Gruppe"' : 'Im Bearbeiten-Modus Bereiche hineinziehen'}</span>
        )}
        {addButton}
      </div>
    );
  }
  return (
    <div className={`flex gap-4 ${row ? 'flex-row' : 'flex-col'} ${auto ? '' : 'h-full'}`}>
      {children.map((c, i) => (
        <div
          key={c.key}
          data-group-child={c.key}
          className={`relative flex min-w-0 flex-1 flex-col ${auto ? '' : 'min-h-0'} ${
            i > 0 ? (row ? 'border-l border-neutral-200 pl-4' : 'border-t border-neutral-200 pt-3') : ''
          } ${editing ? 'pointer-events-auto cursor-grab rounded-lg outline-1 outline-offset-4 outline-neutral-300 hover:outline-dashed' : ''}`}
          onPointerDown={editing && grid ? (e) => grid.beginChild(e, b.key, c.key) : undefined}
        >
          {drop && drop.index === i && bar('before')}
          {drop && drop.index === children.length && i === children.length - 1 && bar('after')}
          {editing && edit && (
            <button
              type="button"
              data-remove-child={c.key}
              title="Aus der Gruppe entfernen"
              className="pointer-events-auto absolute -left-1 -top-1 z-10 inline-flex h-4 w-4 items-center justify-center rounded-full bg-neutral-400 text-white hover:bg-red-600"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => edit.removeChild(b.key, c.key)}
            >
              <span className="block h-0.5 w-2 rounded bg-white" />
            </button>
          )}
          {renderChild(c, row ? width / children.length : width)}
        </div>
      ))}
      {addButton}
    </div>
  );
}
