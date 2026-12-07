import {
  KIND_META,
  cloneLayout,
  flatBereiche,
  placementKey,
  primaryKey,
  sameLayout,
  validateLayout,
  type Bereich,
  type BereichKind,
  type ContentKind,
} from './bereiche';
import { HttpError } from './query';
import type { Database } from './sqlite';

/**
 * The page tree on the database side — liveness, scopes, and the layout writes every route goes
 * through (SPEC §1). A soft delete stamps a whole subtree into one batch (C4), so a row with
 * `deleted_at IS NULL` has a live page and live ancestors; nothing here joins upwards to check.
 */

export const ITEM_TABLES = ['tasks', 'events', 'contacts', 'links'] as const;
export type ItemTable = (typeof ITEM_TABLES)[number];
export const KIND_OF_TABLE: Record<ItemTable, ContentKind> = {
  tasks: 'aufgaben',
  events: 'termine',
  contacts: 'kontakte',
  links: 'links',
};
const TABLE_OF_KIND: Record<ContentKind, ItemTable> = {
  aufgaben: 'tasks',
  termine: 'events',
  kontakte: 'contacts',
  links: 'links',
};

export interface PageRow {
  id: number;
  type_id: number;
  parent_id: number | null;
  sort_order: number;
  name: string;
  layout: string | null;
  deleted_at: string | null;
  del_batch: number | null;
}

export function getPage(db: Database, id: unknown): PageRow | undefined {
  const n = Number(id);
  if (!Number.isSafeInteger(n)) return undefined;
  return db.prepare('SELECT * FROM pages WHERE id = ?').get(n) as PageRow | undefined;
}

/** A live page, or an HttpError with `status`. */
export function livePage(db: Database, id: unknown, status = 404, message = 'Seite nicht gefunden'): PageRow {
  const page = getPage(db, id);
  if (!page || page.deleted_at) throw new HttpError(status, message);
  return page;
}

/** Is page `a` the page `b`, or below it in the home tree? Guarded against a cycle in stored data. */
export function isWithin(db: Database, a: number, b: number): boolean {
  const parentOf = db.prepare('SELECT parent_id FROM pages WHERE id = ?');
  const seen = new Set<number>();
  let cur: number | null = a;
  while (cur !== null && !seen.has(cur)) {
    if (cur === b) return true;
    seen.add(cur);
    cur = (parentOf.get(cur) as { parent_id: number | null } | undefined)?.parent_id ?? null;
  }
  return false;
}

/** The page and its live descendants, parents before children. */
export function liveSubtree(db: Database, id: number): number[] {
  const children = db.prepare(
    'SELECT id FROM pages WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, id',
  );
  const out = [id];
  const seen = new Set(out);
  for (let i = 0; i < out.length; i++) {
    for (const r of children.all(out[i]!) as Array<{ id: number }>) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r.id);
    }
  }
  return out;
}

/**
 * What a roll-up („inkl. Unterseiten", `?below=1`) spans: the page, its live subtree, and every
 * live page shown also under a page in scope, with its subtree (decided with Andre, SPEC §9 R).
 * References can loop (A under B, B under A; `canReference` allows it), so the walk is
 * deduplicated by a visited set.
 */
export function rollupScope(db: Database, id: number): number[] {
  return treeIndex(db).scope(id);
}

/** The live tree and its references, read once — for reads that need many pages' scopes. */
export interface TreeIndex {
  /** Live direct children, in their order. */
  children(id: number): number[];
  /** The live pages also shown under this one. */
  shownUnder(id: number): number[];
  /** `rollupScope` over this snapshot, in `walk` order. */
  scope(id: number): number[];
  /**
   * The scope in reading order, depth-first, each page once: under its home parent whenever that
   * is in scope, else at its first reference position.
   */
  walk(id: number): Array<{ id: number; depth: number }>;
}

