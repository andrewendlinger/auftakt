import { Router } from 'express';
import { getDb } from '../db';
import { livePage, treeIndex } from '../lib/pages';
import { printSheets } from '../lib/print';
import { belowParam } from '../lib/query';

export const printRouter = Router();

/**
 * GET /api/print/:id?unterseiten=0|1 — the Ein-Pager's data (`lib/print.ts`). „mit Unterseiten"
 * is on by default where the page has pages below it (SPEC §9 Q2: today's Künstler sheet).
 */
printRouter.get('/:id', (req, res) => {
  const db = getDb();
  const page = livePage(db, req.params.id);
  const tree = treeIndex(db);
  const hasUnterseiten = tree.scope(page.id).length > 1;
  const flag = req.query.unterseiten;
  const unterseiten = flag === undefined || flag === '' ? hasUnterseiten : belowParam(flag);
  res.json({ page_id: page.id, has_unterseiten: hasUnterseiten, unterseiten, sheets: printSheets(db, tree, page.id, unterseiten) });
});
