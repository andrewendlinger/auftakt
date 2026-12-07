import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Bereich, BereichKind, ID, PageType, TreePage } from '../../api/types';
import { CATALOG, KIND_SIZE, type Held } from '../../lib/arrange';
import { bereichTitle, KIND_META } from '../../lib/bereiche';
import { useSeasonTerm } from '../../hooks';
import { POPOVER_LAYER } from '../../lib/popover';
import { pageColor, pageIcon, pathTo, type PageTree } from '../../lib/pageTree';
import { Modal } from '../fields';
import {
  AlertIcon,
  BoxIcon,
  CalendarIcon,
  CardsIcon,
  ChartIcon,
  CheckSquareIcon,
  LinkIcon,
  NoteIcon,
  UsersIcon,
} from '../icons';
import { openTransfer, useHasOtherSeasons, type TransferTarget } from '../season/TransferDialog';
import { Btn } from '../ui';
import { CodeBadge, Toggle, TypeIcon } from './atoms';

/* ---------- an anchored panel and its items ---------- */

/**
 * A small panel at an anchor — the settings of a Bereich, the menus of pages and rows. Portalled
 * to the body at the popover layer, so neither a jiggling tile nor the sidebar's scroll box clips
 * it; Escape closes it before edit mode or a dialog hears the key.
 */
