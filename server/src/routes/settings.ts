import { Router } from 'express';
import type { Database } from '../lib/sqlite';
import {
  ARCHIVE_AFTER_DAYS,
  PURGE_AFTER_DAYS,
  getBackupConfig,
  getDb,
  setActiveSeasonLabel,
  settingsRev,
  writeSettings,
} from '../db';

/** Settings stored as JSON arrays; returned parsed, accepted as arrays. */
const ARRAY_KEYS = new Set([
  'event_types',
  'project_statuses',
  'link_categories',
  'project_layout',
  'artist_layout',
  'dashboard_layout',
  // The layout a page applies on demand — a separate store from the `*_layout` above, which is
  // what a page inherits while its own `layout` column is NULL (WP-31).
  'project_layout_saved',
  'artist_layout_saved',
  'task_sort',
  'labels',
  'task_stats',
]);

/**
 * Every settings key a client may write; anything else is dropped, so the key/value table never
 * becomes arbitrary storage (like `writable` in lib/crud.ts). Add new settings here.
 */
const WRITABLE_SETTINGS = new Set<string>([
  ...ARRAY_KEYS,
  'saison',
  'attention_window_days',
  'event_window_days',
]);

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function getAllSettings(db: Database): Record<string, unknown> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string | null;
  }>;
  const out: Record<string, unknown> = {};
  for (const { key, value } of rows) {
    out[key] = ARRAY_KEYS.has(key) && value ? safeParse(value) : value;
  }
  // Retention constants, so the UI states the policy the app follows rather than hardcoding
  // „30 Tage" (PGS-24). Read-only: absent from WRITABLE_SETTINGS, and written last so a stray row
  // of the same name cannot shadow them. The GET and PATCH responses both come through here.
  out.archive_after_days = ARCHIVE_AFTER_DAYS;
  out.purge_after_days = PURGE_AFTER_DAYS;
  // The backup folder lives in the registry (WP-39); published here the same read-only way, so a
  // leftover per-season `backup_dir` row cannot shadow it. Saving is POST /api/backup/dir.
  out.backup_dir = getBackupConfig().dir;
  // The generation these values were read at (WP-R5), the twin of the landing's `rev`. Written
  // last and absent from WRITABLE_SETTINGS, so a row named `rev` can neither shadow nor set it.
  out.rev = settingsRev(db);
  return out;
}

export const settingsRouter = Router();

settingsRouter.get('/', (_req, res) => {
  res.json(getAllSettings(getDb()));
});

/**
 * Optimistic concurrency for the settings blob (WP-R5), the twin of `routes/landing.ts`: a body's
 * `rev` names the generation it was computed from; if the settings have moved on, nothing is
 * written and the 409 carries the current settings for the re-apply.
 *
 * **An omitted `rev` still writes unconditionally** — the check scripts, seeders and single-field
 * editors have no generation to name, and a scalar written from one control is not the lost-update
 * shape. No `await` between compare and write, so nothing interleaves.
 */
settingsRouter.patch('/', (req, res) => {
  const db = getDb();
  const raw = (req.body ?? {}) as Record<string, unknown>;

  if ('rev' in raw) {
    if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev)) {
      return res.status(400).json({ error: 'rev must be an integer' });
    }
    if (raw.rev !== settingsRev(db)) {
      return res
        .status(409)
        .json({ error: 'Ein anderes Fenster hat inzwischen gespeichert.', settings: getAllSettings(db) });
    }
  }

  // Allowlist: keep only known keys, silently dropping the rest.
  const body: Record<string, unknown> = {};
  for (const k of Object.keys(raw)) if (WRITABLE_SETTINGS.has(k)) body[k] = raw[k];

  // A non-array ARRAY_KEYS value would be stored as String(v) and read back as a string where the
  // client maps over an array — a persisted TypeError that blanks the settings page. 400 instead,
  // as landing.ts does (SDL-06). Empty arrays stay legal.
  for (const [k, v] of Object.entries(body)) {
    if (ARRAY_KEYS.has(k) && !Array.isArray(v)) {
      return res.status(400).json({ error: `${k} muss eine Liste sein` });
    }
  }

  // One generation for the whole patch, however many keys it carries (db.ts, writeSettings).
  writeSettings(
    db,
    Object.entries(body).map(([k, v]) => [k, Array.isArray(v) ? JSON.stringify(v) : v == null ? null : String(v)]),
  );
  // Keep the season switcher's label in sync when the Saison name is edited here.
  if (typeof body.saison === 'string') setActiveSeasonLabel(body.saison);
  res.json(getAllSettings(db));
});
