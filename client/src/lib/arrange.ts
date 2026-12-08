import type { Bereich, BereichKind, ContentKind, ID } from '../api/types';
import { flatBereiche, isContentKind, placementKey, readingOrder } from './bereiche';
import { flow, ranks, shortestFit, type Item } from './gridLayout';

/**
 * The arranging mode's layout edits — pure, so `check:unit` reaches every gesture's outcome. Each
 * takes a layout and answers the next one; nothing here talks to the server. Widths mirror the
 * server's `KIND_META` (server/src/lib/bereiche.ts), which refuses a Bereich narrower than `minW`.
 */

/** Start width, narrowest width (columns) and the height assumed before a Bereich is measured. */
export const KIND_SIZE: Record<BereichKind, { w: number; minW: number; est: number }> = {
  aufgaben: { w: 12, minW: 4, est: 320 },
  termine: { w: 5, minW: 3, est: 200 },
  kontakte: { w: 4, minW: 3, est: 160 },
  links: { w: 4, minW: 3, est: 160 },
  notiz: { w: 12, minW: 2, est: 140 },
  unterseiten: { w: 12, minW: 3, est: 200 },
  aufmerksamkeit: { w: 6, minW: 3, est: 220 },
  statistik: { w: 12, minW: 3, est: 130 },
  gruppe: { w: 6, minW: 4, est: 220 },
};

/** The „+ Bereich" catalog: its order, and the line under each kind. */
export const CATALOG: ReadonlyArray<{ kind: BereichKind; hint: string }> = [
  { kind: 'aufgaben', hint: 'Aufgabentabelle mit Status, Fälligkeit und Spalten' },
  { kind: 'termine', hint: 'Proben, Konzerte, Anreisen und Fristen' },
  { kind: 'kontakte', hint: 'Ansprechpersonen mit Rolle, E-Mail und Telefon' },
  { kind: 'links', hint: 'Verträge, Rider, Pläne, Tabellen' },
  { kind: 'notiz', hint: 'Freier Text mit eigenem Namen, z. B. „Technik & Ablauf"' },
  { kind: 'unterseiten', hint: 'Karten der Seiten darunter, nach Typ filterbar' },
  { kind: 'aufmerksamkeit', hint: 'Überfälliges und bald Fälliges' },
  { kind: 'statistik', hint: 'Fortschritt, offen, überfällig, bald fällig' },
  { kind: 'gruppe', hint: 'Ein Kasten, der mehrere Bereiche nebeneinander hält' },
];

/** A Gruppe holds at most this many Bereiche — beyond it the parts get too narrow to read. */
export const GROUP_MAX = 4;

/** Every key the layout uses, Gruppe children included. */
export function layoutKeys(layout: readonly Bereich[]): Set<string> {
  return new Set(flatBereiche(layout).map((b) => b.key));
}

/**
 * A key no Bereich of the layout uses — readable (`termine-k3x9`) and inside the server's
 * `[A-Za-z0-9_-]{1,64}`. A random tail rather than a counter, so a key trashed rows still name
 * (a removed Bereich's entries in the Papierkorb) is not handed out again by accident.
 */
export function freshKey(kind: BereichKind, taken: ReadonlySet<string>, random: () => number = Math.random): string {
  for (;;) {
    const key = `${kind}-${Math.floor(random() * 36 ** 4).toString(36).padStart(4, '0')}`;
    if (!taken.has(key)) return key;
  }
}

/** A new Bereich of a kind, as the catalog adds it — sized, titled where a name is the point. */
export function newBereich(kind: BereichKind, key: string): Bereich {
  const b: Bereich = { key, kind, x: 0, w: KIND_SIZE[kind].w, y: 0 };
  if (kind === 'notiz') b.title = 'Neue Notiz';
  if (kind === 'gruppe') {
    b.title = 'Neue Gruppe';
    b.children = [];
  }
  // The views read over everything below by default — a Statistik of one page is rarely meant.
  if (kind === 'aufmerksamkeit' || kind === 'statistik') b.config = { rollup: true };
  return b;
}

/** Order keys 0, 1, 2 … in reading order, children likewise — what every edit leaves behind. */
export function rerank(layout: readonly Bereich[]): Bereich[] {
  return readingOrder(layout).map((b, i) => ({
    ...b,
    y: i,
    ...(b.children ? { children: b.children.map((c, j) => ({ ...c, y: j })) } : {}),
  }));
}

/** Append a top-level Bereich at column `x`, after everything else in reading order. */
export function addTop(layout: readonly Bereich[], b: Bereich, x: number): Bereich[] {
  const y = layout.reduce((m, o) => Math.max(m, o.y), -1) + 1;
  return [...layout, { ...b, x: Math.max(0, Math.min(x, 12 - b.w)), y }];
}

/** A Gruppe's child: no columns of its own (it stacks in the Gruppe's width), its kind's start width kept for when it is lifted out. */
function asChild(b: Bereich, y: number): Bereich {
  const c: Bereich = { ...b, x: 0, w: KIND_SIZE[b.kind].w, y };
  delete c.h;
  delete c.children;
  return c;
}