export function treeIndex(db: Database): TreeIndex {
  const kids = new Map<number, number[]>();
  const shown = new Map<number, number[]>();
  const add = (m: Map<number, number[]>, k: number, v: number): void => {
    const list = m.get(k);
    if (list) list.push(v);
    else m.set(k, [v]);
  };
  const pages = db
    .prepare('SELECT id, parent_id FROM pages WHERE deleted_at IS NULL AND parent_id IS NOT NULL ORDER BY sort_order, id')
    .all() as Array<{ id: number; parent_id: number }>;
  for (const p of pages) add(kids, p.parent_id, p.id);
  // Only the shown page's liveness matters: the page it is shown under is reached by the walk,
  // which never enters a trashed page.
  const refs = db
    .prepare(
      `SELECT r.page_id, r.under_id FROM page_refs r JOIN pages p ON p.id = r.page_id
        WHERE p.deleted_at IS NULL ORDER BY r.page_id`,
    )
    .all() as Array<{ page_id: number; under_id: number }>;
  for (const r of refs) add(shown, r.under_id, r.page_id);
  const homeOf = new Map(pages.map((p) => [p.id, p.parent_id]));
  const reach = (id: number): Set<number> => {
    const seen = new Set([id]);
    for (const p of seen) for (const n of [...(kids.get(p) ?? []), ...(shown.get(p) ?? [])]) seen.add(n);
    return seen;
  };
  const walk = (id: number): Array<{ id: number; depth: number }> => {
    const inScope = reach(id);
    const under = new Map<number, number[]>();
    const placed = new Set([id]);
    const order = (): Array<{ id: number; depth: number }> => {
      const out: Array<{ id: number; depth: number }> = [];
      const visit = (p: number, depth: number): void => {
        out.push({ id: p, depth });
        for (const c of under.get(p) ?? []) visit(c, depth + 1);
      };
      visit(id, 0);
      return out;
    };
    const put = (host: number, p: number): void => {
      placed.add(p);
      add(under, host, p);
      claim(p);
    };
    // A page shown here takes this place only when its home is out of scope: one whose home is in
    // scope is placed there, so a reference never pulls a subtree away from its home.
    const claim = (x: number): void => {
      for (const c of kids.get(x) ?? []) if (!placed.has(c)) put(x, c);
      for (const r of shown.get(x) ?? []) if (!placed.has(r) && !inScope.has(homeOf.get(r)!)) put(x, r);
    };
    claim(id);
    // Left over: a home in scope that is reached only through its own page's references, so no
    // home position is reachable — the first reference position takes it instead.
    while (placed.size < inScope.size) {
      const host = order().find((x) => (shown.get(x.id) ?? []).some((r) => !placed.has(r)))!.id;
      put(host, shown.get(host)!.find((r) => !placed.has(r))!);
    }
    return order();
  };
  return {
    children: (id) => kids.get(id) ?? [],
    shownUnder: (id) => shown.get(id) ?? [],
    scope: (id) => walk(id).map((p) => p.id),
    walk,
  };
}

/**
 * The pages a request covers: `page_id` alone is that page, with `below` its roll-up scope, and no
 * `page_id` is the whole season (undefined). A missing or trashed page covers nothing rather than
 * failing open to every row.
 */
export function requestScope(db: Database, pageId: number | undefined, below: boolean): number[] | undefined {
  if (pageId === undefined) return undefined;
  if (!db.prepare('SELECT 1 FROM pages WHERE id = ? AND deleted_at IS NULL').get(pageId)) return [];
  return below ? rollupScope(db, pageId) : [pageId];
}

/** What the home tree forbids of showing `page` also under `underId`, or null. */
function treeRefusal(db: Database, page: PageRow, underId: number): string | null {
  if (page.parent_id === null) return 'Die Festivalseite steht schon über allem.';
  if (underId === page.id || isWithin(db, underId, page.id)) return 'Eine Seite kann nicht unter sich selbst erscheinen.';
  if (page.parent_id === underId) return 'Die Seite liegt schon hier.';
  return null;
}

