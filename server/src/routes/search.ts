import { Router } from 'express';
import { getDb } from '../db';
import { KIND_META, findBereich } from '../lib/bereiche';
import { layoutOf } from '../lib/pages';

export const searchRouter = Router();

/** Per group — and for pages per page type, so one busy type cannot crowd out the others. */
const LIMIT = 20;

const EMPTY = { pages: [], tasks: [], events: [], contacts: [], links: [], texts: [] };

/**
 * GET /api/search?q= — pages (name, code, notes), the four item kinds and Notizen (SPEC §5 Suche).
 * Every hit carries its `page_id`; the client names and colours the page from its tree and jumps
 * there — an item's or text's `bereich_key` too, so the page opens on the tab that shows it.
 * LIKE-based; FTS5 would be a later optimisation.
 *
 * `deleted_at IS NULL` is the whole liveness test: a soft delete stamps the page's subtree and its
 * rows as one batch (C4), so no hit can sit under a trashed page — the dead end SHL-07 and WP-34
 * once closed with parent joins.
 */
searchRouter.get('/', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 2) return res.json(EMPTY);
  const db = getDb();
  // Escape LIKE metacharacters so % and _ match literally, the escape char included; paired with
  // ESCAPE '\' on every LIKE below (SRV-12). Values are bound — this is relevance, not injection.
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const any = (...cols: string[]): string => `(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
  const run = (sql: string, cols: number): unknown[] =>
    db.prepare(sql).all(...Array<string>(cols).fill(like), LIMIT);

  const pages = run(
    `SELECT id, type_id, parent_id, name, code FROM (
       SELECT p.id, p.type_id, p.parent_id, p.name, p.code,
              ROW_NUMBER() OVER (PARTITION BY p.type_id ORDER BY p.name, p.id) AS n
         FROM pages p WHERE p.deleted_at IS NULL AND ${any('p.name', 'p.code', 'p.notes')}
     ) WHERE n <= ? ORDER BY type_id, name, id`,
    3,
  );
  const tasks = run(
    `SELECT t.id, t.page_id, t.bereich_key, t.title, t.status FROM tasks t
      WHERE t.deleted_at IS NULL AND ${any('t.title', 't.comment')} ORDER BY t.title, t.id LIMIT ?`,
    2,
  );
  const events = run(
    `SELECT e.id, e.page_id, e.bereich_key, e.title, e.type, e.start_at, e.all_day FROM events e
      WHERE e.deleted_at IS NULL AND ${any('e.title', 'e.location', 'e.notes', 'e.type')}
      ORDER BY e.start_at, e.id LIMIT ?`,
    4,
  );
  const contacts = run(
    `SELECT c.id, c.page_id, c.bereich_key, c.name, c.role, c.email FROM contacts c
      WHERE c.deleted_at IS NULL AND ${any('c.name', 'c.role', 'c.email', 'c.phone', 'c.notes')}
      ORDER BY c.name, c.id LIMIT ?`,
    5,
  );
  const links = run(
    `SELECT l.id, l.page_id, l.bereich_key, l.label, l.url FROM links l
      WHERE l.deleted_at IS NULL AND ${any('l.label', 'l.url', 'l.notes')} ORDER BY l.label, l.id LIMIT ?`,
    3,
  );
  const texts = (
    run(
      `SELECT x.id, x.page_id, x.bereich_key, p.type_id, p.layout FROM texts x JOIN pages p ON p.id = x.page_id
        WHERE x.deleted_at IS NULL AND ${any('x.body')} ORDER BY x.page_id, x.id LIMIT ?`,
      1,
    ) as Array<{ id: number; page_id: number; bereich_key: string; type_id: number; layout: string | null }>
  ).map(({ type_id, layout, ...t }) => ({
    ...t,
    // The heading the Notiz shows on its page, so a hit reads „Notizen“ or „Ablauf“ rather than a key.
    title: findBereich(layoutOf(db, { type_id, layout }), t.bereich_key)?.b.title ?? KIND_META.notiz.label,
  }));

  res.json({ pages, tasks, events, contacts, links, texts });
});
