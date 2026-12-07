import { useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import { DEFAULT_INCLUDE, parseColumnOptions, type CustomColumnOption, type ID, type SeasonCreate, type TransferInclude } from '../api/types';
import { normalizeEventTypeOptions, normalizeSelectOptions } from '../lib/selectOptions';
import { contrastText } from '../lib/colors';
import { switchSeason } from '../lib/season';
import { copyErrorText, countContent, includeText, nextSeasonLabel, plural, rehomedPicks, setupSummary } from '../lib/transfer';
import type { PageTree } from '../lib/pageTree';
import {
  useCurrentSeasonId,
  useGuardedAction,
  useInvalidateAll,
  useSeasonContent,
  useSeasonSetup,
  useSeasons,
  useSeasonTerm,
  useSeasonTree,
} from '../hooks';
import { Modal } from './fields';
import { Btn, ErrorState } from './ui';
import { Check, DialogSection, Notice, treeRows } from './season/parts';

type PageInclude = Omit<TransferInclude, 'subpages'>;

/** The pages „Neue Saison" ticks to begin with: every Künstler, as the approved mockup does. */
function defaultPicks(tree: PageTree | undefined): Set<ID> {
  if (!tree) return new Set();
  return new Set([...tree.byId.values()].filter((p) => tree.types.get(p.type_id)?.key === 'kuenstler').map((p) => p.id));
}

/**
 * „Neue Saison" (SPEC §4): a name and a Zeitraum, the setup of an existing season (on by default,
 * from this window's), and pages picked there with what comes along. Termine and done tasks never
 * come — they belong to their season's dates. On success the window switches to the new season;
 * a copy that failed after the season was made is said here, with the choice to go there anyway.
 */
export function NewSeasonDialog({ onClose }: { onClose: () => void }) {
  const { data: registry } = useSeasons();
  const currentId = useCurrentSeasonId();
  const term = useSeasonTerm();
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const seasons = useMemo(() => registry?.seasons ?? [], [registry]);

  const suggested = useMemo(() => nextSeasonLabel(seasons.map((s) => s.label)), [seasons]);
  const [label, setLabel] = useState<string | null>(null);
  const name = label ?? suggested;
  const [period, setPeriod] = useState('');
  const [setupOn, setSetupOn] = useState(true);
  const [pickedSource, setSource] = useState<ID | undefined>(undefined);
  const srcId = pickedSource ?? currentId;
  const src = seasons.find((s) => s.id === srcId);
  const [pagesOn, setPagesOn] = useState(true);
  const [picked, setPicked] = useState<Set<ID> | null>(null);
  const [inc, setInc] = useState<PageInclude>(DEFAULT_INCLUDE);
  const [failed, setFailed] = useState<{ id: ID; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // A ref, not the `busy` state: Enter auto-repeats faster than a re-render (SHL-08).
  const busyRef = useRef(false);

  const { tree, error: treeError } = useSeasonTree(srcId);
  const setup = useSeasonSetup(srcId);
  const content = useSeasonContent(srcId, pagesOn);
  const rows = useMemo(() => (tree ? treeRows(tree) : []), [tree]);
  const selected = picked ?? defaultPicks(tree);
  const chosen = pagesOn ? rows.filter((r) => selected.has(r.page.id)).map((r) => r.page) : [];
  const counts = countContent(new Set(chosen.map((p) => p.id)), content.rows, content.columns);
  const rehomed = tree ? rehomedPicks(tree, selected) : new Set<ID>();

  const taken = seasons.some((s) => s.label.trim().toLowerCase() === name.trim().toLowerCase());
  // The picks are read off the tree: before it is there, „Anlegen" would post no pages at all.
  const pagesReady = !pagesOn || (!!tree && !treeError);
  const ok = name.trim().length > 0 && !taken && srcId !== undefined && pagesReady && !busy;

  // What `setup_from` carries (the server's `copySetup` and `SETUP_SETTINGS`), each under the
  // name Einstellungen gives it. `event_window_days` goes too, but nothing in the app shows it.
  const types = [...(setup.types ?? [])].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const statusCol = setup.columns?.find((c) => c.kind === 'builtin' && c.key === 'status');
  const statuses = parseColumnOptions(statusCol?.options);
  const pageStatuses = normalizeSelectOptions(setup.settings?.page_statuses);
  const eventTypes = normalizeEventTypeOptions(setup.settings?.event_types);
  const linkCategories = normalizeSelectOptions(setup.settings?.link_categories);
  const customCols = (setup.columns ?? []).filter((c) => c.kind === 'custom');
  const renamed = (setup.settings?.labels ?? []).length > 0;
  const kuenstler = types.find((t) => t.key === 'kuenstler');

  const byType = new Map<ID, number>();
  for (const p of chosen) byType.set(p.type_id, (byType.get(p.type_id) ?? 0) + 1);
  const setupLine = setupOn
    ? setupSummary(src?.label ?? '…', {
        types: types.length,
        taskStatuses: statuses.length,
        pageStatuses: pageStatuses.length,
        eventTypes: eventTypes.length,
        linkCategories: linkCategories.length,
        columns: customCols.length,
      })
    : 'Grundeinrichtung: Festival, Künstler, Projekt mit den Standard-Vorlagen';
  const what = includeText(inc, counts);
  const pagesLine = !pagesReady
    ? 'Seiten werden geladen …'
    : chosen.length
    ? `${plural(chosen.length, 'Seite', 'Seiten')} (${[...byType]
        .map(([tid, n]) => {
          const t = tree?.types.get(tid);
          return `${n} ${n === 1 ? (t?.name ?? '') : (t?.plural ?? '')}`;
        })
        .join(', ')})${what ? ` mit ${what}` : ''}`
    : 'nur die Festivalseite';

  const create = async () => {
    if (!ok || busyRef.current || srcId === undefined) return;
    busyRef.current = true;
    setBusy(true);
    const body: SeasonCreate = {
      label: name.trim(),
      ...(period.trim() ? { period: period.trim() } : {}),
      ...(setupOn ? { setup_from: srcId } : {}),
      ...(chosen.length ? { pages_from: { season: srcId, page_ids: chosen.map((p) => p.id), include: inc } } : {}),
    };
    let made: Awaited<ReturnType<typeof api.createSeason>> | undefined;
    const done = await guard(`${term.singular} konnte nicht angelegt werden.`, async () => {
      made = await api.createSeason(body);
    });
    busyRef.current = false;
    setBusy(false);
    if (!done || !made) return;
    if (made.copyError) {
      await invalidate();
      setFailed({ id: made.id, text: copyErrorText(made.label, made.copyStep, made.copyError) });
      return;
    }
    await switchSeason(made.id);
  };

  if (failed) {
    return (
      <Modal
        title={`${term.singular} angelegt — mit Fehler`}
        onClose={onClose}
        footer={
          <>
            <Btn onClick={onClose}>Hier bleiben</Btn>
            <Btn variant="primary" data-switch-new-season onClick={() => void switchSeason(failed.id)}>
              Zur neuen {term.singular} wechseln
            </Btn>
          </>
        }
      >
        <Notice tone="amber" data-copy-error>
          {failed.text}
        </Notice>
        <p className="mt-3 text-sm text-neutral-500">
          Was fehlt, lässt sich mit „Kopieren nach {term.singular}…“ auf den einzelnen Seiten nachholen.
        </p>
      </Modal>
    );
  }

  return (
    <Modal
      title={`${term.singular} anlegen`}
      onClose={onClose}
      size="lg"
      dirty={label !== null || period !== ''}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Abbrechen
          </Btn>
          <Btn variant="primary" disabled={!ok} data-create-season onClick={() => void create()}>
            {busy ? 'Wird angelegt …' : 'Anlegen & wechseln'}
          </Btn>
        </>
      }
    >
      <div className="space-y-5" data-new-season-dialog>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">Name</span>
            <input
              autoFocus
              value={name}
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void create();
              }}
              data-season-name
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
            {taken && <span className="mt-1 block text-xs text-red-600">Diese {term.singular} gibt es schon.</span>}
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">Zeitraum</span>
            <input
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              placeholder="z. B. 9.–18. Juli"
              data-season-period
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
          </label>
        </div>

        <div className="rounded-xl bg-neutral-50 p-3.5">
          <label className="flex flex-wrap items-center gap-2 text-sm font-medium text-neutral-800">
            <input
              type="checkbox"
              checked={setupOn}
              onChange={(e) => setSetupOn(e.target.checked)}
              data-setup-toggle
              className="h-4 w-4 accent-neutral-800"
            />
            Einrichtung übernehmen von
            <select
              value={srcId ?? ''}
              data-setup-from
              onChange={(e) => {
                setSource(Number(e.target.value));
                setPicked(null);
              }}
              className="rounded-lg border border-neutral-200 bg-white px-2 py-1 text-sm font-normal"
            >
              {seasons.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <div className={`mt-2.5 space-y-1.5 pl-6 text-xs ${setupOn ? 'text-neutral-600' : 'text-neutral-300'}`} data-setup-preview>
            <PreviewRow label="Typen & Vorlagen">
              {types.map((t) => (
                <span key={t.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 ring-1 ring-black/5">
                  {t.icon} {t.name}
                </span>
              ))}
            </PreviewRow>
            <PreviewRow label="Aufgaben-Status">
              <Options options={statuses} on={setupOn} />
            </PreviewRow>
            <PreviewRow label="Seiten-Status">
              <Options options={pageStatuses} on={setupOn} />
            </PreviewRow>
            <PreviewRow label="Termin-Typen">
              <Options options={eventTypes} on={setupOn} />
            </PreviewRow>
            <PreviewRow label="Dokument-Kategorien">
              <Options options={linkCategories} on={setupOn} />
            </PreviewRow>
            <PreviewRow label="Aufgaben-Spalten">
              {customCols.length
                ? customCols.map((c) => (
                    <span key={c.id} className="rounded-full bg-white px-2 py-0.5 ring-1 ring-black/5">
                      {c.name}
                    </span>
                  ))
                : '—'}
            </PreviewRow>
            <PreviewRow label="Außerdem">
              <span>
                Aufgaben-Sortierung, Aufgaben-Übersicht, Namen und Auswahlwerte der Standardspalten
                {renamed ? ', umbenannte Überschriften' : ''}
              </span>
            </PreviewRow>
          </div>
        </div>

        <div>
          <div className="mb-2 flex flex-wrap items-center gap-3 text-sm">
            <span className="font-medium text-neutral-800">Seiten übernehmen aus {src?.label ?? '…'}</span>
            <label className="inline-flex items-center gap-1.5">
              <input type="radio" checked={!pagesOn} onChange={() => setPagesOn(false)} data-pages-mode="none" className="accent-neutral-800" />
              keine
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="radio" checked={pagesOn} onChange={() => setPagesOn(true)} data-pages-mode="pick" className="accent-neutral-800" />
              auswählen
            </label>
          </div>
          {pagesOn &&
            (treeError ? (
              <ErrorState
                title={`${src?.label ?? `Diese ${term.singular}`} lässt sich nicht lesen.`}
                hint={treeError instanceof Error ? treeError.message : undefined}
              />
            ) : !tree ? (
              <div className="rounded-lg border border-neutral-100 px-3 py-6 text-center text-sm text-neutral-400" data-season-pages-loading>
                Seiten aus {src?.label ?? '…'} werden geladen …
              </div>
            ) : (
              <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-5">
                <div>
                  <div className="mb-1.5 flex gap-1 text-xs">
                    {kuenstler && <QuickPick onClick={() => setPicked(defaultPicks(tree))}>Alle {kuenstler.plural}</QuickPick>}
                    <QuickPick onClick={() => setPicked(new Set(rows.map((r) => r.page.id)))}>Alle</QuickPick>
                    <QuickPick onClick={() => setPicked(new Set())}>Keine</QuickPick>
                  </div>
                  <div className="max-h-64 overflow-y-auto rounded-lg border border-neutral-100 p-1" data-season-pages>
                    {rows.length === 0 && <div className="px-2 py-3 text-sm text-neutral-400">{src?.label} hat noch keine Seiten.</div>}
                    {rows.map(({ page, depth }) => {
                      const t = tree.types.get(page.type_id);
                      const on = selected.has(page.id);
                      return (
                        <label
                          key={page.id}
                          className="flex items-center gap-2 rounded-md py-0.5 pr-2 text-sm hover:bg-neutral-50"
                          style={{ paddingLeft: 4 + (depth - 1) * 16 }}
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            data-season-page={page.id}
                            onChange={(e) => {
                              const next = new Set(selected);
                              if (e.target.checked) next.add(page.id);
                              else next.delete(page.id);
                              setPicked(next);
                            }}
                            className="h-3.5 w-3.5 accent-neutral-800"
                          />
                          <span className="text-xs leading-none">{page.icon || t?.icon}</span>
                          <span className={`min-w-0 flex-1 truncate ${on ? 'text-neutral-800' : 'text-neutral-500'}`}>{page.name}</span>
                          {on && rehomed.has(page.id) && (
                            <span className="shrink-0 text-[10px] text-sky-700" data-rehomed>
                              → direkt unter dem Festival
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
                <DialogSection title="Was mitkommt">
                  <Check tag="texts" on={inc.texts} onChange={(v) => setInc({ ...inc, texts: v })} hint={counts.texts || 'keine'}>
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
                  <Check tag="doneTasks" on={false} onChange={() => undefined} disabled hint="bleiben immer in ihrer Saison">
                    Erledigte Aufgaben
                  </Check>
                  <p className="mt-1.5 text-xs text-neutral-400">Termine bleiben in {src?.label} — sie gehören zu deren Datum.</p>
                </DialogSection>
              </div>
            ))}
        </div>

        <p className="border-t border-neutral-100 pt-3 text-sm text-neutral-600" data-summary>
          <b className="text-neutral-800">„{name.trim() || '…'}“</b> · {setupLine} · {pagesLine}.
        </p>
      </div>
    </Modal>
  );
}

function PreviewRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-1" data-setup-row={label}>
      <span className="w-36 shrink-0 text-neutral-400">{label}</span>
      {children}
    </div>
  );
}

/** An option list as its coloured chips — greyed with the setup unticked; „—" when empty. */
function Options({ options, on }: { options: CustomColumnOption[]; on: boolean }) {
  if (!options.length) return <>—</>;
  return (
    <>
      {options.map((o) => (
        <span
          key={o.value}
          className="rounded-full px-2 py-0.5 ring-1 ring-black/5"
          style={on && o.color ? { background: o.color, color: contrastText(o.color) } : { background: '#fff' }}
        >
          {o.label}
        </span>
      ))}
    </>
  );
}

function QuickPick({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="rounded-md bg-neutral-100 px-2 py-0.5 hover:bg-neutral-200" onClick={onClick}>
      {children}
    </button>
  );
}
