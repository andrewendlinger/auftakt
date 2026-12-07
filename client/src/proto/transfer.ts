/**
 * Moving and copying content — between pages of one season and between seasons. Pure functions
 * on season drafts; `store.ts` wraps them in transactions with a targeted undo.
 *
 * Seasons are separate databases, so across seasons a page's *type* has to exist on the other
 * side: it is matched by id (seasons set up from each other share them), then by name, and
 * created from the source's type — template included — when neither matches.
 */
import {
  bereichOfKind,
  bereicheOfKind,
  childrenOf,
  cloneLayout,
  findBereich,
  ITEM_META,
  KINDS,
  layoutOf,
  ordered,
  ownItemsIn,
  pageById,
  rootPage,
  sameLayout,
  subtree,
  treeOrder,
  typeById,
  uid,
  type Bereich,
  type BereichKind,
  type Coll,
  type ID,
  type ItemKind,
  type Page,
  type PageType,
  type Season,
  type Task,
} from './model';

/** What comes along when pages are copied (a move always takes everything). */
export interface Include {
  subpages: boolean;
  texts: boolean;
  contacts: boolean;
  links: boolean;
  openTasks: boolean;
}

export const DEFAULT_INCLUDE: Include = { subpages: true, texts: true, contacts: true, links: true, openTasks: false };

/** Something that can be moved: a page (with what is below it), a Bereich, or one content row. */
export type Target =
  | { kind: 'page'; seasonId: ID; id: ID }
  | { kind: 'bereich'; seasonId: ID; pageId: ID; id: ID }
  | { kind: ItemKind; seasonId: ID; id: ID };

interface Row {
  id: ID;
  pageId: ID;
  bereichKey?: ID;
  parentTaskId?: ID;
  status?: Task['status'];
  due?: string;
}

const rowsOf = (s: Season, coll: Coll) => s[coll] as unknown as Row[];
const setRows = (s: Season, coll: Coll, rows: Row[]) => Object.assign(s, { [coll]: rows });

/** Where a carried row sits on its new page: by default where it sat (page copies keep layouts and keys). */
type KeyOf = (r: Row) => ID | undefined;
const keepKey: KeyOf = (r) => r.bereichKey;
const setKey = (r: Row, key: ID | undefined) => {
  if (key) r.bereichKey = key;
  else delete r.bereichKey;
};

// ---------------------------------------------------------------- layouts

/** Store a page's layout; one equal to its type's template collapses back to „follows the template". */
export function writeLayout(s: Season, pageId: ID, layout: Bereich[]): void {
  const p = pageById(s, pageId);
  if (!p) return;
  p.layout = sameLayout(layout, typeById(s, p.typeId).template) ? null : cloneLayout(layout);
}

/** Append a Bereich at the end of a page's layout, renaming its id if the page already uses it. */
export function appendBereich(s: Season, pageId: ID, b: Bereich): Bereich {
  const p = pageById(s, pageId)!;
  const layout = cloneLayout(layoutOf(s, p));
  const taken = (id: ID) => !!findBereich(layout, id);
  const fresh: Bereich = cloneLayout([b])[0]!;
  if (taken(fresh.id)) fresh.id = uid('b');
  for (const c of fresh.children ?? []) if (taken(c.id) || c.id === fresh.id) c.id = uid('b');
  fresh.y = layout.reduce((m, x) => Math.max(m, x.y), -1) + 1;
  fresh.w = Math.min(12, fresh.w || KINDS[fresh.kind].w);
  fresh.x = Math.min(fresh.x, 12 - fresh.w);
  writeLayout(s, pageId, [...layout, fresh]);
  return fresh;
}

/** Make sure the page shows content of this kind; returns the Bereich it had to add, if any. */
export function ensureBereich(s: Season, pageId: ID, kind: BereichKind): Bereich | null {
  const p = pageById(s, pageId);
  if (!p || bereichOfKind(layoutOf(s, p), kind)) return null;
  return appendBereich(s, pageId, { id: uid('b'), kind, x: 0, y: 0, w: KINDS[kind].w, config: {} });
}

