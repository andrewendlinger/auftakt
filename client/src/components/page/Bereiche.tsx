import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import type { Bereich, BereichConfig, ContentKind, ID, Page, TreePage } from '../../api/types';
import { bereichTitle, KIND_META, placementKey, withConfig } from '../../lib/bereiche';
import { daysUntil } from '../../lib/dates';
import { descendants, pageColor, pathTo, type PageTree } from '../../lib/pageTree';
import { duePhrase } from '../../lib/taskStats';
import {
  useDashboard,
  useEventTypeOptions,
  useGuardedAction,
  useInvalidateAll,
  usePageItems,
  usePageTexts,
  useTaskColumns,
  useUndoablePatch,
  type KindRows,
} from '../../hooks';
import { AliasIcon, PlusIcon } from '../icons';
import { Btn } from '../ui';
import { ContactList } from '../ContactList';
import { EventList } from '../EventList';
import { InlineNotes } from '../InlineNotes';
import { LinkList } from '../LinkList';
import { TaskStatChips } from '../TaskStatChips';
import { TaskTable } from '../TaskTable';
import { CodeBadge, EmptyLine, PageChip, StatusPill, Toggle, useGoToPage, usePageChip } from './atoms';
import { BereichTransferButton } from '../season/TransferDialog';

/** What every Bereich is handed: where it sits, and the layout it sits in (for placement). */
export interface BereichProps {
  b: Bereich;
  page: Page;
  layout: Bereich[];
  tree: PageTree;
  /** Rendered pixel width — a Gruppe lays its children side by side only when there is room. */
  width: number;
  inGroup?: boolean;
  /** Opens „+ Unterseite" anchored at a button — the Unterseiten empty state offers it. */
  onNewPage: (anchor: DOMRect, typeKey?: string) => void;
}

/** Rows past this collapse behind „+ N weitere" in the read-only roll-up lists. */
const PREVIEW_ROWS = 8;

/**
 * A Bereich config change (the „inkl. Unterseiten" toggle, the Unterseiten type filter) is a
 * layout write, and undoable like any edit: the inverse is the page's stored layout as it was —
 * NULL included, which puts a page that followed its template back to following it.
 */
function useSetConfig(page: Page, layout: Bereich[]): (key: string, config: BereichConfig) => Promise<void> {
  const undoablePatch = useUndoablePatch();
  const guard = useGuardedAction();
  return (key, config) =>
    guard('Der Bereich konnte nicht geändert werden.', () =>
      undoablePatch({
        res: api.pages,
        row: page,
        patch: { layout: withConfig(layout, key, config) },
        label: 'Bereich-Einstellung',
      }),
    ).then(() => undefined);
}

/** The page a Bereich renders on, for its header's „nach Saison …" — `Frame` is not handed it. */
const FramePage = createContext<ID | null>(null);

