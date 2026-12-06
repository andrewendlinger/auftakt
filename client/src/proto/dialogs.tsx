/**
 * The mockup's dialogs: „+ Bereich" catalog, the „+ Seite" type picker, „Neuer Typ…", the
 * confirmation for „Als Vorlage für alle <Typ> übernehmen", and the searchable page picker behind
 * every „Verschieben nach…" / „Hier auch zeigen…".
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { withAlpha } from '../lib/colors';
import { PlusIcon } from '../components/icons';
import { KindIcon } from './bereiche';
import {
  KIND_ORDER,
  KINDS,
  pageById,
  pageColor,
  pathTo,
  treeOrder,
  typeById,
  type BereichKind,
  type ID,
  type Page,
  type Season,
} from './model';
import { Btn, CodeBadge, MenuItem, Modal, Popover, TypeIcon } from './ui';

// ---------------------------------------------------------------- + Bereich

export function Catalog({
  inGroup,
  onPick,
  onClose,
}: {
  inGroup: string | null;
  onPick: (kind: BereichKind) => void;
  onClose: () => void;
}) {
  const kinds = KIND_ORDER.filter((k) => !(inGroup && k === 'gruppe'));
  return (
    <Modal title={inGroup ? `Bereich in „${inGroup}" legen` : 'Bereich hinzufügen'} onClose={onClose} width="max-w-2xl">
      <p className="mb-3 text-sm text-neutral-500">
        {inGroup
          ? 'Eine Gruppe hält Bereiche nebeneinander in einem Kasten — eine Ebene tief, Gruppen lassen sich nicht ineinander legen.'
          : 'Jeder Bereich passt auf jede Seite. Er landet an der ersten freien Stelle im Raster — danach ziehst du ihn, wohin du willst.'}
      </p>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3" data-catalog>
        {kinds.map((k) => {
          const m = KINDS[k];
          return (
            <button
              key={k}
              type="button"
              data-catalog-kind={k}
              onClick={() => onPick(k)}
              className="group flex flex-col items-start gap-2 rounded-xl border border-neutral-200 p-3 text-left transition hover:-translate-y-px hover:border-neutral-400 hover:bg-neutral-50 hover:shadow-sm"
            >
              <div className="flex w-full items-center justify-between">
                <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-neutral-100 text-neutral-600 transition group-hover:bg-neutral-900 group-hover:text-white">
                  <KindIcon kind={k} />
                </span>
                <MiniSize w={m.w} />
              </div>
              <div>
                <div className="text-sm font-semibold text-neutral-800">{m.label}</div>
                <div className="mt-0.5 text-xs leading-snug text-neutral-500">{m.hint}</div>
              </div>
              {m.rollup && (
                <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-700">
                  {k === 'unterseiten' ? 'auch alle Ebenen' : 'inkl. Unterseiten möglich'}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </Modal>
  );
}

/** The start width as a tiny 12-column silhouette — the height follows the content. */
function MiniSize({ w }: { w: number }) {
  return (
    <span className="flex items-center gap-1.5 text-[10px] tabular-nums text-neutral-400" title={`Startbreite ${w} von 12 Spalten`}>
      <span className="relative h-2.5 w-12 rounded-sm bg-neutral-100">
        <span className="absolute inset-y-0 left-0 rounded-sm bg-neutral-300" style={{ width: `${(w / 12) * 100}%` }} />
      </span>
      {w}/12
    </span>
  );
}

// ---------------------------------------------------------------- + Seite

export function NewPageMenu({
  season,
  parentId,
  anchor,
  onPick,
  onNewType,
  onClose,
}: {
  season: Season;
  parentId: ID;
  anchor: DOMRect;
  onPick: (typeId: ID) => void;
  onNewType: () => void;
  onClose: () => void;
}) {
  const parent = pageById(season, parentId);
  return (
    <Popover anchor={anchor} onClose={onClose} width={290}>
      <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
        Neue Seite unter „{parent?.name}"
      </div>
      <div data-type-picker>
        {season.types.map((t) => (
          <button
            key={t.id}
            type="button"
            data-pick-type={t.id}
            onClick={() => onPick(t.id)}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm hover:bg-neutral-100"
          >
            <TypeIcon icon={t.icon} color={t.color} />
            <span className="flex-1 font-medium text-neutral-800">{t.name}</span>
            <span className="text-[11px] text-neutral-400">
              {t.template.length} {t.template.length === 1 ? 'Bereich' : 'Bereiche'}
            </span>
          </button>
        ))}
      </div>
      <div className="my-1 border-t border-neutral-100" />
      <MenuItem onClick={onNewType} hint="Eigener Name, Symbol, Farbe und Vorlage">
        <span className="inline-flex items-center gap-1.5 font-medium text-neutral-700">
          <PlusIcon className="h-3.5 w-3.5" /> Neuer Typ…
        </span>
      </MenuItem>
    </Popover>
  );
}

