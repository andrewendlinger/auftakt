import { dbPath, openDb, pragma, transaction, type Database, type SqlValue } from './lib/sqlite';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileStamp, localStamp } from '../../shared/time';
import { isAnnouncementId } from './lib/announcements';
import { CHILD_EDGES, DELETE_ORDER } from './lib/cascade';
import { BUILTIN_TYPES, defaultTemplate, SCHEMA_V2, V2_MARKER_TABLE } from './schema';
import { upgradeToV2, V2_GENERATION, type ConversionReport } from './legacy/convertV2';
import { appVersion, manifestText, writeDoc } from './lib/backupDocs';
import { currentSeasonId, currentSeasonRef, runWithSeason } from './seasonContext';

const here = dirname(fileURLToPath(import.meta.url));

/*
 * Seasons: one SQLite file per season (2026, 2027, …) inside a data directory,
 * with a small seasons.json registry above them recording the active season.
 * Switching seasons re-opens the active file in-process (no restart). The live
 * DBs are never placed in a cloud-synced folder; only backups go there.
 */

export interface Season {
  id: number;
  label: string;
  file: string; // basename inside the data dir
  createdAt: string; // naive local "YYYY-MM-DD HH:MM:SS" (shared/time.ts), like every other stamp
  /** User override for the card's „Angelegt am …" line; absent = auto text. */
  subtitle?: string;
  /** User override for the card's auto Zeitraum line; absent = auto text. */
  period?: string;
}

export interface LandingDoc {
  id: number;
  label: string;
  url: string | null;
}

/** A user-created section on the landing page: a Textfeld or its own Dokumente list. */
export interface LandingSection {
  id: number;
  name: string;
  type: 'text' | 'links';
  value: string | null; // Markdown; text sections only
  documents?: LandingDoc[]; // links sections only
}

/** Mirrors the client's LayoutEntry — the landing page's section arrangement. */
export interface LandingLayoutEntry {
  key: string;
  width: 'full' | 'half';
  hidden?: boolean;
}

/** The user-renameable word for a season („Saison"/„Saisons" by default). */
export interface SeasonTerms {
  season?: string;
  seasonPlural?: string;
}

/** Cross-season content on the landing page. Lives in seasons.json (not in any season
 *  DB) so it survives season switches and rides along in backups automatically. */
export interface LandingContent {
  notes: string | null; // Markdown
  documents: LandingDoc[];
  layout: LandingLayoutEntry[];
  sections: LandingSection[];
  /**
   * Which generation of the blob this is — bumped by every `patchLanding`. A client sends the
   * rev it computed from and the route refuses the write if the stored one has moved on
   * (WP-53): a PATCH replaces whole arrays, so two windows writing from the same read silently
   * destroy each other's rows, and `seasons.json` has no Papierkorb behind it.
   *
   * One counter for the whole blob, not one per key. It is coarser than the per-key merge
   * below — a notes edit conflicts with a concurrent document add that could never have
   * collided — but the client answers a conflict by re-reading and re-applying, so the cost is
   * one extra round trip against a local process.
   *
   * Absent in files written before this and in files an older build has written since (its
   * `patchLanding` rebuilds `reg.landing` from the four named keys and drops the rest). Both
   * read as 0, which costs one rejected write and then self-heals — so there is nothing to
   * migrate.
   */
  rev: number;
}

interface Registry {
  activeId: number;
  seasons: Season[];
  /**
   * Monotonic id counter for createSeason — never max(ids)+1, which recycles the id of a
   * just-deleted max-id season and silently reroutes a still-pinned window into the new
   * season's DB, bypassing the 410 recovery (PR50-02). Optional: legacy files lack it;
   * normalizeRegistry derives and persists it on every read. (Landing section ids are a
   * separate, still-reused namespace — see DECISIONS.md "Known sharp edges".)
   */
  nextSeasonId?: number;
  /** Old files lack the newer keys — every read goes through defaults. */
  landing?: Partial<LandingContent>;
  /** App-global, not landing content: the header switcher shows it on every page. */
  terms?: SeasonTerms;
  /**
   * Backup target and first-run state. These lived in the *active season's* settings table
   * until WP-39, which made switching season silently disable backups: `ensureBackupDir` saw
   * an empty `backup_dir` on the new season and — where a pre-ELP-05 build had already set
   * `first_run_done` there — no prompt either, so the app ran on with no backup, no prompt and
   * no error. Season-independent by nature, so they belong here, next to `landing`.
   *
   * `undefined` means "not yet adopted from the season DBs" — see adoptLegacyBackupConfig.
   */
  backupDir?: string;
  backupPrompted?: boolean;
  /**
   * Dated announcements, and what has already been confirmed (WP-63).
   *
   * `announcements` is **hand-installed only** — no route writes it, and there is no UI behind
   * it. It is read as `unknown[]` on purpose and validated by `lib/announcements.ts`: this file
   * is edited by hand, so a wrong shape is an ordinary input and has to drop out rather than
   * throw.
   *
   * The state beside it is here, next to `backupDir`/`backupPrompted`, for the same reason those
   * two are: it is season-independent. In the `settings` table it would be a value per season, so
   * switching season would silently forget it and every announcement would come back — WP-39 one
   * key over. The registry also travels with backups, which is what makes „schon gesehen" survive
   * a restore.
   *
   * `version` is the last app version whose „Was ist neu" was confirmed. Absent means *no start
   * has ever recorded one*, which is what the first start initialises silently: someone who has
   * just installed the app needs no list of what used to be different.
   */
  announcements?: unknown[];
  announcementsSeen?: {
    version?: string;
    /** announcement id → the local day (`YYYY-MM-DD`) it was confirmed on. */
    ids?: Record<string, string>;
  };
}

const DEFAULT_SEASON_LABEL = 'Festival 2026';

/** The directory that holds seasons.json and the per-season .db files. */
export function dataDir(): string {
  const env = process.env.AUFTAKT_DATA_DIR;
  if (env && env.trim() !== '') return env;
  // Back-compat: a single-file override still works — use its folder + name.
  const legacy = process.env.AUFTAKT_DB_PATH;
  if (legacy && legacy.trim() !== '') return dirname(legacy);
  return resolve(here, '../../.data');
}

/** Season 1 keeps the familiar file name so existing databases carry over. */
function legacyFileName(): string {
  const legacy = process.env.AUFTAKT_DB_PATH;
  return legacy && legacy.trim() !== '' ? basename(legacy) : 'auftakt.db';
}

export function registryPath(): string {
  return join(dataDir(), 'seasons.json');
}

/**
 * Read-time registry repair — every read passes through here, each step runs once (a
 * repaired registry no longer matches its trigger).
 *
 * - Rewrite any `createdAt` still stored as a UTC ISO string into the naive-local space
 *   format every other timestamp uses (see shared/time.ts). The landing page renders it as
 *   a plain calendar day, so a UTC value showed "Angelegt am" a day early for a season
 *   created after local midnight (PGS-12).
 * - Derive `nextSeasonId` for files that predate it (PR50-02). At READ time, not lazily in
 *   createSeason: a legacy {1,2,3} that deletes 3 before the counter exists would still
 *   recycle 3 — deleteSeason itself starts with readRegistry(), so the counter is stamped
 *   before the row can go. The clamp also self-heals a registry an older app version
 *   created a season in (it ignores the key but preserves it on write).
 */
function normalizeRegistry(reg: Registry): Registry {
  let changed = false;
  for (const s of reg.seasons) {
    if (typeof s.createdAt !== 'string' || !s.createdAt.includes('T')) continue;
    const d = new Date(s.createdAt);
    if (Number.isNaN(d.getTime())) continue;
    s.createdAt = localStamp(d);
    changed = true;
  }
  const minNext = Math.max(0, ...reg.seasons.map((s) => s.id)) + 1;
  if (typeof reg.nextSeasonId !== 'number' || reg.nextSeasonId < minNext) {
    reg.nextSeasonId = minNext;
    changed = true;
  }
  if (changed) saveRegistry(reg);
  return reg;
}

function readRegistry(): Registry {
  try {
    const reg = JSON.parse(readFileSync(registryPath(), 'utf8')) as Registry;
    if (reg && Array.isArray(reg.seasons) && reg.seasons.length) return normalizeRegistry(reg);
  } catch {
    /* bootstrap below */
  }
  // If a file exists but was unreadable/corrupt/misshapen, preserve it before bootstrapping
  // over it — it may hold recoverable landing content (notes, documents, sections live only
  // here). Date.now() (no ':') keeps the suffix Windows-safe. Best-effort: a failed rename
  // must not block startup.
  if (existsSync(registryPath())) {
    try {
      renameSync(registryPath(), `${registryPath()}.corrupt-${Date.now()}`);
    } catch {
      /* ignore — proceed to bootstrap */
    }
  }
  // First run: register the (possibly pre-existing) legacy DB as the first season.
  // nextSeasonId set here too — the bootstrap path returns without passing normalizeRegistry.
  const reg: Registry = {
    activeId: 1,
    seasons: [{ id: 1, label: DEFAULT_SEASON_LABEL, file: legacyFileName(), createdAt: localStamp() }],
    nextSeasonId: 2,
  };
  saveRegistry(reg);
  return reg;
}

// Atomic write: a crash mid-write must never truncate the only copy of the registry.
// Write to a temp file, then renameSync over the target (atomic on POSIX and Windows).
function saveRegistry(reg: Registry): void {
  mkdirSync(dataDir(), { recursive: true });
  const tmp = `${registryPath()}.tmp`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2));
  renameSync(tmp, registryPath());
}

function activeSeason(reg: Registry = readRegistry()): Season {
  return reg.seasons.find((s) => s.id === reg.activeId) ?? reg.seasons[0]!;
}

