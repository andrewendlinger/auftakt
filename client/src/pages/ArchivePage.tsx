import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ID } from '../api/types';
import { useShell } from '../components/Layout';
import { Markdown } from '../components/Markdown';
import { EmptyState, ErrorState, Spinner } from '../components/ui';
import { PageChip, pageHref } from '../components/page/atoms';
import { dayCount, formatDate } from '../lib/dates';
import { pathTo, type PageTree } from '../lib/pageTree';
import { useArchive, useRetention } from '../hooks';

/**
 * Where a task sits, as its path below the root: the outer pages as links, its own page as a chip
 * (its code, if it has one). The links take the row's done grey; only the chip keeps its colour.
 */
function Zuordnung({ tree, pageId }: { tree: PageTree; pageId: ID }) {
  const page = tree.byId.get(pageId);
  if (!page) return null;
  const outer = pathTo(tree, pageId).slice(1, -1);
  return (
    <div className="flex flex-wrap items-center gap-1 whitespace-nowrap">
      {outer.map((p) => (
        <span key={p.id} className="inline-flex items-center gap-1">
          <Link to={pageHref(tree, p.id)} className="hover:underline">
            {p.name}
          </Link>
          <span className="text-neutral-300">›</span>
        </span>
      ))}
      <PageChip tree={tree} page={page} />
    </div>
  );
}

/**
 * The Archiv (`#/archiv`): tasks done longer ago than `ARCHIVE_AFTER_DAYS`, by deadline, with the
 * page they belong to. Everything about a row reads as done — the Zuordnung stays live, since it
 * is where the row came from and how to get back.
 */
export function ArchivePage() {
  const { tree } = useShell();
  const { data: tasks = [], isPending, isError, refetch } = useArchive();
  const { archiveAfterDays } = useRetention();
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();

  const shown = useMemo(() => {
    if (!needle) return tasks;
    return tasks.filter((t) => {
      const page = tree.byId.get(t.page_id);
      return [t.title, t.comment ?? '', page?.name ?? '', page?.code ?? ''].some((s) => s.toLowerCase().includes(needle));
    });
  }, [tasks, needle, tree]);

  return (
    <div className="space-y-5" data-archive-page>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-neutral-800">Archiv</h1>
          <p className="mt-1 text-sm text-neutral-500">
            Erledigte Aufgaben, älter als {dayCount(archiveAfterDays)}. Gelöschtes liegt im{' '}
            <Link to="/papierkorb" className="font-medium text-neutral-700 hover:underline">
              Papierkorb
            </Link>
            .
          </p>
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Archiv durchsuchen…"
          data-archive-filter
          className="w-64 rounded-lg border border-neutral-200 bg-white px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
        />
      </div>

      {isPending ? (
        <Spinner />
      ) : isError ? (
        <ErrorState title="Das Archiv konnte nicht geladen werden." onRetry={() => void refetch()} />
      ) : shown.length === 0 ? (
        <EmptyState>
          {tasks.length === 0
            ? `Noch nichts archiviert. Erledigte Aufgaben wandern ${dayCount(archiveAfterDays)} nach Abschluss hierher.`
            : 'Keine Treffer.'}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-black/5">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-neutral-100 text-left text-xs uppercase tracking-wide text-neutral-400">
                <th className="px-3 py-2">Aufgabe</th>
                <th className="px-3 py-2">Zuordnung</th>
                <th className="px-3 py-2">Erledigt am</th>
                <th className="px-3 py-2">Kommentar</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.id} className="border-b border-neutral-50 align-top text-neutral-400" data-archived-task={t.id}>
                  <td className="px-3 py-2 font-medium line-through">{t.title}</td>
                  <td className="px-3 py-2">
                    <Zuordnung tree={tree} pageId={t.page_id} />
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 line-through">{t.erledigt_am ? formatDate(t.erledigt_am) : ''}</td>
                  {/* `prose-md--done` keeps the inherited grey past the Markdown's own colours. */}
                  <td className="max-w-md px-3 py-2 line-through">
                    <Markdown className="prose-md--done">{t.comment}</Markdown>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
