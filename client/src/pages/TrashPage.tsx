import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import type { BatchView, ID } from '../api/types';
import { useShell } from '../components/Layout';
import { Modal } from '../components/fields';
import { useToast } from '../components/Toast';
import { Btn, EmptyState, ErrorState, Spinner } from '../components/ui';
import { pageHref, TypeIcon } from '../components/page/atoms';
import { dayCount, dayCountDative } from '../lib/dates';
import { cascadeText, type DeletedType } from '../lib/deletedTypes';
import { batchContents, batchMatches, batchTitle, movedTo, purgeLine, reasonLine } from '../lib/trashView';
import { useGuardedAction, useInvalidateAll, useRetention, useSeasonTerm, useTrash } from '../hooks';

const ITEM_GLYPH: Record<string, string> = {
  task: '☑',
  event: '📅',
  contact: '👤',
  link: '🔗',
  text: '📝',
  column: '▥',
  bereich: '▦',
};

/**
 * The Papierkorb (`#/papierkorb`): one entry per batch — what one action took away, restored or
 * destroyed as a whole. A batch a move into another season left behind says where it went; a
 * restore brings it back here and leaves the copy there alone.
 */
export function TrashPage() {
  const { tree } = useShell();
  const { data: batches = [], isPending, isError, refetch } = useTrash();
  const { purgeAfterDays } = useRetention();
  const term = useSeasonTerm();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const toast = useToast();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [confirm, setConfirm] = useState<BatchView | null>(null);
  const [busy, setBusy] = useState<ID | null>(null);
  const types = useMemo(() => [...tree.types.values()], [tree]);
  const needle = q.trim().toLowerCase();
  const shown = batches.filter((b) => batchMatches(b, types, needle));

  // Where a restored batch can be seen: the page itself, else the page it sat on.
  const landing = (b: BatchView): ID | undefined => (b.root.table === 'pages' ? b.root.id : b.root.page?.id);

  const restore = async (b: BatchView) => {
    const title = batchTitle(b, types);
    setBusy(b.id);
    // A 409 here is a page trashed since the list was read; the server's sentence names it.
    const ok = await guard(`${title} ließ sich nicht wiederherstellen.`, () => api.trash.restore(b.id));
    setBusy(null);
    await invalidate();
    if (!ok) return;
    const to = landing(b);
    toast.show({
      message: `${title} wiederhergestellt`,
      ...(to !== undefined ? { actionLabel: 'Anzeigen', onAction: () => navigate(`/p/${to}`) } : {}),
    });
  };

  const purge = async (b: BatchView) => {
    const title = batchTitle(b, types);
    setConfirm(null);
    setBusy(b.id);
    const ok = await guard(`${title} ließ sich nicht endgültig löschen.`, () => api.trash.purge(b.id));
    setBusy(null);
    await invalidate();
    if (ok) toast.show({ message: `${title} endgültig gelöscht` });
  };

  return (
    <div className="space-y-5" data-trash-page>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-neutral-800">Papierkorb</h1>
          <p className="mt-1 text-sm text-neutral-500">
            Gelöschtes und in eine andere {term.singular} Verschobenes bleibt hier {dayCount(purgeAfterDays)} lang
            wiederherstellbar.
          </p>
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Papierkorb durchsuchen…"
          data-trash-filter
          className="w-64 rounded-lg border border-neutral-200 bg-white px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
        />
      </div>

      {isPending ? (
        <Spinner />
      ) : isError ? (
        <ErrorState
          title="Der Papierkorb konnte nicht geladen werden."
          hint="Gelöschtes ist weiterhin da — nur die Liste ließ sich nicht abrufen."
          onRetry={() => void refetch()}
        />
      ) : shown.length === 0 ? (
        <EmptyState>
          {batches.length === 0
            ? `Der Papierkorb ist leer. Gelöschtes erscheint hier und wird nach ${dayCountDative(purgeAfterDays)} endgültig entfernt.`
            : 'Keine Treffer.'}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-neutral-100 overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-black/5">
          {shown.map((b) => {
            const type = b.root.table === 'pages' ? types.find((t) => t.key === b.root.page_type) : undefined;
            const to = movedTo(b);
            const contents = batchContents(b);
            const on = b.root.page;
            const onLive = on && tree.byId.has(on.id);
            return (
              // Wraps in a narrow main column: the two buttons alone are wider than the row there, and
              // the list's rounded `overflow-hidden` would cut them off rather than scroll.
              <li key={b.id} className="flex flex-wrap items-start gap-3 px-4 py-3" data-batch={b.id} data-reason={b.reason}>
                <div className="mt-0.5 shrink-0">
                  {type ? (
                    <TypeIcon icon={type.icon ?? '📄'} color={type.color} size="sm" />
                  ) : (
                    <span className="flex h-6 w-6 items-center justify-center rounded-md bg-neutral-100 text-xs text-neutral-500">
                      {ITEM_GLYPH[b.root.type] ?? '•'}
                    </span>
                  )}
                </div>
                <div className="min-w-0 flex-1 basis-48">
                  <div className="text-sm font-medium text-neutral-800">
                    {batchTitle(b, types)}
                    {/* A real space, so copied or read-aloud text keeps the two apart; the margin tops it up to the old gap. */}
                    {contents && (
                      <>
                        {' '}
                        <span className="ml-0.5 font-normal text-neutral-500">{contents}</span>
                      </>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-neutral-500">
                    {on && (
                      <>
                        {b.root.table === 'pages' ? 'unter ' : 'auf '}
                        {onLive ? (
                          <button
                            type="button"
                            className="font-medium text-neutral-700 hover:underline"
                            onClick={() => navigate(pageHref(tree, on.id))}
                          >
                            „{on.name}“
                          </button>
                        ) : (
                          <span>„{on.name}“</span>
                        )}
                        {' · '}
                      </>
                    )}
                    <span className={to ? 'font-medium text-sky-700' : ''} data-reason-line>
                      {reasonLine(b)}
                    </span>
                    {' · '}
                    <span data-purge-line>{purgeLine(b.purge_at)}</span>
                  </div>
                  {to && (
                    <div className="mt-1 text-xs text-neutral-400">
                      Wiederherstellen holt es hierher zurück — die Übernahme in {to.label} bleibt dort.
                    </div>
                  )}
                  {b.blocked_by && (
                    <div className="mt-1 text-xs text-amber-700" data-blocked>
                      „{b.blocked_by.name}“ liegt selbst im Papierkorb — erst diese Seite wiederherstellen, dann lässt sich das hier zurückholen.
                    </div>
                  )}
                </div>
                <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                  <Btn
                    data-restore
                    disabled={busy === b.id || !!b.blocked_by}
                    title={b.blocked_by ? `Erst „${b.blocked_by.name}“ wiederherstellen` : undefined}
                    onClick={() => void restore(b)}
                  >
                    Wiederherstellen
                  </Btn>
                  <Btn variant="danger" data-purge disabled={busy === b.id} onClick={() => setConfirm(b)}>
                    Endgültig löschen
                  </Btn>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {confirm && (
        <PurgeDialog batch={confirm} title={batchTitle(confirm, types)} onCancel={() => setConfirm(null)} onConfirm={() => void purge(confirm)} />
      )}
    </div>
  );
}

function PurgeDialog({ batch, title, onCancel, onConfirm }: { batch: BatchView; title: string; onCancel: () => void; onConfirm: () => void }) {
  const self = batch.root.type as DeletedType;
  // The top row is named in the title; the sentence counts what goes with it.
  const rest = { ...batch.destroys } as Partial<Record<DeletedType, number>>;
  if (batch.root.table !== 'bereich' && rest[self]) rest[self] = rest[self]! - 1;
  const more = cascadeText({ byType: rest });
  const to = movedTo(batch);
  return (
    <Modal
      title="Endgültig löschen"
      onClose={onCancel}
      footer={
        <>
          <Btn onClick={onCancel}>Abbrechen</Btn>
          <Btn variant="danger" data-confirm-purge onClick={onConfirm}>
            Endgültig löschen
          </Btn>
        </>
      }
    >
      <p className="text-sm text-neutral-600">{title} endgültig löschen? Das lässt sich nicht rückgängig machen.</p>
      {more && <p className="mt-2 text-sm text-neutral-600">Mit gelöscht werden {more}.</p>}
      {to && <p className="mt-2 text-sm text-neutral-500">Was in {to.label} angekommen ist, bleibt dort.</p>}
    </Modal>
  );
}
