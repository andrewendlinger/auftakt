/**
 * What each Bereich shows. Believable, not functional: the task list ticks, the Notiz can be
 * typed into, everything else is read-only fake content drawn from the season's rows.
 *
 * Content belongs to *pages* (`pageId` on every row), a Bereich is only a view onto it — the
 * shape increment B needs to move rows between pages and to show a page „also here".
 */
import { useContext, useMemo, useState, type ReactNode } from 'react';
import { daysUntil, formatTime, parseLocal, todayUtcMs, weekdayShort } from '../lib/dates';
import { withAlpha } from '../lib/colors';
import { LinkIcon, PencilIcon, PlusIcon } from '../components/icons';
import {
  bereichTitle,
  childrenOf,
  descendants,
  duePhrase,
  EVENT_KIND_COLOR,
  initials,
  KINDS,
  pageById,
  pageColor,
  pathTo,
  STATUS,
  typeById,
  type Bereich,
  type ID,
  type Page,
  type Season,
  type Task,
} from './model';
import { AlertIcon, BoxIcon, CalendarIcon, CardsIcon, ChartIcon, CheckSquareIcon, NoteIcon, UsersIcon } from './icons';
import { addTask, setBereichConfig, setPageText, setTaskStatus } from './store';
import { CodeBadge, EditCtx, EmptyLine, PageChip, Toggle, useSeason } from './ui';

export interface BereichProps {
  b: Bereich;
  page: Page;
  editing: boolean;
  /** Rendered pixel width — a Gruppe lays its children out side by side only when there is room. */
  width: number;
}

/** The pages a Bereich draws from: the page alone, or the page and everything under it. */
function scopeOf(season: Season, page: Page, b: Bereich): Set<ID> {
  const ids = new Set<ID>([page.id]);
  if (b.config.rollup) for (const d of descendants(season, page.id)) ids.add(d.id);
  return ids;
}

// ---------------------------------------------------------------- the card around every Bereich

export function BereichCard({ b, page, editing, width, inGroup = false, onAddToGroup, onRemoveChild }: BereichProps & {
  inGroup?: boolean;
  onAddToGroup?: (anchor: DOMRect) => void;
  onRemoveChild?: (childId: ID) => void;
}) {
  const { season } = useSeason();
  const edit = useContext(EditCtx);
  const meta = KINDS[b.kind];
  const title = bereichTitle(season, b);
  const controls = !editing && meta.rollup && (
    <Toggle
      on={!!b.config.rollup}
      onChange={(v) => setBereichConfig(season.id, page.id, b.id, { rollup: v })}
      label={b.kind === 'unterseiten' ? 'alle Ebenen' : 'inkl. Unterseiten'}
      title={
        b.kind === 'unterseiten'
          ? 'Auch Seiten tiefer im Baum zeigen, nicht nur die direkt darunter'
          : 'Auch Einträge aller Seiten unter dieser zeigen'
      }
    />
  );
  const body = <BereichBody b={b} page={page} editing={editing} width={width} onAddToGroup={onAddToGroup} onRemoveChild={onRemoveChild} />;
  if (inGroup) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="truncate text-xs font-semibold uppercase tracking-wide text-neutral-400">{title}</h3>
          {controls}
        </div>
        <div className={`proto-scroll min-h-0 flex-1 ${editing ? 'overflow-hidden' : 'overflow-y-auto'}`}>{body}</div>
      </div>
    );
  }
  return (
    <div
      className={`flex h-full flex-col rounded-2xl bg-white shadow-sm ring-1 ring-black/5 ${b.kind === 'gruppe' ? 'bg-neutral-50/80' : ''}`}
    >
      <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3">
        {edit && edit.renaming === b.id ? (
          <TitleInput
            initial={title}
            onDone={(v) => {
              if (v !== null && v !== title) edit.rename(b.id, v);
              edit.setRenaming(null);
            }}
          />
        ) : (
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold uppercase tracking-wide text-neutral-500">
            <span className="truncate">{title}</span>
            {b.kind === 'gruppe' && (
              <span className="rounded bg-neutral-200/70 px-1 py-px text-[10px] font-semibold tracking-wider text-neutral-500">
                GRUPPE
              </span>
            )}
            {editing && edit && (
              <button
                type="button"
                data-rename={b.id}
                title="Bereich umbenennen"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => edit.setRenaming(b.id)}
              >
                <PencilIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </h2>
        )}
        {controls}
      </div>
      <div
        className={`proto-scroll min-h-0 flex-1 px-4 pb-3 ${editing ? 'pointer-events-none overflow-hidden' : 'overflow-y-auto'}`}
      >
        {body}
      </div>
    </div>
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
      onChange={(e) => setV(e.target.value)}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={() => onDone(v.trim())}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(v.trim());
        if (e.key === 'Escape') {
          e.stopPropagation();
          onDone(null);
        }
      }}
      className="min-w-0 flex-1 rounded-md bg-white px-1.5 py-0.5 text-sm font-semibold uppercase tracking-wide text-neutral-700 outline-none ring-2 ring-sky-400"
    />
  );
}