/**
 * The registry row the request's season context resolves to; headerless callers (Electron
 * main, check scripts, seed/demo) get the default. Throws for a context
 * id whose season vanished mid-request: failing beats silently routing the caller's write
 * into the default season's file.
 */
function currentSeason(reg: Registry = readRegistry()): Season {
  const ctx = currentSeasonId();
  if (ctx === null) return activeSeason(reg);
  const s = reg.seasons.find((x) => x.id === ctx);
  if (!s) throw new Error(`unknown season ${ctx}`);
  return s;
}

/** The current (context ?? default) season's DB file — the file /export snapshots and /import replaces. */
export function resolveDbPath(): string {
  return join(dataDir(), currentSeason().file);
}

export function listSeasons(): {
  activeId: number;
  activeFile: string;
  seasons: Season[];
  terms: SeasonTerms;
} {
  const reg = readRegistry();
  return {
    activeId: reg.activeId,
    activeFile: join(dataDir(), activeSeason(reg).file),
    seasons: reg.seasons,
    terms: reg.terms ?? {},
  };
}

/** Every registered season's DB file, resolved to an absolute path. Used by the backup run. */
export function seasonFiles(): Array<{ label: string; file: string; path: string }> {
  return readRegistry().seasons.map((s) => ({ label: s.label, file: s.file, path: join(dataDir(), s.file) }));
}

export interface SeasonStats {
  artists: number;
  projects: number;
  /** Live pages per type, in type order — not the root's type, not a type without pages. */
  types: Array<{ key: string; plural: string; n: number }>;
  openTasks: number;
  firstEvent: string | null; // YYYY-MM-DD
  lastEvent: string | null;
}

/**
 * Kennzahlen per season for the landing page. Seasons other than the request's are opened raw
 * and read-write (a read-only handle can't create the WAL shared-memory file). A generation-1
 * file is converted only when getDb/seasonDb opens it, so a season not opened since the update
 * is still generation 1, and is read in that shape. Each season is wrapped in try/catch and
 * reports null instead of failing the whole response.
 */
export function seasonStats(): Record<number, SeasonStats | null> {
  const reg = readRegistry();
  // getDb() resolves the REQUEST's season, so that — not reg.activeId — decides which row
  // may use it. Comparing against the default here read the pinned season's counts under
  // the default's id and never opened the default's own file at all (#53).
  //
  // currentSeason() throws for a context id this registry read no longer carries — possible
  // when another process rewrites seasons.json between the middleware's read and this one.
  // A throw here would 500 the whole response and blank every card, the opposite of the
  // per-season degrade below; with no resolvable current season no row is the pooled one and
  // every season is simply read raw.
  let current: Season | null = null;
  try {
    current = currentSeason(reg);
  } catch {
    /* season vanished mid-request — fall through with none marked current */
  }
  const out: Record<number, SeasonStats | null> = {};
  for (const s of reg.seasons) {
    const isCurrent = s.id === current?.id;
    const path = join(dataDir(), s.file);
    // Guard: openDb() would create a stray empty file for a missing season.
    if (!isCurrent && !existsSync(path)) {
      out[s.id] = null;
      continue;
    }
    let db: Database | null = null;
    try {
      db = isCurrent ? getDb() : openDb(path);
      const count = (sql: string, ...args: SqlValue[]): number =>
        (db!.prepare(sql).get(...args) as { n: number }).n;
      // date() parses both storage forms: YYYY-MM-DD (all-day) and YYYY-MM-DDTHH:MM (timed).
      const range = db
        .prepare(
          `SELECT MIN(date(start_at)) AS first, MAX(date(COALESCE(end_at, start_at))) AS last
             FROM events WHERE deleted_at IS NULL AND start_at IS NOT NULL`,
        )
        .get() as { first: string | null; last: string | null };
      // Other seasons are read raw, so a season not opened since the update is still
      // generation 1: read it in its own shape rather than reporting nothing.
      const v2 = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${V2_MARKER_TABLE}'`).get();
      // In generation 2 a live row has live ancestors (a trash batch stamps the whole subtree),
      // so the type alone decides; in generation 1 a project counts only under a live artist.
      const pagesOf = (type: string): number =>
        count(
          `SELECT COUNT(*) AS n FROM pages p JOIN page_types t ON t.id = p.type_id
            WHERE p.deleted_at IS NULL AND t.key = ?`,
          type,
        );
      const artists = v2 ? pagesOf('kuenstler') : count('SELECT COUNT(*) AS n FROM artists WHERE deleted_at IS NULL');
      const projects = v2
        ? pagesOf('projekt')
        : count(
            `SELECT COUNT(*) AS n FROM projects p WHERE p.deleted_at IS NULL
               AND EXISTS (SELECT 1 FROM artists a WHERE a.id = p.artist_id AND a.deleted_at IS NULL)`,
          );
      // Each season in its own words: a renamed or user-made type is counted under its plural.
      const types = v2
        ? (db
            .prepare(
              `SELECT t.key, t.plural, COUNT(*) AS n FROM pages p JOIN page_types t ON t.id = p.type_id
                WHERE p.deleted_at IS NULL
                  AND t.id IS NOT (SELECT type_id FROM pages WHERE parent_id IS NULL AND deleted_at IS NULL)
                GROUP BY t.id ORDER BY t.sort_order, t.id`,
            )
            .all() as SeasonStats['types'])
        : [
            { key: 'kuenstler', plural: 'Künstler', n: artists },
            { key: 'projekt', plural: 'Projekte', n: projects },
          ].filter((t) => t.n > 0);
      out[s.id] = {
        artists,
        projects,
        types,
        // NOT IN also excludes legacy 'erledigt' rows — old files never ran migrateTaskStatus.
        openTasks: count(
          "SELECT COUNT(*) AS n FROM tasks WHERE deleted_at IS NULL AND status NOT IN (?, 'erledigt')",
          doneStatusValue(db),
        ),
        firstEvent: range.first,
        lastEvent: range.last,
      };
    } catch {
      out[s.id] = null; // legacy schema / unreadable file → the card degrades gracefully
    } finally {
      if (db && !isCurrent) db.close();
    }
  }
  return out;
}

/**
 * Create a fully-initialised new season DB and register it (does not activate it).
 *
 * Ids come from the registry's monotonic counter, never max(ids)+1: deleting the max-id
 * season would free its id for the very next create, and a window still pinned to it would
 * be silently routed into the new season's DB — the 410 recovery only fires for ids the
 * registry does not know (PR50-02).
 *
 * The id must also not name a file that still exists. deleteSeason unlinks best-effort, so a
 * failed unlink (Windows lock/EPERM) leaves `season-<id>.db` behind while freeing that id —
 * and every step below is a no-op on an existing database (`CREATE TABLE IF NOT EXISTS`,
 * ensureDefaultSettings, ensureBuiltinColumns), so the "blank" season would open populated
 * with the deleted season's artists, contacts, tasks and notes (DBW-03). Skip such ids
 * instead. A leftover -wal/-shm counts too: it is replayed into a freshly created file.
 */
export function createSeason(label: string): Season {
  const reg = readRegistry();
  mkdirSync(dataDir(), { recursive: true });
  const registered = new Set(reg.seasons.map((s) => s.file));
  const taken = (file: string): boolean =>
    registered.has(file) || ['', '-wal', '-shm'].some((sfx) => existsSync(join(dataDir(), file + sfx)));
  // normalizeRegistry guarantees the counter; the fallback is belt-and-braces only.
  let id = reg.nextSeasonId ?? Math.max(0, ...reg.seasons.map((s) => s.id)) + 1;
  while (taken(`season-${id}.db`)) id++;
  const season: Season = { id, label, file: `season-${id}.db`, createdAt: localStamp() };
  const fresh = openDb(join(dataDir(), season.file));
  // `isFresh: true` — the id search above guarantees no file of this name existed (nor a -wal or
  // -shm to be replayed into it), so the stamps written from here on are already local and must
  // not be converted a second time.
  initDb(fresh, true);
  setSeasonName(fresh, label);
  fresh.close();
  reg.seasons.push(season);
  // From the post-loop id, not nextSeasonId + 1: a DBW-03 leftover file can push `id` past
  // the counter, and a skipped id must never be handed out later.
  reg.nextSeasonId = id + 1;
  saveRegistry(reg);
  return season;
}

/** The season routes answer these messages as they are, so they are the user's words. */
const SEASON_GONE = 'Diese Saison gibt es nicht (mehr).';

/**
 * Set the default season — what new windows and headerless callers resolve to. A window's
 * own season travels with each request (X-Auftakt-Season / ?season=), so activating no
 * longer touches any open connection; the pool keys by id and headerless getDb() re-reads
 * the registry per call (the check scripts rely on activate-then-getDb following the write).
 */
export function activateSeason(id: number): void {
  const reg = readRegistry();
  if (!reg.seasons.some((s) => s.id === id)) throw new Error(SEASON_GONE);
  reg.activeId = id;
  saveRegistry(reg);
}

export interface SeasonPatch {
  label?: string;
  subtitle?: string | null; // null clears the override
  period?: string | null;
}

export function updateSeason(id: number, patch: SeasonPatch): void {
  const reg = readRegistry();
  const s = reg.seasons.find((x) => x.id === id);
  if (!s) throw new Error(SEASON_GONE);
  if (patch.label !== undefined) s.label = patch.label;
  // Cleared overrides are deleted, not stored as '' — no empty-string litter in seasons.json.
  if (patch.subtitle !== undefined) {
    if (patch.subtitle) s.subtitle = patch.subtitle;
    else delete s.subtitle;
  }
  if (patch.period !== undefined) {
    if (patch.period) s.period = patch.period;
    else delete s.period;
  }
  saveRegistry(reg);
  // Mirror the label into the *renamed* season's own file, whatever season the request is
  // pinned to. The old `id === reg.activeId` guard predates per-window seasons: it let a
  // pinned request write the default's new label into the pinned season's DB, and never
  // synced a non-default rename at all (#52). Best-effort, after the registry save — a
  // settings-write failure must not 400 a rename that already succeeded.
  if (patch.label !== undefined) {
    const label = patch.label;
    withSeasonDb(s.id, s.file, (db) => setSeasonName(db, label));
  }
}