/** Take a Bereich out of a page's layout (top level or out of its Gruppe). */
export function takeBereich(s: Season, pageId: ID, bereichId: ID): Bereich | null {
  const p = pageById(s, pageId);
  if (!p) return null;
  const layout = cloneLayout(layoutOf(s, p));
  const found = findBereich(layout, bereichId);
  if (!found) return null;
  let next: Bereich[];
  if (found.groupId) {
    next = layout.map((b) => (b.id === found.groupId ? { ...b, children: (b.children ?? []).filter((c) => c.id !== bereichId) } : b));
    found.b.w = KINDS[found.b.kind].w;
    found.b.x = 0;
  } else next = layout.filter((b) => b.id !== bereichId);
  writeLayout(s, pageId, ordered(next).map((b, i) => ({ ...b, y: i })));
  return found.b;
}

// ---------------------------------------------------------------- types

/** How the source's types map onto the target season, and which ones the target lacks. */
export function typeMapping(src: Season, dst: Season, typeIds: ID[]): { map: Map<ID, ID>; missing: PageType[] } {
  const map = new Map<ID, ID>();
  const missing: PageType[] = [];
  for (const tid of new Set(typeIds)) {
    const t = typeById(src, tid);
    const byId = dst.types.find((x) => x.id === tid);
    const byName = dst.types.find((x) => x.name.toLowerCase() === t.name.toLowerCase());
    if (byId) map.set(tid, byId.id);
    else if (byName) map.set(tid, byName.id);
    else {
      map.set(tid, tid);
      missing.push(t);
    }
  }
  return { map, missing };
}

function applyTypes(src: Season, dst: Season, typeIds: ID[]): Map<ID, ID> {
  const { map, missing } = typeMapping(src, dst, typeIds);
  for (const t of missing) dst.types.push({ ...structuredClone(t), builtin: false });
  return map;
}

// ---------------------------------------------------------------- rows

function copyTasks(src: Season, dst: Season, pick: (t: Row) => boolean, toPage: (r: Row) => ID, resetOpen: boolean, key: KeyOf = keepKey): number {
  const rows = rowsOf(src, 'tasks').filter(pick);
  const ids = new Map(rows.map((r) => [r.id, uid('t')]));
  for (const r of rows) {
    const c: Row = { ...structuredClone(r), id: ids.get(r.id)!, pageId: toPage(r) };
    setKey(c, key(r));
    c.parentTaskId = r.parentTaskId ? ids.get(r.parentTaskId) : undefined;
    if (resetOpen) {
      c.status = 'offen';
      c.due = undefined;
    }
    rowsOf(dst, 'tasks').push(c);
  }
  return rows.length;
}

function copyRows(src: Season, dst: Season, coll: Coll, pick: (r: Row) => boolean, toPage: (r: Row) => ID, key: KeyOf = keepKey): number {
  const rows = rowsOf(src, coll).filter(pick);
  for (const r of rows) {
    const c: Row = { ...structuredClone(r), id: uid(coll[0]!), pageId: toPage(r) };
    setKey(c, key(r));
    rowsOf(dst, coll).push(c);
  }
  return rows.length;
}

/** Move rows to another page — in place within a season, out of one array into the other across. */
function moveRows(src: Season, dst: Season, coll: Coll, pick: (r: Row) => boolean, toPage: (r: Row) => ID, key: KeyOf = keepKey): number {
  const rows = rowsOf(src, coll).filter(pick);
  for (const r of rows) {
    const k = key(r);
    r.pageId = toPage(r);
    setKey(r, k);
  }
  if (src !== dst) {
    setRows(src, coll, rowsOf(src, coll).filter((r) => !rows.includes(r)));
    rowsOf(dst, coll).push(...rows);
  }
  return rows.length;
}

// ---------------------------------------------------------------- items

export interface ItemResult {
  count: number;
  added: Bereich | null;
}

/**
 * One content row (a task with its subtasks) onto another page — into the Bereich `toKey`, or
 * without one into the page's primary Bereich of its kind, which is added if the page has none.
 */
export function transferItem(src: Season, dst: Season, kind: ItemKind, id: ID, toPageId: ID, mode: 'move' | 'copy', toKey?: ID): ItemResult {
  const { coll, bereich } = ITEM_META[kind];
  const pick = (r: Row) => r.id === id || (kind === 'task' && r.parentTaskId === id);
  const key: KeyOf = () => toKey;
  let count: number;
  if (mode === 'copy') {
    count = kind === 'task' ? copyTasks(src, dst, pick, () => toPageId, false, key) : copyRows(src, dst, coll, pick, () => toPageId, key);
  } else {
    count = moveRows(src, dst, coll, pick, () => toPageId, key);
    // A subtask moved on its own becomes a task of its own on the new page.
    const moved = rowsOf(dst, coll).find((r) => r.id === id);
    if (moved?.parentTaskId && !rowsOf(dst, coll).some((r) => r.id === moved.parentTaskId && r.pageId === toPageId)) {
      moved.parentTaskId = undefined;
    }
  }
  return { count, added: toKey ? null : ensureBereich(dst, toPageId, bereich) };
}

