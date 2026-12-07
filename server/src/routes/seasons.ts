import { Router } from 'express';
import {
  activateSeason,
  createSeason,
  deleteSeason,
  listSeasons,
  reorderSeasons,
  seasonById,
  seasonStats,
  setSeasonTerms,
  updateSeason,
  type SeasonPatch,
} from '../db';
import { DEFAULT_INCLUDE, SeasonCopyError, copySeasonData, type Include, type SeasonCopyOptions } from '../lib/seasonTransfer';

export const seasonsRouter = Router();

seasonsRouter.get('/', (_req, res) => {
  res.json(listSeasons());
});

// Separate from GET /: the switcher polls the list on every page, and Kennzahlen open every
// season's DB file — a landing-page-only cost.
seasonsRouter.get('/stats', (_req, res) => {
  res.json(seasonStats());
});

/**
 * „Neue Saison" (SPEC §4): `{label, period?, setup_from?, pages_from?: {season, page_ids, include?}}`.
 * `setup_from` names the season whose setup the new one takes (absent: the built-in setup);
 * `pages_from` the pages picked there, with what comes along (`include`, the mockup's
 * DEFAULT_INCLUDE where not said). Both are checked before the season exists, so a refusal leaves
 * no orphan season; a copy that fails after that answers 201 with `copyError` and `copyStep`
 * ('setup' | 'pages') — the season is there, and deleting it would be worse than saying so.
 */
seasonsRouter.post('/', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const label = String(body.label ?? '').trim();
  if (!label) return res.status(400).json({ error: 'Die Saison braucht einen Namen.' });

  const known = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && seasonById(v) ? v : null;
  // Strictly: a bare `Number()` turned `true` and `[5]` into a copy nobody asked for (DBW-08).
  const setupFrom = body.setup_from == null ? null : known(body.setup_from);
  if (body.setup_from != null && setupFrom === null) return res.status(400).json({ error: 'setup_from muss eine Saison-ID sein' });
  let pagesFrom: SeasonCopyOptions['pagesFrom'] = null;
  if (body.pages_from != null) {
    const raw = body.pages_from as { season?: unknown; page_ids?: unknown; include?: unknown };
    const season = known(raw.season);
    const ids = Array.isArray(raw.page_ids) && raw.page_ids.every((n) => Number.isSafeInteger(n)) ? (raw.page_ids as number[]) : null;
    if (season === null || ids === null) {
      return res.status(400).json({ error: 'pages_from braucht eine Saison-ID und eine Liste von Seiten-IDs' });
    }
    const include = { ...DEFAULT_INCLUDE };
    for (const k of Object.keys(include) as Array<keyof Include>) {
      const v = (raw.include as Record<string, unknown> | undefined)?.[k];
      if (typeof v === 'boolean') include[k] = v;
    }
    pagesFrom = { season, pageIds: ids, include };
  }

  const season = createSeason(label);
  const period = typeof body.period === 'string' ? body.period.trim() : '';
  if (period) updateSeason(season.id, { period });
  if (setupFrom === null && pagesFrom === null) return res.status(201).json(seasonById(season.id));
  try {
    const copied = copySeasonData(season.id, { setupFrom, pagesFrom });
    res.status(201).json({ ...seasonById(season.id), pages: copied.pages, created_types: copied.created_types });
  } catch (err) {
    console.error('Saison-Kopie fehlgeschlagen:', err);
    res.status(201).json({ ...seasonById(season.id), copyError: (err as Error).message, copyStep: err instanceof SeasonCopyError ? err.step : null });
  }
});

seasonsRouter.post('/:id/activate', (req, res) => {
  try {
    activateSeason(Number(req.params.id));
    res.json(listSeasons());
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// Literal routes before the /:id matchers — PATCH /terms would otherwise be swallowed
// by PATCH /:id (Number('terms') → NaN → a misleading 400 for a season that does not exist).
seasonsRouter.post('/reorder', (req, res) => {
  const ids = (req.body as { ids?: unknown })?.ids;
  if (!Array.isArray(ids) || !ids.every((n) => typeof n === 'number')) {
    return res.status(400).json({ error: 'ids must be a number array' });
  }
  try {
    reorderSeasons(ids);
    res.json(listSeasons());
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

seasonsRouter.patch('/terms', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const patch: Parameters<typeof setSeasonTerms>[0] = {};
  if ('season' in body) patch.season = body.season == null ? null : String(body.season).trim() || null;
  if ('seasonPlural' in body) {
    patch.seasonPlural = body.seasonPlural == null ? null : String(body.seasonPlural).trim() || null;
  }
  setSeasonTerms(patch);
  res.json(listSeasons());
});

// Key-presence semantics: a key absent from the body stays untouched. An empty
// subtitle/period clears the override (auto text returns); an empty label is refused.
seasonsRouter.patch('/:id', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const patch: SeasonPatch = {};
  if ('label' in body) {
    const label = String(body.label ?? '').trim();
    if (!label) return res.status(400).json({ error: 'Die Saison braucht einen Namen.' });
    patch.label = label;
  }
  if ('subtitle' in body) patch.subtitle = body.subtitle == null ? null : String(body.subtitle).trim() || null;
  if ('period' in body) patch.period = body.period == null ? null : String(body.period).trim() || null;
  try {
    updateSeason(Number(req.params.id), patch);
    res.json(listSeasons());
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

seasonsRouter.delete('/:id', (req, res) => {
  try {
    deleteSeason(Number(req.params.id));
    res.json(listSeasons());
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});
