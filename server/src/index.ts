import express, { type NextFunction, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptLegacyBackupConfig, getDb, listSeasons, purgeExpired } from './db';
import { runWithSeason } from './seasonContext';
import { HttpError } from './lib/query';
import { constraintCode } from './lib/sqlite';
import {
  contactsRouter,
  customColumnsRouter,
  eventsRouter,
  linksRouter,
  tasksRouter,
  textsRouter,
} from './routes/entities';
import { pagesRouter, typesRouter } from './routes/pages';
import { transferRouter } from './routes/transfer';
import { dashboardRouter } from './routes/dashboard';
import { deletedRouter, trashRouter } from './routes/deleted';
import { searchRouter } from './routes/search';
import { settingsRouter } from './routes/settings';
import { exportRouter } from './routes/export';
import { printRouter } from './routes/print';
import { imagesRouter } from './routes/images';
import { seasonsRouter } from './routes/seasons';
import { landingRouter } from './routes/landing';
import { announcementsRouter } from './routes/announcements';
import { backupRouter } from './routes/backup';
import { usageRouter } from './routes/usage';

const PORT = Number(process.env.AUFTAKT_PORT ?? 4317);

// Hard-delete rows soft-deleted more than 30 days ago. This boot call covers the registry
// default (opened storeless); getDb() sweeps every other season on its first request-context
// open (PR50-07). The line is the AsyncLocalStorage store, not the header: in-process opens
// (seed/demo, the check scripts) never sweep, which keeps check-dates' migration harness valid —
// it plants expired soft-deleted fixtures expecting them converted, not purged. Never fatal: a
// purge blocked by a lingering FK reference must not keep the app from starting.
//
// The open is guarded too (WP-R5): `initDb` refuses a file a *newer* build migrated, and that
// must stay a property of the season, not take the process down before a window exists and
// strand the other seasons. The request path answers that season with the German sentence.
let db: ReturnType<typeof getDb> | null = null;
try {
  db = getDb();
} catch (err) {
  console.error('Default-Saison konnte nicht geöffnet werden (Server startet trotzdem):', err);
}
try {
  if (db) purgeExpired(db);
} catch (err) {
  console.error('purgeExpired failed (continuing without purge):', err);
}
// Lift the backup folder out of the season DBs into the registry (WP-39). Here, not in initDb,
// because it reads *every* season file; never fatal — without it the app only lacks a backup
// folder, the state this repairs.
try {
  adoptLegacyBackupConfig();
} catch (err) {
  console.error('adoptLegacyBackupConfig failed (continuing):', err);
}

const app = express();

// --- X-01: same-origin + loopback guard (replaces app.use(cors())) ---
// The browser is ALWAYS same-origin (dev: Vite proxies :5317 -> :4317; packaged: the renderer
// IS :4317). So REJECT (403), not merely hide as `cors` does, any off-allowlist Origin and any
// non-loopback Host (the DNS-rebinding defense: only the Host header exposes a rebound page).
//
// Threat model: hostile web pages in the user's browser. Local non-browser callers (no Origin:
// Electron main, check-backup, same-origin GET) are trusted — they can read the .db off disk
// regardless. This is not a general auth layer.
const isPackaged = !!process.env.AUFTAKT_CLIENT_DIST;
const CLIENT_DEV_PORT = 5317; // Vite dev server (client/vite.config.ts)

const ALLOWED_ORIGINS = new Set<string>([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);
if (!isPackaged) {
  ALLOWED_ORIGINS.add(`http://localhost:${CLIENT_DEV_PORT}`);
  ALLOWED_ORIGINS.add(`http://127.0.0.1:${CLIENT_DEV_PORT}`);
}
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Hostname without port; handles bare host, host:port, and [ipv6]:port. */
function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']');
    return end === -1 ? null : hostHeader.slice(1, end).toLowerCase();
  }
  const colon = hostHeader.indexOf(':');
  return (colon === -1 ? hostHeader : hostHeader.slice(0, colon)).toLowerCase();
}

app.use((req: Request, res: Response, next: NextFunction) => {
  // 1) DNS-rebinding guard: Host must resolve to a loopback name.
  const host = hostnameOf(req.headers.host);
  if (!host || !LOOPBACK_HOSTS.has(host)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  // 2) Origin allowlist. Absent Origin = trusted local/non-browser caller.
  //    "null" is present -> rejected.
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!ALLOWED_ORIGINS.has(origin)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.vary('Origin');
  }
  // 3) Defensive-only: legit clients never preflight (all traffic is same-origin).
  //    Checks run first, so a hostile preflight gets 403, not 204.
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Auftakt-Season');
    return res.status(204).end();
  }
  next();
});

app.use(express.json({ limit: '4mb' }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, ts: new Date().toISOString() });
});

