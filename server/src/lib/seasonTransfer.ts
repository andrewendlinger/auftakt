import { localStamp } from '../../../shared/time';
import { ARCHIVE_AFTER_DAYS, doneStatusValue, seasonById, seasonDb, type Season } from '../db';
import { KIND_META, findBereich, flatBereiche, primaryKey, withoutBereich, type Bereich } from './bereiche';
import { firstOpenStatus, leadingSortOrder } from './items';
import { Journal, newToken } from './journal';
import {
  ITEM_TABLES,
  KIND_OF_TABLE,
  appendBereich,
  ensureBereich,
  ensureVisible,
  getPage,
  hiddenBy,
  holdings,
  layoutOf,
  livePage,
  pinKeys,
  refRefusal,
  treeIndex,
  writeLayout,
  type ItemTable,
} from './pages';
import { HttpError } from './query';
import { SeasonMatcher } from './seasonMatch';
import { transaction, type Database, type SqlValue } from './sqlite';
import { openBatch, trashRows, type BatchedTable } from './trash';

/**
 * Carrying pages, Bereiche and items into another season (SPEC §4) — the cross-season transfer
 * and the page half of „Neue Saison". Every row gets a fresh id in the target; whatever names
 * something season-bound (type, status, option, column) goes through `SeasonMatcher`.
 */

export interface Include {
  subpages: boolean;
  texts: boolean;
  contacts: boolean;
  links: boolean;
  openTasks: boolean;
}

/** What a page copy takes unless told otherwise — the mockup's `DEFAULT_INCLUDE`. Termine never: they are dated. */
export const DEFAULT_INCLUDE: Include = { subpages: true, texts: true, contacts: true, links: true, openTasks: false };

export type What =
  | { kind: 'page'; id: number }
  | { kind: 'bereich'; page_id: number; key: string }
  | { kind: 'task' | 'event' | 'contact' | 'link'; id: number };

export const ITEM_TABLE: Record<string, ItemTable> = { task: 'tasks', event: 'events', contact: 'contacts', link: 'links' };

export interface Outcome {
  /** The moved or new row's id (the new root page of a page copy). */
  id: number | null;
  /** The Bereich key the item or Bereich landed under on the target page. */
  key: string | null;
  /** A Bereich the target page did not have and got for this. */
  created_bereich: string | null;
  /** Page types the target season did not have and got. */
  created_types: number[];
  /** Custom task columns the target season did not have and got (they stay after an undo). */
  created_columns: number[];
}

type Row = Record<string, SqlValue | null>;
type Carried = Map<BatchedTable, number[]>;

const NOT_COPIED = new Set(['id', 'created_at', 'updated_at', 'deleted_at', 'del_batch']);

/** The values of a row that name something season-bound, mapped onto the target — except those `set` decides. */
function mapped(m: SeasonMatcher, table: string, row: Row, set: Row): Row {
  const out: Row = {};
  const free = (k: string): boolean => !(k in set);
  if (table === 'tasks') {
    if (free('status') && typeof row.status === 'string') {
      out.status = m.taskStatus(row.status);
      // The mapping can land a task on done or off it: done ⇔ erledigt_am holds in the target too.
      const done = out.status === doneStatusValue(m.dst);
      if (free('erledigt_am') && done && !row.erledigt_am) out.erledigt_am = localStamp();
      if (free('erledigt_am') && !done && row.erledigt_am) out.erledigt_am = null;
    }
    if (free('priority') && typeof row.priority === 'string' && row.priority) out.priority = m.priority(row.priority);
    if (free('custom_values')) out.custom_values = m.customValues(row.custom_values ?? null);
  } else if (table === 'events') {
    if (typeof row.type === 'string' && row.type) out.type = m.eventType(row.type);
  } else if (table === 'links') {
    if (typeof row.category === 'string' && row.category) out.category = m.linkCategory(row.category);
  } else if (table === 'pages') {
    out.type_id = m.typeId(Number(row.type_id));
    if (typeof row.status === 'string' && row.status) out.status = m.pageStatus(row.status);
    out.layout = m.layout(row.layout as string | null);
    // Provenance names generation-1 ids of the source season; in another file it would collide.
    out.origin = null;
  }
  return out;
}