// ---------------------------------------------------------------- Neuer Typ

const EMOJIS = ['🏛️', '🤝', '🏨', '🚐', '🎟️', '📣', '🍽️', '🎨', '🎬', '🎻', '🎭', '🧑‍🤝‍🧑', '🌳', '💶', '🧰', '📦', '🎙️', '⭐'];
const COLORS = ['#b45309', '#c2410c', '#be123c', '#a21caf', '#6d28d9', '#1d4ed8', '#0369a1', '#0f766e', '#15803d', '#4d7c0f', '#525252'];

export function NewTypeDialog({
  season,
  onCreate,
  onClose,
}: {
  season: Season;
  onCreate: (t: { name: string; plural: string; icon: string; color: string }, templateFrom: ID | null) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [plural, setPlural] = useState('');
  const [icon, setIcon] = useState('🏛️');
  const [color, setColor] = useState(COLORS[3]!);
  const [from, setFrom] = useState<ID | null>(null);
  const clean = name.trim();
  const taken = season.types.some((t) => t.name.toLowerCase() === clean.toLowerCase());
  const ok = clean.length > 0 && !taken;
  const submit = () => ok && onCreate({ name: clean, plural: plural.trim() || clean, icon, color }, from);

  return (
    <Modal
      title="Neuer Typ"
      onClose={onClose}
      width="max-w-xl"
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Abbrechen
          </Btn>
          <Btn variant="primary" disabled={!ok} onClick={submit} data-create-type>
            Typ anlegen
          </Btn>
        </>
      }
    >
      <form
        className="space-y-4"
        data-new-type-dialog
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <p className="text-sm text-neutral-500">
          Ein Typ gibt Seiten ein Symbol, eine Farbe und eine Vorlage, mit der jede neue Seite startet. Übersichten können
          dann z. B. „alle {plural.trim() || (clean ? `${clean}s` : 'Venues')}" zeigen.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">Name (Einzahl)</span>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="z. B. Venue"
              data-type-name
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">Mehrzahl</span>
            <input
              value={plural}
              onChange={(e) => setPlural(e.target.value)}
              placeholder={clean ? `${clean}s` : 'z. B. Venues'}
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
          </label>
        </div>
        {taken && <div className="-mt-2 text-xs text-red-600">Diesen Typ gibt es schon.</div>}

        <div>
          <span className="mb-1 block text-xs font-medium text-neutral-500">Symbol</span>
          <div className="flex flex-wrap gap-1">
            {EMOJIS.map((em) => (
              <button
                key={em}
                type="button"
                onClick={() => setIcon(em)}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg text-base transition ${
                  icon === em ? 'bg-neutral-900/10 ring-2 ring-neutral-800' : 'hover:bg-neutral-100'
                }`}
              >
                {em}
              </button>
            ))}
            <input
              value={EMOJIS.includes(icon) ? '' : icon}
              onChange={(e) => e.target.value && setIcon([...e.target.value].slice(-1).join(''))}
              placeholder="…"
              title="Eigenes Emoji eintippen"
              className="h-8 w-10 rounded-lg border border-neutral-200 text-center text-base outline-none focus:border-neutral-400"
            />
          </div>
        </div>

        <div>
          <span className="mb-1 block text-xs font-medium text-neutral-500">Farbe</span>
          <div className="flex flex-wrap gap-1.5">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                aria-label={c}
                className={`h-7 w-7 rounded-full transition ${color === c ? 'ring-2 ring-neutral-800 ring-offset-2' : 'hover:scale-110'}`}
                style={{ background: c }}
              />
            ))}
          </div>
        </div>

        <div>
          <span className="mb-1 block text-xs font-medium text-neutral-500">Vorlage — womit startet eine neue Seite?</span>
          <div className="grid grid-cols-2 gap-1.5">
            <TemplateChoice active={from === null} onClick={() => setFrom(null)} title="Schlicht" hint="Notizen, Kontakte, Aufgaben" />
            {season.types.map((t) => (
              <TemplateChoice
                key={t.id}
                active={from === t.id}
                onClick={() => setFrom(t.id)}
                title={`wie ${t.name}`}
                hint={`${t.template.length} Bereiche`}
                icon={t.icon}
              />
            ))}
          </div>
          <p className="mt-1.5 text-xs text-neutral-400">
            Die Vorlage änderst du später auf einer beliebigen Seite des Typs: Bearbeiten → „Als Vorlage übernehmen".
          </p>
        </div>

        <div className="rounded-xl bg-neutral-50 p-3">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Vorschau</div>
          <div className="flex items-center gap-4">
            <div className="flex h-8 w-56 items-center gap-1.5 rounded-lg bg-white px-2 text-sm shadow-sm ring-1 ring-black/5">
              <span className="w-3" />
              <TypeIcon icon={icon} color={color} size="sm" />
              <span className="truncate">Stadthalle</span>
            </div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider" style={{ color }}>
              <span className="text-sm">{icon}</span>
              {clean || 'Venue'}
            </div>
          </div>
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function TemplateChoice({
  active,
  onClick,
  title,
  hint,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  hint: string;
  icon?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-sm transition ${
        active ? 'border-neutral-800 bg-neutral-50' : 'border-neutral-200 hover:bg-neutral-50'
      }`}
    >
      {icon && <span className="leading-none">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-neutral-800">{title}</span>
        <span className="block text-[11px] text-neutral-400">{hint}</span>
      </span>
    </button>
  );
}

// ---------------------------------------------------------------- Als Vorlage übernehmen

export function AdoptTemplateDialog({
  season,
  page,
  onConfirm,
  onClose,
}: {
  season: Season;
  page: Page;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const type = typeById(season, page.typeId);
  const same = season.pages.filter((p) => p.typeId === type.id && p.id !== page.id);
  const followers = same.filter((p) => p.layout === null);
  const owners = same.filter((p) => p.layout !== null);
  const chip = (p: Page) => (
    <span key={p.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-xs text-neutral-700 ring-1 ring-black/10">
      {p.code ? <b className="text-[10px]">{p.code}</b> : null}
      {p.name}
    </span>
  );
  return (
    <Modal
      title={`Als Vorlage für alle ${type.plural} übernehmen?`}
      onClose={onClose}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Abbrechen
          </Btn>
          <Btn variant="primary" onClick={onConfirm} data-confirm-adopt>
            Vorlage übernehmen
          </Btn>
        </>
      }
    >
      <div className="space-y-3 text-sm text-neutral-600">
        <p>
          Neue {type.plural}-Seiten starten künftig mit dem Layout von <b className="text-neutral-800">„{page.name}"</b>.
        </p>
        <div className="rounded-xl p-3" style={{ background: withAlpha('#0ea5e9', 0.08) }}>
          <div className="mb-1.5 font-medium text-neutral-800">
            {followers.length
              ? `${followers.length} ${followers.length === 1 ? 'Seite folgt' : 'Seiten folgen'} der Vorlage und ${followers.length === 1 ? 'bekommt' : 'bekommen'} das neue Layout sofort:`
              : 'Keine andere Seite folgt gerade der Vorlage.'}
          </div>
          <div className="flex flex-wrap gap-1">{followers.map(chip)}</div>
        </div>
        {owners.length > 0 && (
          <div className="rounded-xl bg-neutral-50 p-3">
            <div className="mb-1.5 font-medium text-neutral-800">
              {owners.length} {owners.length === 1 ? 'Seite hat' : 'Seiten haben'} ein eigenes Layout und {owners.length === 1 ? 'bleibt' : 'bleiben'}, wie {owners.length === 1 ? 'sie ist' : 'sie sind'}:
            </div>
            <div className="flex flex-wrap gap-1">{owners.map(chip)}</div>
          </div>
        )}
        <p className="text-xs text-neutral-400">Texte in benannten Bereichen gehören der jeweiligen Seite und bleiben erhalten.</p>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the page picker

/**
 * The season's tree, searchable. Without a query: the whole tree, indented. With one: the
 * matching pages with the path to them. ↑/↓ and Enter work; pages that cannot be picked say why.
 */
export function PageTreeList({
  season,
  selected,
  onSelect,
  disabledReason,
  autoFocus = true,
  maxHeight = 360,
  onEnter,
}: {
  season: Season;
  selected?: ID | null;
  onSelect: (id: ID) => void;
  disabledReason: (p: Page) => string | null;
  autoFocus?: boolean;
  maxHeight?: number;
  /** Enter on the active row — defaults to selecting it. */
  onEnter?: (id: ID) => void;
}) {
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = treeOrder(season);
    if (!query) return all;
    return all.filter(({ page }) => page.name.toLowerCase().includes(query) || page.code?.toLowerCase().includes(query));
  }, [season, query]);
  const enabled = rows.filter(({ page }) => !disabledReason(page));
  const [active, setActive] = useState<ID | null>(selected ?? null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!enabled.some((r) => r.page.id === active)) setActive(enabled[0]?.page.id ?? null);
  }, [enabled, active]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-pick-page="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const step = (d: number) => {
    const i = enabled.findIndex((r) => r.page.id === active);
    const next = enabled[Math.max(0, Math.min(enabled.length - 1, i + d))];
    if (next) setActive(next.page.id);
  };

  return (
    <div data-page-picker>
      <input
        autoFocus={autoFocus}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Seite suchen…"
        data-picker-search
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            step(1);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            step(-1);
          } else if (e.key === 'Enter' && active) {
            e.preventDefault();
            (onEnter ?? onSelect)(active);
          }
        }}
        className="mb-2 w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
      />
      <div ref={listRef} className="proto-scroll overflow-y-auto rounded-lg border border-neutral-100 p-1" style={{ maxHeight }}>
        {rows.length === 0 && <div className="px-2 py-3 text-sm text-neutral-400">Keine Seite heißt so.</div>}
        {rows.map(({ page, depth }) => {
          const reason = disabledReason(page);
          const type = typeById(season, page.typeId);
          const path = query ? pathTo(season, page.id).slice(1, -1) : [];
          const isSel = selected === page.id;
          const isActive = active === page.id;
          return (
            <button
              key={page.id}
              type="button"
              disabled={!!reason}
              data-pick-page={page.id}
              onClick={() => onSelect(page.id)}
              onMouseEnter={() => !reason && setActive(page.id)}
              className={`flex w-full items-center gap-2 rounded-md py-1 pr-2 text-left text-sm disabled:cursor-default ${
                isSel ? 'bg-neutral-900 text-white' : isActive ? 'bg-neutral-100' : ''
              } ${reason ? 'text-neutral-300' : ''}`}
              style={{ paddingLeft: 8 + (query ? 0 : depth * 14) }}
            >
              <TypeIcon icon={type.icon} color={type.color} size="sm" />
              <span className="min-w-0 flex-1 truncate">
                {page.name}
                {path.length > 0 && <span className={`ml-1.5 text-xs ${isSel ? 'text-white/60' : 'text-neutral-400'}`}>in {path.map((p) => p.name).join(' › ')}</span>}
              </span>
              {page.code && <CodeBadge code={page.code} color={pageColor(season, page)} />}
              {reason && <span className="shrink-0 text-[11px] text-neutral-400">{reason}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function PagePicker({
  season,
  title,
  intro,
  disabledReason,
  onPick,
  onClose,
}: {
  season: Season;
  title: string;
  intro?: React.ReactNode;
  disabledReason: (p: Page) => string | null;
  onPick: (id: ID) => void;
  onClose: () => void;
}) {
  return (
    <Modal title={title} onClose={onClose} width="max-w-lg">
      {intro && <p className="mb-3 text-sm text-neutral-500">{intro}</p>}
      <PageTreeList season={season} onSelect={onPick} disabledReason={disabledReason} />
      <p className="mt-2 text-xs text-neutral-400">↑ ↓ wählen · Enter übernimmt · Esc bricht ab</p>
    </Modal>
  );
}