/** Put `b` into the Gruppe `groupKey` at `index` (end when omitted). Refused for a Gruppe or a full Gruppe. */
export function addToGroup(layout: readonly Bereich[], groupKey: string, b: Bereich, index?: number): Bereich[] | null {
  if (b.kind === 'gruppe') return null;
  const group = layout.find((g) => g.key === groupKey && g.kind === 'gruppe');
  if (!group || (group.children ?? []).length >= GROUP_MAX) return null;
  return layout.map((g) => {
    if (g.key !== groupKey) return g;
    const kids = readingOrder(g.children ?? []);
    kids.splice(index ?? kids.length, 0, asChild(b, 0));
    return { ...g, children: kids.map((c, i) => ({ ...c, y: i })) };
  });
}

/** The layout without the Bereich `key` — a top-level one, or a Gruppe's child; a Gruppe goes with its children. */
export function withoutKey(layout: readonly Bereich[], key: string): Bereich[] {
  return layout
    .filter((b) => b.key !== key)
    .map((b) => (b.children?.some((c) => c.key === key) ? { ...b, children: b.children.filter((c) => c.key !== key) } : b));
}

/** A Bereich by key, top level or inside a Gruppe (`group` is then that Gruppe's key). */
export function findKey(layout: readonly Bereich[], key: string): { b: Bereich; group: string | null } | undefined {
  for (const b of layout) {
    if (b.key === key) return { b, group: null };
    for (const c of b.children ?? []) if (c.key === key) return { b: c, group: b.key };
  }
  return undefined;
}

/** One Bereich's fields changed, wherever it sits. `undefined` in the patch removes the field. */
export function patchBereich(layout: readonly Bereich[], key: string, patch: Partial<Omit<Bereich, 'key' | 'kind'>>): Bereich[] {
  const set = (b: Bereich): Bereich => {
    if (b.key !== key) return b;
    const next = { ...b, ...patch } as Bereich & Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
    return next;
  };
  return layout.map((b) => (b.children ? { ...set(b), children: b.children.map(set) } : set(b)));
}

/** Move a Bereich (top level or a child elsewhere) into a Gruppe at `index`. Null when refused or unchanged. */
export function moveIntoGroup(layout: readonly Bereich[], key: string, groupKey: string, index: number): Bereich[] | null {
  const found = findKey(layout, key);
  if (!found || key === groupKey) return null;
  const rest = withoutKey(layout, key);
  const next = addToGroup(rest, groupKey, found.b, index);
  if (!next) return null;
  const out = rerank(next);
  return sameArrangement(out, layout) ? null : out;
}

/** Where a finished grid gesture put each box: column, width and, for a resized one, its height. */
export interface Landing {
  /** The gesture's plan, flowed — `id` is the Bereich key. */
  placed: ReadonlyArray<{ id: string; x: number; w: number; top: number }>;
  /** The resized Bereich and its new width and fixed height (null = grows with content). */
  resized?: { key: string; w: number; h: number | null };
  /** A Gruppe child that was lifted out and dropped onto the grid. */
  lifted?: string;
}

/**
 * Turn a finished grid gesture into the next layout (the mockup's `Grid.apply`): every box takes
 * its column and its rank in the flowed plan as `y`; a resized one its width and height; a lifted
 * child leaves its Gruppe and becomes a top-level Bereich where it landed. Null when nothing the
 * user sees changed — releasing exactly where the gesture started writes nothing.
 */
export function landGesture(layout: readonly Bereich[], land: Landing): Bereich[] | null {
  const pos = new Map(land.placed.map((p) => [p.id, p]));
  const order = ranks(land.placed.map((p) => ({ ...p, h: 0, key: 0 })));
  let next: Bereich[] = [...layout];
  if (land.lifted) {
    const found = findKey(layout, land.lifted);
    const p = pos.get(land.lifted);
    if (!found || !found.group || !p) return null;
    const lifted: Bereich = { ...found.b, x: p.x, w: Math.max(p.w, KIND_SIZE[found.b.kind].minW) };
    delete lifted.children;
    next = [...withoutKey(layout, land.lifted), lifted];
  }
  next = next.map((b) => {
    const p = pos.get(b.key);
    if (!p) return b;
    const r: Bereich = { ...b, x: p.x, y: order.get(b.key) ?? b.y };
    if (land.resized?.key === b.key) {
      r.w = land.resized.w;
      if (land.resized.h === null) delete r.h;
      else r.h = land.resized.h;
    }
    return r;
  });
  const out = rerank(next);
  return sameArrangement(out, layout) ? null : out;
}

/** Equal by what the user sees: order, columns, widths, heights, titles, settings, Gruppe parts. */
export function sameArrangement(a: readonly Bereich[], b: readonly Bereich[]): boolean {
  const canon = (l: readonly Bereich[]): string =>
    JSON.stringify(
      readingOrder(l).map((x) => ({
        key: x.key,
        kind: x.kind,
        x: x.x,
        w: x.w,
        h: x.h ?? null,
        title: x.title ?? null,
        rollup: !!x.config?.rollup,
        typeFilter: [...(x.config?.typeFilter ?? [])].sort(),
        children: readingOrder(x.children ?? []).map((c) => c.key),
      })),
    );
  return canon(a) === canon(b);
}