/** Why `pageId` cannot also be shown under `underId`, or null — the mockup's `canReference`. */
export function refRefusal(db: Database, page: PageRow, underId: number): string | null {
  const refused = treeRefusal(db, page, underId);
  if (refused) return refused;
  if (db.prepare('SELECT 1 FROM page_refs WHERE page_id = ? AND under_id = ?').get(page.id, underId)) {
    return 'Die Seite wird hier schon gezeigt.';
  }
  return null;
}

export interface PageRef {
  page_id: number;
  under_id: number;
}

/** Where a move puts a page — its old place comes back as `before`, so the same call undoes it. */
export interface PagePlace {
  parent_id: number;
  index: number;
  /** References the move dropped, re-added on the way back where they are allowed again. */
  refs: PageRef[];
}

/**
 * Re-parent and reorder one page among its new siblings. The root is fixed, and a page never goes
 * below itself. Siblings are renumbered 0..n-1 without touching `updated_at` (a position is not an
 * edit, TTU-06); the page itself is stamped only when its parent changes. References the new place
 * makes refusable go — one under the new parent would show the page twice, one under a page now
 * below its own page would show that page below itself — including those of trashed pages, which
 * a restore would otherwise bring back as a loop.
 */
export function movePage(db: Database, pageId: number, parentId: number, index: number, refs: readonly PageRef[] = []): PagePlace {
  const page = livePage(db, pageId);
  if (page.parent_id === null) throw new HttpError(409, 'Die Festivalseite steht über allem und lässt sich nicht verschieben.');
  livePage(db, parentId, 400, 'Das Ziel gibt es nicht (mehr).');
  if (isWithin(db, parentId, pageId)) throw new HttpError(409, 'Eine Seite lässt sich nicht unter sich selbst legen.');

  const siblings = (parent: number): number[] =>
    (db.prepare('SELECT id FROM pages WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, id').all(parent) as Array<{ id: number }>)
      .map((r) => r.id);
  const renumber = db.prepare('UPDATE pages SET sort_order = ? WHERE id = ?');
  const oldParent = page.parent_id;
  const oldSiblings = siblings(oldParent);
  const before: PagePlace = { parent_id: oldParent, index: Math.max(0, oldSiblings.indexOf(pageId)), refs: [] };

  if (oldParent !== parentId) oldSiblings.filter((id) => id !== pageId).forEach((id, i) => renumber.run(i, id));
  const next = siblings(parentId).filter((id) => id !== pageId);
  next.splice(Math.max(0, Math.min(Number.isFinite(index) ? index : next.length, next.length)), 0, pageId);
  next.forEach((id, i) => renumber.run(i, id));
  if (oldParent !== parentId) {
    db.prepare("UPDATE pages SET parent_id = ?, updated_at = datetime('now', 'localtime') WHERE id = ?").run(parentId, pageId);
  }
  const drop = db.prepare('DELETE FROM page_refs WHERE page_id = ? AND under_id = ?');
  for (const r of db.prepare('SELECT page_id, under_id FROM page_refs ORDER BY page_id, under_id').all() as unknown as PageRef[]) {
    const page = getPage(db, r.page_id);
    if (page && treeRefusal(db, page, r.under_id)) {
      drop.run(r.page_id, r.under_id);
      before.refs.push(r);
    }
  }
  for (const r of refs) {
    const page = getPage(db, r.page_id);
    if (page?.deleted_at === null && getPage(db, r.under_id)?.deleted_at === null && !refRefusal(db, page, r.under_id)) {
      db.prepare('INSERT INTO page_refs (page_id, under_id) VALUES (?, ?)').run(r.page_id, r.under_id);
    }
  }
  ensureVisible(db, parentId);
  return before;
}

/* ---------- layouts ---------- */

/** A stored layout or template; one that no longer validates reads as empty rather than throwing on every view. */
export function parseLayout(raw: unknown): Bereich[] {
  if (typeof raw !== 'string') return [];
  try {
    const r = validateLayout(JSON.parse(raw));
    return r.ok ? r.layout : [];
  } catch {
    return [];
  }
}