/** Persist a manual card order: reorder reg.seasons itself — array order IS the order. */
export function reorderSeasons(order: number[]): void {
  const reg = readRegistry();
  const ids = new Set(reg.seasons.map((s) => s.id));
  if (
    order.length !== reg.seasons.length ||
    new Set(order).size !== order.length ||
    !order.every((id) => ids.has(id))
  ) {
    throw new Error('Ein anderes Fenster hat die Saisons inzwischen geändert.');
  }
  reg.seasons.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  saveRegistry(reg); // activeId untouched
}

/**
 * The word the customer chose for a season, with the defaults applied — the read side of
 * `setSeasonTerms`. `listSeasons` hands the raw registry value to the client, which applies the
 * same two fallbacks in `useSeasonTerm` (client/src/hooks.ts); the backup documents have no such
 * hook, so they get the resolved pair from here. The defaults must stay in step with that hook.
 */
export function seasonTerms(): { singular: string; plural: string } {
  const t = readRegistry().terms ?? {};
  return { singular: t.season?.trim() || 'Saison', plural: t.seasonPlural?.trim() || 'Saisons' };
}

/** Empty/null deletes a key so the default term returns (mirrors subtitle/period). */
export function setSeasonTerms(patch: { season?: string | null; seasonPlural?: string | null }): void {
  const reg = readRegistry();
  const t = { ...reg.terms };
  if (patch.season !== undefined) {
    if (patch.season) t.season = patch.season;
    else delete t.season;
  }
  if (patch.seasonPlural !== undefined) {
    if (patch.seasonPlural) t.seasonPlural = patch.seasonPlural;
    else delete t.seasonPlural;
  }
  if (Object.keys(t).length) reg.terms = t;
  else delete reg.terms;
  saveRegistry(reg);
}

export interface BackupConfig {
  dir: string;
  prompted: boolean;
}

export function getBackupConfig(): BackupConfig {
  const reg = readRegistry();
  return { dir: reg.backupDir ?? '', prompted: reg.backupPrompted === true };
}

export function setBackupDir(dir: string): void {
  const reg = readRegistry();
  reg.backupDir = dir;
  saveRegistry(reg);
}

export function setBackupPrompted(): void {
  const reg = readRegistry();
  reg.backupPrompted = true;
  saveRegistry(reg);
}

/** What this installation has already been shown (WP-63). See `Registry.announcementsSeen`. */
export interface AnnouncementState {
  /** Last app version whose „Was ist neu" was confirmed; `null` = no start has recorded one yet. */
  version: string | null;
  /** announcement id → the local day it was confirmed on. */
  seen: Record<string, string>;
}

/**
 * The raw `announcements` array, untouched.
 *
 * Deliberately `unknown[]`: validating is `lib/announcements.ts`'s job and this is a
 * hand-maintained key, so „not an array at all" is a shape it has to answer for rather than
 * crash on. An installation without the key — which is every installation the mechanism ships
 * to — reads as an empty list, and the feature is then inert end to end.
 */
export function storedAnnouncements(): unknown[] {
  const raw = readRegistry().announcements;
  return Array.isArray(raw) ? raw : [];
}

export function getAnnouncementState(): AnnouncementState {
  const stored = readRegistry().announcementsSeen;
  const ids = stored?.ids;
  const seen: Record<string, string> = {};
  // Copied key by key rather than handed back: a hand-edited file can hold anything under `ids`,
  // and the comparison downstream is a string `<`, which a number or an object would answer
  // nonsensically instead of loudly.
  if (ids && typeof ids === 'object') {
    for (const [id, day] of Object.entries(ids)) if (typeof day === 'string') seen[id] = day;
  }
  return { version: typeof stored?.version === 'string' ? stored.version : null, seen };
}

/** Record „the „Was ist neu" for this app version has been seen" — also the first-start marker. */
export function setAnnouncementVersionSeen(version: string): void {
  const reg = readRegistry();
  reg.announcementsSeen = { ...reg.announcementsSeen, version };
  saveRegistry(reg);
}

/**
 * Record the local day a dated announcement was confirmed on.
 *
 * `id` becomes a **property name**, so it is checked here at the write and not only where it came
 * in: the route already refuses an id no stored announcement carries, and this is the second of
 * the two, because a sink whose key is a string somebody else validated is one refactor away from
 * being a sink whose key is whatever arrived. `isAnnouncementId` is the same predicate the parse
 * applies, so an id that can be stored is exactly an id that can be recorded.
 */
export function setAnnouncementSeen(id: string, day: string): void {
  if (!isAnnouncementId(id)) return;
  const reg = readRegistry();
  const cur = reg.announcementsSeen ?? {};
  const ids: Record<string, string> = { ...cur.ids };
  ids[id] = day;
  reg.announcementsSeen = { ...cur, ids };
  saveRegistry(reg);
}

/**
 * Lift `backup_dir`/`first_run_done` out of the season DBs into the registry, once (WP-39).
 *
 * Self-detecting rather than marker-gated (the house rule in docs/ARCHITECTURE.md): an absent
 * `backupDir` key *is* the "not yet adopted" signal, and adopting twice is harmless anyway.
 *
 * It is a repair, not just a move. `prompted` is re-derived as "a folder was actually adopted"
 * instead of being carried over, because the state this fixes is precisely a season marked
 * prompted with no folder to show for it — a pre-ELP-05 build set the flag before the cancel
 * guard, which killed the prompt for good. Re-deriving it brings the prompt back for anyone
 * stuck that way, and costs nothing for anyone who already has a folder.
 *
 * Called once from the server bootstrap, not from readRegistry(): every getDb() reads the
 * registry, and this opens every season file.
 *
 * The `reg.activeId` comparisons below are deliberate, not a missed #53: this runs at boot
 * outside any request context, where getDb() genuinely resolves the registry default.
 */
export function adoptLegacyBackupConfig(): void {
  const reg = readRegistry();
  if (reg.backupDir !== undefined) return;

  // Active season first: where more than one season carries a folder, the one the user last
  // configured through the UI is the one they mean.
  const ordered = [...reg.seasons].sort((a, b) =>
    a.id === reg.activeId ? -1 : b.id === reg.activeId ? 1 : 0,
  );
  let dir = '';
  for (const s of ordered) {
    const active = s.id === reg.activeId;
    const path = join(dataDir(), s.file);
    if (!active && !existsSync(path)) continue;
    let db: Database | null = null;
    try {
      // Same raw open as seasonStats: inactive seasons never ran a migration, so the read is
      // wrapped and a legacy or unreadable file simply contributes nothing.
      db = active ? getDb() : openDb(path);
      const found = (getSetting(db, 'backup_dir') ?? '').trim();
      if (found) {
        dir = found;
        break;
      }
    } catch {
      /* legacy schema / unreadable file — skip it */
    } finally {
      if (db && !active) db.close();
    }
  }

  reg.backupDir = dir;
  reg.backupPrompted = dir !== '';
  saveRegistry(reg);
}

export function getLanding(): LandingContent {
  const reg = readRegistry();
  return {
    notes: reg.landing?.notes ?? null,
    documents: reg.landing?.documents ?? [],
    layout: reg.landing?.layout ?? [],
    // Sections written before the `type` field existed are Textfelder.
    sections: (reg.landing?.sections ?? []).map((s) => ({
      ...s,
      type: s.type === 'links' ? 'links' : 'text',
    })),
    // Coerced, not merely defaulted, for the reason every other field here is normalised:
    // seasons.json is a hand-editable file this module already rescues when it is corrupt. A
    // string `rev` would make `cur.rev + 1` concatenate ("5" → "51") and the route's `!==`
    // never match a numeric client rev again — every landing write would 409 for ever, burn
    // the retry budget and toast „ein anderes Fenster hat gespeichert" at a user who has no
    // other window. A nonsense value restarts the count instead, which costs one refused write.
    rev: typeof reg.landing?.rev === 'number' && Number.isInteger(reg.landing.rev) ? reg.landing.rev : 0,
  };
}

/** Documents/sections without an id get max+1 assigned — the client sends new rows id-less.
 *  Seeding the counter from the incoming rows *and* the stored ones is what keeps one patch
 *  self-consistent: a body carrying existing rows plus a new one cannot hand the new one an id
 *  already in that array.
 *
 *  It does not stop reuse *across* patches, and nothing here can: a deleted row is gone from the
 *  stored array by the time the next request arrives, so deleting `lt3` and then adding a section
 *  yields `lt3` again. Every holder of the key therefore has to survive it — the undo restores the
 *  row carrying its own id, and SectionArranger's `prepend` replaces an existing layout entry for
 *  the key instead of adding a second one (SHL-18). A monotonic counter in the registry would
 *  close it properly. */
