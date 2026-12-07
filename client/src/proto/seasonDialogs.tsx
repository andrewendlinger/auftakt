/**
 * Seasons without starting from scratch: „Neue Saison…" takes the setup (types, templates, task
 * statuses, categories, columns) and a chosen set of pages from an existing season, and
 * „Kopieren / Verschieben nach Saison…" carries a page, a Bereich or one item over — the same
 * dialog a drop from another window opens.
 *
 * Both say what will happen before it happens: a summary line, a notice for every type the target
 * season lacks and will get, and what stays behind.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { PageTreeList } from './dialogs';
import {
  bereichOfKind,
  bereichTitle,
  findBereich,
  findItem,
  ITEM_META,
  itemLabel,
  KINDS,
  layoutOf,
  pageById,
  rootPage,
  subtree,
  treeOrder,
  typeById,
  type ID,
  type Page,
  type Season,
} from './model';
import { createSeason, navigate, transferToSeason, useProto } from './store';
import { countContent, DEFAULT_INCLUDE, matchingParent, typeMapping, type Include, type Target } from './transfer';
import { Btn, Modal, TypeIcon } from './ui';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Check({ on, onChange, children, hint, tag, disabled }: { on: boolean; onChange: (v: boolean) => void; children: ReactNode; hint?: ReactNode; tag: string; disabled?: boolean }) {
  return (
    <label className={`flex items-start gap-2 py-0.5 text-sm ${disabled ? 'text-neutral-400' : 'text-neutral-700'}`}>
      <input
        type="checkbox"
        checked={on}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        data-include={tag}
        className="mt-0.5 h-4 w-4 accent-neutral-800"
      />
      <span>
        {children}
        {hint && <span className="ml-1.5 text-xs text-neutral-400">{hint}</span>}
      </span>
    </label>
  );
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">{title}</div>
      {children}
    </div>
  );
}

function Notice({ children, tone = 'sky', ...rest }: { children: ReactNode; tone?: 'sky' | 'amber' } & Record<`data-${string}`, unknown>) {
  return (
    <div
      {...rest}
      className={`flex items-start gap-2 rounded-lg px-3 py-2 text-sm ${tone === 'sky' ? 'bg-sky-50 text-sky-900' : 'bg-amber-50 text-amber-900'}`}
    >
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- Kopieren / Verschieben nach Saison

export function TransferDialog({
  target,
  initialMode,
  initialSeason,
  initialPage,
  viaDrop,
  onClose,
}: {
  target: Target;
  initialMode: 'copy' | 'move';
  initialSeason?: ID;
  initialPage?: ID;
  viaDrop?: boolean;
  onClose: () => void;
}) {
  const st = useProto();
  const src = st.seasons[target.seasonId];
  const others = st.seasonOrder.filter((id) => id !== target.seasonId);
  const [mode, setMode] = useState(initialMode);
  const [dstId, setDstId] = useState<ID>(initialSeason ?? others[0] ?? '');
  const dst = st.seasons[dstId];
  const srcPage = src && (target.kind === 'page' ? pageById(src, target.id) : target.kind === 'bereich' ? pageById(src, target.pageId) : undefined);
  const item = src && target.kind !== 'page' && target.kind !== 'bereich' ? findItem(src, target.kind, target.id) : undefined;
  const itemPage = src && item ? pageById(src, item.pageId) : undefined;
  const defaultParent = (d: Season | undefined) =>
    d ? (target.kind === 'page' && srcPage ? matchingParent(src!, d, srcPage) : rootPage(d).id) : '';
  const [dstPageId, setDstPageId] = useState<ID>(initialPage ?? defaultParent(dst));
  const [inc, setInc] = useState<Include>(DEFAULT_INCLUDE);

  if (!src || !dst) return null;
  const dstPage = pageById(dst, dstPageId) ?? rootPage(dst);

  // What travels.
  const pages: Page[] =
    target.kind === 'page' && srcPage ? (mode === 'move' || inc.subpages ? subtree(src, srcPage.id) : [srcPage]) : [];
  const counts = countContent(src, new Set(pages.map((p) => p.id)));
  const { missing } = typeMapping(src, dst, pages.map((p) => p.typeId));
  const bereich = target.kind === 'bereich' && srcPage ? findBereich(layoutOf(src, srcPage), target.id)?.b : undefined;
  const twin = target.kind === 'page' && srcPage ? dst.pages.find((p) => p.name === srcPage.name && p.typeId === srcPage.typeId) : undefined;
  const itemKind = target.kind !== 'page' && target.kind !== 'bereich' ? target.kind : null;
  const needsBereich = itemKind ? !bereichOfKind(layoutOf(dst, dstPage), ITEM_META[itemKind].bereich) : false;
  // A Bereich travels as itself; one of the same kind already on the target page stays beside it.
  const besides = bereich && ['aufgaben', 'termine', 'kontakte', 'links'].includes(bereich.kind) ? bereichOfKind(layoutOf(dst, dstPage), bereich.kind) : undefined;

  let what: ReactNode = null;
  if (target.kind === 'page' && srcPage) {
    const t = typeById(src, srcPage.typeId);
    const below = subtree(src, srcPage.id).length - 1;
    what = (
      <span className="inline-flex items-center gap-2">
        <TypeIcon icon={t.icon} color={t.color} size="sm" />
        <b className="text-neutral-800">{srcPage.name}</b>
        {below > 0 && <span className="text-neutral-500">mit {plural(below, 'Unterseite', 'Unterseiten')}</span>}
      </span>
    );
  } else if (bereich && srcPage) {
    what = (
      <span>
        Bereich <b className="text-neutral-800">„{bereichTitle(src, bereich)}"</b> <span className="text-neutral-500">von „{srcPage.name}"</span>
      </span>
    );
  } else if (item && itemKind && itemPage) {
    what = (
      <span>
        {ITEM_META[itemKind].label} <b className="text-neutral-800">„{itemLabel(itemKind, item)}"</b>{' '}
        <span className="text-neutral-500">von „{itemPage.name}"</span>
      </span>
    );
  }

  const verb = mode === 'copy' ? 'Kopieren' : 'Verschieben';
  let summary: string;
  if (target.kind === 'page') {
    if (mode === 'move') {
      summary = `${plural(pages.length, 'Seite', 'Seiten')} ziehen mit allem um: ${plural(counts.openTasks + counts.doneTasks, 'Aufgabe', 'Aufgaben')}, ${plural(counts.events, 'Termin', 'Termine')}, ${plural(counts.contacts, 'Kontakt', 'Kontakte')}, ${plural(counts.links, 'Dokument', 'Dokumente')}. In ${src.label} bleibt nichts davon.`;
    } else {
      const parts = [
        inc.texts && counts.texts ? 'Texte' : null,
        inc.contacts && counts.contacts ? plural(counts.contacts, 'Kontakt', 'Kontakte') : null,
        inc.links && counts.links ? plural(counts.links, 'Dokument', 'Dokumente') : null,
        inc.openTasks && counts.openTasks ? plural(counts.openTasks, 'offene Aufgabe', 'offene Aufgaben') : null,
      ].filter(Boolean);
      summary = `${plural(pages.length, 'Seite', 'Seiten')} nach ${dst.label} › ${dstPage.name}${parts.length ? ` mit ${parts.join(', ')}` : ', ohne Inhalte'}.`;
    }
  } else {
    summary = `${verb === 'Kopieren' ? 'Eine Kopie kommt' : 'Es kommt'} nach ${dst.label} › ${dstPage.name}${mode === 'move' ? `; in ${src.label} ist es danach weg` : ''}.`;
  }

  return (
    <Modal
      title={viaDrop ? `Nach ${dst.label} übernehmen` : `${verb} nach Saison`}
      onClose={onClose}
      width="max-w-2xl"
      footer={
        <>
          <span className="mr-auto self-center text-xs text-neutral-400">Rückgängig im Hinweis danach</span>
          <Btn variant="ghost" onClick={onClose}>
            Abbrechen
          </Btn>
          <Btn
            variant="primary"
            data-transfer-confirm
            onClick={() => {
              if (transferToSeason(target, mode, dst.id, dstPage.id, inc)) onClose();
            }}
          >
            {verb}
          </Btn>
        </>
      }
    >
      <div className="space-y-4" data-transfer-dialog>
        {viaDrop && <p className="-mt-1 text-sm text-neutral-500">Aus dem Fenster von {src.label} hierher gezogen.</p>}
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
            <Section title="In welche Saison">
              <div className="flex flex-col gap-1">
                {others.map((sid) => {
                  const s = st.seasons[sid]!;
                  return (
                    <button
                      key={sid}
                      type="button"
                      data-target-season={sid}
                      onClick={() => {
                        setDstId(sid);
                        setDstPageId(defaultParent(s));
                      }}
                      className={`flex items-center justify-between rounded-lg px-3 py-1.5 text-left text-sm ring-1 ${
                        sid === dstId ? 'bg-neutral-900 text-white ring-neutral-900' : 'ring-neutral-200 hover:bg-neutral-50'
                      }`}
                    >
                      {s.label}
                      <span className={`text-xs ${sid === dstId ? 'text-white/60' : 'text-neutral-400'}`}>{plural(s.pages.length, 'Seite', 'Seiten')}</span>
                    </button>
                  );
                })}
              </div>
            </Section>

            {target.kind === 'page' && (
              <Section title={mode === 'copy' ? 'Was mitkommt' : 'Was mitkommt'}>
                {mode === 'copy' ? (
                  <div>
                    <Check tag="subpages" on={inc.subpages} onChange={(v) => setInc({ ...inc, subpages: v })} disabled={subtree(src, srcPage!.id).length < 2}>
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
                    <p className="mt-1.5 text-xs text-neutral-400">Erledigte Aufgaben und Termine bleiben in {src.label}.</p>
                  </div>
                ) : (
                  <p className="text-sm text-neutral-600">Alles zieht mit um — Unterseiten, alle Aufgaben, Termine, Kontakte, Dokumente.</p>
                )}
              </Section>
            )}
          </div>

          <Section title={target.kind === 'page' ? 'Unter welche Seite' : 'Auf welche Seite'}>
            <PageTreeList key={dst.id} season={dst} selected={dstPage.id} onSelect={setDstPageId} disabledReason={() => null} autoFocus={false} maxHeight={250} />
          </Section>
        </div>

        <div className="space-y-1.5">
          {missing.map((t) => (
            <Notice key={t.id} data-type-notice={t.id}>
              <span>{t.icon}</span>
              <span>
                Typ <b>„{t.name}"</b> wird in {dst.label} angelegt — mit seiner Vorlage ({plural(t.template.length, 'Bereich', 'Bereiche')}).
              </span>
            </Notice>
          ))}
          {needsBereich && itemKind && (
            <Notice data-bereich-notice>
              Bereich <b>„{KINDS[ITEM_META[itemKind].bereich].label}"</b> wird auf „{dstPage.name}" angelegt — die Seite zeigt noch keine{' '}
              {ITEM_META[itemKind].plural}.
            </Notice>
          )}
          {besides && bereich && (
            <Notice data-bereich-notice>
              „{dstPage.name}" hat schon „{bereichTitle(dst, besides)}" — „{bereichTitle(src, bereich)}" kommt als eigener Bereich daneben, mit seinen Einträgen.
            </Notice>
          )}
          {twin && mode === 'copy' && (
            <Notice tone="amber" data-twin-notice>
              In {dst.label} gibt es schon „{twin.name}" — die Kopie kommt als eigene Seite daneben, nichts wird zusammengeführt.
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

// ---------------------------------------------------------------- Neue Saison

function nextLabel(labels: string[]): string {
  const years = labels.map((l) => /(\d{4})/.exec(l)?.[1]).filter(Boolean).map(Number);
  const base = labels.find((l) => /\d{4}/.test(l))?.replace(/\s*\(.*\)\s*$/, '').replace(/\d{4}/, '#') ?? 'Saison #';
  return base.replace('#', String(years.length ? Math.max(...years) + 1 : new Date().getFullYear() + 1));
}

export function NewSeasonDialog({ from, onClose }: { from: ID; onClose: () => void }) {
  const st = useProto();
  const [label, setLabel] = useState(() => nextLabel(st.seasonOrder.map((id) => st.seasons[id]!.label)));
  const [period, setPeriod] = useState('');
  const [setupOn, setSetupOn] = useState(true);
  const [srcId, setSrcId] = useState<ID>(from);
  const src = st.seasons[srcId]!;
  const [pagesOn, setPagesOn] = useState(true);
  const defaults = (s: Season) => new Set(s.pages.filter((p) => p.typeId === 'kuenstler').map((p) => p.id));
  const [selected, setSelected] = useState<Set<ID>>(() => defaults(src));
  const [inc, setInc] = useState<Include>(DEFAULT_INCLUDE);
  const tree = useMemo(() => treeOrder(src).slice(1), [src]);

  const chosen = pagesOn ? tree.filter((r) => selected.has(r.page.id)).map((r) => r.page) : [];
  const counts = countContent(src, new Set(chosen.map((p) => p.id)));
  const byType = new Map<ID, number>();
  for (const p of chosen) byType.set(p.typeId, (byType.get(p.typeId) ?? 0) + 1);
  const taken = st.seasonOrder.some((id) => st.seasons[id]!.label.trim().toLowerCase() === label.trim().toLowerCase());
  const ok = label.trim().length > 0 && !taken;

  const setupLine = setupOn
    ? `Einrichtung aus ${src.label}: ${plural(src.types.length, 'Typ', 'Typen')} mit Vorlagen, ${plural(src.setup.statuses.length, 'Status', 'Status')}, ${plural(
        src.setup.categories.length,
        'Kategorie',
        'Kategorien',
      )}, ${plural(src.setup.columns.length, 'Zusatzspalte', 'Zusatzspalten')}`
    : 'Grundeinrichtung: Festival, Künstler, Projekt mit den Standard-Vorlagen';
  const contentParts = [
    inc.texts && counts.texts ? 'Text' : null,
    inc.contacts && counts.contacts ? 'Kontakten' : null,
    inc.links && counts.links ? 'Dokumenten' : null,
    inc.openTasks && counts.openTasks ? plural(counts.openTasks, 'offener Aufgabe', 'offenen Aufgaben') : null,
  ].filter(Boolean);
  const pagesLine = chosen.length
    ? `${plural(chosen.length, 'Seite', 'Seiten')} (${[...byType]
        .map(([tid, n]) => `${n} ${n === 1 ? typeById(src, tid).name : typeById(src, tid).plural}`)
        .join(', ')})${contentParts.length ? ` mit ${contentParts.join(', ')}` : ''}${inc.openTasks ? '' : ', ohne Aufgaben'}`
    : 'nur die Festivalseite';

  const quick = (ids: ID[]) => setSelected(new Set(ids));
  const orphan = (p: Page) => {
    let a = pageById(src, p.parentId);
    while (a && a.parentId !== null) {
      if (selected.has(a.id)) return false;
      a = pageById(src, a.parentId);
    }
    return pageById(src, p.parentId)?.parentId !== null;
  };

  return (
    <Modal
      title="Neue Saison"
      onClose={onClose}
      width="max-w-3xl"
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Abbrechen
          </Btn>
          <Btn
            variant="primary"
            disabled={!ok}
            data-create-season
            onClick={() => {
              const { seasonId, rootId } = createSeason({
                label: label.trim(),
                period: period.trim(),
                setupFrom: setupOn ? src.id : null,
                pagesFrom: chosen.length ? { seasonId: src.id, selected: chosen.map((p) => p.id), include: inc } : null,
              });
              onClose();
              navigate(seasonId, rootId);
            }}
          >
            Anlegen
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
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              data-season-name
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
            {taken && <span className="mt-1 block text-xs text-red-600">Diese Saison gibt es schon.</span>}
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
            <input type="checkbox" checked={setupOn} onChange={(e) => setSetupOn(e.target.checked)} data-setup-toggle className="h-4 w-4 accent-neutral-800" />
            Einrichtung übernehmen von
            <select
              value={srcId}
              data-setup-from
              onChange={(e) => {
                const s = st.seasons[e.target.value]!;
                setSrcId(s.id);
                setSelected(defaults(s));
              }}
              className="rounded-lg border border-neutral-200 bg-white px-2 py-1 text-sm font-normal"
            >
              {st.seasonOrder.map((id) => (
                <option key={id} value={id}>
                  {st.seasons[id]!.label}
                </option>
              ))}
            </select>
          </label>
          <div className={`mt-2.5 space-y-1.5 pl-6 text-xs ${setupOn ? 'text-neutral-600' : 'text-neutral-300'}`} data-setup-preview>
            <div className="flex flex-wrap items-center gap-1">
              <span className="w-24 shrink-0 text-neutral-400">Typen & Vorlagen</span>
              {src.types.map((t) => (
                <span key={t.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 ring-1 ring-black/5">
                  {t.icon} {t.name}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <span className="w-24 shrink-0 text-neutral-400">Status</span>
              {src.setup.statuses.map((x) => (
                <span key={x.id} className={`rounded-full px-2 py-0.5 ${setupOn ? x.cls : ''}`}>
                  {x.label}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <span className="w-24 shrink-0 text-neutral-400">Kategorien</span>
              {src.setup.categories.length ? src.setup.categories.map((c) => <span key={c} className="rounded-full bg-white px-2 py-0.5 ring-1 ring-black/5">{c}</span>) : '—'}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <span className="w-24 shrink-0 text-neutral-400">Spalten</span>
              {src.setup.columns.length ? src.setup.columns.map((c) => <span key={c.id} className="rounded-full bg-white px-2 py-0.5 ring-1 ring-black/5">{c.label} · {c.kind}</span>) : '—'}
            </div>
          </div>
        </div>

        <div>
          <div className="mb-2 flex flex-wrap items-center gap-3 text-sm">
            <span className="font-medium text-neutral-800">Seiten übernehmen aus {src.label}</span>
            <label className="inline-flex items-center gap-1.5">
              <input type="radio" checked={!pagesOn} onChange={() => setPagesOn(false)} data-pages-mode="none" className="accent-neutral-800" /> keine
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="radio" checked={pagesOn} onChange={() => setPagesOn(true)} data-pages-mode="pick" className="accent-neutral-800" /> auswählen
            </label>
          </div>
          {pagesOn && (
            <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-5">
              <div>
                <div className="mb-1.5 flex gap-1 text-xs">
                  <button type="button" className="rounded-md bg-neutral-100 px-2 py-0.5 hover:bg-neutral-200" onClick={() => setSelected(defaults(src))}>
                    Alle Künstler
                  </button>
                  <button type="button" className="rounded-md bg-neutral-100 px-2 py-0.5 hover:bg-neutral-200" onClick={() => quick(tree.map((r) => r.page.id))}>
                    Alle
                  </button>
                  <button type="button" className="rounded-md bg-neutral-100 px-2 py-0.5 hover:bg-neutral-200" onClick={() => quick([])}>
                    Keine
                  </button>
                </div>
                <div className="proto-scroll max-h-64 overflow-y-auto rounded-lg border border-neutral-100 p-1" data-season-pages>
                  {tree.length === 0 && <div className="px-2 py-3 text-sm text-neutral-400">{src.label} hat noch keine Seiten.</div>}
                  {tree.map(({ page, depth }) => {
                    const t = typeById(src, page.typeId);
                    const on = selected.has(page.id);
                    return (
                      <label key={page.id} className="flex items-center gap-2 rounded-md py-0.5 pr-2 text-sm hover:bg-neutral-50" style={{ paddingLeft: 4 + (depth - 1) * 16 }}>
                        <input
                          type="checkbox"
                          checked={on}
                          data-season-page={page.id}
                          onChange={(e) => {
                            const next = new Set(selected);
                            if (e.target.checked) next.add(page.id);
                            else next.delete(page.id);
                            setSelected(next);
                          }}
                          className="h-3.5 w-3.5 accent-neutral-800"
                        />
                        <span className="text-xs leading-none">{t.icon}</span>
                        <span className={`min-w-0 flex-1 truncate ${on ? 'text-neutral-800' : 'text-neutral-500'}`}>{page.name}</span>
                        {on && orphan(page) && <span className="shrink-0 text-[10px] text-sky-700">→ direkt unter dem Festival</span>}
                      </label>
                    );
                  })}
                </div>
              </div>
              <div>
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Was mitkommt</div>
                <Check tag="texts" on={inc.texts} onChange={(v) => setInc({ ...inc, texts: v })} hint={'Notizen, „Technik & Ablauf" …'}>
                  Text
                </Check>
                <Check tag="contacts" on={inc.contacts} onChange={(v) => setInc({ ...inc, contacts: v })} hint={counts.contacts}>
                  Kontakte
                </Check>
                <Check tag="links" on={inc.links} onChange={(v) => setInc({ ...inc, links: v })} hint={counts.links}>
                  Dokumente
                </Check>
                <Check tag="openTasks" on={inc.openTasks} onChange={(v) => setInc({ ...inc, openTasks: v })} hint={`${counts.openTasks} · als offene Liste, ohne Fälligkeit`}>
                  Offene Aufgaben
                </Check>
                <Check tag="doneTasks" on={false} onChange={() => undefined} disabled hint="bleiben immer in ihrer Saison">
                  Erledigte Aufgaben
                </Check>
                <p className="mt-1.5 text-xs text-neutral-400">Termine bleiben in {src.label} — sie gehören zu deren Datum.</p>
              </div>
            </div>
          )}
        </div>

        <p className="border-t border-neutral-100 pt-3 text-sm text-neutral-600" data-summary>
          <b className="text-neutral-800">„{label.trim() || '…'}"</b> · {setupLine} · {pagesLine}.
        </p>
      </div>
    </Modal>
  );
}

/** Small helper for the transfer dialog's item/Bereich label. */
export function targetLabel(s: Season, t: Target): string {
  if (t.kind === 'page') return pageById(s, t.id)?.name ?? '';
  if (t.kind === 'bereich') {
    const p = pageById(s, t.pageId);
    const b = p && findBereich(layoutOf(s, p), t.id)?.b;
    return b ? bereichTitle(s, b) : '';
  }
  const item = findItem(s, t.kind, t.id);
  return item ? itemLabel(t.kind, item) : '';
}
