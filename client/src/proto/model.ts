/**
 * Data model of the core-v2 click-mockup (increments A and B).
 *
 * Throwaway: nothing here is the real schema. `Page.alsoUnder` is the „erscheint auch hier"
 * reference, content rows carry a `pageId` so they can move between pages, and a `Season` is a
 * self-contained database like today's SQLite file — types, templates and the task setup included.
 *
 * Increment 2b (spec draft 2): a page may hold several Bereiche of one kind — two task lists,
 * two link lists. Every content row carries a `bereichKey`; absent, or a key the page's layout no
 * longer has, means the page's *primary* Bereich of that kind (the first in reading order), so a
 * row can never end up hidden by a layout change.
 */
import { hexToHsl, hslToHex, projectShade } from '../lib/colors';

export type ID = string;

export type BereichKind =
  | 'aufgaben'
  | 'termine'
  | 'kontakte'
  | 'links'
  | 'notiz'
  | 'unterseiten'
  | 'aufmerksamkeit'
  | 'statistik'
  | 'gruppe';

export interface BereichConfig {
  /** Roll-up Bereiche: include every page below this one. Unterseiten: all levels, not only direct children. */
  rollup?: boolean;
  /** Unterseiten: only pages of these types (empty / absent = all). */
  typeFilter?: ID[];
}

export interface Bereich {
  id: ID;
  kind: BereichKind;
  /** Column and width on the 12-column grid. Ignored for the children of a Gruppe. */
  x: number;
  w: number;
  /**
   * Order, not position: the grid is masonry, so where a Bereich ends up vertically depends on
   * how tall the ones above it are on *this* page. Sorted by (y, x); only the order is compared.
   */
  y: number;
  /** A fixed height in px, set by dragging the resize handle vertically. Absent = as tall as its content. */
  fixedH?: number;
  /** Own heading; falls back to the kind's label. A Notiz with a title is a „named text Bereich". */
  title?: string;
  config: BereichConfig;
  /** Gruppe only — exactly one level deep, so a child never has children. */
  children?: Bereich[];
}

export interface PageType {
  id: ID;
  /** Einzahl, e.g. „Künstler". */
  name: string;
  /** Mehrzahl, e.g. „Künstler", „Projekte". */
  plural: string;
  icon: string;
  color: string;
  builtin: boolean;
  /** The Bereiche a page of this type starts with, and where. */
  template: Bereich[];
}

export interface Page {
  id: ID;
  typeId: ID;
  /** The page's one home. `null` only for the season's root page. */
  parentId: ID | null;
  order: number;
  name: string;
  /** Short code badge (NQ1). Any type may carry one; Projekt pages usually do. */
  code?: string;
  color?: string;
  notes?: string;
  /** `null` = follows its type's template. Set as soon as the page's own layout is changed. */
  layout: Bereich[] | null;
  /** Increment B: pages this one is additionally shown under („erscheint auch hier"). */
  alsoUnder: ID[];
  /**
   * Text of the page's named text Bereiche, keyed by Bereich id. The template decides where
   * „Technik & Ablauf" sits; what it says belongs to the page.
   */
  texts: Record<ID, string>;
}

export type TaskStatus = 'offen' | 'arbeit' | 'warten' | 'erledigt';

export interface Task {
  id: ID;
  pageId: ID;
  /** The Bereich it sits in on its page (`Bereich.id`); absent = the page's primary one of its kind. */
  /** A subtask always carries its parent's key — they move between Bereiche together. */
  bereichKey?: ID;
  /** One level of subtasks, as in practice. */
  parentTaskId?: ID;
  title: string;
  status: TaskStatus;
  due?: string;
  owner?: string;
  category?: string;
}

export type EventKind = 'Probe' | 'Konzert' | 'Anreise' | 'Presse' | 'Workshop' | 'Frist' | 'Treffen';

export interface Ev {
  id: ID;
  pageId: ID;
  /** The Bereich it sits in on its page (`Bereich.id`); absent = the page's primary one of its kind. */
  bereichKey?: ID;
  title: string;
  /** Naive local: `YYYY-MM-DD` (ganztägig) or `YYYY-MM-DDTHH:mm`. */
  start: string;
  kind: EventKind;
  location?: string;
}

export interface Contact {
  id: ID;
  pageId: ID;
  /** The Bereich it sits in on its page (`Bereich.id`); absent = the page's primary one of its kind. */
  bereichKey?: ID;
  name: string;
  role: string;
  email?: string;
  phone?: string;
}

export interface DocLink {
  id: ID;
  pageId: ID;
  /** The Bereich it sits in on its page (`Bereich.id`); absent = the page's primary one of its kind. */
  bereichKey?: ID;
  label: string;
  url: string;
  note?: string;
}