export function patchLanding(patch: {
  notes?: string | null;
  documents?: Array<{ id?: number; label: string; url: string | null }>;
  layout?: LandingLayoutEntry[];
  sections?: Array<{
    id?: number;
    name: string;
    type: 'text' | 'links';
    value: string | null;
    documents?: Array<{ id?: number; label: string; url: string | null }>;
  }>;
}): LandingContent {
  const cur = getLanding();
  const assignDocIds = (
    incoming: Array<{ id?: number; label: string; url: string | null }>,
    current: LandingDoc[],
  ): LandingDoc[] => {
    let nextId = Math.max(0, ...incoming.map((d) => d.id ?? 0), ...current.map((d) => d.id)) + 1;
    return incoming.map((d) => ({ id: d.id ?? nextId++, label: d.label, url: d.url }));
  };
  let documents = cur.documents;
  if (patch.documents !== undefined) documents = assignDocIds(patch.documents, cur.documents);
  let sections = cur.sections;
  if (patch.sections !== undefined) {
    let nextId =
      Math.max(0, ...patch.sections.map((s) => s.id ?? 0), ...cur.sections.map((s) => s.id)) + 1;
    sections = patch.sections.map((s) => {
      const id = s.id ?? nextId++;
      // Per-section document ids, counted against that section's own current docs.
      const curDocs = cur.sections.find((x) => x.id === id)?.documents ?? [];
      return {
        id,
        name: s.name,
        type: s.type,
        value: s.value,
        // Carry the section's stored documents forward when the patch omits the key, so a
        // links section isn't silently emptied (top-level notes/documents/layout already do
        // this). The length guard keeps text sections shaped exactly as before (no key).
        ...(s.documents !== undefined
          ? { documents: assignDocIds(s.documents, curDocs) }
          : curDocs.length
            ? { documents: curDocs }
            : {}),
      };
    });
  }
  const reg = readRegistry();
  reg.landing = {
    notes: patch.notes !== undefined ? patch.notes : cur.notes,
    documents,
    layout: patch.layout !== undefined ? patch.layout : cur.layout,
    sections,
    // Unconditional: every write is a new generation, including one that changes nothing.
    // Callers that care whether they raced read `rev` back and compare — see the route.
    rev: cur.rev + 1,
  };
  saveRegistry(reg);
  return reg.landing as LandingContent;
}

export function deleteSeason(id: number): void {
  const reg = readRegistry();
  if (reg.seasons.length <= 1) throw new Error('Die letzte Saison lässt sich nicht löschen.');
  if (id === reg.activeId) throw new Error('Die Standard-Saison lässt sich nicht löschen.');
  const s = reg.seasons.find((x) => x.id === id);
  if (!s) throw new Error(SEASON_GONE);
  reg.seasons = reg.seasons.filter((x) => x.id !== id);
  saveRegistry(reg);
  // A window pinned to this season may hold it in the pool: close first, or the unlink
  // below reliably fails on Windows (open files cannot be unlinked there). The window
  // itself recovers via 410 on its next request.
  closeSeason(id);
  // Best-effort: the season is deregistered either way. A failed unlink (Windows lock) is
  // logged rather than swallowed — it leaves a file createSeason then has to route around
  // (DBW-03), so the warning is the only trace of why the next season skipped an id.
  for (const suffix of ['', '-wal', '-shm']) {
    const p = join(dataDir(), s.file + suffix);
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch (err) {
      console.warn(`Saison-Datei konnte nicht gelöscht werden: ${p}`, err);
    }
  }
}

/**
 * Keep the current season's registry label in sync with the in-DB `saison` setting.
 * Context-aware like getDb(): a settings PATCH from a pinned window relabels that window's
 * season, not the default's. Headerless callers (demo) keep the
 * default-season semantics the name was coined for.
 */
export function setActiveSeasonLabel(label: string): void {
  const reg = readRegistry();
  const s = currentSeason(reg);
  if (s.label !== label) {
    s.label = label;
    saveRegistry(reg);
  }
}

/** A registered season by id, or undefined. */
export function seasonById(id: number): Season | undefined {
  return readRegistry().seasons.find((s) => s.id === id);
}

/**
 * Another season's database, opened the way a window pinning it would: pooled, migrated, and a
 * generation-1 file converted first with its snapshot (WP-70, SPEC §3). For the cross-season
 * paths — the season copy and the transfers — which name a second season beside the request's.
 */
export function seasonDb(season: Season): Database {
  return runWithSeason(season, () => getDb());
}

// event_types / page_statuses are coloured options (WP-I): `{ value, label, color }[]`.
// value is the stable key stored on events.type / pages.status; label is the editable
// display name; renaming edits only the label so existing rows stay linked (no migration).
// The event-type colours match the formerly-hardcoded client palette so nothing changes visually.
export const DEFAULT_EVENT_TYPES: ColumnOption[] = [
  { value: 'Auftritt', label: 'Auftritt', color: '#fef3c7' },
  { value: 'Termin', label: 'Termin', color: '#e2e8f0' },
  { value: 'Anreise', label: 'Anreise', color: '#e0f2fe' },
  { value: 'Deadline', label: 'Deadline', color: '#fee2e2' },
];
export const DEFAULT_PAGE_STATUSES: ColumnOption[] = [
  { value: 'Not Started', label: 'Not Started', color: '#e2e8f0' },
  { value: 'In Progress', label: 'In Progress', color: '#dbeafe' },
  { value: 'Done', label: 'Done', color: '#dcfce7' },
];

export interface ColumnOption {
  value: string;
  label: string;
  color: string;
  /** For the Status column: the single terminal category that drives the done → archive lifecycle. */
  done?: boolean;
}

/** The task Status column is a select whose "done" option grays out, sinks and later archives the task. */
export const DEFAULT_STATUS_OPTIONS: ColumnOption[] = [
  { value: 'new', label: 'Not Started', color: '#e2e8f0' },
  { value: 'active', label: 'In Progress', color: '#dbeafe' },
  { value: 'done', label: 'Done', color: '#dcfce7', done: true },
];

export const DEFAULT_PRIORITY_OPTIONS: ColumnOption[] = [
  { value: 'hoch', label: 'hoch', color: '#fee2e2' },
  { value: 'mittel', label: 'mittel', color: '#fef3c7' },
  { value: 'niedrig', label: 'niedrig', color: '#e2e8f0' },
];

interface BuiltinColumn {
  key: string;
  name: string;
  type: string;
  sort_order: number;
  enabled: number;
  deletable: number;
  options: ColumnOption[] | null;
}

/**
 * The task table is data-driven: every column (built-in and custom) is a
 * custom_columns row. Built-ins bind to real task fields via `key`; customs
 * bind to tasks.custom_values. Status is leftmost. Priorität, Fällig, "Erstellt
 * am" are off by default; "Zuletzt bearbeitet" is on. `created`/`updated` are
 * read-only and render tasks.created_at / updated_at.
 */
const BUILTIN_COLUMNS: BuiltinColumn[] = [
  { key: 'status', name: 'Status', type: 'status', sort_order: 0, enabled: 1, deletable: 0, options: DEFAULT_STATUS_OPTIONS },
  { key: 'title', name: 'Aufgabe', type: 'title', sort_order: 1, enabled: 1, deletable: 0, options: null },
  { key: 'priority', name: 'Priorität', type: 'priority', sort_order: 2, enabled: 0, deletable: 1, options: DEFAULT_PRIORITY_OPTIONS },
  { key: 'due', name: 'Fällig', type: 'due', sort_order: 3, enabled: 0, deletable: 1, options: null },
  { key: 'comment', name: 'Kommentar', type: 'comment', sort_order: 4, enabled: 1, deletable: 1, options: null },
  { key: 'updated', name: 'Zuletzt bearbeitet', type: 'updated', sort_order: 5, enabled: 1, deletable: 1, options: null },
  { key: 'created', name: 'Erstellt am', type: 'created', sort_order: 6, enabled: 0, deletable: 1, options: null },
];

/**
 * Default hierarchy for the automatic task ordering in the main task table.
 * Each rule sorts by a builtin column id; `status` asc follows the status option
 * order (Not Started → In Progress → Done). Users can reorder/extend this in Settings.
 *
 * `priority` and `due` were here too, and both columns ship `enabled: 0` — so ab Werk the list
 * was ordered by two columns that render nowhere, and a new task landed wherever its invisible
 * priority put it (WP-32). Under `[status]` alone, what decides inside a status is the manual
 * order, and a new task is stamped to lead it.
 *
 * **A pre-WP-32 season is deliberately not migrated.** It still stores `[status, priority, due]`
 * and behaves exactly like this one, because `activeSortRules` (client/src/lib/taskSort.ts) drops
 * a rule whose column is hidden. Rewriting the stored value would have had to guess whether those
 * two rules were the factory default or a hierarchy the user built by hand — and it would have
 * taken the priority ordering away from the one user who *did* show the column and wants it.
 */
export const DEFAULT_TASK_SORT = [{ id: 'status', dir: 'asc' }];

const DEFAULT_SETTINGS: Record<string, string> = {
  saison: 'Festival 2026',
  event_types: JSON.stringify(DEFAULT_EVENT_TYPES),
  page_statuses: JSON.stringify(DEFAULT_PAGE_STATUSES),
  task_sort: JSON.stringify(DEFAULT_TASK_SORT),
};

/** Number of days a soft-deleted row survives before being purged. */
export const PURGE_AFTER_DAYS = 30;
/**
 * Fixpoint safety stop for purgeExpired. Every pass strictly shrinks the row count and the
 * sweep never inserts, so the loop terminates on its own; this only caps a pathologically
 * deep subtask chain (one pass per level). Hitting it defers the rest to the next launch —
 * the sweep is idempotent and every run makes progress.
 */
const MAX_PURGE_PASSES = 100;
/** Number of days a completed task stays in the live views before archiving. */
export const ARCHIVE_AFTER_DAYS = 30;

/**
 * One connection per season a caller has touched, keyed by season id. Multiple windows can
 * pin different seasons concurrently (X-Auftakt-Season → seasonContext), so "the" connection
 * became a pool. Handles are bounded by the number of registered seasons and are never
 * idle-closed — eviction happens only where the file underneath changes: closeSeason()
 * (delete, import) and closeDb() (close-all, for the check scripts).
 */
const pool = new Map<number, Database>();

/**
 * Seasons whose next request-context open must *not* sweep. getDb() purges on a season's first
 * such open and uses the pool entry as the once-per-process guard, so every eviction re-arms
 * it. That is right after a delete and wrong after an import: the file that lands is usually an
 * older backup, and its expired soft-deleted rows are often exactly what the user imported it to
 * recover — sweeping on the very next request destroys them before the Papierkorb can list them.
 * Pre-PR50-07 they survived until the next launch (default season) or indefinitely; this keeps
 * that. One-shot, so the season purges normally from its second open on.
 */
