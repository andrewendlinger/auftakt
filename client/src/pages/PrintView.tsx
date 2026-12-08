import { useState, type ReactNode } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import {
  doneValueOf,
  type Bereich,
  type Contact,
  type CustomColumn,
  type EventItem,
  type LinkItem,
  type PrintBereich,
  type PrintData,
  type Task,
  type TaskStats,
  type TreePage,
} from '../api/types';
import { Markdown } from '../components/Markdown';
import { Empty, PrintContacts, PrintEvents, PrintFallback, PrintHeader, PrintPage, Section } from '../components/PrintSheet';
import { ErrorState, LoadError, Spinner } from '../components/ui';
import { pageHref, StatusPill, useTreeIndex } from '../components/page/atoms';
import { bereichTitle, flatBereiche } from '../lib/bereiche';
import { contrastText } from '../lib/colors';
import { formatDate } from '../lib/dates';
import { pageColor, pathTo, type PageTree } from '../lib/pageTree';
import { groupByStatus, printCustomValue } from '../lib/printTasks';
import { isValidId } from '../lib/routeParams';
import { visibleColumns } from '../lib/taskColumns';
import { duePhrase } from '../lib/taskStats';
import { effectiveLayout, useCurrentSeasonId, usePrintData, useSeasons, useSettings, useTaskColumnsQuery } from '../hooks';

/** `#/print/artist/:id` and `#/print/project/:id` from before the page tree: the converted page's sheet. */
export function LegacyPrintRedirect({ kind }: { kind: 'artist' | 'project' }) {
  const { tree, ready, isError } = useTreeIndex();
  const { id } = useParams();
  if (isError) return <NotFoundSheet />;
  if (!ready) return <Spinner />;
  const page = [...tree.byId.values()].find((p) => p.origin === `${kind}:${id}`);
  return page ? <Navigate to={`/print/p/${page.id}`} replace /> : <NotFoundSheet />;
}

function NotFoundSheet() {
  return (
    <PrintFallback>
      <ErrorState title="Seite nicht gefunden" hint="Die Seite wurde vielleicht gelöscht oder gehört zu einer anderen Saison." />
    </PrintFallback>
  );
}

/**
 * The Ein-Pager (`#/print/p/:id`, SPEC §9 Q2): the page as laid out — its Bereiche in reading order,
 * set in one column — and „mit Unterseiten" every page below it after it, in reading order. The
 * sheets flow on rather than each starting a new sheet of paper.
 */
export function PrintView() {
  const { id } = useParams();
  const pageId = Number(id);
  const valid = isValidId(pageId);
  const [unterseiten, setUnterseiten] = useState<boolean | undefined>(undefined);
  const { tree, ready } = useTreeIndex();
  const { data, isPending, isError, error, refetch } = usePrintData(valid ? pageId : undefined, unterseiten);
  // What the sheet is set with, waited for like the data: without the columns every task would
  // print as open under „Ohne Status", and the PDF is whatever is on screen when it is saved.
  const columnsQ = useTaskColumnsQuery();
  const settingsQ = useSettings();
  const seasonsQ = useSeasons();
  const seasonId = useCurrentSeasonId();
  const season = seasonsQ.data?.seasons.find((s) => s.id === seasonId)?.label ?? '';
  const setupError = columnsQ.error ?? settingsQ.error ?? seasonsQ.error;

  if (!valid) return <NotFoundSheet />;
  if (isError || setupError) {
    return (
      <PrintFallback>
        <LoadError
          error={isError ? error : setupError}
          notFound="Seite nicht gefunden"
          failed="Der Ein-Pager konnte nicht geladen werden."
          onRetry={() => {
            void refetch();
            void columnsQ.refetch();
            void settingsQ.refetch();
            void seasonsQ.refetch();
          }}
        />
      </PrintFallback>
    );
  }
  if (isPending || !ready || !columnsQ.isSuccess || !settingsQ.isSuccess || !seasonsQ.isSuccess) return <Spinner />;
  const columns = columnsQ.data;
  const top = data.sheets[0]?.page;
  const title = top ? [top.code, top.name].filter(Boolean).join(' ') : '';

  return (
    <PrintPage
      back={pageHref(tree, pageId)}
      title={title}
      controls={
        data.has_unterseiten ? (
          <label className="ml-auto inline-flex items-center gap-2 text-sm text-neutral-700">
            <input
              type="checkbox"
              checked={data.unterseiten}
              data-print-unterseiten
              onChange={(e) => setUnterseiten(e.target.checked)}
              className="h-4 w-4 accent-neutral-800"
            />
            mit Unterseiten
          </label>
        ) : null
      }
    >
      <div data-print-sheets={data.sheets.length}>
        {data.sheets.map((s, i) => (
          <Sheet key={s.page.id} tree={tree} sheet={s} season={season} columns={columns} first={i === 0} />
        ))}
      </div>
    </PrintPage>
  );
}

type SheetData = PrintData['sheets'][number];