export function Panel({
  anchor,
  width = 280,
  align = 'left',
  onClose,
  label,
  children,
}: {
  anchor: DOMRect;
  width?: number;
  align?: 'left' | 'right';
  onClose: () => void;
  /** `data-panel` — what the panel is, for the browser gate. */
  label: string;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  const raw = align === 'right' ? anchor.right - width : anchor.left;
  const left = Math.max(8, Math.min(raw, window.innerWidth - width - 8));
  const top = Math.min(anchor.bottom + 6, window.innerHeight - 160);
  return createPortal(
    <>
      <div
        className={`fixed inset-0 ${POPOVER_LAYER}`}
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        role="menu"
        data-panel={label}
        className={`fixed ${POPOVER_LAYER} overflow-y-auto rounded-xl bg-white p-1 shadow-xl ring-1 ring-black/10`}
        style={{ left, top, width, maxHeight: window.innerHeight - top - 8 }}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}

export function MenuItem({
  onClick,
  disabled,
  hint,
  danger,
  tag,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  hint?: ReactNode;
  danger?: boolean;
  /** `data-menu-item` — for the browser gate. */
  tag: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      data-menu-item={tag}
      onClick={onClick}
      className={`flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left text-sm transition disabled:cursor-default disabled:opacity-40 ${
        danger ? 'text-red-600 hover:bg-red-50' : 'text-neutral-700 hover:bg-neutral-100'
      }`}
    >
      <span>{children}</span>
      {hint && <span className="text-[11px] text-neutral-400">{hint}</span>}
    </button>
  );
}

export function MenuSeparator() {
  return <div className="my-1 border-t border-neutral-100" />;
}

/**
 * „Kopieren / Verschieben nach Saison …" under a page's, a Bereich's or a row's „Verschieben
 * nach …" — the transfer dialog. Nothing while this is the only season.
 */
export function SeasonEntries({ target, onPicked }: { target: TransferTarget | null; onPicked: () => void }) {
  const term = useSeasonTerm();
  if (!useHasOtherSeasons() || !target) return null;
  const open = (mode: 'copy' | 'move') => {
    onPicked();
    openTransfer(target, mode);
  };
  return (
    <>
      <MenuSeparator />
      <MenuItem tag="copy-season" hint="Wohin dort, und was mitkommt" onClick={() => open('copy')}>
        Kopieren nach {term.singular} …
      </MenuItem>
      <MenuItem tag="move-season" onClick={() => open('move')}>
        Verschieben nach {term.singular} …
      </MenuItem>
    </>
  );
}

/* ---------- „+ Bereich" ---------- */

/** The line icon for a Bereich kind. */
export function KindIcon({ kind, className = 'h-5 w-5' }: { kind: BereichKind; className?: string }) {
  switch (kind) {
    case 'aufgaben':
      return <CheckSquareIcon className={className} />;
    case 'termine':
      return <CalendarIcon className={className} />;
    case 'kontakte':
      return <UsersIcon className={className} />;
    case 'links':
      return <LinkIcon className={className} />;
    case 'notiz':
      return <NoteIcon className={className} />;
    case 'unterseiten':
      return <CardsIcon className={className} />;
    case 'aufmerksamkeit':
      return <AlertIcon className={className} />;
    case 'statistik':
      return <ChartIcon className={className} />;
    case 'gruppe':
      return <BoxIcon className={className} />;
  }
}

/** Every kind, any number of times — a second Aufgaben list is as welcome as the first. */
export function Catalog({ inGroup, onPick, onClose }: { inGroup: string | null; onPick: (kind: BereichKind) => void; onClose: () => void }) {
  const kinds = CATALOG.filter((c) => !(inGroup && c.kind === 'gruppe'));
  return (
    <Modal title={inGroup ? `Bereich in „${inGroup}“ legen` : 'Bereich hinzufügen'} onClose={onClose} size="lg">
      <p className="mb-3 text-sm text-neutral-500">
        {inGroup
          ? 'Eine Gruppe hält Bereiche nebeneinander in einem Kasten — eine Ebene tief, Gruppen lassen sich nicht ineinander legen.'
          : 'Jeder Bereich passt auf jede Seite, auch mehrmals. Er landet an der ersten freien Stelle — danach ziehst du ihn, wohin du willst.'}
      </p>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3" data-catalog>
        {kinds.map(({ kind, hint }) => (
          <button
            key={kind}
            type="button"
            data-catalog-kind={kind}
            onClick={() => onPick(kind)}
            className="group flex flex-col items-start gap-2 rounded-xl border border-neutral-200 p-3 text-left transition hover:-translate-y-px hover:border-neutral-400 hover:bg-neutral-50 hover:shadow-sm"
          >
            <div className="flex w-full items-center justify-between">
              <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-neutral-100 text-neutral-600 transition group-hover:bg-neutral-900 group-hover:text-white">
                <KindIcon kind={kind} />
              </span>
              <MiniSize w={KIND_SIZE[kind].w} />
            </div>
            <div>
              <div className="text-sm font-semibold text-neutral-800">{KIND_META[kind].label}</div>
              <div className="mt-0.5 text-xs leading-snug text-neutral-500">{hint}</div>
            </div>
            {KIND_META[kind].rollup && (
              <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-700">
                {kind === 'unterseiten' ? 'auch alle Ebenen' : 'inkl. Unterseiten möglich'}
              </span>
            )}
          </button>
        ))}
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

/* ---------- one Bereich's settings ---------- */

/**
 * A Bereich's settings while arranging: its name, „inkl. Unterseiten" (on Unterseiten „alle
 * Ebenen"), which page types an Unterseiten Bereich shows, a fixed height back to automatic, and
 * moving or removing it. Every change is one layout write through `onPatch`.
 */
export function BereichSettings({
  b,
  types,
  anchor,
  onPatch,
  onMoveTo,
  season,
  onRemove,
  onClose,
}: {
  b: Bereich;
  types: readonly PageType[];
  anchor: DOMRect;
  onPatch: (patch: Partial<Omit<Bereich, 'key' | 'kind'>>, label: string) => void;
  /** Absent in the type editor — a template's Bereich has nowhere to go. */
  onMoveTo?: () => void;
  /** What „nach Saison …" sends; null for a template and for a Bereich that holds no rows. */
  season?: TransferTarget | null;
  onRemove: () => void;
  onClose: () => void;
}) {
  const derived = bereichTitle({ ...b, title: undefined }, types);
  const [title, setTitle] = useState(b.title ?? '');
  const committed = useRef(b.title ?? '');
  const commitTitle = () => {
    const next = title.trim();
    if (next === committed.current) return;
    committed.current = next;
    onPatch({ title: next || undefined }, 'Umbenennen');
  };
  const filter = b.config?.typeFilter ?? [];
  const sortedTypes = [...types].sort((x, y) => x.sort_order - y.sort_order || x.id - y.id);
  const setFilter = (keys: string[]) => onPatch({ config: { ...b.config, typeFilter: keys } }, 'Bereich-Einstellung');
  return (
    <Panel anchor={anchor} width={300} onClose={onClose} label="bereich-settings">
      <div className="space-y-3 px-2.5 pb-2 pt-2" data-bereich-settings-panel={b.key}>
        <label className="block">
          <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Name</span>
          <input
            autoFocus
            value={title}
            placeholder={derived}
            data-settings-title
            onChange={(e) => setTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitTitle();
            }}
            className="w-full rounded-lg border border-neutral-200 px-2.5 py-1.5 text-sm outline-none focus:border-neutral-400"
          />
        </label>
        {KIND_META[b.kind].rollup && (
          <div data-settings-rollup>
            <Toggle
              on={!!b.config?.rollup}
              onChange={(v) => onPatch({ config: { ...b.config, rollup: v } }, 'Bereich-Einstellung')}
              label={b.kind === 'unterseiten' ? 'alle Ebenen' : 'inkl. Unterseiten'}
              title={b.kind === 'unterseiten' ? 'Auch Seiten tiefer im Baum zeigen' : 'Auch Einträge aller Seiten darunter zeigen'}
            />
          </div>
        )}
        {b.kind === 'unterseiten' && (
          <div data-settings-type-filter>
            <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Zeigt</span>
            <label className="flex items-center gap-2 py-0.5 text-sm text-neutral-700">
              <input type="checkbox" className="accent-neutral-800" checked={filter.length === 0} onChange={() => setFilter([])} />
              alle Typen
            </label>
            {sortedTypes.map((t) => (
              <label key={t.id} className="flex items-center gap-2 py-0.5 text-sm text-neutral-700">
                <input
                  type="checkbox"
                  className="accent-neutral-800"
                  data-type-filter={t.key}
                  checked={filter.includes(t.key)}
                  onChange={(e) => setFilter(e.target.checked ? [...filter, t.key] : filter.filter((k) => k !== t.key))}
                />
                <span className="leading-none">{t.icon}</span>
                {t.plural}
              </label>
            ))}
          </div>
        )}
      </div>
      <MenuSeparator />
      {b.h !== undefined && (
        <MenuItem tag="auto-height" hint="So hoch wie der Inhalt" onClick={() => onPatch({ h: undefined }, 'Höhe automatisch')}>
          Höhe automatisch
        </MenuItem>
      )}
      {onMoveTo && (
        <MenuItem tag="move-to" hint="Mit allen Einträgen auf eine andere Seite" onClick={onMoveTo}>
          Verschieben nach …
        </MenuItem>
      )}
      <SeasonEntries target={season ?? null} onPicked={onClose} />
      <MenuItem tag="remove" danger onClick={onRemove}>
        Entfernen
      </MenuItem>
    </Panel>
  );
}

/* ---------- removing a Bereich that holds entries ---------- */

const ENTRY_WORDS: Record<BereichKind, [string, string]> = {
  aufgaben: ['Aufgabe', 'Aufgaben'],
  termine: ['Termin', 'Termine'],
  kontakte: ['Kontakt', 'Kontakte'],
  links: ['Link', 'Links'],
  notiz: ['Text', 'Texte'],
  unterseiten: ['', ''],
  aufmerksamkeit: ['', ''],
  statistik: ['', ''],
  gruppe: ['', ''],
};

/**
 * Asked once, before a Bereich with entries goes (SPEC §1): move them to another list of that
 * kind on this page (the first that stays, unless picked otherwise), or delete them with it.
 * The last list of its kind, or a Notiz with text, can only go with its entries.
 */
export function RemoveBereichDialog({
  b,
  pageName,
  held,
  canMove,
  types,
  onConfirm,
  onClose,
}: {
  b: Bereich;
  pageName: string;
  held: Held[];
  canMove: boolean;
  types: readonly PageType[];
  onConfirm: (entries: 'move' | 'delete', to: Record<string, string>) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'move' | 'delete'>(canMove ? 'move' : 'delete');
  const [to, setTo] = useState<Record<string, string>>(() =>
    Object.fromEntries(held.filter((h) => h.alternatives[0]).map((h) => [h.part.key, h.alternatives[0]!.key])),
  );
  const name = (x: Bereich) => bereichTitle(x, types);
  const amount = (h: Held) => {
    const [one, many] = ENTRY_WORDS[h.part.kind];
    return `${h.count} ${h.count === 1 ? one : many}`;
  };
  const inside = held.map((h) => (h.part.key === b.key ? amount(h) : `${amount(h)} in „${name(h.part)}“`)).join(', ');
  const radio = (value: 'move' | 'delete', label: string, body: ReactNode) => (
    <label className={`flex cursor-pointer gap-2.5 rounded-xl p-3 ring-1 ${mode === value ? 'bg-neutral-50 ring-neutral-300' : 'ring-black/5'}`}>
      <input
        type="radio"
        name="entries"
        className="mt-0.5 accent-neutral-800"
        checked={mode === value}
        onChange={() => setMode(value)}
        data-remove-entries={value}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-neutral-800">{label}</span>
        <span className="mt-1 block text-xs text-neutral-500">{body}</span>
      </span>
    </label>
  );
  return (
    <Modal
      title={`„${name(b)}“ entfernen?`}
      onClose={onClose}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose} data-remove-cancel>
            Abbrechen
          </Btn>
          <Btn
            variant="primary"
            className={mode === 'delete' ? 'bg-red-600! hover:bg-red-700!' : ''}
            onClick={() => onConfirm(mode, to)}
            data-remove-confirm
          >
            {mode === 'move' ? 'Verschieben und entfernen' : 'Löschen und entfernen'}
          </Btn>
        </>
      }
    >
      <div className="space-y-3 text-sm text-neutral-600" data-remove-bereich-dialog={b.key}>
        <p>
          Darin {held.length === 1 && held[0]!.count === 1 ? 'steht' : 'stehen'} noch <b className="text-neutral-800">{inside}</b> von „
          {pageName}“.
        </p>
        {canMove ? (
          radio(
            'move',
            'In einen anderen Bereich dieser Seite verschieben',
            <span className="flex flex-col gap-1.5">
              {held.map((h) => (
                <span key={h.part.key} className="flex items-center gap-2">
                  {held.length > 1 && <span>{name(h.part)} →</span>}
                  {h.alternatives.length > 1 ? (
                    <select
                      value={to[h.part.key]}
                      onChange={(e) => {
                        setTo({ ...to, [h.part.key]: e.target.value });
                        setMode('move');
                      }}
                      data-remove-to={h.part.key}
                      className="rounded-md border border-neutral-200 bg-white px-1.5 py-0.5 text-xs text-neutral-800"
                    >
                      {h.alternatives.map((a) => (
                        <option key={a.key} value={a.key}>
                          {name(a)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <b className="text-neutral-700" data-remove-to={h.part.key}>
                      „{name(h.alternatives[0]!)}“
                    </b>
                  )}
                </span>
              ))}
            </span>,
          )
        ) : (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900" data-last-of-kind>
            {held
              .filter((h) => !h.alternatives.length)
              .map((h) =>
                h.part.kind === 'notiz'
                  ? `Der Text in „${name(h.part)}“ hat sonst keinen Platz`
                  : `„${name(h.part)}“ ist der einzige ${KIND_META[h.part.kind].label}-Bereich dieser Seite`,
              )
              .join('; ')}{' '}
            — die Einträge lassen sich nur mitlöschen. Vorher verschieben geht über „Verschieben nach …“ an jedem Eintrag.
          </p>
        )}
        {radio('delete', 'Mit dem Bereich löschen', <>Die Einträge kommen in den Papierkorb — „Rückgängig“ im Hinweis danach holt beides zurück.</>)}
      </div>
    </Modal>
  );
}

/* ---------- „Als Vorlage für alle …" ---------- */

export function AdoptTemplateDialog({
  tree,
  page,
  type,
  onConfirm,
  onClose,
}: {
  tree: PageTree;
  page: TreePage;
  type: PageType;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const same = [...tree.byId.values()].filter((p) => p.type_id === type.id && p.id !== page.id);
  const followers = same.filter((p) => p.layout === null);
  const owners = same.filter((p) => p.layout !== null);
  const chip = (p: TreePage) => (
    <span key={p.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-xs text-neutral-700 ring-1 ring-black/10">
      {p.code && <b className="text-[10px]">{p.code}</b>}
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
      <div className="space-y-3 text-sm text-neutral-600" data-adopt-dialog>
        <p>
          Neue {type.name}-Seiten starten künftig mit dem Layout von <b className="text-neutral-800">„{page.name}“</b>.
        </p>
        <div className="rounded-xl bg-sky-50 p-3">
          <div className="mb-1.5 font-medium text-neutral-800">
            {followers.length
              ? `${followers.length} ${followers.length === 1 ? 'Seite folgt' : 'Seiten folgen'} der Vorlage und ${
                  followers.length === 1 ? 'bekommt' : 'bekommen'
                } das neue Layout sofort, sofern dabei keine Einträge verschwinden:`
              : 'Keine andere Seite folgt gerade der Vorlage.'}
          </div>
          <div className="flex flex-wrap gap-1">{followers.map(chip)}</div>
        </div>
        {owners.length > 0 && (
          <div className="rounded-xl bg-neutral-50 p-3">
            <div className="mb-1.5 font-medium text-neutral-800">
              {owners.length} {owners.length === 1 ? 'Seite hat' : 'Seiten haben'} ein eigenes Layout und{' '}
              {owners.length === 1 ? 'bleibt, wie sie ist' : 'bleiben, wie sie sind'}:
            </div>
            <div className="flex flex-wrap gap-1">{owners.map(chip)}</div>
          </div>
        )}
        <p className="text-xs text-neutral-400">
          Eine Seite, auf der das neue Layout Einträge verstecken würde, behält ihr bisheriges — der Hinweis danach sagt, wie viele. Texte
          gehören der jeweiligen Seite und bleiben.
        </p>
      </div>
    </Modal>
  );
}

/* ---------- the page picker ---------- */

/** A list on a page the picked thing can go into — offered when the page has several of its kind. */
export interface SubTarget {
  key: string;
  label: string;
  reason: string | null;
}

/** The home tree depth-first, root first. */
function treeOrder(tree: PageTree): Array<{ page: TreePage; depth: number }> {
  const out: Array<{ page: TreePage; depth: number }> = [];
  const seen = new Set<ID>();
  const walk = (p: TreePage, depth: number) => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    out.push({ page: p, depth });
    for (const c of tree.children.get(p.id) ?? []) walk(c, depth + 1);
  };
  if (tree.root) walk(tree.root, 0);
  return out;
}

/**
 * „Verschieben nach …", „Auch zeigen unter …", „Hier auch zeigen …": the season's tree,
 * searchable, ↑/↓ and Enter — the keyboard path for every move a drag can make. Pages that cannot
 * be picked say why; with `subTargets`, a page holding several lists for the moved thing offers
 * them as rows of their own.
 */
export function PagePicker({
  tree,
  title,
  intro,
  disabledReason,
  subTargets,
  onPick,
  onClose,
}: {
  tree: PageTree;
  title: string;
  intro?: ReactNode;
  disabledReason: (p: TreePage) => string | null;
  subTargets?: (p: TreePage) => SubTarget[];
  onPick: (pageId: ID, key?: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = treeOrder(tree);
    if (!query) return all;
    return all.filter(({ page }) => page.name.toLowerCase().includes(query) || page.code?.toLowerCase().includes(query));
  }, [tree, query]);
  type Option = { id: string; pageId: ID; key?: string };
  const options: Option[] = [];
  for (const { page } of rows) {
    const subs = subTargets?.(page) ?? [];
    if (subs.length) {
      for (const t of subs) if (!t.reason) options.push({ id: `${page.id}:${t.key}`, pageId: page.id, key: t.key });
    } else if (!disabledReason(page)) options.push({ id: String(page.id), pageId: page.id });
  }
  const [active, setActive] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const optionIds = options.map((o) => o.id).join();
  useEffect(() => {
    // `options` is rebuilt every render; its ids are what the effect depends on.
    if (!options.some((o) => o.id === active)) setActive(options[0]?.id ?? null);
  }, [optionIds, active]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-option="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const step = (d: number) => {
    const i = options.findIndex((o) => o.id === active);
    const next = options[Math.max(0, Math.min(options.length - 1, i + d))];
    if (next) setActive(next.id);
  };
  const choose = (o: Option | undefined) => {
    if (o) onPick(o.pageId, o.key);
  };

  return (
    <Modal title={title} onClose={onClose}>
      {intro && <p className="mb-3 text-sm text-neutral-500">{intro}</p>}
      <div data-page-picker>
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Seite suchen …"
          data-picker-search
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              step(1);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              step(-1);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              // Typing and Enter can outrun the effect that moves the highlight to the first match.
              choose(options.find((o) => o.id === active) ?? options[0]);
            }
          }}
          className="mb-2 w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
        />
        <div ref={listRef} className="max-h-[360px] overflow-y-auto rounded-lg border border-neutral-100 p-1">
          {rows.length === 0 && <div className="px-2 py-3 text-sm text-neutral-400">Keine Seite heißt so.</div>}
          {rows.map(({ page, depth }) => {
            const subs = subTargets?.(page) ?? [];
            const reason = subs.length ? null : disabledReason(page);
            const type = tree.types.get(page.type_id);
            const path = query ? pathTo(tree, page.id).slice(1, -1) : [];
            const isActive = active === String(page.id);
            const indent = 8 + (query ? 0 : depth * 14);
            return (
              <div key={page.id}>
                <button
                  type="button"
                  disabled={!!reason || subs.length > 0}
                  data-pick-page={page.id}
                  data-option={page.id}
                  onClick={() => onPick(page.id)}
                  onMouseEnter={() => !reason && !subs.length && setActive(String(page.id))}
                  className={`flex w-full items-center gap-2 rounded-md py-1 pr-2 text-left text-sm disabled:cursor-default ${
                    isActive ? 'bg-neutral-100' : ''
                  } ${reason ? 'text-neutral-300' : 'text-neutral-800'}`}
                  style={{ paddingLeft: indent }}
                >
                  <TypeIcon icon={pageIcon(tree, page)} color={type?.color ?? '#737373'} size="sm" />
                  <span className="min-w-0 flex-1 truncate">
                    {page.name}
                    {path.length > 0 && <span className="ml-1.5 text-xs text-neutral-400">in {path.map((p) => p.name).join(' › ')}</span>}
                  </span>
                  {page.code && <CodeBadge code={page.code} color={pageColor(tree, page)} />}
                  {reason && <span className="shrink-0 text-[11px] text-neutral-400">{reason}</span>}
                  {subs.length > 0 && <span className="shrink-0 text-[11px] text-neutral-400">{subs.length} Listen</span>}
                </button>
                {subs.map((t) => {
                  const id = `${page.id}:${t.key}`;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      disabled={!!t.reason}
                      data-pick-bereich={id}
                      data-option={id}
                      onClick={() => onPick(page.id, t.key)}
                      onMouseEnter={() => !t.reason && setActive(id)}
                      className={`flex w-full items-center gap-2 rounded-md py-1 pr-2 text-left text-[13px] disabled:cursor-default ${
                        active === id ? 'bg-neutral-100' : ''
                      } ${t.reason ? 'text-neutral-300' : 'text-neutral-700'}`}
                      style={{ paddingLeft: indent + 26 }}
                    >
                      <span className="h-px w-2.5 shrink-0 bg-neutral-300" />
                      <span className="min-w-0 flex-1 truncate">{t.label}</span>
                      {t.reason && <span className="shrink-0 text-[11px] text-neutral-400">{t.reason}</span>}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        <p className="mt-2 text-xs text-neutral-400">↑ ↓ wählen · Enter übernimmt · Esc bricht ab</p>
      </div>
    </Modal>
  );
}