const skipPurgeOnOpen = new Set<number>();

/**
 * The schema generation this build writes, stamped into `PRAGMA user_version` at the end of the
 * migration chain (WP-R5, issue #8).
 *
 * **Not the app version** — a plain counter, bumped only when a migration changes the stored
 * shape in a way an older build would misread or silently discard. Databases written before this
 * existed carry 0, which is why the comparison is one-sided (see `assertSchemaSupported`).
 */
export const SCHEMA_VERSION = V2_GENERATION;

/** The generation stamped into a database file; 0 for anything written before WP-R5. */
export function readSchemaVersion(db: Database): number {
  return Number(pragma(db, 'user_version', { simple: true })) || 0;
}

/**
 * Both versions in one German clause, so no message can name only half the comparison — which is
 * the half the user needs to know what to do about it.
 */
function versionClause(found: number): string {
  return `Datenformat ${found}, diese App: ${SCHEMA_VERSION}`;
}

/**
 * Refuse a file a *newer* build has already migrated — and only that.
 *
 * `initDb` is an idempotent detect-and-repair chain, so an older file simply runs through it and
 * comes out current. There is no such repair in the other direction: some migrations are
 * deliberately lossy (the v1 chain flattens subtask trees, the generation-2 conversion turns
 * artists and projects into pages), and a newer build's shape read by this one's queries is a silent misread rather
 * than an error. The multi-window rebuild raised the stakes — several season files of different
 * ages side by side, plus an import path that accepts any `.db` the user picks.
 *
 * **The refusal is one-sided by construction**: `>` and nothing else. An unstamped or older file
 * must keep opening, or every existing installation would be refused by the build that introduces
 * the stamp.
 */
function assertSchemaSupported(db: Database, what: string): void {
  const found = readSchemaVersion(db);
  if (found > SCHEMA_VERSION) {
    throw new Error(
      `${what} wurde mit einer neueren Version von Auftakt gespeichert (${versionClause(found)}). ` +
        'Bitte aktualisiere Auftakt.',
    );
  }
}

/** The snapshot a season's conversion to generation 2 leaves beside it, never pruned (SPEC §3). */
export function preV2SnapshotPath(dbFile: string): string {
  return `${dbFile}.pre-core-v2.bak`;
}

/**
 * Whether this file still holds generation 1 (or 0) data. By shape, not by stamp alone: a v2 file
 * whose stamp was lowered by hand (or by a tool) must not be converted a second time.
 */
function needsV2Conversion(db: Database, isFresh: boolean): boolean {
  if (isFresh || readSchemaVersion(db) >= V2_GENERATION) return false;
  const has = (name: string): boolean =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return !has(V2_MARKER_TABLE) && has('settings');
}

export interface InitOptions {
  /** Where the pre-conversion snapshot goes; null skips it (the in-memory dry run). */
  snapshotPath: string | null;
  /** Receives the conversion's counts when a conversion ran. */
  onConverted?: (report: ConversionReport) => void;
}

/**
 * Bring a just-opened season file up to date. **The single initialisation path** — `getDb()` and
 * `createSeason()` both go through here, so a step added once reaches every season.
 *
 * A generation-1 file is converted first (`legacy/convertV2.ts`): snapshot, then the frozen v1
 * chain and the conversion in one transaction. Everything after that is idempotent on a file that
 * already has it.
 *
 * `isFresh` has to be decided *before* the file is opened: `openDb()` creates it, after
 * which nothing can tell a brand-new database from one whose stamps still need converting.
 */
export function initDb(db: Database, isFresh: boolean, opts: InitOptions = { snapshotPath: null }): void {
  // First, before a single statement runs: everything below repairs *forward*, and a file from a
  // newer build must be left exactly as it was found. The caller closes the handle on the throw.
  assertSchemaSupported(db, 'Diese Saison-Datenbank');
  pragma(db, 'journal_mode = WAL');
  // Node's SQLite defaults to FULL under WAL, an fsync per commit; NORMAL keeps better-sqlite3's
  // trade-off — a commit survives an app crash, only the last ones may be lost to a power cut.
  pragma(db, 'synchronous = NORMAL');
  pragma(db, 'foreign_keys = ON');
  if (needsV2Conversion(db, isFresh)) {
    // The snapshot is the conversion's own first write, verified before it commits: the way back
    // to a build that cannot read generation 2 is importing it.
    let report: ConversionReport | null;
    try {
      report = upgradeToV2(db, opts.snapshotPath);
    } catch (err) {
      // The message carries counts and table names only, never content.
      console.error(`Saison-Umstellung fehlgeschlagen: ${(err as Error).message}`);
      throw err;
    }
    if (report) opts.onConverted?.(report);
  }
  db.exec(SCHEMA_V2);
  ensureDefaultSettings(db);
  dropUnusedSettings(db);
  migrateStampsToLocal(db, isFresh);
  ensureBuiltinColumns(db);
  ensureBuiltinTypes(db);
  ensureRootPage(db);
  db.prepare("DELETE FROM undo_journal WHERE at < datetime('now', 'localtime', '-1 day')").run();
  // Only when it moves — a pragma write is a transaction every open would otherwise pay for.
  if (readSchemaVersion(db) !== SCHEMA_VERSION) pragma(db, `user_version = ${SCHEMA_VERSION}`);
}

/**
 * The three built-in page types, inserted where missing. A fresh season gets the default
 * templates; a converted one already has its own (translated), which this never overwrites.
 */
function ensureBuiltinTypes(db: Database): void {
  // Look first: an ignored INSERT still advances an AUTOINCREMENT sequence, so a conflict clause
  // would burn an id and dirty the file on every open.
  const have = db.prepare('SELECT 1 FROM page_types WHERE key = ?');
  const ins = db.prepare(
    `INSERT INTO page_types (key, name, plural, icon, color, template, builtin, sort_order)
     VALUES (@key, @name, @plural, @icon, @color, @template, 1, @sort_order)`,
  );
  transaction(db, () => {
    for (const t of BUILTIN_TYPES) {
      if (have.get(t.key)) continue;
      ins.run({
        key: t.key,
        name: t.name,
        plural: t.plural,
        icon: t.icon,
        color: t.color,
        template: JSON.stringify(defaultTemplate(t.key)),
        sort_order: t.sort_order,
      });
    }
  })();
}

/** Every season has exactly one root page, named after the season. */
function ensureRootPage(db: Database): void {
  if (db.prepare('SELECT 1 FROM pages WHERE parent_id IS NULL').get()) return;
  const type = db.prepare("SELECT id FROM page_types WHERE key = 'festival'").get() as { id: number };
  db.prepare("INSERT INTO pages (type_id, parent_id, sort_order, name, origin) VALUES (?, NULL, 0, ?, 'season')").run(
    type.id,
    getSetting(db, 'saison') ?? DEFAULT_SETTINGS.saison!,
  );
}

/**
 * The season's name, in its settings and on its root page. A season file not yet converted has no
 * pages; its `saison` setting is what the conversion names the root after.
 */
export function setSeasonName(db: Database, label: string): void {
  transaction(db, () => {
    setSetting(db, 'saison', label);
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${V2_MARKER_TABLE}'`).get()) {
      db.prepare("UPDATE pages SET name = ?, updated_at = datetime('now', 'localtime') WHERE parent_id IS NULL").run(label);
    }
  })();
}

export function getDb(): Database {
  // Inside a request, the /api middleware already resolved and validated the season —
  // reading it off the store instead of re-parsing seasons.json restores the fast path the
  // pool removed (PR50-09). Storeless callers keep re-reading the registry per call; the
  // check scripts' in-process activate-then-getDb pattern depends on that (DECISIONS.md).
  const season = currentSeasonRef() ?? currentSeason();
  const cached = pool.get(season.id);
  if (cached?.isOpen) return cached;
  // Pool miss with a store: the snapshot may predate a concurrent delete, and opening would
  // resurrect the season's file. Re-check against disk — failing beats silently recreating
  // it (the same reasoning as currentSeason()'s throw, which the snapshot bypasses). A pool
  // hit needs no check: deleteSeason evicts synchronously via closeSeason.
  if (currentSeasonRef() !== null && !readRegistry().seasons.some((s) => s.id === season.id)) {
    throw new Error(`unknown season ${season.id}`);
  }
  const path = join(dataDir(), season.file);
  mkdirSync(dirname(path), { recursive: true });
  const isFresh = !existsSync(path);
  const db = openDb(path);
  try {
    initDb(db, isFresh, {
      snapshotPath: preV2SnapshotPath(path),
      onConverted: (r) =>
        console.log(
          `Saison ${season.id} auf Datenformat ${SCHEMA_VERSION} umgestellt: ` +
            `${r.pages.kuenstler.live + r.pages.projekt.live + 1} Seiten, ` +
            `${Object.values(r.items).reduce((n, i) => n + i.total, 0)} Einträge, ${r.batches.total} Papierkorb-Einträge.`,
        ),
    });
  } catch (err) {
    // The pool never took this handle, so nothing else will ever close it. A season file from a
    // newer build throws here on *every* request that touches it, so leaking one handle per
    // attempt would run the process out of descriptors and — on Windows — keep the file locked
    // against the delete, rename and backup paths that need it closed (DBW-07's family).
    db.close();
    throw err;
  }
  pool.set(season.id, db);
  // First request-context open of this season in this process: sweep expired soft-deleted
  // rows. Boot only covers the registry default, so without this a season worked in from a
  // pinned window would never purge (PR50-07). The pool entry is the once-per-process
  // guard (handles never idle-close; a re-sweep after closeSeason is wanted for a delete,
  // and explicitly not for an import — see skipPurgeOnOpen; `delete` is the consume, and
  // short-circuit keeps it to the opens that would actually sweep). Gated on the
  // AsyncLocalStorage store, not on getDb() itself: in-process programmatic opens
  // (seed/demo, check scripts) must stay non-destructive —
  // check-dates' migration harness re-opens planted expired fixtures expecting them
  // converted, not purged. After initDb, so legacy stamps are local before the cutoff
  // comparison; never fatal, same rationale as the boot call.
  if (currentSeasonRef() !== null && !skipPurgeOnOpen.delete(season.id)) {
    try {
      purgeExpired(db);
    } catch (err) {
      console.error('purgeExpired failed (continuing without purge):', err);
    }
  }
  return db;
}