/**
 * Move a row into another Bereich of the page it is on. A task takes its subtasks along; a
 * subtask alone cannot go (it sits wherever its task sits) — returns false for it.
 */
export function rekeyItem(s: Season, kind: ItemKind, id: ID, toKey: ID): boolean {
  const rows = rowsOf(s, ITEM_META[kind].coll);
  const row = rows.find((r) => r.id === id);
  if (!row || row.parentTaskId) return false;
  for (const r of rows) if (r.id === id || (kind === 'task' && r.parentTaskId === id)) setKey(r, toKey);
  return true;
}

// ---------------------------------------------------------------- Bereiche

export interface BereichResult {
  /** The Bereich as it now sits on the target page — its key renamed if the page already used it. */
  into: Bereich;
  /** Another Bereich of the same kind the target page already had — the moved one sits beside it. */
  besides: Bereich | undefined;
  rows: number;
}

export const CONTENT: Partial<Record<BereichKind, Coll>> = { aufgaben: 'tasks', termine: 'events', kontakte: 'contacts', links: 'links' };

/**
 * A Bereich onto another page, as itself: its key travels along (renamed on a collision) and the
 * rows placed in it follow under that key; a Notiz brings its text; a view (Unterseiten,
 * Statistik …) only brings itself — what it shows is the target page's. A target page that already
 * has a Bereich of that kind keeps it: the two sit side by side, nothing is merged.
 */
export function transferBereich(
  src: Season,
  dst: Season,
  fromPageId: ID,
  bereichId: ID,
  toPageId: ID,
  mode: 'move' | 'copy',
): BereichResult | null {
  const from = pageById(src, fromPageId);
  const to = pageById(dst, toPageId);
  if (!from || !to) return null;
  const found = findBereich(layoutOf(src, from), bereichId);
  if (!found) return null;
  const b = cloneLayout([found.b])[0]!;
  if (found.groupId) {
    b.w = KINDS[b.kind].w;
    b.x = 0;
  }
  const parts = [found.b, ...(found.b.children ?? [])];
  // Which rows sit in it — decided before the layout changes, since placement depends on it.
  const carried = parts.map((x) => {
    const coll = CONTENT[x.kind];
    return coll ? new Set(ownItemsIn(src, from, x, rowsOf(src, coll)).map((r) => r.id)) : new Set<ID>();
  });
  const texts = parts.map((x) => from.texts[x.id]);
  const besides = CONTENT[b.kind] ? bereicheOfKind(layoutOf(dst, to), b.kind)[0] : undefined;
  if (mode === 'move') takeBereich(src, fromPageId, bereichId);

  const placed = appendBereich(dst, toPageId, b);
  const placedAll = [placed, ...(placed.children ?? [])];
  const target = pageById(dst, toPageId)!;
  placedAll.forEach((x, i) => {
    if (texts[i]) target.texts = { ...target.texts, [x.id]: texts[i]! };
  });
  if (mode === 'move') {
    const source = pageById(src, fromPageId)!;
    const rest = { ...source.texts };
    for (const x of parts) delete rest[x.id];
    source.texts = rest;
  }
  let rows = 0;
  parts.forEach((x, i) => {
    const coll = CONTENT[x.kind];
    if (!coll) return;
    const ids = carried[i]!;
    const pick = (r: Row) => ids.has(r.id);
    const key: KeyOf = () => placedAll[i]!.id;
    if (mode === 'move') rows += moveRows(src, dst, coll, pick, () => toPageId, key);
    else if (coll === 'tasks') rows += copyTasks(src, dst, (r) => pick(r) && r.status !== 'erledigt', () => toPageId, true, key);
    else rows += copyRows(src, dst, coll, pick, () => toPageId, key);
  });
  return { into: placed, besides, rows };
}

// ---------------------------------------------------------------- pages

export interface CopyResult {
  pages: number;
  rows: number;
  createdTypes: PageType[];
  map: Map<ID, ID>;
}

/**
 * Copy the `selected` pages of `src` into `dst`. Each copy goes under the copy of its nearest
 * selected ancestor, or under `topParent` when none of its ancestors comes along — so picking
 * „Künstler A" without „Projekt X" puts it directly under the festival.
 */