export interface StatusDef {
  id: TaskStatus;
  label: string;
  cls: string;
}

export interface TaskColumn {
  id: ID;
  label: string;
  kind: 'Text' | 'Zahl' | 'Auswahl' | 'Datum';
}

/** What a season is set up with besides its types: today's task statuses, categories and custom columns. */
export interface SeasonSetup {
  statuses: StatusDef[];
  categories: string[];
  columns: TaskColumn[];
}

/** One season = one database, as today. Types, templates and the task setup live inside it. */
export interface Season {
  id: ID;
  label: string;
  /** Free text, e.g. „10.–19. Juli 2026". */
  period?: string;
  setup: SeasonSetup;
  types: PageType[];
  pages: Page[];
  tasks: Task[];
  events: Ev[];
  contacts: Contact[];
  links: DocLink[];
}

// ---------------------------------------------------------------- the Bereich catalog

export interface KindMeta {
  label: string;
  hint: string;
  /** Roll-up Bereiche get the „inkl. Unterseiten" toggle. */
  rollup: boolean;
  /** Start width in columns, and the narrowest it may be resized to. */
  w: number;
  minW: number;
  /** Height in px before the content has been measured — only ever seen for a frame. */
  est: number;
}

export const KINDS: Record<BereichKind, KindMeta> = {
  aufgaben: { label: 'Aufgaben', hint: 'Aufgabentabelle mit Status, Fälligkeit und Zuständigen', rollup: true, w: 8, minW: 4, est: 320 },
  termine: { label: 'Termine', hint: 'Proben, Konzerte, Anreisen und Fristen', rollup: true, w: 5, minW: 3, est: 200 },
  kontakte: { label: 'Kontakte', hint: 'Ansprechpersonen mit Rolle, E-Mail und Telefon', rollup: true, w: 4, minW: 3, est: 160 },
  links: { label: 'Links & Dokumente', hint: 'Verträge, Rider, Pläne, Tabellen', rollup: true, w: 4, minW: 3, est: 160 },
  notiz: { label: 'Notiz', hint: 'Freier Text mit eigenem Namen, z. B. „Technik & Ablauf"', rollup: false, w: 4, minW: 2, est: 140 },
  unterseiten: { label: 'Unterseiten', hint: 'Karten der Seiten darunter, nach Typ filterbar', rollup: true, w: 12, minW: 3, est: 200 },
  aufmerksamkeit: { label: 'Braucht Aufmerksamkeit', hint: 'Überfälliges und bald Fälliges', rollup: true, w: 6, minW: 3, est: 220 },
  statistik: { label: 'Statistik', hint: 'Fortschritt, offen, überfällig, bald fällig', rollup: true, w: 12, minW: 3, est: 130 },
  gruppe: { label: 'Gruppe', hint: 'Ein Kasten, der mehrere Bereiche zusammenfasst', rollup: false, w: 6, minW: 4, est: 220 },
};

/** Kinds that only *show* something (their content belongs to other pages or is computed). */
export const VIEW_KINDS: BereichKind[] = ['unterseiten', 'aufmerksamkeit', 'statistik'];

export const KIND_ORDER: BereichKind[] = [
  'aufgaben',
  'termine',
  'kontakte',
  'links',
  'notiz',
  'unterseiten',
  'aufmerksamkeit',
  'statistik',
  'gruppe',
];

/** Fallback statuses — a season's own live in `Season.setup.statuses`. */
export const STATUS: Record<TaskStatus, { label: string; cls: string }> = {
  offen: { label: 'Offen', cls: 'bg-neutral-100 text-neutral-600' },
  arbeit: { label: 'In Arbeit', cls: 'bg-sky-100 text-sky-800' },
  warten: { label: 'Wartet', cls: 'bg-violet-100 text-violet-800' },
  erledigt: { label: 'Erledigt', cls: 'bg-emerald-100 text-emerald-800' },
};

export const EVENT_KIND_COLOR: Record<EventKind, string> = {
  Probe: '#0369a1',
  Konzert: '#be123c',
  Anreise: '#b45309',
  Presse: '#6d28d9',
  Workshop: '#047857',
  Frist: '#525252',
  Treffen: '#475569',
};

// ---------------------------------------------------------------- content items

export type ItemKind = 'task' | 'event' | 'contact' | 'link';
export type Coll = 'tasks' | 'events' | 'contacts' | 'links';

export const ITEM_META: Record<ItemKind, { coll: Coll; bereich: BereichKind; label: string; plural: string }> = {
  task: { coll: 'tasks', bereich: 'aufgaben', label: 'Aufgabe', plural: 'Aufgaben' },
  event: { coll: 'events', bereich: 'termine', label: 'Termin', plural: 'Termine' },
  contact: { coll: 'contacts', bereich: 'kontakte', label: 'Kontakt', plural: 'Kontakte' },
  link: { coll: 'links', bereich: 'links', label: 'Link', plural: 'Links' },
};