/**
 * Close every pooled connection. The check scripts call this in-process around filesystem
 * assertions expecting "nothing holds any season file" — close-all is a superset of the
 * single-handle semantics the name used to have.
 */
export function closeDb(): void {
  for (const db of pool.values()) {
    if (db.isOpen) db.close();
  }
  pool.clear();
}

/** Close one season's pooled handle — required before deleting or replacing its file. */
export function closeSeason(id: number): void {
  const db = pool.get(id);
  if (db?.isOpen) db.close();
  pool.delete(id);
}

/**
 * Run `fn` against one season's database, best-effort: the pooled handle when some window
 * has the season open, else a raw open of the existing file. Deliberately never creates a
 * file and never runs the migration chain — that is getDb()'s job, and it would be a heavy
 * (post-PR50-07: also purging) side effect for the metadata writes this serves. A missing,
 * legacy-schema or unreadable file simply contributes nothing, same treatment as
 * seasonStats: the registry stays authoritative, the in-DB mirror is a courtesy.
 */
function withSeasonDb(id: number, file: string, fn: (db: Database) => void): void {
  const pooled = pool.get(id);
  const path = join(dataDir(), file);
  // Guard: openDb() would create a stray empty file for a season never opened.
  if (!pooled?.isOpen && !existsSync(path)) return;
  let raw: Database | null = null;
  try {
    fn(pooled?.isOpen ? pooled : (raw = openDb(path)));
  } catch (err) {
    console.warn(`Saison-Datenbank nicht beschreibbar: ${file}`, err);
  } finally {
    raw?.close();
  }
}

/*
 * Copying a live SQLite file with the filesystem is NOT safe under WAL: committed
 * rows sit in the -wal until a checkpoint, so a plain copy of the .db can (and in
 * practice does) yield an empty database. Every snapshot therefore goes through
 * `VACUUM INTO`, which writes a consistent single-file image of db + WAL.
 */
export function snapshotDb(srcPath: string, destPath: string): void {
  if (!existsSync(srcPath)) throw new Error(`Datenbank nicht gefunden: ${srcPath}`);
  if (existsSync(destPath)) unlinkSync(destPath); // VACUUM INTO refuses an existing target
  // Inactive seasons are opened read-write: a read-only handle cannot create the WAL
  // shared-memory file when one is missing.
  // The open connection knows its own file, so ask it rather than re-reading and
  // re-parsing seasons.json once per season on every backup run (DBW-13).
  const pooled = [...pool.values()].find((d) => d.isOpen && dbPath(d) === resolve(srcPath));
  const db = pooled ?? openDb(srcPath);
  try {
    db.prepare('VACUUM INTO ?').run(destPath);
  } finally {
    if (!pooled) db.close();
  }
}

/** Tables an Auftakt database must have for an import to be plausible. */
const REQUIRED_TABLES = ['settings', 'tasks', 'custom_columns'];

/**
 * Check a user-picked file before it is allowed to replace a real database.
 * Returns a German error message, or null when the file looks importable.
 */