/** The card around every Bereich — or, inside a Gruppe, just a heading over the content. */
function Frame({
  b,
  title,
  controls,
  inGroup,
  children,
}: {
  b: Bereich;
  title: string;
  controls?: ReactNode;
  inGroup?: boolean;
  children: ReactNode;
}) {
  const fixed = b.h !== undefined;
  const pageId = useContext(FramePage);
  if (inGroup) {
    return (
      <div className={`group/frame flex min-w-0 flex-1 flex-col ${fixed ? 'min-h-0' : ''}`} data-bereich={b.key}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="truncate text-xs font-semibold uppercase tracking-wide text-neutral-400">{title}</h3>
          <div className="flex items-center gap-1">
            <BereichTransferButton pageId={pageId} b={b} title={title} />
            {controls}
          </div>
        </div>
        <div className={fixed ? 'min-h-0 flex-1 overflow-y-auto' : ''}>{children}</div>
      </div>
    );
  }
  return (
    <section
      data-bereich={b.key}
      className={`group/frame flex flex-col rounded-2xl shadow-sm ring-1 ring-black/5 ${b.kind === 'gruppe' ? 'bg-neutral-50' : 'bg-white'} ${
        fixed ? 'h-full' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold uppercase tracking-wide text-neutral-500">
          <span className="truncate">{title}</span>
          {b.kind === 'gruppe' && (
            <span className="rounded bg-neutral-200/70 px-1 py-px text-[10px] font-semibold tracking-wider text-neutral-500">
              GRUPPE
            </span>
          )}
        </h2>
        <div className="flex shrink-0 items-center gap-1">
          <BereichTransferButton pageId={pageId} b={b} title={title} />
          {controls}
        </div>
      </div>
      <div className={`px-4 pb-3 ${fixed ? 'min-h-0 flex-1 overflow-y-auto' : ''}`}>{children}</div>
    </section>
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
  return (
    <FramePage.Provider value={props.page.id}>
      <BereichBody {...props} />
    </FramePage.Provider>
  );
}

function BereichBody(props: BereichProps) {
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

function Aufgaben(props: BereichProps) {
  const { b, page, tree, inGroup } = props;
  const columns = useTaskColumns();
  const chip = usePageChip(tree);
  const { own, rolledUp } = useBereichRows('aufgaben', props);
  const tasks = useMemo(() => [...own, ...rolledUp], [own, rolledUp]);
  return (
    <Frame b={b} inGroup={inGroup} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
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
  const { b, page, tree, inGroup } = props;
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
  const { b, page, tree, inGroup } = props;
  const chip = usePageChip(tree);
  const [creating, setCreating] = useState(false);
  const { own, rolledUp } = useBereichRows('kontakte', props);
  return (
    <Frame
      b={b}
      inGroup={inGroup}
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
  const { b, page, tree, inGroup } = props;
  const chip = usePageChip(tree);
  const [creating, setCreating] = useState(false);
  const { own, rolledUp } = useBereichRows('links', props);
  return (
    <Frame
      b={b}
      inGroup={inGroup}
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
function Notiz({ b, page, tree, inGroup }: BereichProps) {
  const { data: texts = [] } = usePageTexts(page.id);
  const undoablePatch = useUndoablePatch();
  const invalidate = useInvalidateAll();
  const row = texts.find((t) => t.bereich_key === b.key);
  return (
    <Frame b={b} inGroup={inGroup} title={bereichTitle(b, [...tree.types.values()])}>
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
  const { b, page, layout, tree, inGroup, onNewPage } = props;
  const go = useGoToPage(tree);
  const setConfig = useSetConfig(page, layout);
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
    <Frame b={b} inGroup={inGroup} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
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
}: {
  tree: PageTree;
  page: TreePage;
  from: ID;
  showPath: boolean;
  /** Shown here by reference — it lives somewhere else. */
  alias: boolean;
  stats: { offen: number; ueberfaellig: number; total: number; children: number } | undefined;
  onGo: (id: ID) => void;
}) {
  const type = tree.types.get(page.type_id);
  const color = pageColor(tree, page);
  const path = pathTo(tree, page.id);
  const between = path.slice(path.findIndex((p) => p.id === from) + 1, -1);
  const home = page.parent_id === null ? undefined : tree.byId.get(page.parent_id);
  const kids = stats?.children ?? tree.children.get(page.id)?.length ?? 0;
  return (
    <button
      type="button"
      onClick={() => onGo(page.id)}
      data-subpage-card={page.id}
      data-alias={alias || undefined}
      className={`group flex flex-col overflow-hidden rounded-xl bg-white text-left shadow-sm ring-1 transition hover:-translate-y-px hover:shadow-md ${
        alias ? 'ring-black/10' : 'ring-black/5'
      }`}
    >
      <div
        className="h-1.5 w-full shrink-0"
        style={{ background: alias ? `repeating-linear-gradient(90deg, ${color} 0 8px, transparent 8px 12px)` : color }}
      />
      <div className="w-full p-3">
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
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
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
      </div>
    </button>
  );
}

/** Overdue and due-soon open tasks — the server's list, in its order; read-only, linking to the page. */
function Aufmerksamkeit(props: BereichProps) {
  const { b, page, tree, inGroup } = props;
  const { data } = useDashboard(page.id, !!b.config?.rollup);
  const [expanded, setExpanded] = useState(false);
  const items = data?.attention ?? [];
  const shown = expanded ? items : items.slice(0, PREVIEW_ROWS);
  return (
    <Frame b={b} inGroup={inGroup} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
      {!data ? null : items.length === 0 ? (
        <EmptyLine>Nichts Dringendes.</EmptyLine>
      ) : (
        <ul className="space-y-1.5">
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
          {(items.length > PREVIEW_ROWS || expanded) && (
            <li>
              <button
                type="button"
                onClick={() => setExpanded((x) => !x)}
                className="px-2.5 py-1 text-xs font-medium text-neutral-500 transition hover:text-neutral-800"
              >
                {expanded ? 'Weniger anzeigen' : `+ ${items.length - shown.length} weitere anzeigen`}
              </button>
            </li>
          )}
        </ul>
      )}
    </Frame>
  );
}

function Statistik(props: BereichProps) {
  const { b, page, tree, inGroup } = props;
  const { data } = useDashboard(page.id, !!b.config?.rollup);
  return (
    <Frame b={b} inGroup={inGroup} title={bereichTitle(b, [...tree.types.values()])} controls={<RollupToggle {...props} />}>
      {data && <TaskStatChips stats={data.stats} variant="tiles" />}
    </Frame>
  );
}

/** A Gruppe: its children side by side when there is room, else stacked. */
function Gruppe(props: BereichProps) {
  const { b, width, tree } = props;
  const children = [...(b.children ?? [])].sort((x, y) => x.y - y.y || x.x - y.x);
  const row = width >= 560;
  return (
    <Frame b={b} title={bereichTitle(b, [...tree.types.values()])}>
      {children.length === 0 ? (
        <EmptyLine>Leere Gruppe.</EmptyLine>
      ) : (
        <div className={`flex gap-4 ${row ? 'flex-row' : 'flex-col'} ${b.h !== undefined ? 'h-full' : ''}`}>
          {children.map((c, i) => (
            <div
              key={c.key}
              data-group-child={c.key}
              className={`flex min-w-0 flex-1 flex-col ${
                i > 0 ? (row ? 'border-l border-neutral-200 pl-4' : 'border-t border-neutral-200 pt-3') : ''
              }`}
            >
              <BereichView {...props} b={c} width={row ? width / children.length : width} inGroup />
            </div>
          ))}
        </div>
      )}
    </Frame>
  );
}