/**
 * Insert a source row into the target with `set` over it. A move keeps the row's own stamps — it
 * is the same row in another file — a copy starts with fresh ones.
 */
function carry(m: SeasonMatcher, table: string, row: Row, set: Row, keepStamps: boolean): number {
  m.imagesOf(row);
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) if (!NOT_COPIED.has(k)) out[k] = v;
  Object.assign(out, mapped(m, table, row, set), set);
  const cols = Object.keys(out);
  const stamps = keepStamps ? '?, ?' : "datetime('now', 'localtime'), datetime('now', 'localtime')";
  const info = m.dst
    .prepare(`INSERT INTO ${table} (${cols.join(', ')}, created_at, updated_at) VALUES (${cols.map(() => '?').join(', ')}, ${stamps})`)
    .run(...cols.map((c) => out[c] ?? null), ...(keepStamps ? [row.created_at ?? null, row.updated_at ?? null] : []));
  return Number(info.lastInsertRowid);
}

function srcRow(db: Database, table: string, id: number): Row | undefined {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`).get(id) as Row | undefined;
}

function add(carried: Carried, table: BatchedTable, ids: Iterable<number>): void {
  carried.set(table, [...(carried.get(table) ?? []), ...ids]);
}

/** Neither done nor archived — what a copy takes (SPEC §4: „only open ones"). */
function isOpen(db: Database, row: Row): boolean {
  if (row.status === doneStatusValue(db)) return false;
  if (typeof row.erledigt_am !== 'string') return true;
  const { cutoff } = db.prepare(`SELECT datetime('now', 'localtime', '-${ARCHIVE_AFTER_DAYS} days') AS cutoff`).get() as { cutoff: string };
  return row.erledigt_am > cutoff;
}

/**
 * Tasks with their live subtasks onto the target. A copy takes open ones only and starts them over
 * — the target's first open status, no due date — except a task picked by hand (`anyTop`), which
 * comes whatever its state; a move takes everything as it is. Returns source id → target id.
 */
function carryTasks(
  m: SeasonMatcher,
  journal: Journal | null,
  tops: readonly number[],
  to: (row: Row) => { page_id: number; bereich_key: SqlValue | null },
  o: { copy: boolean; lead: boolean; anyTop?: boolean },
): Map<number, number> {
  const map = new Map<number, number>();
  const kids = m.src.prepare('SELECT * FROM tasks WHERE parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, id');
  const fresh = (): Row => (o.copy ? { status: firstOpenStatus(m.dst), due_date: null, erledigt_am: null } : {});
  for (const id of tops) {
    const row = srcRow(m.src, 'tasks', id);
    if (!row || (o.copy && !o.anyTop && !isOpen(m.src, row))) continue;
    const place = to(row);
    const lead: Row = o.lead ? { sort_order: leadingSortOrder(m.dst, place.page_id) } : {};
    const top = carry(m, 'tasks', row, { ...place, parent_id: null, ...fresh(), ...lead }, !o.copy);
    journal?.created('tasks', top);
    map.set(id, top);
    for (const kid of kids.all(id) as Row[]) {
      if (o.copy && !isOpen(m.src, kid)) continue;
      const k = carry(m, 'tasks', kid, { ...place, parent_id: top, ...fresh() }, !o.copy);
      journal?.created('tasks', k);
      map.set(Number(kid.id), k);
    }
  }
  return map;
}

/** Notiz titles of a source page, so a text whose Notiz the target lacks comes back under its name. */
function notizTitles(db: Database, pageId: number): Map<string, string> {
  const page = livePage(db, pageId);
  const out = new Map<string, string>();
  for (const b of flatBereiche(layoutOf(db, page))) if (b.kind === 'notiz' && b.title) out.set(b.key, b.title);
  return out;
}

/** The live home subtree in reading order: depth-first, siblings in their order. */
function readingOrder(db: Database, id: number): number[] {
  const tree = treeIndex(db);
  const out: number[] = [];
  const visit = (p: number): void => {
    out.push(p);
    for (const c of tree.children(p)) visit(c);
  };
  visit(id);
  return out;
}

/**
 * Pages into the target: each under the copy of its nearest carried ancestor, else under `topId`
 * — a page picked without its parent lands directly there („→ direkt unter dem Festival"). `ids`
 * come in reading order (`readingOrder`): a page under its own parent's copy keeps its sort order,
 * a re-homed one is appended, so the target reads in the source's order. References only where
 * both ends came. A copy takes texts, contacts, links and open tasks as `include` says and never
 * Termine; a move takes every live row on them.
 */
function carryPages(
  m: SeasonMatcher,
  journal: Journal | null,
  ids: readonly number[],
  topId: number,
  copy: boolean,
  include: Include,
): { map: Map<number, number>; carried: Carried } {
  const map = new Map<number, number>();
  const parentOf = m.src.prepare('SELECT parent_id FROM pages WHERE id = ?');
  const last = m.dst.prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS n FROM pages WHERE parent_id = ? AND deleted_at IS NULL');
  m.settleTypes(ids.map((id) => Number(srcRow(m.src, 'pages', id)!.type_id)));
  for (const old of ids) {
    const row = srcRow(m.src, 'pages', old)!;
    let anc = row.parent_id as number | null;
    while (anc !== null && !map.has(anc)) anc = (parentOf.get(anc) as { parent_id: number | null } | undefined)?.parent_id ?? null;
    const parent = anc === null ? topId : map.get(anc)!;
    const sort = anc !== null && anc === row.parent_id ? Number(row.sort_order) : (last.get(parent) as { n: number }).n;
    const neu = carry(m, 'pages', row, { parent_id: parent, sort_order: sort, ...(copy && !include.texts ? { notes: null } : {}) }, !copy);
    journal?.created('pages', neu);
    map.set(old, neu);
  }
  // Re-homing can make a reference what the home tree forbids — a page shown under the parent it
  // now lands under — so each one passes the same rule as „Erscheint auch hier".
  for (const r of m.src.prepare('SELECT page_id, under_id FROM page_refs ORDER BY page_id, under_id').all() as Array<{ page_id: number; under_id: number }>) {
    const page = map.has(r.page_id) && map.has(r.under_id) ? getPage(m.dst, map.get(r.page_id)!) : undefined;
    if (page && !refRefusal(m.dst, page, map.get(r.under_id)!)) {
      m.dst.prepare('INSERT INTO page_refs (page_id, under_id) VALUES (?, ?)').run(page.id, map.get(r.under_id)!);
    }
  }
  const carried: Carried = new Map();
  add(carried, 'pages', map.keys());
  const tables: Array<'texts' | 'contacts' | 'links' | 'events'> = [];
  if (!copy || include.texts) tables.push('texts');
  if (!copy || include.contacts) tables.push('contacts');
  if (!copy || include.links) tables.push('links');
  if (!copy) tables.push('events');
  for (const [old, neu] of map) {
    for (const t of tables) {
      for (const row of m.src.prepare(`SELECT * FROM ${t} WHERE page_id = ? AND deleted_at IS NULL ORDER BY id`).all(old) as Row[]) {
        const id = carry(m, t, row, { page_id: neu }, !copy);
        journal?.created(t, id);
        add(carried, t, [Number(row.id)]);
      }
    }
    if (copy && !include.openTasks) continue;
    // A live task with no live parent leads; an orphan subtask arrives as a task of its own.
    const tops = (m.src
      .prepare(
        `SELECT t.id FROM tasks t WHERE t.page_id = ? AND t.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM tasks p WHERE p.id = t.parent_id AND p.deleted_at IS NULL)
         ORDER BY t.sort_order, t.id`,
      )
      .all(old) as Array<{ id: number }>).map((r) => r.id);
    const tasks = carryTasks(m, journal, tops, (row) => ({ page_id: neu, bereich_key: row.bereich_key ?? null }), { copy, lead: false });
    add(carried, 'tasks', tasks.keys());
  }
  // A carried key is valid where the layout came along; one the target's template lacks, or none,
  // is pinned to the Bereich the row shows in there.
  for (const [old, neu] of map) {
    ensureVisible(m.dst, neu, notizTitles(m.src, old));
    pinKeys(m.dst, neu, { stale: true });
  }
  ensureVisible(m.dst, topId);
  return { map, carried };
}

/* ---------- the transfer ---------- */

export interface AcrossTo {
  season: Season;
  /** The target page; for a page without one, a same-named page of its parent's type, else the root. */
  page_id: number | null;
  key: string | null;
  index: number | null;
}

/** `token` is null, and `sourceError` says why, when the target took the content but the source failed. */
export type AcrossResult = Outcome & { token: string | null; sourceError?: string };

function rootOf(db: Database): number {
  return (db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get() as { id: number }).id;
}

/** The mockup's `matchingParent`: the target page named like the source page's parent, of its type. */
function matchingParent(m: SeasonMatcher, pageId: number): number {
  const parent = m.src
    .prepare(
      `SELECT p.name, p.parent_id, t.key FROM pages p JOIN page_types t ON t.id = p.type_id
        WHERE p.id = (SELECT parent_id FROM pages WHERE id = ?)`,
    )
    .get(pageId) as { name: string; parent_id: number | null; key: string } | undefined;
  if (parent && parent.parent_id !== null) {
    const twin = m.dst
      .prepare(
        `SELECT p.id FROM pages p JOIN page_types t ON t.id = p.type_id
          WHERE p.deleted_at IS NULL AND p.name = ? AND t.key = ? ORDER BY p.id LIMIT 1`,
      )
      .get(parent.name, m.typeKey(parent.key)) as { id: number } | undefined;
    if (twin) return twin.id;
  }
  return rootOf(m.dst);
}

/** Put a page arriving under `parentId` at `index` among its siblings, renumbering them unstamped (TTU-06). */
function placeAt(db: Database, pageId: number, parentId: number, index: number): void {
  const ids = (db.prepare('SELECT id FROM pages WHERE parent_id = ? AND deleted_at IS NULL AND id <> ? ORDER BY sort_order, id').all(parentId, pageId) as Array<{ id: number }>).map((r) => r.id);
  ids.splice(Math.max(0, Math.min(index, ids.length)), 0, pageId);
  const renumber = db.prepare('UPDATE pages SET sort_order = ? WHERE id = ?');
  ids.forEach((id, i) => renumber.run(i, id));
}

/**
 * A page, Bereich or item into another season (SPEC §2 `to.season`, §4). The target is written
 * and committed first; a move then trashes what went as one `moved-out` batch in the source,
 * whose note names the target („Verschoben nach …", 30 days in the Papierkorb). Two files cannot
 * commit as one, so this order can at worst leave the content in both — never in neither. Both
 * files journal under one token; `undoJournal` undoes both or neither.
 */
export function transferAcross(src: Database, srcSeason: Season, what: What, to: AcrossTo, copy: boolean, include: Include): AcrossResult {
  const dst = seasonDb(to.season);
  const m = new SeasonMatcher(src, dst);
  m.keepTrashedValues = !copy;
  const token = newToken();

  // Everything the source has to have is checked before the target is touched.
  if (what.kind === 'page') {
    const page = livePage(src, what.id, 404);
    if (page.parent_id === null) throw new HttpError(409, 'Die Festivalseite lässt sich nicht übertragen.');
  } else if (what.kind === 'bereich') {
    const from = livePage(src, what.page_id, 404);
    const layout = layoutOf(src, from);
    const found = findBereich(layout, what.key);
    if (!found) throw new HttpError(404, 'Diesen Bereich gibt es auf der Seite nicht.');
    // The source's half writes the layout without it, which the template rule may refuse: refused
    // here, before the target is written, as within one season.
    if (!copy) {
      const leaving = new Map<string, number[]>();
      for (const h of holdings(src, from.id, layout, found.b)) leaving.set(h.table, [...(leaving.get(h.table) ?? []), ...h.ids]);
      const problem = hiddenBy(src, from.id, withoutBereich(layout, what.key), leaving);
      if (problem) throw new HttpError(409, problem);
    }
  } else if (!srcRow(src, ITEM_TABLE[what.kind]!, what.id)) {
    throw new HttpError(404, 'Der Eintrag existiert nicht mehr.');
  }

  const written = transaction(dst, () => {
    const journal = new Journal(dst);
    const targetId =
      to.page_id !== null
        ? livePage(dst, to.page_id, 400, 'Das Ziel gibt es nicht (mehr).').id
        : what.kind === 'page'
          ? matchingParent(m, what.id)
          : rootOf(dst);
    // What the transfer appends here goes with its undo unless something made since needs it.
    const keysBefore = new Set(flatBereiche(layoutOf(dst, livePage(dst, targetId))).map((b) => b.key));
    let out: Omit<Outcome, 'created_types' | 'created_columns'>;
    let carried: Carried = new Map();
    let source: { table: string; id: number; note: Record<string, unknown> };

    if (what.kind === 'page') {
      const ids = copy && !include.subpages ? [what.id] : readingOrder(src, what.id);
      const r = carryPages(m, journal, ids, targetId, copy, include);
      if (to.index !== null) placeAt(dst, r.map.get(what.id)!, targetId, to.index);
      carried = r.carried;
      out = { id: r.map.get(what.id)!, key: null, created_bereich: null };
      source = { table: 'pages', id: what.id, note: {} };
    } else if (what.kind === 'bereich') {
      const from = livePage(src, what.page_id, 404);
      const layout = layoutOf(src, from);
      const found = findBereich(layout, what.key)!;
      const held = holdings(src, from.id, layout, found.b);
      const lifted: Bereich = found.group ? { ...found.b, x: 0, w: KIND_META[found.b.kind].w } : found.b;
      const b = (JSON.parse(m.layout(JSON.stringify([lifted]))!) as Bereich[])[0]!;
      const { placed, keys } = appendBereich(dst, targetId, b);
      for (const h of held) {
        const key = keys.get(h.part.key) ?? h.part.key;
        if (h.table === 'tasks') {
          const parentOf = src.prepare('SELECT parent_id FROM tasks WHERE id = ?');
          const tops = h.ids.filter((id) => !h.ids.includes((parentOf.get(id) as { parent_id: number | null }).parent_id ?? -1));
          add(carried, 'tasks', carryTasks(m, journal, tops, () => ({ page_id: targetId, bereich_key: key }), { copy, lead: false }).keys());
          continue;
        }
        for (const id of h.ids) {
          journal.created(h.table, carry(m, h.table, srcRow(src, h.table, id)!, { page_id: targetId, bereich_key: key }, !copy));
          add(carried, h.table, [id]);
        }
      }
      out = { id: null, key: placed.key, created_bereich: placed.key };
      source = { table: 'bereich', id: from.id, note: { bereich: found.b, page_id: from.id, group: found.group?.key ?? null } };
    } else {
      const table = ITEM_TABLE[what.kind]!;
      const kind = KIND_OF_TABLE[table];
      const created = ensureBereich(dst, targetId, kind)?.key ?? null;
      const layout = layoutOf(dst, livePage(dst, targetId));
      const key = to.key && flatBereiche(layout).some((b) => b.key === to.key && b.kind === kind) ? to.key : primaryKey(layout, kind);
      let id: number;
      if (table === 'tasks') {
        const r = carryTasks(m, journal, [what.id], () => ({ page_id: targetId, bereich_key: key }), { copy, lead: true, anyTop: true });
        id = r.get(what.id)!;
        add(carried, 'tasks', r.keys());
      } else {
        id = carry(m, table, srcRow(src, table, what.id)!, { page_id: targetId, bereich_key: key }, !copy);
        journal.created(table, id);
        add(carried, table, [what.id]);
      }
      out = { id, key, created_bereich: created };
      source = { table, id: what.id, note: {} };
    }
    for (const t of m.createdTypes) journal.createdSetup('page_types', t);
    // The column before its batch: the undo drops them in this order, and the batch is in use until then.
    for (const c of m.trashedColumns) {
      journal.createdSetup('custom_columns', c.id);
      journal.createdSetup('trash_batches', c.batch);
    }
    journal.unappend(targetId, flatBereiche(layoutOf(dst, livePage(dst, targetId))).map((b) => b.key).filter((k) => !keysBefore.has(k)));
    journal.peer(srcSeason.id, 'target');
    journal.save(token);
    return { out, carried, source, targetId };
  })();

  // The target has committed. A source that fails now leaves the content in both seasons: said so
  // in the answer rather than thrown, since a retry would put a second one in the target. Without
  // the source's half of the journal there is no undo; the target's half goes too.
  try {
    transferSource(src, what, to, copy, written, token);
  } catch (err) {
    console.error('Übertragen: die Quell-Saison ließ sich nicht schreiben:', err);
    try {
      dst.prepare('DELETE FROM undo_journal WHERE token = ?').run(token);
    } catch {
      /* the row stays unusable without its source half */
    }
    return { ...written.out, created_types: m.createdTypes, created_columns: m.createdColumns, token: null, sourceError: (err as Error).message };
  }
  return { ...written.out, created_types: m.createdTypes, created_columns: m.createdColumns, token };
}

/** The source's half of a transfer: a move's `moved-out` batch, and the journal either way. */
function transferSource(
  src: Database,
  what: What,
  to: AcrossTo,
  copy: boolean,
  written: { carried: Carried; source: { table: string; id: number; note: Record<string, unknown> }; targetId: number },
  token: string,
): void {
  transaction(src, () => {
    const journal = new Journal(src);
    if (!copy) {
      const { carried, source, targetId } = written;
      const note = { ...source.note, moved_to: { season: to.season.id, label: to.season.label, page_id: targetId } };
      if (source.table === 'bereich') journal.touch('pages', source.id, ['layout']);
      const batch = openBatch(src, source.table, source.id, note, 'moved-out');
      for (const t of ['texts', ...ITEM_TABLES, 'pages'] as const) trashRows(src, batch, t, carried.get(t) ?? []);
      if (source.table === 'bereich') {
        writeLayout(src, source.id, withoutBereich(layoutOf(src, livePage(src, source.id)), (what as { key: string }).key));
      }
      journal.untrash(batch.id);
    }
    journal.peer(to.season.id, 'source');
    journal.save(token);
  })();
}

/* ---------- „Neue Saison" ---------- */

export interface SeasonCopyOptions {
  /** The season whose setup the new one takes; null = the built-in setup. */
  setupFrom: number | null;
  /** Pages picked in a season, with what comes along (`subpages` does not apply: the pick is explicit). */
  pagesFrom: { season: number; pageIds: number[]; include: Include } | null;
}

function needSeason(id: number): Season {
  const s = seasonById(id);
  if (!s) throw new Error(`Saison ${id} gibt es nicht.`);
  return s;
}

/**
 * Fill a just-created season (SPEC §4 „Neue Saison"): the setup of `setupFrom`, then the picked
 * pages of `pagesFrom` under the new root — through the same matcher as every cross-season
 * transfer. One transaction per step in the new file; a source still at generation 1 is converted
 * first, with its snapshot (`seasonDb`). Returns how many pages came.
 */
/** A „Neue Saison" copy that failed, and at which step — the season exists either way, with the setup if only the pages failed. */
export class SeasonCopyError extends Error {
  constructor(
    readonly step: 'setup' | 'pages',
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

export function copySeasonData(targetId: number, opts: SeasonCopyOptions): { pages: number; created_types: number[] } {
  const dst = seasonDb(needSeason(targetId));
  const step = <T>(name: 'setup' | 'pages', fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      throw new SeasonCopyError(name, err);
    }
  };
  if (opts.setupFrom !== null) {
    const src = step('setup', () => seasonDb(needSeason(opts.setupFrom!)));
    step('setup', () => transaction(dst, () => new SeasonMatcher(src, dst).copySetup())());
  }
  const from = opts.pagesFrom;
  if (!from) return { pages: 0, created_types: [] };
  return step('pages', () => {
    const src = seasonDb(needSeason(from.season));
    const picked = new Set(from.pageIds);
    const ids = readingOrder(src, rootOf(src)).filter((id) => picked.has(id) && id !== rootOf(src));
    const m = new SeasonMatcher(src, dst);
    transaction(dst, () => carryPages(m, null, ids, rootOf(dst), true, from.include))();
    return { pages: ids.length, created_types: m.createdTypes };
  });
}
