import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { getDb, setActiveSeasonLabel, setSetting } from '../db';
import { findBereich, flatBereiche, primaryKey, sameLayout, withoutBereich, type Bereich } from '../lib/bereiche';
import { crudRouter } from '../lib/crud';
import { Journal } from '../lib/journal';
import {
  ITEM_TABLES,
  KIND_OF_TABLE,
  ensureVisible,
  freezeFollowers,
  getPage,
  holdings,
  holdsContent,
  layoutOf,
  livePage,
  liveSubtree,
  movePage,
  parseLayout,
  pinKeys,
  refRefusal,
  requestLayout,
  storedLayout,
  templateOf,
  writeLayout,
  type Holding,
  type PageRef,
} from '../lib/pages';
import { HttpError } from '../lib/query';
import { transaction, type Database } from '../lib/sqlite';
import { openBatch, trashRows } from '../lib/trash';

/**
 * The page tree (SPEC §2 „tree" and „Bereiche"). Custom routes sit in front of the factory: the
 * tree list, the subtree delete and the moves need more than one row.
 */
export const pagesRouter = Router();

/**
 * The whole live tree — small (≤ ~50 rows), fetched once — each page with the ids it is also
 * shown under (`refs`, both ends live). Without `notes`: long text stays out of lists (WP-33).
 */
pagesRouter.get('/', (_req, res) => {
  const db = getDb();
  const pages = db
    .prepare(
      `SELECT id, type_id, parent_id, sort_order, name, code, status, color, icon, image, layout, origin, created_at, updated_at
         FROM pages WHERE deleted_at IS NULL ORDER BY parent_id IS NOT NULL, parent_id, sort_order, id`,
    )
    .all() as Array<Record<string, unknown> & { id: number }>;
  const refs = db
    .prepare(
      `SELECT r.page_id, r.under_id FROM page_refs r
         JOIN pages a ON a.id = r.page_id AND a.deleted_at IS NULL
         JOIN pages b ON b.id = r.under_id AND b.deleted_at IS NULL
        ORDER BY r.page_id, r.under_id`,
    )
    .all() as Array<{ page_id: number; under_id: number }>;
  const under = new Map<number, number[]>();
  for (const r of refs) under.set(r.page_id, [...(under.get(r.page_id) ?? []), r.under_id]);
  res.json(pages.map((p) => ({ ...p, refs: under.get(p.id) ?? [] })));
});

/**
 * A page delete takes its live subtree and every live row on it as one batch (C4) — so a row
 * with `deleted_at IS NULL` always has live pages above it, and one restore brings it all back.
 * Rows and pages already in the Papierkorb keep their own batch. The root is the season itself.
 */
pagesRouter.delete('/:id', (req, res) => {
  const db = getDb();
  const page = getPage(db, req.params.id);
  if (!page || page.deleted_at) return res.json({ id: Number(req.params.id), deleted: false, batch: null });
  if (page.parent_id === null) throw new HttpError(409, 'Die Festivalseite lässt sich nicht löschen.');
  const out = transaction(db, () => {
    const ids = liveSubtree(db, page.id);
    const batch = openBatch(db, 'pages', page.id);
    const onPages = JSON.stringify(ids);
    for (const t of ['texts', ...ITEM_TABLES] as const) {
      const rows = db
        .prepare(`SELECT id FROM ${t} WHERE deleted_at IS NULL AND page_id IN (SELECT value FROM json_each(?)) ORDER BY id`)
        .all(onPages) as Array<{ id: number }>;
      trashRows(db, batch, t, rows.map((r) => r.id));
    }
    trashRows(db, batch, 'pages', ids);
    return batch.id;
  })();
  res.json({ id: page.id, deleted: true, batch: out });
});

/**
 * What deleting the page would take out of sight — the confirmation's numbers (WP-34): its live
 * subpages (also by type key) and every live row on it and on them. 404 for a page that is gone
 * or trashed: `{total: 0}` would read as „nothing depends on it".
 */