export type AnyItem = Task | Ev | Contact | DocLink;

/** The item kind a content Bereich holds; views and Notiz hold none. */
export const ITEM_OF_KIND: Partial<Record<BereichKind, ItemKind>> = { aufgaben: 'task', termine: 'event', kontakte: 'contact', links: 'link' };

export function findItem(s: Season, kind: ItemKind, id: ID): AnyItem | undefined {
  return (s[ITEM_META[kind].coll] as AnyItem[]).find((x) => x.id === id);
}

export function itemLabel(kind: ItemKind, item: AnyItem): string {
  if (kind === 'contact') return (item as Contact).name;
  if (kind === 'link') return (item as DocLink).label;
  return (item as Task | Ev).title;
}

// ---------------------------------------------------------------- ids

export function uid(prefix = 'x'): ID {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Stable per-id pseudo-random in [0, 1) — wobble phase, colour shade. */
export function idNoise(id: string, salt = 0): number {
  return (hash(`${id}:${salt}`) % 1000) / 1000;
}

// ---------------------------------------------------------------- tree

export function pageById(s: Season, id: ID | null | undefined): Page | undefined {
  return id ? s.pages.find((p) => p.id === id) : undefined;
}

export function typeById(s: Season, id: ID): PageType {
  return s.types.find((t) => t.id === id) ?? s.types[0]!;
}

export function rootPage(s: Season): Page {
  return s.pages.find((p) => p.parentId === null) ?? s.pages[0]!;
}

export function childrenOf(s: Season, id: ID): Page[] {
  return s.pages.filter((p) => p.parentId === id).sort((a, b) => a.order - b.order);
}

/** Every page below `id`, depth-first in sidebar order. */
export function descendants(s: Season, id: ID): Page[] {
  const out: Page[] = [];
  const walk = (pid: ID) => {
    for (const c of childrenOf(s, pid)) {
      out.push(c);
      walk(c.id);
    }
  };
  walk(id);
  return out;
}

/** Root first, the page itself last. */
export function pathTo(s: Season, id: ID): Page[] {
  const out: Page[] = [];
  let cur = pageById(s, id);
  const seen = new Set<ID>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift(cur);
    cur = pageById(s, cur.parentId);
  }
  return out;
}

/** Is `a` the page `b` or somewhere below it? */
export function isWithin(s: Season, a: ID, b: ID): boolean {
  let cur = pageById(s, a);
  while (cur) {
    if (cur.id === b) return true;
    cur = pageById(s, cur.parentId);
  }
  return false;
}

/** The page and everything below it, the page first. */
export function subtree(s: Season, id: ID): Page[] {
  const p = pageById(s, id);
  return p ? [p, ...descendants(s, id)] : [];
}

