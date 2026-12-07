import { Router } from 'express';
import ExcelJS from 'exceljs';
import { getDb } from '../db';
import { livePage, requestScope } from '../lib/pages';
import { listTasks } from '../lib/queries';
import { belowParam, numParam as num, scopeParam } from '../lib/query';
import type { Database } from '../lib/sqlite';

export const exportRouter = Router();

interface TaskRow {
  page_id: number;
  title: string;
  priority: string;
  status: string;
  due_date: string | null;
  erledigt_am: string | null;
  comment: string | null;
  custom_values: string;
}

interface Col {
  id: number;
  name: string;
  type: string;
}

interface PathPage {
  id: number;
  parent_id: number | null;
  type_id: number;
  name: string;
  code: string | null;
}

/**
 * The page columns of the sheet (SPEC §5 Export): one per page type on the paths of the exported
 * pages below the root, headed by the type's name and ordered by the depth it first appears at —
 * for today's shapes exactly „Künstler", „Projekt", and the same columns whether or not a task
 * happens to sit on every type. A cell is the page's code if set, else its name; two pages of one
 * type on a path (a Projekt under a Projekt) share the cell, outermost first.
 */
function pathColumns(db: Database, pageIds: readonly number[] | undefined) {
  const pages = new Map(
    (db.prepare('SELECT id, parent_id, type_id, name, code FROM pages WHERE deleted_at IS NULL').all() as unknown as PathPage[]).map(
      (p) => [p.id, p],
    ),
  );
  const paths = new Map<number, PathPage[]>();
  const pathOf = (id: number): PathPage[] => {
    let path = paths.get(id);
    if (path) return path;
    path = [];
    const seen = new Set<number>();
    for (let p = pages.get(id); p && p.parent_id !== null && !seen.has(p.id); p = pages.get(p.parent_id)) {
      seen.add(p.id);
      path.unshift(p);
    }
    paths.set(id, path);
    return path;
  };
  const depthOf = new Map<number, number>();
  for (const id of pageIds ?? pages.keys()) {
    pathOf(id).forEach((p, depth) => depthOf.set(p.type_id, Math.min(depthOf.get(p.type_id) ?? depth, depth)));
  }
  const types = (db.prepare('SELECT id, name, sort_order FROM page_types').all() as Array<{ id: number; name: string; sort_order: number }>)
    .filter((t) => depthOf.has(t.id))
    .sort((a, b) => depthOf.get(a.id)! - depthOf.get(b.id)! || a.sort_order - b.sort_order || a.id - b.id);
  const cell = (pageId: number, typeId: number): string =>
    pathOf(pageId)
      .filter((p) => p.type_id === typeId)
      .map((p) => p.code || p.name)
      .join(' › ');
  return { types, cell };
}

/**
 * `YYYY-MM-DD…` → `DD.MM.YYYY`. Slicing the day out is only correct because every stored
 * timestamp is naive local (see shared/time.ts): the same slice over a UTC stamp reported
 * "Erledigt am" a day early for anything completed after local midnight (SDL-07).
 */
function isoDay(s: string | null): string {
  return s ? s.slice(0, 10).split('-').reverse().join('.') : '';
}

/**
 * GET /api/export/tasks.xlsx — the season's tasks, or with `?page_id=` a page's (`&below=1` its
 * roll-up scope, references included), as an .xlsx download. Ordered by deadline: the sheet spans
 * several lists, where the per-list drag order means nothing (WP-32).
 */
exportRouter.get('/tasks.xlsx', async (req, res) => {
  const db = getDb();
  const pageId = num(req.query.page_id);
  // A sheet of a page that is gone is a 404, like its print and overview — not an empty download.
  if (pageId !== undefined) livePage(db, pageId);
  const pageIds = requestScope(db, pageId, belowParam(req.query.below));
  const tasks = listTasks(db, { pageIds, scope: scopeParam(req.query.scope), order: 'due' }) as TaskRow[];
  const path = pathColumns(db, pageIds);
  // Columns are season-wide, and `enabled` is their one visibility (SPEC §6). The fixed block is
  // not filtered: Aufgabe … Kommentar keep two sheets comparable column for column.
  const customCols = db
    .prepare(
      `SELECT id, name, type FROM custom_columns
        WHERE deleted_at IS NULL AND kind = 'custom' AND enabled <> 0 ORDER BY sort_order, id`,
    )
    .all() as unknown as Col[];

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Auftakt';
  const ws = wb.addWorksheet('Aufgaben');
  ws.columns = [
    { header: 'Aufgabe', key: 'title', width: 50 },
    ...path.types.map((t) => ({ header: t.name, key: `p${t.id}`, width: 16 })),
    { header: 'Priorität', key: 'priority', width: 12 },
    { header: 'Status', key: 'status', width: 10 },
    { header: 'Fällig', key: 'due', width: 12 },
    { header: 'Erledigt am', key: 'done', width: 14 },
    ...customCols.map((c) => ({ header: c.name, key: `c${c.id}`, width: 18 })),
    { header: 'Kommentar', key: 'comment', width: 60 },
  ];

  for (const t of tasks) {
    let cv: Record<string, unknown> = {};
    try {
      cv = JSON.parse(t.custom_values || '{}');
    } catch {
      cv = {};
    }
    const row: Record<string, unknown> = {
      title: t.title,
      priority: t.priority,
      status: t.status,
      due: isoDay(t.due_date),
      done: isoDay(t.erledigt_am),
      comment: t.comment ?? '',
    };
    for (const pt of path.types) row[`p${pt.id}`] = path.cell(t.page_id, pt.id);
    for (const c of customCols) {
      const v = cv[String(c.id)];
      row[`c${c.id}`] = c.type === 'checkbox' ? (v === true || v === 'true' ? 'ja' : '') : v == null ? '' : String(v);
    }
    ws.addRow(row);
  }

  ws.getRow(1).font = { bold: true };
  ws.getRow(1).alignment = { vertical: 'middle' };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  // Skip row 1: the header's comment cell was just styled (bold, vertical middle) above, and
  // wrapText/top would overwrite that (SRV-14).
  ws.eachRow((r, n) => {
    if (n > 1) r.getCell('comment').alignment = { wrapText: true, vertical: 'top' };
  });

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  res.setHeader('Content-Disposition', 'attachment; filename="auftakt-aufgaben.xlsx"');
  await wb.xlsx.write(res);
  res.end();
});