/** A layout from a request — an array or its JSON text — normalised, or a 400 naming the first problem. */
export function requestLayout(raw: unknown): Bereich[] {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'Layout ist kein gültiges JSON');
    }
  }
  const r = validateLayout(value);
  if (!r.ok) throw new HttpError(400, r.error);
  return r.layout;
}

export function templateOf(db: Database, typeId: number): Bereich[] {
  const row = db.prepare('SELECT template FROM page_types WHERE id = ?').get(typeId) as { template: string } | undefined;
  return parseLayout(row?.template);
}

/** What the page shows: its own layout, else its type's template. */
export function layoutOf(db: Database, page: Pick<PageRow, 'layout' | 'type_id'>): Bereich[] {
  return page.layout !== null ? parseLayout(page.layout) : templateOf(db, page.type_id);
}

const count = (db: Database, sql: string, ...args: Array<string | number>): number =>
  Number((db.prepare(sql).get(...args) as { n: number }).n);

/**
 * What `layout` would hide on this page, in German, or null: live items (archived tasks included)
 * of a kind it has no Bereich for, or a text whose Notiz it lacks. A blank text shows nothing
 * either way, so it does not count.
 */
export function hiddenBy(
  db: Database,
  pageId: number,
  layout: readonly Bereich[],
  leaving: ReadonlyMap<string, readonly number[]> = new Map(),
): string | null {
  const flat = flatBereiche(layout);
  // Rows on their way off the page (`leaving`, by table) need no Bereich here.
  const gone = (table: string): string => JSON.stringify(leaving.get(table) ?? []);
  for (const table of ITEM_TABLES) {
    const kind = KIND_OF_TABLE[table];
    if (flat.some((b) => b.kind === kind)) continue;
    const n = count(
      db,
      `SELECT COUNT(*) AS n FROM ${table} WHERE page_id = ? AND deleted_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))`,
      pageId,
      gone(table),
    );
    if (n > 0) {
      return `Auf der Seite liegen noch ${n} ${n === 1 ? 'Eintrag' : 'Einträge'} für „${KIND_META[kind].label}“ — ohne einen solchen Bereich wären sie nicht mehr zu sehen.`;
    }
  }
  const notes = JSON.stringify(flat.filter((b) => b.kind === 'notiz').map((b) => b.key));
  const texts = count(
    db,
    `SELECT COUNT(*) AS n FROM texts WHERE page_id = ? AND deleted_at IS NULL AND TRIM(COALESCE(body, '')) <> ''
        AND bereich_key NOT IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`,
    pageId,
    notes,
    gone('texts'),
  );
  if (texts > 0) return 'Eine Notiz mit Text hätte keinen Bereich mehr.';
  const unlisted = unlistedChildTypes(db, pageId, layout);
  return unlisted.length ? `„${unlisted[0]!.plural}“ stünden auf der Übersicht in keiner Liste mehr.` : null;
}

/** Whether a layout has an Unterseiten Bereich that lists pages of `typeKey` (no filter = every type). */
export function listsType(layout: readonly Bereich[], typeKey: string): boolean {
  return flatBereiche(layout).some(
    (b) => b.kind === 'unterseiten' && (!b.config?.typeFilter || b.config.typeFilter.includes(typeKey)),
  );
}

/**
 * Types of the root's live children that no Unterseiten Bereich of `layout` lists. Only the root:
 * it is the one page reached by nothing but its own lists, so a child it does not list is on no
 * page at all (the conversion's `verify` holds every season to this). Deeper down a page may sit
 * in no list — that is an arrangement, not a loss.
 */
function unlistedChildTypes(db: Database, pageId: number, layout: readonly Bereich[]): Array<{ key: string; plural: string }> {
  const kids = db
    .prepare(
      `SELECT DISTINCT t.key, t.plural FROM pages p JOIN page_types t ON t.id = p.type_id
        WHERE p.parent_id = ? AND p.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM pages r WHERE r.id = ? AND r.parent_id IS NULL)
        ORDER BY t.sort_order, t.id`,
    )
    .all(pageId, pageId) as Array<{ key: string; plural: string }>;
  return kids.filter((k) => !listsType(layout, k.key));
}

