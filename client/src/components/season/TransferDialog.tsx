import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { inSeason } from '../../api/client';
import { DEFAULT_INCLUDE, type BereichKind, type ID, type TransferInclude, type TransferWhat } from '../../api/types';
import { flatBereiche } from '../../lib/bereiche';
import { errorMessage } from '../../lib/errors';
import { descendants, type PageTree } from '../../lib/pageTree';
import { countContent, createdNote, includeText, matchingParent, missingTypes, plural } from '../../lib/transfer';
import {
  effectiveLayout,
  useCurrentSeasonId,
  useSeasonContent,
  useSeasons,
  useSeasonTerm,
  useSeasonTree,
  useTransferRunner,
  type TransferOutcome,
} from '../../hooks';
import { Modal } from '../fields';
import { Btn, IconButton, Spinner } from '../ui';
import { pageHref, TypeIcon } from '../page/atoms';
import { Check, DialogSection, Notice, PageTreePicker } from './parts';

/** What „nach Saison …" was opened on. Items carry their page and label — the row knows both. */
export type TransferTarget =
  | { kind: 'page'; id: ID }
  | { kind: 'bereich'; pageId: ID; key: string; title: string; bereichKind: BereichKind }
  | { kind: ItemKind; id: ID; pageId: ID; label: string };

type ItemKind = 'task' | 'event' | 'contact' | 'link';
type Mode = 'copy' | 'move';

const ITEM: Record<ItemKind, { label: string; bereich: BereichKind; bereichLabel: string }> = {
  task: { label: 'Aufgabe', bereich: 'aufgaben', bereichLabel: 'Aufgaben' },
  event: { label: 'Termin', bereich: 'termine', bereichLabel: 'Termine' },
  contact: { label: 'Kontakt', bereich: 'kontakte', bereichLabel: 'Kontakte' },
  link: { label: 'Dokument', bereich: 'links', bereichLabel: 'Links & Dokumente' },
};

/** The Bereich kinds that hold rows — a display-only Bereich (Statistik, Unterseiten …) has nothing to carry. */
export const TRANSFERABLE_BEREICHE: readonly BereichKind[] = ['aufgaben', 'termine', 'kontakte', 'links', 'notiz', 'gruppe'];

/*
 * One dialog for the whole window, opened from anywhere — a row's action group is hover-revealed,
 * so a Modal rendered inside it would be invisible. A module store rather than a context, so a
 * caller needs no provider above it.
 */
let open: { target: TransferTarget; mode: Mode } | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function openTransfer(target: TransferTarget, mode: Mode = 'copy'): void {
  open = { target, mode };
  emit();
}

function closeTransfer(): void {
  open = null;
  emit();
}

/** Rendered once in the shell. */
export function TransferHost() {
  const state = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => open,
  );
  if (!state) return null;
  return <TransferDialog key={JSON.stringify(state)} target={state.target} initialMode={state.mode} onClose={closeTransfer} />;
}

/** Whether this window can send anything anywhere — every entry point hides without a second season. */
export function useHasOtherSeasons(): boolean {
  const { data } = useSeasons();
  return (data?.seasons.length ?? 0) > 1;
}

/** The row button of a task, Termin, contact or link. */
export function SeasonTransferButton({ target, size = 'sm' }: { target: TransferTarget; size?: 'sm' | 'md' }) {
  const term = useSeasonTerm();
  if (!useHasOtherSeasons()) return null;
  return (
    <IconButton
      size={size}
      title={`In andere ${term.singular} kopieren oder verschieben…`}
      aria-label={`In andere ${term.singular} kopieren oder verschieben`}
      data-season-transfer
      onClick={() => openTransfer(target)}
    >
      <SeasonIcon className="h-4 w-4" />
    </IconButton>
  );
}

/** A calendar sheet with an arrow out — „into another season". */
export function SeasonIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M12 21H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5" />
      <path d="M4 10h16M8 3v4M16 3v4" />
      <path d="M15 18h6M18 15l3 3-3 3" />
    </svg>
  );
}