/**
 * The boxes `flow` places for a layout, with the heights the tiles measure (or their estimate). A
 * fixed `h` is a cap, so a tile counts at what it measures below it — as `Grid` flows it.
 */
export function itemsOf(layout: readonly Bereich[], heightOf: (b: Bereich) => number): Item[] {
  const order = new Map(readingOrder(layout).map((b, i) => [b.key, i]));
  return layout.map((b) => ({ id: b.key, x: b.x, w: b.w, key: order.get(b.key) ?? 0, h: Math.min(b.h ?? Infinity, heightOf(b)) }));
}

/** Where a Bereich of width `w` added by the catalog sits highest, given the boxes as measured. */
export function freeColumn(layout: readonly Bereich[], w: number, heightOf: (b: Bereich) => number): number {
  return shortestFit(flow(itemsOf(layout, heightOf)), w);
}

/* ---------- removing a Bereich ---------- */

/** What one part of a Bereich being removed holds, and where its entries could go instead. */
export interface Held {
  part: Bereich;
  /** Live entries placed in it (a Notiz: 1 when its text is not blank). */
  count: number;
  /** Bereiche of the same kind that stay on the page, first = the primary afterwards. */
  alternatives: Bereich[];
}

/**
 * The removal question (SPEC §1): for the Bereich `key` — or each part of a Gruppe — how many
 * entries it holds and which same-kind Bereiche stay. Entries can move only when every holding
 * part has somewhere to go and none is a Notiz with text (a text has no other place: the server
 * refuses). `counts` is per part key, from the rows the page shows (archived tasks included).
 */
export function removalOf(
  layout: readonly Bereich[],
  key: string,
  counts: ReadonlyMap<string, number>,
): { held: Held[]; canMove: boolean } | null {
  const found = findKey(layout, key);
  if (!found) return null;
  const after = flatBereiche(withoutKey(layout, key));
  const held: Held[] = [];
  for (const part of [found.b, ...(found.b.children ?? [])]) {
    const count = counts.get(part.key) ?? 0;
    if (count === 0) continue;
    held.push({ part, count, alternatives: isContentKind(part.kind) ? after.filter((b) => b.kind === part.kind) : [] });
  }
  return { held, canMove: held.length > 0 && held.every((h) => h.alternatives.length > 0) };
}

/**
 * Entries per Bereich key, counted the way the server's `holdings` does: every live row of the
 * page (archived tasks and subtasks included) where its `bereich_key` places it; a Notiz counts
 * once when its text is not blank.
 */
export function holdingCounts(
  layout: readonly Bereich[],
  rows: { [K in ContentKind]?: ReadonlyArray<{ bereich_key: string | null }> },
  texts: ReadonlyArray<{ bereich_key: string; body: string | null }>,
): Map<string, number> {
  const out = new Map<string, number>();
  const add = (key: string | null) => key !== null && out.set(key, (out.get(key) ?? 0) + 1);
  for (const [kind, list] of Object.entries(rows) as Array<[ContentKind, Array<{ bereich_key: string | null }>]>) {
    for (const r of list) add(placementKey(layout, kind, r.bereich_key));
  }
  const notes = new Set(flatBereiche(layout).filter((b) => b.kind === 'notiz').map((b) => b.key));
  for (const t of texts) if (notes.has(t.bereich_key) && (t.body ?? '').trim()) add(t.bereich_key);
  return out;
}

/**
 * The toast after „Als Vorlage für alle …": what the server did beyond the template — followers
 * it froze because the new template would hide their entries, and pages with an own layout that
 * now equals it and follow it again (the adopting page itself is not news).
 */
export function adoptionMessage(base: string, result: { frozen: readonly ID[]; collapsed: readonly ID[] }, pageId: ID): string {
  const parts: string[] = [];
  const frozen = result.frozen.length;
  if (frozen) parts.push(`${frozen === 1 ? 'eine Seite behält' : `${frozen} Seiten behalten`} ihr Layout, weil sonst Einträge verschwänden`);
  const again = result.collapsed.filter((id) => id !== pageId).length;
  if (again) parts.push(`${again === 1 ? 'eine Seite folgt' : `${again} Seiten folgen`} ihr wieder`);
  return parts.length ? `${base} — ${parts.join(', ')}` : base;
}

/**
 * Whether two `bereich_key`s put an item in the same list on a page — NULL and unknown keys land
 * in the primary (`placementKey`). A move between them changes nothing and is not offered.
 */
export function sameList(layout: readonly Bereich[], kind: ContentKind, a: string | null, b: string | null): boolean {
  if (a === b) return true;
  const at = placementKey(layout, kind, a);
  return at !== null && at === placementKey(layout, kind, b);
}