function BereichBody(props: BereichProps & { onAddToGroup?: (anchor: DOMRect) => void; onRemoveChild?: (id: ID) => void }) {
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

// ---------------------------------------------------------------- Aufgaben

function OwnerDot({ name }: { name?: string }) {
  if (!name) return <span className="h-6 w-6 shrink-0" />;
  const hue = [...name].reduce((h, c) => h + c.charCodeAt(0), 0) % 360;
  return (
    <span
      title={name}
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white"
      style={{ background: `hsl(${hue} 45% 52%)` }}
    >
      {initials(name)}
    </span>
  );
}

function Aufgaben({ b, page }: BereichProps) {
  const { season, go } = useSeason();
  const [draft, setDraft] = useState('');
  const scope = scopeOf(season, page, b);
  const tasks = season.tasks.filter((t) => scope.has(t.pageId));
  const today = todayUtcMs();
  const tops = tasks
    .filter((t) => !t.parentTaskId || !tasks.some((p) => p.id === t.parentTaskId))
    .sort((x, y) => {
      const dx = x.status === 'erledigt' ? 1 : 0;
      const dy = y.status === 'erledigt' ? 1 : 0;
      return dx - dy || (x.due ?? '9999').localeCompare(y.due ?? '9999');
    });
  const open = tasks.filter((t) => t.status !== 'erledigt').length;

  const row = (t: Task, sub: boolean) => {
    const done = t.status === 'erledigt';
    const days = daysUntil(t.due, today);
    const late = !done && days != null && days < 0;
    const owner = pageById(season, t.pageId);
    return (
      <li key={t.id} className="group flex items-center gap-2.5 py-1.5" data-task={t.id}>
        {sub && <span className="ml-1.5 h-4 w-3 shrink-0 rounded-bl border-b-2 border-l-2 border-neutral-200" />}
        <input
          type="checkbox"
          checked={done}
          onChange={() => setTaskStatus(season.id, t.id, done ? 'offen' : 'erledigt')}
          className="h-4 w-4 shrink-0 cursor-pointer accent-neutral-800"
          aria-label={`${t.title} erledigt`}
        />
        <span className={`min-w-0 flex-1 truncate text-sm ${done ? 'text-neutral-400 line-through' : 'text-neutral-800'}`}>
          {t.title}
        </span>
        {owner && owner.id !== page.id && <PageChip season={season} page={owner} onGo={go} />}
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS[t.status].cls}`}>
          {STATUS[t.status].label}
        </span>
        <span
          className={`w-28 shrink-0 text-right text-xs tabular-nums ${late ? 'font-medium text-amber-700' : 'text-neutral-400'}`}
        >
          {done ? '' : duePhrase(days)}
        </span>
        <OwnerDot name={t.owner} />
      </li>
    );
  };

  return (
    <div>
      <div className="mb-1 text-xs text-neutral-400">
        {open} offen · {tasks.length - open} erledigt
      </div>
      {tasks.length === 0 ? (
        <EmptyLine>Noch keine Aufgaben.</EmptyLine>
      ) : (
        <ul className="divide-y divide-neutral-100">
          {tops.map((t) => (
            <li key={t.id} className="list-none">
              <ul>
                {row(t, false)}
                {tasks.filter((c) => c.parentTaskId === t.id).map((c) => row(c, true))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-1.5 flex items-center gap-2 border-t border-neutral-100 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) addTask(season.id, page.id, draft.trim());
          setDraft('');
        }}
      >
        <PlusIcon className="h-4 w-4 text-neutral-300" />
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Neue Aufgabe…"
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-neutral-400"
        />
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- Termine

function Termine({ b, page }: BereichProps) {
  const { season, go } = useSeason();
  const scope = scopeOf(season, page, b);
  const today = todayUtcMs();
  const events = season.events
    .filter((e) => scope.has(e.pageId))
    .sort((x, y) => x.start.localeCompare(y.start));
  if (events.length === 0) return <EmptyLine>Keine Termine.</EmptyLine>;
  return (
    <ul className="divide-y divide-neutral-100">
      {events.map((e) => {
        const p = parseLocal(e.start);
        const past = (daysUntil(e.start, today) ?? 0) < 0;
        const owner = pageById(season, e.pageId);
        return (
          <li key={e.id} className={`flex items-start gap-3 py-2 ${past ? 'opacity-50' : ''}`}>
            <div className="w-14 shrink-0 text-center leading-tight">
              <div className="text-[11px] font-medium uppercase text-neutral-400">{weekdayShort(e.start)}</div>
              <div className="text-sm font-semibold tabular-nums text-neutral-700">
                {p ? `${String(p.d).padStart(2, '0')}.${String(p.mo).padStart(2, '0')}.` : ''}
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className="rounded px-1.5 py-px text-[10px] font-semibold"
                  style={{ background: withAlpha(EVENT_KIND_COLOR[e.kind], 0.12), color: EVENT_KIND_COLOR[e.kind] }}
                >
                  {e.kind}
                </span>
                <span className="truncate text-sm font-medium text-neutral-800">{e.title}</span>
                {owner && owner.id !== page.id && <PageChip season={season} page={owner} onGo={go} />}
              </div>
              <div className="mt-0.5 text-xs text-neutral-400">
                {p?.hasTime ? `${formatTime(e.start)} Uhr` : 'ganztägig'}
                {e.location && <span className="italic"> · 📍 {e.location}</span>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- Kontakte

function Kontakte({ page }: BereichProps) {
  const { season } = useSeason();
  const color = pageColor(season, page);
  const list = season.contacts.filter((c) => c.pageId === page.id);
  if (list.length === 0) return <EmptyLine>Noch keine Kontakte.</EmptyLine>;
  return (
    <ul className="space-y-2.5">
      {list.map((c) => (
        <li key={c.id} className="flex items-start gap-2.5">
          <span
            className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold"
            style={{ background: withAlpha(color, 0.16), color }}
          >
            {initials(c.name)}
          </span>
          <div className="min-w-0 leading-snug">
            <div className="truncate text-sm">
              <span className="font-medium text-neutral-800">{c.name}</span>
              <span className="text-neutral-400"> · {c.role}</span>
            </div>
            <div className="flex flex-wrap gap-x-3 text-xs">
              {c.email && <span className="truncate text-sky-700">{c.email}</span>}
              {c.phone && <span className="tabular-nums text-neutral-500">{c.phone}</span>}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- Links

function Links({ page }: BereichProps) {
  const { season } = useSeason();
  const list = season.links.filter((l) => l.pageId === page.id);
  if (list.length === 0) return <EmptyLine>Noch keine Links oder Dokumente.</EmptyLine>;
  return (
    <ul className="space-y-1">
      {list.map((l) => (
        <li key={l.id} className="flex items-start gap-2.5 rounded-lg px-1 py-1.5 hover:bg-neutral-50">
          <span className="mt-0.5 text-neutral-400">
            <LinkIcon />
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-sky-700">{l.label}</div>
            <div className="truncate text-xs text-neutral-400">{l.note ?? l.url.replace(/^https?:\/\//, '')}</div>
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- Notiz

function Notiz({ b, page, editing }: BereichProps) {
  const { season } = useSeason();
  const text = page.texts[b.id] ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  if (draft !== null && !editing) {
    return (
      <textarea
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          setPageText(season.id, page.id, b.id, draft);
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className="h-full min-h-24 w-full resize-none rounded-lg bg-neutral-50 p-2 text-sm leading-relaxed text-neutral-700 outline-none ring-1 ring-neutral-200 focus:ring-neutral-400"
      />
    );
  }
  return (
    <div
      className="min-h-full cursor-text whitespace-pre-wrap text-sm leading-relaxed text-neutral-700"
      onClick={() => setDraft(text)}
      title="Klicken zum Bearbeiten"
    >
      {text || <span className="text-neutral-400">Noch kein Text — klicken zum Schreiben.</span>}
    </div>
  );
}

// ---------------------------------------------------------------- Unterseiten

function taskStats(season: Season, ids: Set<ID>) {
  const today = todayUtcMs();
  const tasks = season.tasks.filter((t) => ids.has(t.pageId));
  const open = tasks.filter((t) => t.status !== 'erledigt');
  const late = open.filter((t) => (daysUntil(t.due, today) ?? 1) < 0).length;
  const soon = open.filter((t) => {
    const d = daysUntil(t.due, today);
    return d != null && d >= 0 && d <= 14;
  }).length;
  const done = tasks.length - open.length;
  return { total: tasks.length, open: open.length, late, soon, done, pct: tasks.length ? Math.round((done / tasks.length) * 100) : 0 };
}

function Unterseiten({ b, page }: BereichProps) {
  const { season, go, openNewPage } = useSeason();
  const candidates = b.config.rollup ? descendants(season, page.id) : childrenOf(season, page.id);
  const filter = b.config.typeFilter ?? [];
  const shown = filter.length ? candidates.filter((p) => filter.includes(p.typeId)) : candidates;
  const typesPresent = useMemo(
    () => [...new Set(candidates.map((p) => p.typeId))].map((id) => typeById(season, id)),
    [candidates, season],
  );
  const setFilter = (ids: ID[]) => setBereichConfig(season.id, page.id, b.id, { typeFilter: ids });
  const single = filter.length === 1 ? typeById(season, filter[0]!) : null;

  return (
    <div>
      {typesPresent.length > 1 && (
        <div className="mb-2.5 flex flex-wrap gap-1">
          <FilterChip active={filter.length === 0} onClick={() => setFilter([])}>
            Alle
          </FilterChip>
          {typesPresent.map((t) => (
            <FilterChip key={t.id} active={filter.includes(t.id)} onClick={() => setFilter([t.id])}>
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
            onClick={(e) => openNewPage(page.id, e.currentTarget.getBoundingClientRect(), single?.id)}
          >
            <PlusIcon className="h-3.5 w-3.5" />
            {single ? `${single.name} anlegen` : 'Seite anlegen'}
          </button>
        </div>
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
          {shown.map((p) => (
            <SubpageCard key={p.id} season={season} page={p} from={page} showPath={!!b.config.rollup} onGo={go} />
          ))}
        </div>
      )}
    </div>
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

function SubpageCard({
  season,
  page,
  from,
  showPath,
  onGo,
}: {
  season: Season;
  page: Page;
  from: Page;
  showPath: boolean;
  onGo: (id: ID) => void;
}) {
  const type = typeById(season, page.typeId);
  const color = pageColor(season, page);
  const below = descendants(season, page.id);
  const st = taskStats(season, new Set([page.id, ...below.map((d) => d.id)]));
  const path = pathTo(season, page.id);
  const between = path.slice(path.findIndex((p) => p.id === from.id) + 1, -1);
  const kids = childrenOf(season, page.id);
  return (
    <button
      type="button"
      onClick={() => onGo(page.id)}
      data-subpage-card={page.id}
      className="group flex flex-col overflow-hidden rounded-xl bg-white text-left shadow-sm ring-1 ring-black/5 transition hover:-translate-y-px hover:shadow-md"
    >
      <div className="h-1.5 w-full shrink-0" style={{ background: color }} />
      <div className="w-full p-3">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-neutral-400">
          <span className="text-xs leading-none">{type.icon}</span>
          {type.name}
          {page.code && (
            <span className="ml-auto">
              <CodeBadge code={page.code} color={color} />
            </span>
          )}
        </div>
        <div className="mt-1 truncate font-semibold text-neutral-800">{page.name}</div>
        {showPath && between.length > 0 && (
          <div className="truncate text-[11px] text-neutral-400">in {between.map((p) => p.name).join(' › ')}</div>
        )}
        {page.notes && !showPath && <div className="mt-0.5 line-clamp-2 text-xs text-neutral-500">{page.notes}</div>}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
          {st.total > 0 && <span className="rounded-full bg-neutral-100 px-2 py-0.5 font-medium text-neutral-600">{st.open} offen</span>}
          {st.late > 0 && <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-700">⚠ {st.late} überfällig</span>}
          {kids.length > 0 && (
            <span className="text-neutral-400">
              {kids.length} {kids.length === 1 ? 'Unterseite' : 'Unterseiten'}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

// ---------------------------------------------------------------- Braucht Aufmerksamkeit

function Aufmerksamkeit({ b, page }: BereichProps) {
  const { season, go } = useSeason();
  const scope = scopeOf(season, page, b);
  const today = todayUtcMs();
  const items = season.tasks
    .filter((t) => scope.has(t.pageId) && t.status !== 'erledigt')
    .map((t) => ({ t, d: daysUntil(t.due, today) }))
    .filter((x): x is { t: Task; d: number } => x.d != null && x.d <= 14)
    .sort((x, y) => x.d - y.d);
  if (items.length === 0) return <EmptyLine>Nichts Dringendes.</EmptyLine>;
  return (
    <ul className="space-y-1.5">
      {items.slice(0, 10).map(({ t, d }) => {
        const owner = pageById(season, t.pageId);
        return (
          <li key={t.id} className="flex items-center gap-2.5 rounded-lg bg-neutral-50 px-2.5 py-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${d < 0 ? 'bg-amber-500' : 'bg-neutral-300'}`} />
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-800">{t.title}</span>
            {owner && owner.id !== page.id && <PageChip season={season} page={owner} onGo={go} />}
            <span className={`w-28 shrink-0 text-right text-xs font-medium ${d < 0 ? 'text-amber-700' : 'text-neutral-500'}`}>
              {duePhrase(d)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- Statistik

function Statistik({ b, page }: BereichProps) {
  const { season } = useSeason();
  const st = taskStats(season, scopeOf(season, page, b));
  const tile = 'flex min-w-24 flex-1 flex-col gap-1 rounded-xl bg-neutral-50 px-3 py-2.5 ring-1 ring-black/[0.03]';
  const label = 'text-[11px] font-medium uppercase tracking-wide text-neutral-400';
  return (
    <div className="flex flex-wrap gap-2.5">
      <div className={tile}>
        <div className="flex items-baseline gap-1.5">
          <span className="text-2xl font-bold tabular-nums text-neutral-800">{st.pct}%</span>
          <span className="text-xs tabular-nums text-neutral-400">
            {st.done}/{st.total}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200">
          <div className="h-full rounded-full bg-emerald-500" style={{ width: `${st.pct}%` }} />
        </div>
        <span className={label}>Fortschritt</span>
      </div>
      <div className={tile}>
        <span className="text-2xl font-bold tabular-nums text-neutral-800">{st.open}</span>
        <span className={label}>Offen</span>
      </div>
      <div className={tile}>
        <span className={`text-2xl font-bold tabular-nums ${st.late ? 'text-amber-600' : 'text-neutral-800'}`}>
          {st.late ? '⚠ ' : ''}
          {st.late}
        </span>
        <span className={label}>Überfällig</span>
      </div>
      <div className={tile}>
        <span className="text-2xl font-bold tabular-nums text-neutral-800">{st.soon}</span>
        <span className={label}>Bald fällig</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Gruppe

function Gruppe({
  b,
  page,
  editing,
  width,
  onAddToGroup,
  onRemoveChild,
}: BereichProps & { onAddToGroup?: (anchor: DOMRect) => void; onRemoveChild?: (id: ID) => void }) {
  const children = b.children ?? [];
  const row = width >= 560;
  if (children.length === 0) {
    return (
      <div className="flex h-full min-h-20 flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-neutral-200 text-sm text-neutral-400">
        Leere Gruppe
        {editing ? (
          <span className="text-xs">Mit „+ in Gruppe" Bereiche hineinlegen</span>
        ) : (
          <span className="text-xs">Im Bearbeiten-Modus Bereiche hinzufügen</span>
        )}
      </div>
    );
  }
  return (
    <div className={`flex h-full gap-4 ${row ? 'flex-row' : 'flex-col'}`}>
      {children.map((c, i) => (
        <div
          key={c.id}
          className={`relative flex min-h-0 min-w-0 flex-1 flex-col ${
            i > 0 ? (row ? 'border-l border-neutral-200 pl-4' : 'border-t border-neutral-200 pt-3') : ''
          }`}
        >
          {editing && onRemoveChild && (
            <button
              type="button"
              data-remove-child={c.id}
              title="Aus der Gruppe entfernen"
              className="pointer-events-auto absolute -left-1 -top-1 z-10 inline-flex h-4 w-4 items-center justify-center rounded-full bg-neutral-400 text-white hover:bg-red-600"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onRemoveChild(c.id)}
            >
              <span className="block h-0.5 w-2 rounded bg-white" />
            </button>
          )}
          <BereichCard b={c} page={page} editing={editing} width={row ? width / children.length : width} inGroup />
        </div>
      ))}
      {editing && onAddToGroup && children.length < 4 && (
        <button
          type="button"
          data-add-to-group={b.id}
          className="pointer-events-auto flex shrink-0 items-center justify-center gap-1 self-stretch rounded-xl border-2 border-dashed border-neutral-300 px-3 text-xs font-medium text-neutral-500 hover:border-neutral-400 hover:text-neutral-700"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => onAddToGroup(e.currentTarget.getBoundingClientRect())}
        >
          <PlusIcon className="h-3.5 w-3.5" /> in Gruppe
        </button>
      )}
    </div>
  );
}

/** The line icon for a Bereich kind — used by the „+ Bereich" catalog. */
export function KindIcon({ kind, className = 'h-5 w-5' }: { kind: Bereich['kind']; className?: string }) {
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