/**
 * The value `pages.layout` stores for `next` (null = follow the template). Refuses one that would
 * hide content (409, SPEC §1), and stores NULL for one canonically equal to the template — so
 * „Zurück zur Vorlage" and an edit that happens to restore it read the same (the mockup's
 * `writeLayout`).
 */
export function storedLayout(
  db: Database,
  page: Pick<PageRow, 'id' | 'type_id'>,
  next: Bereich[] | null,
  check = true,
): string | null {
  const template = templateOf(db, page.type_id);
  const problem = check ? hiddenBy(db, page.id, next ?? template) : null;
  if (problem) throw new HttpError(409, problem);
  return next === null || sameLayout(next, template) ? null : JSON.stringify(next);
}

/**
 * Write a page's layout through `storedLayout`; stamps the page only when the stored value moves.
 * `check: false` is for a write that only adds Bereiche — it cannot hide anything, and the rows
 * it makes room for may still lack theirs halfway through `ensureVisible`.
 */
export function writeLayout(db: Database, pageId: number, next: Bereich[] | null, check = true): string | null {
  const page = getPage(db, pageId)!;
  const stored = storedLayout(db, page, next, check);
  if (stored !== page.layout) {
    db.prepare("UPDATE pages SET layout = ?, updated_at = datetime('now', 'localtime') WHERE id = ?").run(stored, pageId);
  }
  return stored;
}

/**
 * Keys a Bereich arriving on this page must not take: the layout's, and every key the page's rows
 * still name, live or trashed — rows whose Bereich is gone sit in the primary, and an arrival
 * under their old key would silently pull them in (or collide with a text on restore).
 */
function takenKeys(db: Database, pageId: number, layout: readonly Bereich[], opts: AppendOptions): Set<string> {
  const out = new Set(flatBereiche(layout).map((b) => b.key));
  if (opts.rowKeys === false) return out;
  for (const t of ['texts', ...ITEM_TABLES]) {
    const rows = db
      .prepare(
        `SELECT DISTINCT bereich_key AS k FROM ${t}
          WHERE page_id = ? AND bereich_key IS NOT NULL AND (del_batch IS NULL OR del_batch <> ?)`,
      )
      .all(pageId, opts.exceptBatch ?? 0) as Array<{ k: string }>;
    for (const r of rows) out.add(r.k);
  }
  return out;
}

export interface AppendOptions {
  /** false: only the layout's keys are taken — for a Bereich made for rows that already name its key. */
  rowKeys?: boolean;
  /** Rows of this trash batch do not take their keys: they are the ones coming back with the Bereich. */
  exceptBatch?: number;
  /** Keep the Bereich's own x and y instead of putting it last — a restore back to its place. */
  keepPlace?: boolean;
}

function freeKey(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  const stem = base.slice(0, 58);
  for (let n = 2; ; n++) {
    const k = `${stem}-${n}`;
    if (!taken.has(k)) return k;
  }
}

/**
 * Put `b` at the end of a page's layout as a Bereich of its own — never merged into one of its
 * kind. Its key, and its children's, is renamed when the page already uses it; `keys` maps the
 * old keys to the placed ones, so the rows that travel with it can follow.
 */
export function appendBereich(
  db: Database,
  pageId: number,
  b: Bereich,
  opts: AppendOptions = {},
): { placed: Bereich; keys: Map<string, string> } {
  const page = getPage(db, pageId)!;
  const layout = layoutOf(db, page);
  const taken = takenKeys(db, pageId, layout, opts);
  const keys = new Map<string, string>();
  const placed = cloneLayout([b])[0]!;
  for (const x of [placed, ...(placed.children ?? [])]) {
    const k = freeKey(x.key, taken);
    taken.add(k);
    keys.set(x.key, k);
    x.key = k;
  }
  placed.w = Math.min(12, Math.max(placed.w, KIND_META[placed.kind].minW));
  placed.x = Math.max(0, Math.min(placed.x, 12 - placed.w));
  if (!opts.keepPlace) placed.y = layout.reduce((m, x) => Math.max(m, x.y), -1) + 1;
  writeLayout(db, pageId, [...layout, placed], false);
  return { placed, keys };
}