pagesRouter.get('/:id/dependents', (req, res) => {
  const db = getDb();
  const page = getPage(db, req.params.id);
  if (!page || page.deleted_at) return res.status(404).json({ error: 'Die Seite existiert nicht mehr.' });
  const ids = liveSubtree(db, page.id);
  const onPages = JSON.stringify(ids);
  const byType: Record<string, number> = {};
  if (ids.length > 1) byType.page = ids.length - 1;
  for (const [t, type] of [['tasks', 'task'], ['events', 'event'], ['contacts', 'contact'], ['links', 'link'], ['texts', 'text']] as const) {
    const blank = t === 'texts' ? " AND TRIM(COALESCE(body, '')) <> ''" : '';
    const n = (db
      .prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NULL AND page_id IN (SELECT value FROM json_each(?))${blank}`)
      .get(onPages) as { n: number }).n;
    if (n) byType[type] = n;
  }
  const pageTypes = Object.fromEntries(
    (db
      .prepare(
        `SELECT t.key, COUNT(*) AS n FROM pages p JOIN page_types t ON t.id = p.type_id
          WHERE p.id IN (SELECT value FROM json_each(?)) AND p.id <> ? GROUP BY t.key ORDER BY t.key`,
      )
      .all(onPages, page.id) as Array<{ key: string; n: number }>).map((r) => [r.key, r.n]),
  );
  const total = Object.values(byType).reduce((s, n) => s + n, 0);
  res.json({ total, byType, pageTypes });
});

/**
 * Re-parent and reorder. Answers the page's old place as `before` — posting it back is the undo
 * (it carries the references the move dropped as `{page_id, under_id}`, which come back with it).
 */
pagesRouter.post('/:id/move', (req, res) => {
  const db = getDb();
  const body = (req.body ?? {}) as { parent_id?: unknown; index?: unknown; refs?: unknown };
  const parentId = Number(body.parent_id);
  if (!Number.isSafeInteger(parentId)) throw new HttpError(400, 'Ungültiges Ziel.');
  const index = body.index == null ? Number.POSITIVE_INFINITY : Number(body.index);
  if (Number.isNaN(index)) throw new HttpError(400, 'Ungültige Position.');
  const refs = (Array.isArray(body.refs) ? body.refs : []).filter(
    (r): r is PageRef => !!r && Number.isSafeInteger(r.page_id) && Number.isSafeInteger(r.under_id),
  );
  const before = transaction(db, () => movePage(db, Number(req.params.id), parentId, index, refs))();
  res.json({ before, page: getPage(db, req.params.id) });
});

/** „Erscheint auch hier": show the page additionally under `under_id` (the mockup's `canReference`). */
pagesRouter.post('/:id/refs', (req, res) => {
  const db = getDb();
  const page = livePage(db, req.params.id);
  const underId = Number((req.body as { under_id?: unknown } | undefined)?.under_id);
  livePage(db, underId, 400, 'Das Ziel gibt es nicht (mehr).');
  const refusal = refRefusal(db, page, underId);
  if (refusal) throw new HttpError(409, refusal);
  db.prepare('INSERT INTO page_refs (page_id, under_id) VALUES (?, ?)').run(page.id, underId);
  res.status(201).json({ page_id: page.id, under_id: underId });
});

pagesRouter.delete('/:id/refs/:under', (req, res) => {
  const info = getDb()
    .prepare('DELETE FROM page_refs WHERE page_id = ? AND under_id = ?')
    .run(Number(req.params.id), Number(req.params.under));
  res.json({ deleted: info.changes > 0 });
});

/**
 * Remove a Bereich that holds entries — one call, one undo token (SPEC §1 „Removing a content
 * Bereich"). `entries: 'move'` re-keys its rows (tasks with their subtasks, any state) to `to` —
 * a key, or `{removedKey: targetKey}` for a Gruppe's parts — else to the primary Bereich of their
 * kind; refused for the last Bereich of a kind, and for a Notiz with text (a text has no other
 * place to go). `entries: 'delete'` trashes them in one batch whose note carries the Bereich, so
 * a Papierkorb restore puts it back. An empty Bereich goes either way, or by a layout PATCH.
 */
pagesRouter.delete('/:id/bereiche/:key', (req, res) => {
  const db = getDb();
  const page = livePage(db, req.params.id);
  const key = String(req.params.key);
  const body = (req.body ?? {}) as { entries?: unknown; to?: unknown };
  const layout = layoutOf(db, page);
  const found = findBereich(layout, key);
  if (!found) throw new HttpError(404, 'Diesen Bereich gibt es auf der Seite nicht.');
  const held = holdings(db, page.id, layout, found.b).filter((h) => h.ids.length > 0);
  const full = held.filter((h) => holdsContent(db, h));
  if (full.length && body.entries !== 'move' && body.entries !== 'delete') {
    throw new HttpError(400, 'Der Bereich enthält Einträge: entries muss „move“ oder „delete“ sein.');
  }
  const next = withoutBereich(layout, key);
  const out = transaction(db, () => {
    const journal = new Journal(db);
    journal.touch('pages', page.id, ['layout']);
    let batch: number | null = null;
    let moved = 0;
    if (body.entries === 'move') {
      for (const h of held) moved += moveHolding(db, journal, h, next, body.to);
    } else if (held.length) {
      const b = openBatch(db, 'bereich', page.id, { bereich: found.b, page_id: page.id, group: found.group?.key ?? null });
      for (const h of held) {
        const ids = h.table === 'tasks' ? withSubtasks(db, h.ids) : h.ids;
        trashRows(db, b, h.table, ids);
      }
      journal.untrash(b.id);
      batch = b.id;
    }
    const stored = writeLayout(db, page.id, next);
    return { layout: stored, batch, moved, token: journal.save() };
  })();
  res.json(out);
});

function withSubtasks(db: ReturnType<typeof getDb>, ids: number[]): number[] {
  const out = new Set(ids);
  const kids = db.prepare('SELECT id FROM tasks WHERE parent_id = ? AND deleted_at IS NULL');
  for (const id of ids) for (const k of kids.all(id) as Array<{ id: number }>) out.add(k.id);
  return [...out];
}

function moveHolding(db: ReturnType<typeof getDb>, journal: Journal, h: Holding, next: Bereich[], to: unknown): number {
  if (h.table === 'texts') {
    if (holdsContent(db, h)) throw new HttpError(409, 'Eine Notiz mit Text lässt sich nicht verschieben — nur löschen.');
    return 0;
  }
  const kind = h.part.kind;
  const wanted =
    typeof to === 'string' ? to : to && typeof to === 'object' ? (to as Record<string, unknown>)[h.part.key] : undefined;
  const flat = flatBereiche(next);
  const target =
    typeof wanted === 'string' && flat.some((b) => b.key === wanted && b.kind === kind) ? wanted : primaryKey(next, kind);
  if (typeof wanted === 'string' && target !== wanted) throw new HttpError(400, `„${wanted}“ ist kein Bereich dieser Art auf der Seite.`);
  if (!target) throw new HttpError(409, 'Der letzte Bereich dieser Art lässt sich nur mit seinen Einträgen löschen.');
  const set = db.prepare(`UPDATE ${h.table} SET bereich_key = ? WHERE id = ?`);
  const kids = db.prepare('SELECT id FROM tasks WHERE parent_id = ?');
  for (const id of h.ids) {
    const ids = h.table === 'tasks' ? [id, ...(kids.all(id) as Array<{ id: number }>).map((k) => k.id)] : [id];
    for (const x of ids) {
      journal.touch(h.table, x, ['bereich_key']);
      set.run(target, x);
    }
  }
  return h.ids.length;
}

const pagesCrud = crudRouter({
  table: 'pages',
  writable: ['type_id', 'parent_id', 'name', 'code', 'status', 'color', 'icon', 'image', 'notes', 'layout'],
  createOnly: ['type_id', 'parent_id'],
  createOnlyMessage: 'Eine Seite wechselt ihren Platz über „Verschieben“.',
  required: ['type_id', 'parent_id', 'name'],
  /**
   * `layout` goes through `storedLayout`: validated (400), refused when it would hide content
   * (409), NULL when it equals the template. A new page lands last among its siblings.
   */
  transform: (body, { mode, existing }) => {
    const db = getDb();
    // A Kürzel is a badge: blanks around it would show as padding and a blank one as an empty
    // badge, so it is trimmed and an empty one is none (NULL). No length cap — 0.12 had none.
    if (typeof body.code === 'string') body.code = body.code.trim() || null;
    if (mode === 'create') {
      if (body.type_id != null && !db.prepare('SELECT 1 FROM page_types WHERE id = ? AND deleted_at IS NULL').get(Number(body.type_id))) {
        throw new HttpError(400, 'Diesen Seitentyp gibt es nicht (mehr).');
      }
      if (body.parent_id != null) {
        const parent = livePage(db, body.parent_id, 400, 'Die übergeordnete Seite gibt es nicht (mehr).');
        body.sort_order = (db
          .prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS n FROM pages WHERE parent_id = ? AND deleted_at IS NULL')
          .get(parent.id) as { n: number }).n;
      }
      if ('layout' in body && body.layout != null) {
        const next = requestLayout(body.layout);
        body.layout = sameLayout(next, templateOf(db, Number(body.type_id))) ? null : JSON.stringify(next);
      }
    } else if ('layout' in body && existing) {
      const page = { id: Number(existing.id), type_id: Number(existing.type_id) };
      body.layout = storedLayout(db, page, body.layout == null ? null : requestLayout(body.layout));
    }
    return body;
  },
  // A new child of the root gets a list there (`ensureVisible`). The root is the season: its
  // name is the season's (`saison`, the landing card).
  afterWrite: ({ mode, row, before }) => {
    if (mode === 'create') {
      ensureVisible(getDb(), Number(row.parent_id));
      return;
    }
    if (row.parent_id !== null || row.name === before?.name) return;
    setSetting(getDb(), 'saison', String(row.name));
    setActiveSeasonLabel(String(row.name));
  },
});
pagesRouter.use(pagesCrud);

/* ---------- page types ---------- */

export const typesRouter = Router();

/** A type stays while any page — live or in the Papierkorb — uses it; a built-in always stays. */
typesRouter.delete('/:id', (req, _res, next) => {
  const db = getDb();
  const type = db.prepare('SELECT builtin FROM page_types WHERE id = ?').get(Number(req.params.id)) as { builtin: number } | undefined;
  if (type?.builtin) throw new HttpError(409, 'Eingebaute Seitentypen lassen sich nicht löschen.');
  if (db.prepare('SELECT 1 FROM pages WHERE type_id = ? LIMIT 1').get(Number(req.params.id))) {
    throw new HttpError(409, 'Es gibt noch Seiten dieses Typs.');
  }
  next();
});

/**
 * „Als Vorlage für alle <Typ>": the page's layout becomes the template; pages of the type whose
 * own layout now equals it follow it again (NULL), and followers the new template would hide
 * content on are frozen first. Answers `before` (the old template and every page layout it
 * changed) and an undo `token`.
 */
typesRouter.post('/:id/adopt', (req, res) => {
  const db = getDb();
  const type = db.prepare('SELECT * FROM page_types WHERE id = ? AND deleted_at IS NULL').get(Number(req.params.id)) as
    | { id: number; template: string }
    | undefined;
  if (!type) throw new HttpError(404, 'Der Seitentyp existiert nicht mehr.');
  const page = livePage(db, (req.body as { page_id?: unknown } | undefined)?.page_id, 400);
  if (page.type_id !== type.id) throw new HttpError(400, 'Die Seite hat einen anderen Typ.');
  const out = transaction(db, () => {
    const journal = new Journal(db);
    const oldT = parseLayout(type.template);
    const newT = layoutOf(db, page);
    const pages = db
      .prepare('SELECT id, layout FROM pages WHERE type_id = ? AND deleted_at IS NULL ORDER BY id')
      .all(type.id) as Array<{ id: number; layout: string | null }>;
    for (const p of pages) journal.touch('pages', p.id, ['layout']);
    journal.touch('page_types', type.id, ['template']);
    db.prepare("UPDATE page_types SET template = ?, updated_at = datetime('now', 'localtime') WHERE id = ?").run(JSON.stringify(newT), type.id);
    const frozen = freezeFollowers(db, type.id, oldT, newT);
    repinFollowers(db, journal, type.id);
    const collapse = db.prepare("UPDATE pages SET layout = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?");
    const collapsed: number[] = [];
    for (const p of pages) {
      if (p.layout !== null && sameLayout(parseLayout(p.layout), newT)) {
        collapse.run(p.id);
        collapsed.push(p.id);
      }
    }
    const changed = new Set([...frozen, ...collapsed]);
    return {
      type: db.prepare('SELECT * FROM page_types WHERE id = ?').get(type.id),
      before: { template: type.template, pages: pages.filter((p) => changed.has(p.id)) },
      frozen,
      collapsed,
      token: journal.save(),
    };
  })();
  res.json(out);
});

const typesCrud = crudRouter({
  table: 'page_types',
  writable: ['name', 'plural', 'icon', 'color', 'template', 'sort_order'],
  required: ['name', 'plural', 'color'],
  order: 'sort_order ASC, id ASC',
  // A user type's key is random and never changes: templates and type filters name types by key
  // so they copy across seasons (C8).
  transform: (body, { mode }) => {
    if ('template' in body) body.template = JSON.stringify(requestLayout(body.template ?? []));
    if (mode === 'create') body.key = `t${randomBytes(5).toString('hex')}`;
    return body;
  },
  // The template rule: an edit never hides content — followers it would are frozen (SPEC §1).
  // Journalled as adopt is, so one token undoes template and freezes together, or nothing: a page
  // frozen and arranged since refuses it (409) rather than losing that arrangement.
  afterWrite: ({ mode, row, before }) => {
    if (mode !== 'update' || !before || row.template === before.template) return;
    const db = getDb();
    const id = Number(row.id);
    const journal = new Journal(db);
    journal.touchWritten('page_types', id, { template: before.template as string });
    const followers = db.prepare('SELECT id FROM pages WHERE type_id = ? AND layout IS NULL AND deleted_at IS NULL').all(id) as Array<{ id: number }>;
    for (const p of followers) journal.touch('pages', p.id, ['layout']);
    const frozen = freezeFollowers(db, id, parseLayout(before.template), parseLayout(row.template));
    repinFollowers(db, journal, id);
    return { frozen, token: journal.save() };
  },
});
typesRouter.use(typesCrud);

/**
 * After a template write, on the pages still following it: an item keyed to a Bereich the new
 * template no longer has is re-keyed to the primary it now shows in, in the same journal. Left
 * stale, the next Bereich of its kind arriving above that primary would take it along.
 */
function repinFollowers(db: Database, journal: Journal, typeId: number): void {
  const flat = flatBereiche(templateOf(db, typeId));
  const followers = db.prepare('SELECT id FROM pages WHERE type_id = ? AND layout IS NULL AND deleted_at IS NULL').all(typeId) as Array<{ id: number }>;
  for (const { id } of followers) {
    let stale = false;
    for (const table of ITEM_TABLES) {
      const kind = KIND_OF_TABLE[table];
      // Every state: a trashed subtask follows its re-keyed task.
      const rows = db.prepare(`SELECT id, bereich_key FROM ${table} WHERE page_id = ? AND bereich_key IS NOT NULL`).all(id) as Array<{ id: number; bereich_key: string }>;
      for (const r of rows) {
        if (flat.some((b) => b.key === r.bereich_key && b.kind === kind)) continue;
        journal.touch(table, r.id, ['bereich_key']);
        stale = true;
      }
    }
    if (stale) pinKeys(db, id, { stale: true });
  }
}
