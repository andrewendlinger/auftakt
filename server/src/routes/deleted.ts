import { Router } from 'express';
import { getDb } from '../db';
import { listBatches, purgeBatch, restoreBatch } from '../lib/trash';

/**
 * The Papierkorb, by batch (SPEC §2 „trash"): one entry per user action, restored or destroyed
 * as a whole. The rows' own `/:id/restore` routes restore the same batch.
 */
export const deletedRouter = Router();

deletedRouter.get('/', (_req, res) => {
  res.json(listBatches(getDb()));
});

export const trashRouter = Router();

trashRouter.post('/:batch/restore', (req, res) => {
  res.json(restoreBatch(getDb(), req.params.batch));
});

/** „Endgültig löschen": the batch's rows and everything still referencing them (lib/trash.ts `purgeBatch`). */
trashRouter.delete('/:batch', (req, res) => {
  res.json({ removed: purgeBatch(getDb(), req.params.batch) });
});