// --- Per-window seasons: establish the request's season context ---
// A window sends its pinned season as X-Auftakt-Season (?season= for <a href> downloads); none
// means the registry default. A season that no longer exists answers 410, not 404 — row-level
// 404s mean something to the client and nothing else uses 410. Every response echoes the
// resolved id, which a pinless window adopts; races are bounded, see DECISIONS.md
// („Cross-window season races are bounded, not closed", PR50-08). Mounted after /api/health,
// which waitForServer polls before any season exists client-side.
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  const raw = req.get('x-auftakt-season') ?? (typeof req.query.season === 'string' ? req.query.season : undefined);
  const reg = listSeasons();
  // Without Vary, Chromium's URL-keyed cache could replay one pin's response for another.
  res.vary('X-Auftakt-Season');
  // Resolve the default to a season that actually exists: echoing a stale activeId would
  // make a fresh window pin it, 410 on its next request, clear the pin and loop forever.
  let id = reg.seasons.some((s) => s.id === reg.activeId) ? reg.activeId : reg.seasons[0]!.id;
  if (raw !== undefined) {
    id = Number(raw);
    if (!Number.isInteger(id) || !reg.seasons.some((s) => s.id === id)) {
      // 410 is cacheable BY DEFAULT (RFC 9110): Chromium served it heuristically-fresh to the
      // pinless retry after seasonGone() — an unbreakable reload loop. Never store it.
      res.setHeader('Cache-Control', 'no-store');
      return res.status(410).json({ error: 'Saison existiert nicht mehr' });
    }
  }
  res.setHeader('X-Auftakt-Season', String(id));
  // The row is guaranteed present: the header branch just checked membership, and the
  // default branch derived `id` from this same array.
  runWithSeason(reg.seasons.find((s) => s.id === id)!, next);
});

app.use('/api/pages', pagesRouter);
app.use('/api/types', typesRouter);
app.use('/api/contacts', contactsRouter);
app.use('/api/events', eventsRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/links', linksRouter);
app.use('/api/texts', textsRouter);
app.use('/api/custom-columns', customColumnsRouter);
app.use('/api/transfer', transferRouter);
app.use('/api/deleted', deletedRouter);
app.use('/api/trash', trashRouter);
app.use('/api/usage', usageRouter);
app.use('/api/dashboard', dashboardRouter);
app.use('/api/search', searchRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/export', exportRouter);
app.use('/api/print', printRouter);
app.use('/api/images', imagesRouter);
app.use('/api/seasons', seasonsRouter);
app.use('/api/landing', landingRouter);
app.use('/api/announcements', announcementsRouter);
app.use('/api/backup', backupRouter);

// In the packaged app the server also serves the built client; HashRouter means only "/" is
// ever requested, so static serving suffices.
const here = dirname(fileURLToPath(import.meta.url));
const clientDist = process.env.AUFTAKT_CLIENT_DIST || resolve(here, '../../client/dist');
if (existsSync(clientDist)) {
  // Content-hashed by Vite, so immutable for a year: revalidating the main chunk on every
  // launch kept Chromium's compiled-code cache for it best-effort, and compiling it is the
  // largest cost before React mounts, paid while the boot screen holds.
  app.use('/assets', express.static(join(clientDist, 'assets'), { immutable: true, maxAge: '1y' }));
  // No hash on index.html and the favicon: pinned, an update would never reach an install.
  app.use(express.static(clientDist));
}

// Map SQLite constraint violations (e.g. the artist-XOR-project CHECKs) to 400s.
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  // Deliberate client errors thrown by handlers (e.g. numParam validation) carry their status.
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }
  const code = constraintCode(err);
  const message = (err as { message?: string })?.message ?? 'Internal error';
  if (code) {
    return res.status(400).json({ error: message, code });
  }
  // A body express.json() could not read is the caller's mistake, not a 500. body-parser sets a
  // string `type` and a `status` on every error it emits (400 malformed, 413 over 4mb, 415
  // charset), and nothing else sets both. Generic message and no log line: `err.message` quotes
  // the body back and `err.body` is the body, and the runtime log must stay free of it.
  const parseStatus = (err as { status?: unknown })?.status;
  const parseType = (err as { type?: unknown })?.type;
  if (
    typeof parseType === 'string' &&
    typeof parseStatus === 'number' &&
    parseStatus >= 400 &&
    parseStatus < 500
  ) {
    return res.status(parseStatus).json({ error: 'Anfrage konnte nicht gelesen werden.' });
  }
  // The only record a 500 leaves (via the console tee, WP-69a/b), so it names the request — the
  // stack alone points into the shared CRUD factory. `req.path` only: the diagnostics bundle
  // promises no festival data, and `req.originalUrl` would add /api/search's search term. Never
  // the body, headers or a query value.
  console.error('API-Fehler', req.method, req.path, err);
  res.status(500).json({ error: message });
});

// Loopback only: listening on 0.0.0.0 would trigger the Windows Firewall prompt.
app.listen(PORT, '127.0.0.1', () => {
  console.log(`Auftakt server listening on http://localhost:${PORT}`);
});
