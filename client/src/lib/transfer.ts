import type { CustomColumn, ID, PageType, TransferInclude, TransferWhat, TreePage } from '../api/types';
import { doneValueOf } from '../api/types';
import type { PageTree } from './pageTree';

/*
 * The arithmetic of „Neue Saison" and „nach Saison …" — what a dialog says before the server does
 * it. Pure, so `check:unit` reaches it; the server stays the authority on what actually happens.
 */

/** The thing a drag carries — the hook for two-window drag: a kind, its ids, and where they came from. */
export interface TransferPayload {
  kind: 'page' | 'bereich' | 'task' | 'event' | 'contact' | 'link';
  /** Page or item ids; ignored for a Bereich, which is `source.bereich_key` on `source.page_id`. */
  ids: ID[];
  source: { season: ID; page_id: ID; bereich_key?: string | null };
  /** What the toast calls a single thing carried — a page's name, an item's title. */
  label?: string;
}

/**
 * One `what` per transfer request. Pages nested in another dragged page go with it, so only the
 * outermost are sent — a second request would move a page out of the subtree that just arrived.
 */
export function planTransfers(payload: TransferPayload, tree?: PageTree): TransferWhat[] {
  const ids = [...new Set(payload.ids)];
  switch (payload.kind) {
    case 'bereich':
      return payload.source.bereich_key ? [{ kind: 'bereich', page_id: payload.source.page_id, key: payload.source.bereich_key }] : [];
    case 'page': {
      const picked = new Set(ids);
      const inside = (id: ID): boolean => {
        const seen = new Set<ID>();
        for (let p = tree?.byId.get(id); p && p.parent_id !== null && !seen.has(p.id); p = tree?.byId.get(p.parent_id)) {
          seen.add(p.id);
          if (picked.has(p.parent_id)) return true;
        }
        return false;
      };
      return ids.filter((id) => !inside(id)).map((id) => ({ kind: 'page' as const, id }));
    }
    default:
      return ids.map((id) => ({ kind: payload.kind as 'task', id }));
  }
}

/**
 * „Festival 2027" from „Festival 2026": the highest year among the labels, plus one, in the first
 * label that carries a year (a trailing „(…)" dropped). No year anywhere: next calendar year.
 */
export function nextSeasonLabel(labels: readonly string[], thisYear = new Date().getFullYear()): string {
  const years = labels.map((l) => /(\d{4})/.exec(l)?.[1]).filter((y): y is string => !!y).map(Number);
  const base = labels.find((l) => /\d{4}/.test(l))?.replace(/\s*\(.*\)\s*$/, '').replace(/\d{4}/, '#') ?? 'Saison #';
  return base.replace('#', String(years.length ? Math.max(...years) + 1 : thisYear + 1));
}

export interface ContentCounts {
  texts: number;
  contacts: number;
  links: number;
  events: number;
  openTasks: number;
  /** Done but still in the live list; `archivedTasks` are the ones aged past it. */
  doneTasks: number;
  archivedTasks: number;
}

type OnPage = { page_id: ID };

/**
 * What sits on a set of pages, as the include options count it. `tasks` is the live list and
 * `archived` the archive scope — a copy never takes those, a move takes them along. Open = not on
 * the Status column's done value, as the server's copy reads it.
 */
export function countContent(
  pageIds: ReadonlySet<ID>,
  rows: {
    texts?: ReadonlyArray<OnPage & { body?: string | null }>;
    contacts?: readonly OnPage[];
    links?: readonly OnPage[];
    events?: readonly OnPage[];
    tasks?: ReadonlyArray<OnPage & { status: string }>;
    archived?: readonly OnPage[];
  },
  columns: readonly CustomColumn[],
): ContentCounts {
  const on = <T extends OnPage>(list: readonly T[] | undefined) => (list ?? []).filter((r) => pageIds.has(r.page_id));
  const done = doneValueOf([...columns]);
  const tasks = on(rows.tasks);
  return {
    texts: on(rows.texts).filter((t) => (t.body ?? '').trim() !== '').length,
    contacts: on(rows.contacts).length,
    links: on(rows.links).length,
    events: on(rows.events).length,
    openTasks: tasks.filter((t) => t.status !== done).length,
    doneTasks: tasks.filter((t) => t.status === done).length,
    archivedTasks: on(rows.archived).length,
  };
}

/**
 * The types of `typeIds` (source) the target lacks — matched as the server's `SeasonMatcher` does:
 * by key, then by name, case-insensitively. Those the target will get, template included.
 */
export function missingTypes(src: readonly PageType[], dst: readonly PageType[], typeIds: Iterable<ID>): PageType[] {
  const out: PageType[] = [];
  const keys = new Set(dst.map((t) => t.key));
  const names = new Set(dst.map((t) => t.name.trim().toLowerCase()));
  for (const id of new Set(typeIds)) {
    const t = src.find((x) => x.id === id);
    if (t && !keys.has(t.key) && !names.has(t.name.trim().toLowerCase())) out.push(t);
  }
  return out;
}

/**
 * Where a page lands across seasons when no target page is picked — the server's `matchingParent`:
 * the target page named like the source page's parent and of its type, else the target root.
 */