/** A fresh Bereich of `kind` at the page's end, unless it has one; returns what it added. */
export function ensureBereich(db: Database, pageId: number, kind: BereichKind): Bereich | null {
  const page = getPage(db, pageId)!;
  if (flatBereiche(layoutOf(db, page)).some((b) => b.kind === kind)) return null;
  return appendBereich(db, pageId, { key: kind, kind, x: 0, w: KIND_META[kind].w, y: 0 }).placed;
}

/**
 * Give every live item and text on the page a Bereich again, appending what is missing — for rows
 * that come back (a restore, an undo) or arrive (a move) onto a page lacking their Bereich. A text
 * keeps its key when it can; one whose key another Bereich now uses is re-keyed. On the root, a
 * child page of a type no list shows gets an Unterseiten Bereich for its type.
 */
export function ensureVisible(db: Database, pageId: number, titles: ReadonlyMap<string, string> = new Map()): Bereich[] {
  const added: Bereich[] = [];
  for (const table of ITEM_TABLES) {
    if (!db.prepare(`SELECT 1 FROM ${table} WHERE page_id = ? AND deleted_at IS NULL LIMIT 1`).get(pageId)) continue;
    const b = ensureBereich(db, pageId, KIND_OF_TABLE[table]);
    if (b) added.push(b);
  }
  const texts = db
    .prepare(`SELECT id, bereich_key FROM texts WHERE page_id = ? AND deleted_at IS NULL AND TRIM(COALESCE(body, '')) <> ''`)
    .all(pageId) as Array<{ id: number; bereich_key: string }>;
  const layout = layoutOf(db, getPage(db, pageId)!);
  for (const type of unlistedChildTypes(db, pageId, layout)) {
    const key = type.key === 'projekt' ? 'projekte' : type.key;
    const b: Bereich = { key, kind: 'unterseiten', x: 0, w: KIND_META.unterseiten.w, y: 0, title: type.plural, config: { typeFilter: [type.key] } };
    added.push(appendBereich(db, pageId, b, { rowKeys: false }).placed);
  }
  for (const t of texts) {
    if (flatBereiche(layoutOf(db, getPage(db, pageId)!)).some((b) => b.kind === 'notiz' && b.key === t.bereich_key)) continue;
    const title = titles.get(t.bereich_key);
    const { placed } = appendBereich(
      db,
      pageId,
      { key: t.bereich_key, kind: 'notiz', x: 0, w: KIND_META.notiz.w, y: 0, ...(title ? { title } : {}) },
      { rowKeys: false },
    );
    if (placed.key !== t.bereich_key) {
      db.prepare("UPDATE texts SET bereich_key = ?, updated_at = datetime('now', 'localtime') WHERE id = ?").run(placed.key, t.id);
    }
    added.push(placed);
  }
  pinKeys(db, pageId);
  return added;
}

/**
 * Store, for every live item on the page whose `bereich_key` is NULL, the key of the Bereich it
 * shows in — with `stale`, also for a key naming no Bereich of its kind here. Placement falls back
 * to the first Bereich of a kind in reading order, which the next layout gesture can change, so an
 * item left NULL would follow it out of its list. Arrivals and `restoreBatch` pass `stale`;
 * elsewhere a row keeps a key naming no Bereich, so it can still rejoin one a later restore brings
 * back. Not an edit: `updated_at` stays.
 */