/** Pages shown *also* under `id` — references, not children. */
export function refsUnder(s: Season, id: ID): Page[] {
  return s.pages.filter((p) => p.alsoUnder.includes(id)).sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

/** Every page in sidebar order with its depth, the root first. */
export function treeOrder(s: Season): { page: Page; depth: number }[] {
  const out: { page: Page; depth: number }[] = [];
  const walk = (p: Page, depth: number) => {
    out.push({ page: p, depth });
    for (const c of childrenOf(s, p.id)) walk(c, depth + 1);
  };
  walk(rootPage(s), 0);
  return out;
}

/**
 * A page's accent: its own colour, else a deterministic shade of the nearest coloured ancestor
 * (today's project-shade rule, generalised to any depth), else its type's colour.
 */
export function pageColor(s: Season, page: Page): string {
  if (page.color) return page.color;
  let cur = pageById(s, page.parentId);
  while (cur) {
    if (cur.color) return projectShade(cur.color, null, hash(page.id));
    cur = pageById(s, cur.parentId);
  }
  return typeById(s, page.typeId).color;
}

/** A soft variant for large tinted areas. */
export function lighten(hex: string, by: number): string {
  const { h, s, l } = hexToHsl(hex);
  return hslToHex({ h, s, l: Math.min(97, l + by) });
}

// ---------------------------------------------------------------- layouts and templates

export function layoutOf(s: Season, page: Page): Bereich[] {
  return page.layout ?? typeById(s, page.typeId).template;
}

/** Reading order of a layout: by order key, then column. */
export function ordered<T extends { x: number; y: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Compare layouts by what the user sees: order, columns, widths, fixed heights — not raw keys. */
function canon(items: Bereich[]): string {
  const norm = (b: Bereich, i: number): unknown => ({
    id: b.id,
    kind: b.kind,
    rank: i,
    x: b.x,
    w: b.w,
    fixedH: b.fixedH ?? null,
    title: b.title ?? null,
    rollup: !!b.config.rollup,
    filter: [...(b.config.typeFilter ?? [])].sort(),
    children: (b.children ?? []).map((c) => norm(c, 0)),
  });
  return JSON.stringify(ordered(items).map(norm));
}

/** Find a Bereich anywhere in a layout — top level or inside a Gruppe. */
export function findBereich(items: Bereich[], id: ID): { b: Bereich; groupId: ID | null } | undefined {
  for (const b of items) {
    if (b.id === id) return { b, groupId: null };
    for (const c of b.children ?? []) if (c.id === id) return { b: c, groupId: b.id };
  }
  return undefined;
}

/** The first Bereich of a kind, top level or inside a Gruppe. */
export function bereichOfKind(items: Bereich[], kind: BereichKind): Bereich | undefined {
  for (const b of ordered(items)) {
    if (b.kind === kind) return b;
    for (const c of b.children ?? []) if (c.kind === kind) return c;
  }
  return undefined;
}

/** Every Bereich of a kind in reading order, Gruppe children included — the first is the primary. */
export function bereicheOfKind(items: Bereich[], kind: BereichKind): Bereich[] {
  const out: Bereich[] = [];
  for (const b of ordered(items)) {
    if (b.kind === kind) out.push(b);
    for (const c of b.children ?? []) if (c.kind === kind) out.push(c);
  }
  return out;
}

/** The Bereich a row sits in: its own key if the layout has it, else the primary of its kind. */
export function placementOf(layout: Bereich[], kind: BereichKind, key: ID | undefined): ID | undefined {
  const all = bereicheOfKind(layout, kind);
  if (key && all.some((b) => b.id === key)) return key;
  return all[0]?.id;
}

/**
 * What a content Bereich lists: the page's rows placed in it, and with „inkl. Unterseiten" every
 * row of its kind from the pages below — whatever Bereich they sit in there, because how a child
 * page splits its lists is that page's business.
 */
export function itemsIn<T extends { pageId: ID; bereichKey?: ID }>(s: Season, page: Page, b: Bereich, rows: T[]): T[] {
  const layout = layoutOf(s, page);
  const below = b.config.rollup ? new Set(descendants(s, page.id).map((p) => p.id)) : null;
  return rows.filter((r) => (r.pageId === page.id ? placementOf(layout, b.kind, r.bereichKey) === b.id : !!below?.has(r.pageId)));
}

/** A page's own rows placed in a Bereich (no roll-up) — what removing or moving it concerns. */
export function ownItemsIn<T extends { pageId: ID; bereichKey?: ID }>(s: Season, page: Page, b: Bereich, rows: T[]): T[] {
  const layout = layoutOf(s, page);
  return rows.filter((r) => r.pageId === page.id && placementOf(layout, b.kind, r.bereichKey) === b.id);
}

/** The rows of a season a content Bereich kind draws from. */
export function rowsOfKind(s: Season, kind: BereichKind): (AnyItem & { bereichKey?: ID })[] {
  const ik = ITEM_OF_KIND[kind];
  return ik ? (s[ITEM_META[ik].coll] as AnyItem[]) : [];
}

/** Re-number order keys 0, 1, 2 … in reading order. */
export function renumbered(items: Bereich[]): Bereich[] {
  return ordered(items).map((b, i) => ({ ...b, y: i }));
}

export function sameLayout(a: Bereich[], b: Bereich[]): boolean {
  return canon(a) === canon(b);
}

export function cloneLayout(items: Bereich[]): Bereich[] {
  return JSON.parse(JSON.stringify(items)) as Bereich[];
}

/** The heading a Bereich shows: its own title, or one derived from what it shows. */
export function bereichTitle(s: Season, b: Bereich): string {
  if (b.title) return b.title;
  if (b.kind === 'unterseiten') {
    const f = b.config.typeFilter ?? [];
    if (f.length === 1) {
      const t = typeById(s, f[0]!);
      return b.config.rollup ? `Alle ${t.plural}` : t.plural;
    }
  }
  return KINDS[b.kind].label;
}

// ---------------------------------------------------------------- dates

const pad = (n: number) => String(n).padStart(2, '0');

/** Today + `days`, as a naive local date, optionally with a time. */
export function dayOffset(days: number, time?: string): string {
  const t = new Date();
  t.setDate(t.getDate() + days);
  const d = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  return time ? `${d}T${time}` : d;
}

export function duePhrase(days: number | null): string {
  if (days == null) return '';
  if (days < 0) return `überfällig ${-days} ${-days === 1 ? 'Tag' : 'Tage'}`;
  if (days === 0) return 'heute fällig';
  if (days === 1) return 'fällig morgen';
  return `fällig in ${days} Tagen`;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter((w) => /^[\p{L}]/u.test(w))
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}