export function matchingParent(src: PageTree, pageId: ID, dst: PageTree): ID | undefined {
  const page = src.byId.get(pageId);
  const parent = page?.parent_id != null ? src.byId.get(page.parent_id) : undefined;
  if (parent && parent.parent_id !== null) {
    const key = src.types.get(parent.type_id)?.key;
    const twin = [...dst.byId.values()]
      .filter((p) => p.name === parent.name && dst.types.get(p.type_id)?.key === key)
      .sort((a, b) => a.id - b.id)[0];
    if (twin) return twin.id;
  }
  return dst.root?.id;
}

/**
 * Picked pages none of whose ancestors are picked, and whose parent is not the root: „Neue Saison"
 * puts them directly under the new Festival page.
 */
export function rehomedPicks(tree: PageTree, picked: ReadonlySet<ID>): Set<ID> {
  const out = new Set<ID>();
  for (const id of picked) {
    const page = tree.byId.get(id);
    if (!page || page.parent_id === null || page.parent_id === tree.root?.id) continue;
    let anc: TreePage | undefined = tree.byId.get(page.parent_id);
    let kept = false;
    const seen = new Set<ID>([id]);
    while (anc && anc.parent_id !== null && !seen.has(anc.id)) {
      if (picked.has(anc.id)) {
        kept = true;
        break;
      }
      seen.add(anc.id);
      anc = tree.byId.get(anc.parent_id);
    }
    if (!kept) out.add(id);
  }
  return out;
}

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** „Texte, 3 Kontakte und 2 Dokumente" — what a copy takes along, as the dialogs and the toast say it. */
export function includeText(inc: Omit<TransferInclude, 'subpages'>, c: ContentCounts): string {
  const parts = [
    inc.texts && c.texts ? plural(c.texts, 'Text', 'Texte') : null,
    inc.contacts && c.contacts ? plural(c.contacts, 'Kontakt', 'Kontakte') : null,
    inc.links && c.links ? plural(c.links, 'Dokument', 'Dokumente') : null,
    inc.openTasks && c.openTasks ? plural(c.openTasks, 'offene Aufgabe', 'offene Aufgaben') : null,
  ].filter((p): p is string => p !== null);
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} und ${parts[parts.length - 1]}`;
}

export interface SetupCounts {
  types: number;
  taskStatuses: number;
  pageStatuses: number;
  eventTypes: number;
  linkCategories: number;
  columns: number;
}

/** „Einrichtung aus …" in „Neue Saison"'s summary — what the server's `copySetup` carries, by its settings names. */
export function setupSummary(from: string, c: SetupCounts): string {
  return `Einrichtung aus ${from}: ${plural(c.types, 'Typ', 'Typen')} mit Vorlagen, ${c.taskStatuses} Aufgaben- und ${c.pageStatuses} Seiten-Status, ${plural(
    c.eventTypes,
    'Termin-Typ',
    'Termin-Typen',
  )}, ${plural(c.linkCategories, 'Dokument-Kategorie', 'Dokument-Kategorien')}, ${plural(c.columns, 'eigene Aufgaben-Spalte', 'eigene Aufgaben-Spalten')}`;
}

/** What a page move says it takes: everything, the archived tasks among them. */
export function moveSummary(pages: number, c: ContentCounts, where: string, from: string): string {
  const tasks = plural(c.openTasks + c.doneTasks + c.archivedTasks, 'Aufgabe', 'Aufgaben');
  const archived = c.archivedTasks ? ` (davon ${c.archivedTasks} archiviert)` : '';
  return `${plural(pages, 'Seite', 'Seiten')} ziehen mit allem nach ${where} um: ${tasks}${archived}, ${plural(c.events, 'Termin', 'Termine')}, ${plural(
    c.contacts,
    'Kontakt',
    'Kontakte',
  )}, ${plural(c.links, 'Dokument', 'Dokumente')}. In ${from} bleibt nichts davon.`;
}

/** What a transfer made in the target that was not there — named in the toast, briefly. */
export function createdNote(types: readonly string[], columns: readonly string[]): string {
  const q = (names: readonly string[]) => names.map((n) => `„${n}“`).join(', ');
  const parts = [
    types.length ? `${types.length === 1 ? 'Typ' : 'Typen'} ${q(types)}` : null,
    columns.length ? `${columns.length === 1 ? 'Spalte' : 'Spalten'} ${q(columns)}` : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? `dort neu angelegt: ${parts.join(' und ')}` : '';
}

/**
 * The German sentence for a „Neue Saison" whose copy failed after the season was made. The season
 * exists either way; what it holds depends on the step that failed.
 */
export function copyErrorText(label: string, step: 'setup' | 'pages' | null | undefined, error: string): string {
  if (step === 'setup') {
    return `„${label}“ wurde angelegt, aber die Einrichtung ließ sich nicht übernehmen (${error}). Die Saison startet mit der Grundeinrichtung und nur der Festivalseite.`;
  }
  if (step === 'pages') {
    return `„${label}“ wurde mit der Einrichtung angelegt, aber die Seiten ließen sich nicht übernehmen (${error}). Die Saison hat bisher nur die Festivalseite.`;
  }
  return `„${label}“ wurde angelegt, aber das Übernehmen ist fehlgeschlagen (${error}).`;
}