export function pinKeys(db: Database, pageId: number, opts: { stale?: boolean } = {}): void {
  const page = getPage(db, pageId);
  if (!page || page.deleted_at) return;
  const layout = layoutOf(db, page);
  const flat = flatBereiche(layout);
  for (const table of ITEM_TABLES) {
    const kind = KIND_OF_TABLE[table];
    const primary = primaryKey(layout, kind);
    if (primary === null) continue;
    const loose = (key: string | null): boolean =>
      key === null || (!!opts.stale && !flat.some((b) => b.key === key && b.kind === kind));
    if (table !== 'tasks') {
      const rows = db.prepare(`SELECT id, bereich_key FROM ${table} WHERE page_id = ? AND deleted_at IS NULL`).all(pageId) as Array<{
        id: number;
        bereich_key: string | null;
      }>;
      const set = db.prepare(`UPDATE ${table} SET bereich_key = ? WHERE id = ?`);
      for (const r of rows) if (loose(r.bereich_key)) set.run(primary, r.id);
      continue;
    }
    // A live task under no live parent leads its family; its subtasks, any state, take its key.
    const tops = db
      .prepare(
        `SELECT t.id, t.bereich_key FROM tasks t WHERE t.page_id = ? AND t.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM tasks p WHERE p.id = t.parent_id AND p.deleted_at IS NULL)`,
      )
      .all(pageId) as Array<{ id: number; bereich_key: string | null }>;
    const family = db.prepare('UPDATE tasks SET bereich_key = ? WHERE id = ? OR parent_id = ?');
    for (const t of tops) if (loose(t.bereich_key)) family.run(primary, t.id, t.id);
  }
}

/**
 * The template rule (SPEC §1): a template edit never hides content. A live page following the
 * template that would lose the last Bereich of a kind it holds items for, or a Notiz holding
 * text, is frozen to an own layout equal to the template it was showing. Returns those pages.
 */
export function freezeFollowers(db: Database, typeId: number, before: Bereich[], after: Bereich[]): number[] {
  const followers = db
    .prepare('SELECT id FROM pages WHERE type_id = ? AND layout IS NULL AND deleted_at IS NULL ORDER BY id')
    .all(typeId) as Array<{ id: number }>;
  const freeze = db.prepare("UPDATE pages SET layout = ?, updated_at = datetime('now', 'localtime') WHERE id = ?");
  const frozen: number[] = [];
  for (const { id } of followers) {
    if (!hiddenBy(db, id, after)) continue;
    freeze.run(JSON.stringify(before), id);
    frozen.push(id);
  }
  return frozen;
}

/** The rows a Bereich holds on its page, per part (a Gruppe's children are parts of it). */
export interface Holding {
  part: Bereich;
  table: ItemTable | 'texts';
  ids: number[];
}

/**
 * The page's own live rows placed in `b` and its Gruppe children — what removing or transferring
 * it concerns. Items go by placement (NULL and unknown keys sit in the primary); a Notiz holds its
 * text row, blank or not.
 */
export function holdings(db: Database, pageId: number, layout: readonly Bereich[], b: Bereich): Holding[] {
  const out: Holding[] = [];
  for (const part of [b, ...(b.children ?? [])]) {
    if (part.kind === 'notiz') {
      const ids = (db
        .prepare('SELECT id FROM texts WHERE page_id = ? AND bereich_key = ? AND deleted_at IS NULL')
        .all(pageId, part.key) as Array<{ id: number }>).map((r) => r.id);
      out.push({ part, table: 'texts', ids });
      continue;
    }
    if (!(part.kind in TABLE_OF_KIND)) continue;
    const table = TABLE_OF_KIND[part.kind as ContentKind];
    const rows = db
      .prepare(`SELECT id, bereich_key FROM ${table} WHERE page_id = ? AND deleted_at IS NULL ORDER BY id`)
      .all(pageId) as Array<{ id: number; bereich_key: string | null }>;
    const ids = rows.filter((r) => placementKey(layout, part.kind, r.bereich_key) === part.key).map((r) => r.id);
    out.push({ part, table, ids });
  }
  return out;
}

/** Whether a holding shows anything: a Notiz only when its text is not blank. */
export function holdsContent(db: Database, h: Holding): boolean {
  if (h.table !== 'texts') return h.ids.length > 0;
  return h.ids.some(
    (id) => !!db.prepare("SELECT 1 FROM texts WHERE id = ? AND TRIM(COALESCE(body, '')) <> ''").get(id),
  );
}