function Sheet({
  tree,
  sheet,
  season,
  columns,
  first,
}: {
  tree: PageTree;
  sheet: SheetData;
  season: string;
  columns: CustomColumn[];
  first: boolean;
}) {
  const { page } = sheet;
  const treePage = tree.byId.get(page.id);
  const type = tree.types.get(page.type_id);
  const accent = treePage ? pageColor(tree, treePage) : (page.color ?? '#888888');
  // Titles and configs come from the layout as the page shows it; the server sends the rows.
  const layout = treePage ? flatBereiche(effectiveLayout(treePage, type)) : [];
  const ctx: Ctx = { tree, columns, layout, pageId: page.id };
  const outer = treePage ? pathTo(tree, page.id).slice(1, -1).map((p) => p.name) : [];
  return (
    <div className={first ? '' : 'mt-10 border-t border-dashed border-neutral-200 pt-8'} data-print-sheet={page.id}>
      <PrintHeader
        accent={accent}
        // The root is the season itself: the season's name, no type.
        kicker={[season, page.parent_id !== null && type?.name, ...outer].filter(Boolean).join(' · ')}
        title={page.name}
        badges={
          page.code || page.status ? (
            <>
              {page.code && (
                <span className="rounded-md px-2 py-0.5 text-sm font-bold" style={{ background: accent, color: contrastText(accent) }}>
                  {page.code}
                </span>
              )}
              {page.status && <StatusPill status={page.status} />}
            </>
          ) : undefined
        }
      >
        {page.notes && <Markdown className="mt-1 text-sm text-neutral-600">{page.notes}</Markdown>}
      </PrintHeader>
      {sheet.bereiche.map((b) => (
        <PrintBereichView key={b.key} b={b} ctx={ctx} />
      ))}
    </div>
  );
}

interface Ctx {
  tree: PageTree;
  columns: CustomColumn[];
  layout: Bereich[];
  pageId: number;
}

function titleOf(b: PrintBereich, ctx: Ctx): string {
  const own = ctx.layout.find((x) => x.key === b.key);
  return bereichTitle(own ?? { key: b.key, kind: b.kind, x: 0, w: 12, y: 0, ...(b.title ? { title: b.title } : {}) }, [...ctx.tree.types.values()]);
}

/** A row's page as a `[code]` tag — or its name — when it is not the sheet's own page. */
function codeOf(ctx: Ctx, pageId: number): string | null {
  if (pageId === ctx.pageId) return null;
  const p = ctx.tree.byId.get(pageId);
  return p ? (p.code ?? p.name) : null;
}

function PrintBereichView({ b, ctx, nested = false }: { b: PrintBereich; ctx: Ctx; nested?: boolean }) {
  const title = titleOf(b, ctx);
  const wrap = (heading: string, body: ReactNode) =>
    nested ? (
      <div className="mb-4">
        <h3 className="mb-1.5 text-xs font-bold uppercase tracking-wide text-neutral-500">{heading}</h3>
        {body}
      </div>
    ) : (
      <Section title={heading}>{body}</Section>
    );

  switch (b.kind) {
    case 'aufgaben': {
      const done = doneValueOf([...ctx.columns]);
      const open = b.rows.filter((t) => t.status !== done);
      return wrap(`${title} (${open.length} offen)`, <PrintTasks tasks={open} ctx={ctx} />);
    }
    case 'aufmerksamkeit':
      return wrap(title, <PrintAttention tasks={b.rows} ctx={ctx} />);
    case 'termine':
      return wrap(
        title,
        <PrintEvents events={b.rows.map((e: EventItem) => ({ ...e, code: codeOf(ctx, e.page_id) }))} showCode={b.rollup} />,
      );
    case 'kontakte':
      return wrap(title, <ByPage rows={b.rows} ctx={ctx} render={(rows: Contact[]) => <PrintContacts contacts={rows} />} />);
    case 'links':
      return wrap(title, <ByPage rows={b.rows} ctx={ctx} render={(rows: LinkItem[]) => <PrintLinks links={rows} />} />);
    case 'notiz':
      // An empty Notiz is a gap on screen and would be a heading over nothing on paper.
      if (!b.body?.trim()) return null;
      return wrap(title, <Markdown className="text-sm text-neutral-700">{b.body}</Markdown>);
    case 'unterseiten':
      return wrap(title, <PrintSubpages rows={b.rows} ctx={ctx} />);
    case 'statistik':
      return wrap(title, <PrintStats stats={b.stats} />);
    case 'gruppe':
      return wrap(
        title,
        <div>
          {b.children.map((c) => (
            <PrintBereichView key={c.key} b={c} ctx={ctx} nested />
          ))}
        </div>,
      );
  }
}