export function validateImportCandidate(path: string): string | null {
  if (!existsSync(path)) return 'Die gewählte Datei existiert nicht.';
  // A non-empty -wal sidecar means committed rows still sit in the WAL. The import copies only
  // the .db (importIntoCurrentSeason), so those rows would be silently lost — and the read-only
  // open below often rejects such a file first with a misleading "keine gültige SQLite-Datenbank".
  // Reject it explicitly with an actionable message. App-produced candidates are VACUUM INTO
  // output (no WAL), so this only bites hand-picked raw .db files. The size > 0 guard tolerates a
  // cleanly-closed WAL-mode db that left a 0-byte -wal behind (SRV-15).
  const wal = `${path}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0) {
    return 'Die gewählte Datei hat nicht gesicherte Änderungen (WAL-Datei) und kann nicht importiert werden. Bitte exportiere die Datenbank aus Auftakt und importiere die erzeugte Datei.';
  }
  let db: Database;
  try {
    db = openDb(path, { readonly: true });
  } catch {
    return 'Die gewählte Datei ist keine gültige SQLite-Datenbank.';
  }
  try {
    const check = pragma(db, 'integrity_check') as Array<{ integrity_check: string }>;
    if (check[0]?.integrity_check !== 'ok') return 'Die gewählte Datenbank ist beschädigt und wurde nicht importiert.';
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    // Either generation: a generation-1 file converts on its first open after the import.
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (!tables.has('pages') && !tables.has('artists')) missing.push('pages');
    if (missing.length) return `Die gewählte Datei ist keine Auftakt-Datenbank (fehlend: ${missing.join(', ')}).`;
    // The last check, and the one that has to happen *here* rather than at the next open: the
    // import replaces the season file, so a candidate this build cannot open would be discovered
    // only after the old database was already gone. `importIntoCurrentSeason` calls this before
    // it snapshots or copies anything, and `/backup/import/check` calls it before the Electron
    // dialog even offers to replace anything (WP-R5). One-sided like every other version test:
    // an older or unstamped file is exactly what the migration chain is for.
    const version = readSchemaVersion(db);
    if (version > SCHEMA_VERSION) {
      return (
        `Die gewählte Datei stammt aus einer neueren Version von Auftakt (${versionClause(version)}) ` +
        'und kann nicht importiert werden. Bitte aktualisiere Auftakt.'
      );
    }
    // Same reasoning one step further: a generation-1 file converts on its first open *after* the
    // import, so one the conversion refuses would break the season on every request. The open is
    // rehearsed here, on a throwaway copy.
    const refused = rehearseOpen(path);
    if (refused) {
      return tables.has('pages')
        ? `Die gewählte Datei lässt sich nicht öffnen und wurde nicht importiert (${refused}).`
        : `Die gewählte Datei lässt sich nicht in das neue Datenformat umstellen und wurde nicht importiert (${refused}).`;
    }
    return null;
  } catch (err) {
    // SQLite opens lazily, so a file that is not SQLite at all fails here.
    return `Die gewählte Datei ist keine gültige Auftakt-Datenbank (${(err as Error).message}).`;
  } finally {
    db.close();
  }
}

/**
 * Open a copy of `path` the way getDb() would — conversion included, snapshot excluded — in a
 * temporary directory that goes with it. The reason it failed, or null.
 */
function rehearseOpen(path: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'auftakt-import-check-'));
  try {
    const copy = join(dir, 'kandidat.db');
    copyFileSync(path, copy);
    const db = openDb(copy);
    try {
      initDb(db, false, { snapshotPath: null });
    } finally {
      db.close();
    }
    return null;
  } catch (err) {
    const e = err as Error;
    return e.cause instanceof Error ? e.cause.message : e.message;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The generation stamped into a file on disk, best-effort — 0 for anything unreadable, since a
 * file this cannot open is a file `validateImportCandidate` has already refused for a better
 * reason. Only the import dialog uses it, to name both versions before it offers to replace
 * anything (WP-R5).
 */
export function fileSchemaVersion(path: string): number {
  try {
    const db = openDb(path, { readonly: true });
    try {
      return readSchemaVersion(db);
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

/**
 * Replace the current (context ?? default) season's database with a user-picked file.
 *
 * Order matters, and it is the whole fix:
 *
 *  1. validate, then snapshot the current data — nothing is destroyed before that;
 *  2. copy the candidate to a temp file *next to* the target, with the connection
 *     still open. A copy is the step that can fail halfway (ENOSPC/EIO/EACCES, or a
 *     killed process); doing it over the live file left it truncated while the caller
 *     reported "die bisherige Datenbank wurde nicht verändert" (DBW-04);
 *  3. close this season's pooled connection so SQLite checkpoints and removes the
 *     -wal/-shm — a stale WAL beside a freshly written file gets replayed on the next
 *     launch, which either silently discards the import or corrupts it into "database
 *     disk image is malformed". Other seasons' handles stay open and untouched;
 *  4. rename the temp file into place. Same directory, so it is an atomic replace on
 *     POSIX and Windows alike: the season file is either the old one or the new one.
 */
export function importIntoCurrentSeason(candidatePath: string, backupDir: string): { backup: string } {
  const invalid = validateImportCandidate(candidatePath);
  if (invalid) throw new Error(invalid);

  const season = currentSeason();
  const dest = join(dataDir(), season.file);
  // A configured folder that is no longer there counts as none for this one copy (WP-65).
  // `mkdirSync(…, { recursive: true })` below would otherwise recreate it — and this is the
  // path the user takes *after* the startup backup has just refused it and told them so: they
  // open Einstellungen → „Datenbank importieren…" to get their data back, the safety copy
  // resurrects the ghost folder, and from the next launch every backup silently succeeds into
  // it again while the real restore points stay under the old name. The complaint would be back
  // through a different door, with the warning that is supposed to catch it now satisfied.
  //
  // Falling back rather than refusing: an import is the rescue, and a missing *backup* folder is
  // no reason to withhold it. The copy is still written, next to the database, which is where it
  // goes whenever there is no backup folder — and `runImport` (electron/main.ts) names the path
  // this function returns, so the confirmation stays true about where it actually landed.
  const usableBackupDir = backupDir && !backupDirUnavailable(backupDir) ? backupDir : '';
  // A season registered but never opened has no file yet — nothing to back up, and
  // reporting a path to a file we did not write would be a lie.
  let backup = '';
  if (existsSync(dest)) {
    backup = preImportBackupPath(dest, usableBackupDir);
    mkdirSync(dirname(backup), { recursive: true });
    snapshotDb(dest, backup);
    // The backup folder's own pre-import-* snapshots are pruned by the backup run; these
    // sit in the data dir, which nothing else sweeps.
    if (usableBackupDir) writePreImportDocs(dirname(backup), season);
    else prunePreImportFiles(dest);
  }

  const staged = `${dest}.import-tmp`;
  try {
    if (existsSync(staged)) unlinkSync(staged); // leftover from an interrupted run
    mkdirSync(dirname(dest), { recursive: true }); // never-opened season: the dir may not exist
    copyFileSync(candidatePath, staged);
  } catch (err) {
    try {
      if (existsSync(staged)) unlinkSync(staged);
    } catch {
      /* ignore */
    }
    throw err; // dest untouched, connection still open — the app keeps working
  }

  closeSeason(season.id);
  // The eviction above re-arms getDb()'s open-sweep, which must not fire on a file the user
  // just imported to recover trashed rows from — disarm it for the next open.
  skipPurgeOnOpen.add(season.id);
  renameSync(staged, dest);
  for (const suffix of ['-wal', '-shm']) {
    try {
      if (existsSync(dest + suffix)) unlinkSync(dest + suffix);
    } catch {
      /* ignore */
    }
  }
  return { backup };
}

/** How many dated restore points and pre-import snapshots are kept. */
export const BACKUP_KEEP = 30;

/**
 * The two sub-folders the backup folder is divided into (WP-41). Named here rather than at
 * the two write sites — routes/backup.ts writes the restore points, preImportBackupPath the
 * pre-import copies — because the backup run also prunes and migrates both, and a second
 * spelling of either name would leave a pool nothing ever cleans up.
 *
 * The *dated folder names inside them* keep their prefixes (`auftakt-`, `pre-import-`): the
 * prune regex is keyed to them, and a folder that does not match is never cleaned up.
 */
export const BACKUP_POINTS_DIR = 'backups';
export const PRE_IMPORT_DIR = 'pre-import';

/**
 * Why the configured backup folder cannot be written to *right now*, as a German message
 * (null = fine). Asked immediately before each write into it, because that is the only moment at
 * which the answer is worth anything: a folder is renamed, moved or unplugged while the app is
 * closed, and both write sites open with `mkdirSync(…, { recursive: true })`.
 *
 * That `mkdir -p` is what made a vanished backup folder invisible (WP-65): it came back empty,
 * with a fresh README and one restore point in it, and the run genuinely succeeded — nothing
 * threw, so `reportBackupProblem`'s dialog (electron/main.ts) was never reached and the amber
 * hint in Einstellungen stayed silent, `backup_dir` still being set. The customer kept backing up
 * into a folder that was no longer the one holding his older restore points. It is the ELP-03
 * failure case one door further in: there, a folder the backup could never use; here, one it
 * could use yesterday and cannot find today.
 *
 * **Only the configured folder is checked, never `backups/` or `pre-import/` below it.** The
 * folder picker runs with `properties: ['openDirectory', 'createDirectory']`, so a brand-new
 * empty folder the user made seconds ago is the normal first-backup case and must still work —
 * the sub-folders and the dated folders are ours to create, and `mkdir -p` stays right for those.
 *
 * It lives here rather than in routes/backup.ts because there are **two** writers into that
 * folder and they answer the same question differently: the backup run refuses (`runBackup`
 * throws → 500 → the Electron dialog), while the import falls back to a copy beside the database
 * (`importIntoCurrentSeason`) — refusing the import would take the rescue away at the moment it
 * is wanted. One spelling of the rule, two reactions to it.
 *
 * Named apart from `backupDirProblem` in `electron/backup.ts` deliberately: that one is a pure
 * check of the path's *shape* (UNC, relative), which is why it can also run when the folder is
 * picked and why a Vitest can import it without a filesystem. This one is about the state of the
 * disk at the moment of the write and answers nothing at pick time — the picker only ever
 * returns a folder that exists.
 */
export function backupDirUnavailable(backupDir: string): string | null {
  let stats;
  try {
    stats = statSync(backupDir);
  } catch {
    // Any refusal to stat the path, not only ENOENT: an unreadable parent or a disconnected
    // network volume is the same situation from the user's side — the folder is not there to
    // write into. The message stays a question rather than a diagnosis for that reason. Keep it
    // short: `reportBackupProblem` already prefixes „Es wurde keine Sicherung angelegt." and
    // appends where to fix it, so anything more here is said twice.
    return `Der Backup-Ordner „${backupDir}“ ist nicht mehr vorhanden — umbenannt, verschoben oder gelöscht, oder ein Laufwerk bzw. Cloud-Ordner ist gerade nicht verbunden.`;
  }
  if (!stats.isDirectory()) {
    return `„${backupDir}“ ist eine Datei, kein Ordner, und kann nicht als Backup-Ordner verwendet werden.`;
  }
  return null;
}

/**
 * Pre-import safety copy: into the backup folder when there is a usable one, else next to the DB.
 * „Usable" includes „still there" — see `importIntoCurrentSeason`, which passes '' for a folder
 * that has vanished so that this copy does not recreate it (WP-65).
 */
function preImportBackupPath(dbPath: string, backupDir: string): string {
  const name = `${basename(dbPath, '.db')}.db`;
  return backupDir
    ? join(backupDir, PRE_IMPORT_DIR, `pre-import-${backupStamp()}`, name)
    : `${dbPath}.pre-import-${backupStamp()}.bak`;
}

/**
 * A pre-import snapshot is a restore point, so it carries what a restore point carries.
 *
 * The README describes both pools under one „Was hier liegt", and its restore steps send the
 * reader to MANIFEST.txt (step 3) and then to „ALLE .db-Dateien und die Datei seasons.json"
 * (step 4). This folder used to hold the one .db and nothing else — so the customer whose data
 * an import had just wrecked, the single case this pool exists for, followed those steps into
 * two files that were not there. Found in the WP-68 review.
 *
 * What is *not* changed: only the one season an import replaces is snapshotted. That is the
 * point of the pool. Added is the registry and a manifest naming exactly that one file, so the
 * folder can answer „which database is this, and what was it called" with no app running, and a
 * hand restore works identically out of either pool.
 *
 * Only for the backup folder. Without one the copy is a bare `.bak` file beside the live
 * database (see `preImportBackupPath`) — there is no folder to put documents in, and the README
 * describes the backup folder, not the data dir.
 *
 * Swallow-on-failure, like every other doc write (`writeDoc`): the .db is the substance and is
 * already on disk. Losing the prose must never turn a good safety copy into a failed import.
 */
function writePreImportDocs(dir: string, season: Season): void {
  try {
    const registry = registryPath();
    let registryFile: string | null = null;
    if (existsSync(registry)) {
      registryFile = basename(registry);
      copyFileSync(registry, join(dir, registryFile));
    }
    writeDoc(
      join(dir, 'MANIFEST.txt'),
      manifestText({
        at: new Date(),
        version: appVersion(),
        seasons: [{ file: season.file, label: season.label }],
        registryFile,
        terms: seasonTerms(),
      }),
    );
  } catch {
    /* the snapshot is written; the prose is not the contract */
  }
}

/**
 * Without a backup folder the snapshot lands next to the live database, where the backup
 * run's pruning never looks — so every import used to leave another .bak behind for good
 * (DBW-12). The stamp sorts lexicographically, so the newest BACKUP_KEEP are the tail.
 */
function prunePreImportFiles(dbPath: string): void {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}.pre-import-`;
  for (const stale of readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.bak'))
    .sort()
    .reverse()
    .slice(BACKUP_KEEP)) {
    try {
      unlinkSync(join(dir, stale));
    } catch {
      /* ignore */
    }
  }
}

/**
 * Filesystem-safe timestamp shared by every backup folder name — and, through the same
 * `shared/time.ts` helper, by Electron's export/backup default filenames, which used to carry a
 * byte-identical copy of this line (ELP-11).
 */
export function backupStamp(at: Date = new Date()): string {
  return fileStamp(at);
}

/**
 * Settings that existed once and are no longer read by anything. Dropped on every open rather
 * than once, so a value carried in by a season copy or an old import cannot come back: the row
 * would otherwise keep appearing in GET /api/settings with nothing on either side using it.
 *
 * `timezone` held 'Europe/Berlin' and was never consulted — dates are anchored to this machine's
 * clock, which is also what the server stamps with, so a second, app-level timezone could only
 * ever disagree with the data (CCL-17).
 */
const DROPPED_SETTINGS = ['timezone'];

/**
 * **The one place that can lower `MAX(rev)`, and must not** (WP-R5). The settings table's
 * generation is `MAX(rev)` over its rows, so deleting the row that happens to carry the highest
 * one would hand the *next* write a generation already handed out — and a client still holding it
 * would then pass the conflict check and overwrite what it should have been refused.
 *
 * It cannot happen today: `timezone` was written by a build that predates the column, so its row
 * carries 0, and nothing writes it any more. **A key added to `DROPPED_SETTINGS` must be one no
 * build ever wrote through `writeSettings`** — i.e. a dead key from before this column, not a
 * setting the app has been saving. If a live key ever has to go, the delete has to carry the
 * generation forward with it — `writeSettings(db, [])` will not, since it writes no row — or the
 * counter has to move out of `MAX` first.
 */
function dropUnusedSettings(db: Database): void {
  const stmt = db.prepare('DELETE FROM settings WHERE key = ?');
  for (const key of DROPPED_SETTINGS) stmt.run(key);
}

/**
/** The timestamp columns the naive-local convention applies to (shared/time.ts). */
const STAMP_COLUMNS = new Set(['created_at', 'updated_at', 'deleted_at', 'erledigt_am']);