/** The page in `dst` named like `pageId` in `src` and of its type — where an item or Bereich most likely belongs. */
function twinOf(src: PageTree, pageId: ID, dst: PageTree): ID | undefined {
  const page = src.byId.get(pageId);
  if (!page || page.parent_id === null) return undefined;
  const key = src.types.get(page.type_id)?.key;
  return [...dst.byId.values()]
    .filter((p) => p.name === page.name && dst.types.get(p.type_id)?.key === key)
    .sort((a, b) => a.id - b.id)[0]?.id;
}

/**
 * „Kopieren / Verschieben nach Saison" (SPEC §4, the mockup's TransferDialog) for a page, a
 * Bereich or one item. A copy brings fresh tasks (open, no due date); a move keeps everything and
 * leaves a „Verschoben nach …" entry in this season's Papierkorb. Undo lives in the toast after.
 */
function TransferDialog({ target, initialMode, onClose }: { target: TransferTarget; initialMode: Mode; onClose: () => void }) {
  const srcId = useCurrentSeasonId();
  const term = useSeasonTerm();
  const { data: registry } = useSeasons();
  const navigate = useNavigate();
  const location = useLocation();
  const run = useTransferRunner();
  const seasons = registry?.seasons ?? [];
  const src = seasons.find((s) => s.id === srcId);
  const others = seasons.filter((s) => s.id !== srcId);
  // The season after this one is where carrying something over usually goes.
  const after = seasons.slice(seasons.findIndex((s) => s.id === srcId) + 1)[0];
  const [mode, setMode] = useState<Mode>(initialMode);
  const [picked, setDst] = useState<ID | undefined>(undefined);
  const dstId = picked ?? after?.id ?? others[0]?.id;
  const dst = seasons.find((s) => s.id === dstId);
  const [pickedPage, setPage] = useState<ID | undefined>(undefined);
  const [inc, setInc] = useState<TransferInclude>(DEFAULT_INCLUDE);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [problem, setProblem] = useState<{ tone: 'red' | 'amber'; text: string } | null>(null);

  const { tree: srcTree } = useSeasonTree(srcId);
  const { tree: dstTree, error: dstError } = useSeasonTree(dstId);
  const content = useSeasonContent(srcId, target.kind === 'page');

  const srcPageId = target.kind === 'page' ? target.id : target.pageId;
  const srcPage = srcTree?.byId.get(srcPageId);
  const defaultPage =
    srcTree && dstTree
      ? target.kind === 'page'
        ? matchingParent(srcTree, target.id, dstTree)
        : (twinOf(srcTree, srcPageId, dstTree) ?? dstTree.root?.id)
      : undefined;
  const dstPageId = pickedPage ?? defaultPage;
  const dstPage = dstPageId !== undefined ? dstTree?.byId.get(dstPageId) : undefined;

  const subtree = useMemo(
    () => (srcTree && target.kind === 'page' && srcPage ? [srcPage, ...descendants(srcTree, srcPage.id)] : []),
    [srcTree, srcPage, target.kind],
  );
  const pages = target.kind === 'page' ? (mode === 'move' || inc.subpages ? subtree : subtree.slice(0, 1)) : [];
  const counts = countContent(new Set(pages.map((p) => p.id)), content.rows, content.columns);
  const missing = srcTree && dstTree ? missingTypes([...srcTree.types.values()], [...dstTree.types.values()], pages.map((p) => p.type_id)) : [];
  const twin = srcTree && dstTree && target.kind === 'page' ? twinOf(srcTree, target.id, dstTree) : undefined;
  const dstLayout = dstPage && dstTree ? effectiveLayout(dstPage, dstTree.types.get(dstPage.type_id)) : [];
  const itemKind = target.kind !== 'page' && target.kind !== 'bereich' ? target.kind : null;
  const needsBereich = itemKind && dstPage ? !flatBereiche(dstLayout).some((b) => b.kind === ITEM[itemKind].bereich) : false;
  const besides =
    target.kind === 'bereich' && ['aufgaben', 'termine', 'kontakte', 'links'].includes(target.bereichKind)
      ? flatBereiche(dstLayout).find((b) => b.kind === target.bereichKind)
      : undefined;

  const verb = mode === 'copy' ? 'Kopieren' : 'Verschieben';
  const done = mode === 'copy' ? 'kopiert' : 'verschoben';
  const where = `${dst?.label ?? '…'} › ${dstPage?.name ?? '…'}`;
  const thing =
    target.kind === 'page'
      ? `„${srcPage?.name ?? ''}“`
      : target.kind === 'bereich'
        ? `Bereich „${target.title}“`
        : `${ITEM[target.kind].label} „${target.label}“`;

  let what: ReactNode = null;
  if (target.kind === 'page' && srcPage && srcTree) {
    const t = srcTree.types.get(srcPage.type_id);
    const below = subtree.length - 1;
    what = (
      <span className="inline-flex items-center gap-2">
        <TypeIcon icon={srcPage.icon || t?.icon || '📄'} color={t?.color ?? '#737373'} size="sm" />
        <b className="text-neutral-800">{srcPage.name}</b>
        {below > 0 && <span className="text-neutral-500">mit {plural(below, 'Unterseite', 'Unterseiten')}</span>}
      </span>
    );
  } else if (target.kind === 'bereich') {
    what = (
      <span>
        Bereich <b className="text-neutral-800">„{target.title}“</b> <span className="text-neutral-500">von „{srcPage?.name}“</span>
      </span>
    );
  } else if (itemKind) {
    what = (
      <span>
        {ITEM[itemKind].label} <b className="text-neutral-800">„{(target as { label: string }).label}“</b>{' '}
        <span className="text-neutral-500">von „{srcPage?.name}“</span>
      </span>
    );
  }

  let summary: string;
  if (target.kind === 'page') {
    if (mode === 'move') {
      summary = `${plural(pages.length, 'Seite', 'Seiten')} ziehen mit allem nach ${where} um: ${plural(counts.openTasks + counts.doneTasks, 'Aufgabe', 'Aufgaben')}, ${plural(
        counts.events,
        'Termin',
        'Termine',
      )}, ${plural(counts.contacts, 'Kontakt', 'Kontakte')}, ${plural(counts.links, 'Dokument', 'Dokumente')}. In ${src?.label} bleibt nichts davon.`;
    } else {
      const with_ = includeText(inc, counts);
      summary = `${plural(pages.length, 'Seite', 'Seiten')} nach ${where}${with_ ? ` mit ${with_}` : ', ohne Inhalte'}.`;
    }
  } else if (mode === 'copy') {
    summary = `Eine Kopie kommt nach ${where}${itemKind === 'task' ? ' — als offene Aufgabe ohne Fälligkeit' : ''}.`;
  } else {
    summary = `Es kommt nach ${where}; in ${src?.label} ist es danach weg.`;
  }

  const whats: TransferWhat[] =
    target.kind === 'page'
      ? [{ kind: 'page', id: target.id }]
      : target.kind === 'bereich'
        ? [{ kind: 'bereich', page_id: target.pageId, key: target.key }]
        : [{ kind: target.kind, id: target.id }];

  const confirm = async () => {
    if (busyRef.current || srcId === undefined || !dst || dstPageId === undefined) return;
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    // Off the page first when it is the one leaving, as a delete does — no flash of „nicht gefunden".
    const here = `/p/${srcPageId}`;
    const leaving = mode === 'move' && target.kind === 'page' && !!srcTree && location.pathname === here;
    if (leaving) navigate(pageHref(srcTree!, srcPage?.parent_id ?? srcTree!.root!.id), { replace: true });
    let out: TransferOutcome;
    try {
      out = await run({
        source: srcId,
        whats,
        to: { season: dst.id, page_id: dstPageId },
        mode,
        ...(target.kind === 'page' ? { include: inc } : {}),
        label: `${verb} nach ${dst.label}`,
        ...(target.kind === 'page' && mode === 'move' ? { gone: ['page', target.id] } : {}),
        describe: async ([r]) => {
          const note = await createdNames(dst.id, r?.created_types ?? [], r?.created_columns ?? []);
          return `${thing} nach ${dst.label} ${done}${note ? ` — ${note}` : ''}`;
        },
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    // Still here after all — back onto it.
    if (leaving && (out.error || out.sourceError)) navigate(here, { replace: true });
    if (out.sourceError) {
      setProblem({
        tone: 'amber',
        text: `${thing} ist in ${dst.label} angekommen, ließ sich hier aber nicht entfernen (${out.sourceError}). Es ist jetzt in beiden ${term.plural} — Rückgängig ist dafür nicht möglich. Soll es nur in ${dst.label} sein, lösche es hier von Hand.`,
      });
      return;
    }
    if (out.error) {
      setProblem({ tone: 'red', text: errorMessage(out.error, `${thing} ließ sich nicht übertragen.`) });
      return;
    }
    onClose();
  };

  const settled = problem?.tone === 'amber';
  return (
    <Modal
      title={`${verb} nach ${term.singular}`}
      onClose={onClose}
      size="lg"
      footer={
        settled ? (
          <Btn variant="primary" onClick={onClose}>
            Schließen
          </Btn>
        ) : (
          <>
            <span className="mr-auto self-center text-xs text-neutral-400">Rückgängig im Hinweis danach</span>
            <Btn variant="ghost" onClick={onClose}>
              Abbrechen
            </Btn>
            <Btn variant="primary" data-transfer-confirm disabled={busy || !dstPage || !srcPage} onClick={() => void confirm()}>
              {busy ? `${verb} …` : verb}
            </Btn>
          </>
        )
      }
    >
      <div className="space-y-4" data-transfer-dialog>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-neutral-50 px-3 py-2.5 text-sm">
          {what}
          <div className="inline-flex rounded-lg bg-white p-0.5 ring-1 ring-black/10" role="radiogroup">
            {(['copy', 'move'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                data-transfer-mode={m}
                disabled={settled}
                onClick={() => setMode(m)}
                className={`rounded-md px-3 py-1 text-xs font-medium ${mode === m ? 'bg-neutral-900 text-white' : 'text-neutral-600 hover:bg-neutral-100'}`}
              >
                {m === 'copy' ? 'Kopieren' : 'Verschieben'}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] gap-5">
          <div className="space-y-4">
            <DialogSection title={`In welche ${term.singular}`}>
              <div className="flex flex-col gap-1">
                {others.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    data-target-season={s.id}
                    onClick={() => {
                      setDst(s.id);
                      setPage(undefined);
                      setProblem(null);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-left text-sm ring-1 ${
                      s.id === dstId ? 'bg-neutral-900 text-white ring-neutral-900' : 'ring-neutral-200 hover:bg-neutral-50'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </DialogSection>

            {target.kind === 'page' && (
              <DialogSection title="Was mitkommt">
                {mode === 'copy' ? (
                  <div>
                    <Check tag="subpages" on={inc.subpages} onChange={(v) => setInc({ ...inc, subpages: v })} disabled={subtree.length < 2}>
                      Unterseiten
                    </Check>
                    <Check tag="texts" on={inc.texts} onChange={(v) => setInc({ ...inc, texts: v })} hint={counts.texts ? undefined : 'keine'}>
                      Texte
                    </Check>
                    <Check tag="contacts" on={inc.contacts} onChange={(v) => setInc({ ...inc, contacts: v })} hint={counts.contacts}>
                      Kontakte
                    </Check>
                    <Check tag="links" on={inc.links} onChange={(v) => setInc({ ...inc, links: v })} hint={counts.links}>
                      Dokumente
                    </Check>
                    <Check
                      tag="openTasks"
                      on={inc.openTasks}
                      onChange={(v) => setInc({ ...inc, openTasks: v })}
                      hint={`${counts.openTasks} · als offene Liste, ohne Fälligkeit`}
                    >
                      Offene Aufgaben
                    </Check>
                    <p className="mt-1.5 text-xs text-neutral-400">Erledigte Aufgaben und Termine bleiben in {src?.label}.</p>
                  </div>
                ) : (
                  <p className="text-sm text-neutral-600">Alles zieht mit um — Unterseiten, alle Aufgaben, Termine, Kontakte, Dokumente.</p>
                )}
              </DialogSection>
            )}
          </div>

          <DialogSection title={target.kind === 'page' ? 'Unter welche Seite' : 'Auf welche Seite'}>
            {dstError ? (
              <Notice tone="red">{errorMessage(dstError, `${dst?.label ?? 'Diese Saison'} lässt sich nicht lesen.`)}</Notice>
            ) : !dstTree ? (
              <Spinner />
            ) : (
              <PageTreePicker key={dstId} tree={dstTree} selected={dstPageId} onSelect={setPage} />
            )}
          </DialogSection>
        </div>

        <div className="space-y-1.5">
          {missing.map((t) => (
            <Notice key={t.id} data-type-notice={t.id}>
              <span>{t.icon}</span>
              <span>
                Typ <b>„{t.name}“</b> wird in {dst?.label} angelegt — mit seiner Vorlage.
              </span>
            </Notice>
          ))}
          {needsBereich && itemKind && (
            <Notice data-bereich-notice>
              <span>
                Bereich <b>„{ITEM[itemKind].bereichLabel}“</b> wird auf „{dstPage?.name}“ angelegt — die Seite zeigt noch keine{' '}
                {ITEM[itemKind].bereichLabel}.
              </span>
            </Notice>
          )}
          {besides && target.kind === 'bereich' && (
            <Notice data-bereich-notice>
              <span>
                „{dstPage?.name}“ hat schon einen Bereich dieser Art — „{target.title}“ kommt als eigener Bereich daneben, mit seinen Einträgen.
              </span>
            </Notice>
          )}
          {twin !== undefined && mode === 'copy' && (
            <Notice tone="amber" data-twin-notice>
              <span>
                In {dst?.label} gibt es schon „{srcPage?.name}“ — die Kopie kommt als eigene Seite daneben, nichts wird zusammengeführt.
              </span>
            </Notice>
          )}
          {problem && (
            <Notice tone={problem.tone} data-transfer-problem={problem.tone}>
              <span>{problem.text}</span>
            </Notice>
          )}
        </div>

        <p className="border-t border-neutral-100 pt-3 text-sm text-neutral-600" data-summary>
          {summary}
        </p>
      </div>
    </Modal>
  );
}

/** The names behind the ids a transfer created in the target, read back from there. */
async function createdNames(season: ID, typeIds: readonly ID[], columnIds: readonly ID[]): Promise<string> {
  if (!typeIds.length && !columnIds.length) return '';
  try {
    const [types, columns] = await Promise.all([
      typeIds.length ? inSeason(season).types() : Promise.resolve([]),
      columnIds.length ? inSeason(season).columns() : Promise.resolve([]),
    ]);
    return createdNote(
      types.filter((t) => typeIds.includes(t.id)).map((t) => t.name),
      columns.filter((c) => columnIds.includes(c.id)).map((c) => c.name),
    );
  } catch {
    // The transfer stands either way; the toast just says less.
    return '';
  }
}

/** The Bereich header's „nach Saison …", shown on hover — only for a Bereich that holds rows. */
export function BereichTransferButton({ pageId, b, title }: { pageId: ID | null; b: { key: string; kind: BereichKind }; title: string }) {
  const term = useSeasonTerm();
  const others = useHasOtherSeasons();
  if (pageId === null || !others || !TRANSFERABLE_BEREICHE.includes(b.kind)) return null;
  return (
    <IconButton
      size="sm"
      title={`Bereich in andere ${term.singular} kopieren oder verschieben…`}
      aria-label={`Bereich „${title}“ in andere ${term.singular} kopieren oder verschieben`}
      data-bereich-transfer={b.key}
      // Zero-width until wanted, not just invisible: a narrow Bereich's title needs the room.
      className="w-0! overflow-hidden opacity-0 group-hover/frame:w-7! group-hover/frame:opacity-100 focus-visible:w-7! focus-visible:opacity-100"
      onClick={() => openTransfer({ kind: 'bereich', pageId, key: b.key, title, bereichKind: b.kind })}
    >
      <SeasonIcon className="h-4 w-4" />
    </IconButton>
  );
}