function PrintTasks({ tasks, ctx }: { tasks: Task[]; ctx: Ctx }) {
  if (tasks.length === 0) return <Empty />;
  const groups = groupByStatus(tasks, ctx.columns);
  const custom = visibleColumns([...ctx.columns]).filter((c) => c.kind === 'custom');
  return (
    <table className="w-full text-sm">
      {custom.length > 0 && (
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
            <th className="w-4" />
            <th className="py-1 pr-3 font-medium">Aufgabe</th>
            {custom.map((c) => (
              <th key={c.id} className="py-1 pr-3 font-medium">
                {c.name}
              </th>
            ))}
            <th className="w-24 py-1 font-medium">Fällig</th>
          </tr>
        </thead>
      )}
      {groups.map((g) => (
        <tbody key={g.label}>
          {/* print-group-head: kept with the first task under it (index.css). */}
          <tr className="print-group-head">
            <td colSpan={custom.length + 3} className="pb-1 pt-4">
              <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: g.color, color: contrastText(g.color) }}>
                {g.label} ({g.tasks.length})
              </span>
            </td>
          </tr>
          {g.tasks.map((t) => {
            const code = codeOf(ctx, t.page_id);
            return (
              <tr key={t.id} className="border-b border-neutral-100 align-top">
                <td className="w-4 py-1 pr-2">☐</td>
                <td className="py-1 pr-3">
                  {t.title}
                  {code && <span className="ml-1 text-neutral-400">[{code}]</span>}
                </td>
                {custom.map((c) => (
                  <td key={c.id} className="py-1 pr-3 text-neutral-600">
                    {printCustomValue(t, c)}
                  </td>
                ))}
                <td className="w-24 py-1 text-neutral-500">{t.due_date ? formatDate(t.due_date) : ''}</td>
              </tr>
            );
          })}
        </tbody>
      ))}
    </table>
  );
}

function PrintAttention({ tasks, ctx }: { tasks: Task[]; ctx: Ctx }) {
  if (tasks.length === 0) return <Empty />;
  return (
    <ul className="space-y-1 text-sm">
      {tasks.map((t) => {
        const code = codeOf(ctx, t.page_id);
        return (
          <li key={t.id} className="flex gap-3">
            <span className="w-4">☐</span>
            <span className="flex-1">
              {t.title}
              {code && <span className="ml-1 text-neutral-400">[{code}]</span>}
            </span>
            <span className="text-neutral-500">{duePhrase(t.due_date)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Contacts and links stay page by page; a roll-up names each page above its rows. */
function ByPage<T extends { page_id: number }>({ rows, ctx, render }: { rows: T[]; ctx: Ctx; render: (rows: T[]) => ReactNode }) {
  if (rows.length === 0) return <Empty />;
  const runs: Array<{ pageId: number; rows: T[] }> = [];
  for (const r of rows) {
    const last = runs[runs.length - 1];
    if (last && last.pageId === r.page_id) last.rows.push(r);
    else runs.push({ pageId: r.page_id, rows: [r] });
  }
  if (runs.length === 1 && runs[0]!.pageId === ctx.pageId) return <>{render(rows)}</>;
  return (
    <div className="space-y-2">
      {runs.map((run, i) => {
        const p = ctx.tree.byId.get(run.pageId);
        return (
          <div key={`${run.pageId}-${i}`}>
            <div className="text-xs font-semibold text-neutral-500">{p ? [p.code, p.name].filter(Boolean).join(' · ') : ''}</div>
            {render(run.rows)}
          </div>
        );
      })}
    </div>
  );
}

function PrintLinks({ links }: { links: LinkItem[] }) {
  return (
    <table className="w-full text-sm">
      <tbody>
        {links.map((l) => (
          <tr key={l.id} className="border-b border-neutral-100 align-top">
            <td className="py-1 pr-4 font-medium">{l.label}</td>
            <td className="break-all py-1 text-neutral-500">{l.url}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PrintSubpages({ rows, ctx }: { rows: Array<Pick<TreePage, 'id' | 'name' | 'code' | 'status'> & TaskStats>; ctx: Ctx }) {
  if (rows.length === 0) return <Empty />;
  return (
    <table className="w-full text-sm">
      <tbody>
        {rows.map((p) => {
          const type = ctx.tree.types.get(ctx.tree.byId.get(p.id)?.type_id ?? -1);
          return (
            <tr key={p.id} className="border-b border-neutral-100 align-top">
              <td className="w-16 py-1 pr-3 font-semibold text-neutral-600">{p.code}</td>
              <td className="py-1 pr-3">
                <span className="font-medium">{p.name}</span>
                {type && <span className="ml-1.5 text-xs text-neutral-400">{type.name}</span>}
              </td>
              <td className="py-1 pr-3">{p.status && <StatusPill status={p.status} />}</td>
              <td className="py-1 text-right text-neutral-500">
                {p.offen} offen{p.ueberfaellig ? ` · ${p.ueberfaellig} überfällig` : ''}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function PrintStats({ stats }: { stats: TaskStats }) {
  return (
    <p className="text-sm text-neutral-700">
      {stats.offen} offen · {stats.ueberfaellig} überfällig · {stats.baldfaellig} bald fällig · {stats.done} von {stats.total} erledigt ({stats.pct} %)
    </p>
  );
}