/**
 * Marker for migrateStampsToLocal. Deliberately NOT in DEFAULT_SETTINGS: ensureDefaultSettings
 * inserts those into every database it opens, including the legacy ones this migration exists
 * for, which would mark them converted before they were. Not in WRITABLE_SETTINGS either, so no
 * client can flip it.
 */
const STAMPS_LOCAL_KEY = 'stamps_localtime';

/**
 * One-shot conversion of the UTC timestamps written before FIX-06 into local time.
 *
 * Without it the convention would only hold for rows written from now on: a database would mix
 * UTC and local stamps in the same column with nothing to tell them apart, and every row
 * predating the change would keep rendering a day early near midnight. `datetime(x, 'localtime')`
 * applies the offset that was in force at that instant, so historical DST is handled.
 *
 * Guarded by a settings marker rather than by inspecting the data — a second pass would shift
 * everything again. A freshly created file is marked without converting (its rows come from the
 * new `datetime('now', 'localtime')` defaults), which is why getDb() has to decide *before*
 * `db.exec(SCHEMA)` whether the file existed. Imports and restored backups arrive through the
 * same getDb() path, so a pre-FIX-06 file dropped in later still gets converted exactly once.
 */
function migrateStampsToLocal(db: Database, isFresh: boolean): void {
  if (getSetting(db, STAMPS_LOCAL_KEY) === '1') return;
  if (!isFresh) {
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((t) => t.name);
    const tx = transaction(db, () => {
      for (const table of tables) {
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
          .map((c) => c.name)
          .filter((c) => STAMP_COLUMNS.has(c));
        if (cols.length === 0) continue;
        // COALESCE back to the stored value: datetime() returns NULL for anything it cannot
        // parse, so a malformed stamp would otherwise be erased instead of left alone.
        const set = cols.map((c) => `${c} = COALESCE(datetime(${c}, 'localtime'), ${c})`).join(', ');
        db.prepare(`UPDATE ${table} SET ${set}`).run();
      }
    });
    tx();
  }
  setSetting(db, STAMPS_LOCAL_KEY, '1');
}

/** Whether a stored `options` blob still holds at least one usable category. */
function hasStoredOptions(json: unknown): boolean {
  if (typeof json !== 'string' || !json) return false;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.length > 0;
  } catch {
    return false;
  }
}

/**
 * Insert the built-in task columns (Status, Aufgabe, Priorität, Fällig, Kommentar) if missing,
 * and restore the categories of one whose options were wiped. Idempotent.
 *
 * The repair exists because emptying a built-in's option list used to be reachable from the
 * editor and left no way back: every pill falls back to the „—" placeholder with an empty
 * dropdown, and the editor only takes a *label*, so the machine values can't be re-typed. New
 * writes are refused on both sides now (TTU-02), but a database already in that state would
 * stay there forever, because the insert below only covers *missing* built-ins. Restoring the
 * defaults does not re-link tasks holding a season's own former values — those still need
 * re-tagging — but it makes the column usable again.
 */
export function ensureBuiltinColumns(db: Database): void {
  const find = db.prepare(
    'SELECT id, options FROM custom_columns WHERE key = ? AND deleted_at IS NULL LIMIT 1',
  );
  const ins = db.prepare(
    `INSERT INTO custom_columns (name, type, options, key, kind, enabled, deletable, sort_order)
     VALUES (@name, @type, @options, @key, 'builtin', @enabled, @deletable, @sort_order)`,
  );
  const repair = db.prepare(
    "UPDATE custom_columns SET options = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
  );
  const tx = transaction(db, () => {
    for (const b of BUILTIN_COLUMNS) {
      const row = find.get(b.key) as { id: number; options: unknown } | undefined;
      if (!row) {
        ins.run({
          name: b.name,
          type: b.type,
          options: b.options ? JSON.stringify(b.options) : null,
          key: b.key,
          enabled: b.enabled,
          deletable: b.deletable,
          sort_order: b.sort_order,
        });
      } else if (b.options && !hasStoredOptions(row.options)) {
        repair.run(JSON.stringify(b.options), row.id);
      }
    }
  });
  tx();
}

/** The Status option flagged `done` — the terminal category driving gray-out/sink/archive. */
export function doneStatusValue(db: Database): string {
  const row = db
    .prepare("SELECT options FROM custom_columns WHERE key = 'status' AND deleted_at IS NULL LIMIT 1")
    .get() as { options?: string | null } | undefined;
  if (row?.options) {
    try {
      const opts = JSON.parse(row.options) as ColumnOption[];
      const done = opts.find((o) => o.done);
      if (done) return done.value;
    } catch {
      /* fall through */
    }
  }
  return 'done';
}

// `priorityValues()` stood here: the Priorität options in configured order, read by the task
// ORDER BY. WP-32 took priority out of that ordering — a hidden column must not order the table —
// and it had no other caller. The ranking still exists where it is visible: the client ranks by
// the same option order in `makeSortValue`, but only while the column is shown.

function ensureDefaultSettings(db: Database): void {
  const stmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  const tx = transaction(db, () => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) stmt.run(key, value);
  });
  tx();
}

export function getSetting(db: Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string | null }
    | undefined;
  return row ? row.value : null;
}

/**
 * The generation of the settings table as a whole: the highest `rev` any row carries (WP-R5).
 *
 * `MAX`, not a counter row of its own, so the number can never disagree with the rows it
 * describes — and so a future per-key comparison reads the same column rather than a second
 * scheme. A table whose rows were all written before this existed answers 0, which is also what
 * `GET /api/settings` then publishes and what a first conditional write has to match.
 */
export function settingsRev(db: Database): number {
  const row = db.prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM settings').get() as { rev: number };
  return Number(row.rev);
}

/**
 * Write settings rows as **one** generation and return it.
 *
 * The single write path, so „every write moves the generation" holds without exceptions — an
 * in-process `setSetting` that left the counter alone would let a client's conditional write pass
 * its check and overwrite a value that had changed under it. One transaction and one `rev` per
 * call: a PATCH carrying three keys is one generation, not three, which is what makes the
 * counter's meaning „the settings as they stand" rather than „how many keys were ever touched".
 */
export function writeSettings(db: Database, entries: Array<[string, string | null]>): number {
  const rev = settingsRev(db) + 1;
  const stmt = db.prepare(
    `INSERT INTO settings (key, value, rev) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = excluded.rev`,
  );
  const tx = transaction(db, () => {
    for (const [key, value] of entries) stmt.run(key, value, rev);
  });
  tx();
  return rev;
}

export function setSetting(db: Database, key: string, value: string): void {
  writeSettings(db, [[key, value]]);
}

/**
 * Hard-delete rows whose deleted_at is older than PURGE_AFTER_DAYS. Runs at startup for
 * the default season and on every other season's first request-context open (getDb).
 */
export function purgeExpired(db: Database): void {
  // Only rows whose OWN deleted_at expired (SDL-01/DBW-01), and none a remaining row still
  // references: every FK is NO ACTION, so deleting such a parent would throw and roll the whole
  // sweep back. The guards come from CHILD_EDGES, so cascade.ts stays the one FK graph. In
  // generation 2 a batch stamps a whole subtree with one deleted_at, so a guard only defers a
  // parent until its children's own pass in the same sweep.
  //
  // Set-based predicates, never `id IN (?,?,…)`: one bound param per row throws "too many SQL
  // variables" past 32766 and kills the purge forever (DBW-02). The child table MUST be aliased:
  // tasks and pages reference themselves, and an unaliased guard binds both sides to the inner
  // table — always false, so the guard silently vanishes.
  //
  // DELETE_ORDER is reverse-topological; the self-references (subtasks, the page tree) take one
  // pass per level, hence the fixpoint loop.
  // 'localtime' before the offset: deleted_at is naive local, so the cutoff has to be too, and
  // the arithmetic then runs on the local calendar (shared/time.ts).
  const { cutoff } = db
    .prepare(`SELECT datetime('now', 'localtime', ?) AS cutoff`)
    .get(`-${PURGE_AFTER_DAYS} days`) as { cutoff: string };

  // table/child/fk all come from the hardcoded cascade graph, never from the client. A row in a
  // batch that never expires (trash_batches.expires) is not the sweep's to take.
  const deletes = DELETE_ORDER.map((table) => {
    const guards = (CHILD_EDGES[table] ?? []).map(
      ([child, fk]) => ` AND NOT EXISTS (SELECT 1 FROM ${child} ch WHERE ch.${fk} = ${table}.id)`,
    );
    return db.prepare(
      `DELETE FROM ${table} WHERE deleted_at IS NOT NULL AND deleted_at < ?${guards.join('')}` +
        ` AND NOT EXISTS (SELECT 1 FROM trash_batches kb WHERE kb.id = ${table}.del_batch AND kb.expires = 0)`,
    );
  });

  // A batch goes once no row carries it any more and its own window has passed.
  const batchRefs = ['pages', 'texts', 'tasks', 'events', 'contacts', 'links', 'custom_columns']
    .map((t) => ` AND NOT EXISTS (SELECT 1 FROM ${t} r WHERE r.del_batch = trash_batches.id)`)
    .join('');
  const dropBatches = db.prepare(`DELETE FROM trash_batches WHERE expires = 1 AND at < ?${batchRefs}`);

  const tx = transaction(db, () => {
    for (let pass = 0; pass < MAX_PURGE_PASSES; pass++) {
      let changed = 0;
      for (const stmt of deletes) changed += Number(stmt.run(cutoff).changes);
      if (changed === 0) break; // fixpoint reached
    }
    // Bound exhausted (an absurdly deep chain): keep what this run removed — the guards make
    // every intermediate state FK-consistent — and let the next launch continue.
    dropBatches.run(cutoff);
  });
  tx();
}