export function copyPages(src: Season, dst: Season, selected: Set<ID>, topParent: ID, inc: Include): CopyResult {
  const order = treeOrder(src).map((r) => r.page).filter((p) => selected.has(p.id));
  const before = dst.types.length;
  const typeMap = applyTypes(src, dst, order.map((p) => p.typeId));
  const map = new Map<ID, ID>();
  for (const p of order) {
    let anc = pageById(src, p.parentId);
    while (anc && !selected.has(anc.id)) anc = pageById(src, anc.parentId);
    const parentId = (anc && map.get(anc.id)) ?? topParent;
    const id = uid('p');
    map.set(p.id, id);
    dst.pages.push({
      ...structuredClone(p),
      id,
      typeId: typeMap.get(p.typeId) ?? p.typeId,
      parentId,
      order: childrenOf(dst, parentId).length,
      notes: inc.texts ? p.notes : undefined,
      texts: inc.texts ? { ...p.texts } : {},
      alsoUnder: [],
    });
  }
  // References survive only where both ends came along.
  for (const p of order) {
    const copy = pageById(dst, map.get(p.id));
    if (copy) copy.alsoUnder = p.alsoUnder.map((u) => map.get(u)).filter((u): u is ID => !!u);
  }
  const on = (r: Row) => map.has(r.pageId);
  const to = (r: Row) => map.get(r.pageId)!;
  let rows = 0;
  if (inc.contacts) rows += copyRows(src, dst, 'contacts', on, to);
  if (inc.links) rows += copyRows(src, dst, 'links', on, to);
  if (inc.openTasks) rows += copyTasks(src, dst, (r) => on(r) && r.status !== 'erledigt', to, true);
  return { pages: order.length, rows, createdTypes: dst.types.slice(before), map };
}

/** Move a page and everything below it, with all of its content, into another season. */
export function movePagesAcross(src: Season, dst: Season, pageId: ID, dstParent: ID): CopyResult {
  const tree = subtree(src, pageId);
  const ids = new Set(tree.map((p) => p.id));
  const before = dst.types.length;
  const typeMap = applyTypes(src, dst, tree.map((p) => p.typeId));
  const top = tree[0]!;
  const oldParent = top.parentId;
  src.pages = src.pages.filter((p) => !ids.has(p.id));
  if (oldParent) childrenOf(src, oldParent).forEach((p, i) => (p.order = i));
  for (const p of src.pages) p.alsoUnder = p.alsoUnder.filter((u) => !ids.has(u));
  for (const p of tree) {
    p.typeId = typeMap.get(p.typeId) ?? p.typeId;
    p.alsoUnder = p.alsoUnder.filter((u) => ids.has(u));
    if (p.id === top.id) {
      p.parentId = dstParent;
      p.order = childrenOf(dst, dstParent).length;
    }
    dst.pages.push(p);
  }
  let rows = 0;
  for (const coll of ['tasks', 'events', 'contacts', 'links'] as Coll[]) rows += moveRows(src, dst, coll, (r) => ids.has(r.pageId), (r) => r.pageId);
  return { pages: tree.length, rows, createdTypes: dst.types.slice(before), map: new Map(tree.map((p) => [p.id, p.id])) };
}

/** Counts for a dialog's summary line, computed from the source without changing anything. */
export function countContent(s: Season, pageIds: Set<ID>) {
  const on = (r: { pageId: ID }) => pageIds.has(r.pageId);
  const tasks = s.tasks.filter(on);
  return {
    texts: [...pageIds].filter((id) => {
      const p = pageById(s, id);
      return !!p && (!!p.notes || Object.values(p.texts).some(Boolean));
    }).length,
    contacts: s.contacts.filter(on).length,
    links: s.links.filter(on).length,
    openTasks: tasks.filter((t) => t.status !== 'erledigt').length,
    doneTasks: tasks.filter((t) => t.status === 'erledigt').length,
    events: s.events.filter(on).length,
  };
}

/** The page in `dst` that best matches `srcPageId`'s parent — same name — else the root. */
export function matchingParent(src: Season, dst: Season, srcPage: Page): ID {
  const parent = pageById(src, srcPage.parentId);
  if (parent && parent.parentId !== null) {
    const same = dst.pages.find((p) => p.name === parent.name && p.typeId === parent.typeId);
    if (same) return same.id;
  }
  return rootPage(dst).id;
}
