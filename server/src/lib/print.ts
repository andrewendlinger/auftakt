import { doneStatusValue } from '../db';
import { placementKey, readingOrder, type Bereich, type BereichKind, type ContentKind } from './bereiche';
import { attentionDays, attentionTasks, ownTaskCounts, statsOver, type TaskStats } from './overview';
import { layoutOf, type PageRow, type TreeIndex } from './pages';
import { listEvents, listOnPages, listTasks } from './queries';
import type { Database } from './sqlite';

/*
 * The Ein-Pager's data (SPEC §9 Q2, decided with Andre): a page's Bereiche in layout order, each
 * with what it shows on screen, for the client to set in one column — and „mit Unterseiten" every
 * page below it, each as a sheet of its own.
 */

export interface PrintBereich {
  key: string;
  kind: BereichKind;
  title: string | null;
  /** Whether rows from the pages below are in `rows` / `stats`. */
  rollup: boolean;
  /** Items, Aufmerksamkeit tasks or Unterseiten pages, in print order. */
  rows?: unknown[];
  /** A Notiz's text (null: none written). */
  body?: string | null;
  stats?: TaskStats;
  children?: PrintBereich[];
}

export interface PrintSheet {
  /** The page row, `notes` included. */
  page: Record<string, unknown>;
  /** Below the printed page: 0 for itself. */
  depth: number;
  bereiche: PrintBereich[];
}

const ROWS: Record<ContentKind, (db: Database, pageIds: number[]) => unknown[]> = {
  aufgaben: (db, pageIds) => listTasks(db, { pageIds, order: 'due' }),
  termine: (db, pageIds) => listEvents(db, pageIds),
  kontakte: (db, pageIds) => listOnPages(db, 'contacts', pageIds),
  links: (db, pageIds) => listOnPages(db, 'links', pageIds),
};

type Row = { page_id: number; bereich_key: string | null };

/**
 * The sheets for `pageId`: the page alone, or with `unterseiten` the page and every page in its
 * roll-up scope, in reading order (depth-first, each once through any loop of references).
 *
 * „mit Unterseiten" prints each content Bereich with its own rows only, since every page below
 * prints its own sheet — a rolled-up row would otherwise stand twice. Statistik and
 * Aufmerksamkeit keep their roll-up: they summarise rather than repeat.
 */
export function printSheets(db: Database, tree: TreeIndex, pageId: number, unterseiten: boolean): PrintSheet[] {
  const done = doneStatusValue(db);
  const days = attentionDays(db);
  const own = ownTaskCounts(db, done, days);
  const pageRow = db.prepare('SELECT * FROM pages WHERE id = ?');
  const brief = db.prepare('SELECT id, type_id, parent_id, name, code, status, color FROM pages WHERE id = ?');
  const typeKey = new Map(
    (db.prepare('SELECT p.id, t.key FROM pages p JOIN page_types t ON t.id = p.type_id').all() as Array<{ id: number; key: string }>).map(
      (r) => [r.id, r.key],
    ),
  );
  const text = db.prepare('SELECT body FROM texts WHERE page_id = ? AND bereich_key = ? AND deleted_at IS NULL');

  const sheet = (id: number, depth: number): PrintSheet => {
    const page = pageRow.get(id) as unknown as PageRow & Record<string, unknown>;
    const layout = layoutOf(db, page);
    const scopeOf = (b: Bereich): number[] => (b.config?.rollup ? tree.scope(id) : [id]);

    const one = (b: Bereich): PrintBereich => {
      const out: PrintBereich = { key: b.key, kind: b.kind, title: b.title ?? null, rollup: false };
      switch (b.kind) {
        case 'aufgaben':
        case 'termine':
        case 'kontakte':
        case 'links': {
          const kind = b.kind;
          out.rollup = !!b.config?.rollup && !unterseiten;
          const pages = out.rollup ? tree.scope(id) : [id];
          const rank = new Map(pages.map((p, i) => [p, i]));
          // Own rows by placement; rows from below whatever their key (SPEC §1 roll-ups).
          let rows = (ROWS[kind](db, pages) as Row[]).filter(
            (r) => r.page_id !== id || placementKey(layout, kind, r.bereich_key) === b.key,
          );
          // Tasks and events read best by date across pages; contacts and links stay page by page.
          if (kind === 'kontakte' || kind === 'links') {
            rows = rows
              .map((r, i) => ({ r, i }))
              .sort((x, y) => rank.get(x.r.page_id)! - rank.get(y.r.page_id)! || x.i - y.i)
              .map((x) => x.r);
          }
          out.rows = rows;
          break;
        }
        case 'notiz':
          out.body = (text.get(id, b.key) as { body: string | null } | undefined)?.body ?? null;
          break;
        case 'unterseiten': {
          out.rollup = !!b.config?.rollup;
          const ids = out.rollup ? tree.scope(id).slice(1) : [...new Set([...tree.children(id), ...tree.shownUnder(id)])];
          const filter = b.config?.typeFilter;
          out.rows = ids
            .filter((p) => !filter || filter.includes(typeKey.get(p) ?? ''))
            .map((p) => ({ ...(brief.get(p) as object), ...statsOver(own, tree.scope(p)), children: tree.children(p).length }));
          break;
        }
        case 'aufmerksamkeit':
          out.rollup = !!b.config?.rollup;
          out.rows = attentionTasks(db, scopeOf(b), done, days);
          break;
        case 'statistik':
          out.rollup = !!b.config?.rollup;
          out.stats = statsOver(own, scopeOf(b));
          break;
        case 'gruppe':
          out.children = readingOrder(b.children ?? []).map(one);
          break;
      }
      return out;
    };

    return { page, depth, bereiche: readingOrder(layout).map(one) };
  };

  const pages = unterseiten ? tree.walk(pageId) : [{ id: pageId, depth: 0 }];
  return pages.map((p) => sheet(p.id, p.depth));
}
