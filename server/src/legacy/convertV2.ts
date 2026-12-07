import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileStamp } from '../../../shared/time';
import { openDb, pragma, type Database, type SqlValue } from '../lib/sqlite';
import {
  canonLayout,
  flatBereiche,
  primaryKey,
  validateLayout,
  type Bereich,
  type ContentKind,
} from '../lib/bereiche';
import { BUILTIN_TYPES, SCHEMA_V2, SETTINGS_REMOVED_IN_V2 } from '../schema';
import { appendBereich, parseV1Layout, resolveV1Labels, translateLayout, V1_SPECS, type Dropped, type OwnSection, type V1Entry, type V1PageKind } from './translateLayout';
import { runV1Chain } from './v1';

/**
 * Generation 1 → 2 (SPEC §3): artists and projects become pages of a tree, every item gets a
 * page and an optional Bereich key, layouts become Bereich JSON, soft deletes become batches.
 *
 * One transaction around the frozen v1 chain *and* the conversion, stamp included: whatever throws
 * — a bug, a failed verification, a crash — leaves the file exactly as it was, and the next open
 * simply tries again. The report carries counts only; nothing here may log content.
 */

export const V2_GENERATION = 2;

type Row = Record<string, SqlValue | null>;
type PageType = 'festival' | 'kuenstler' | 'projekt';
type ItemTable = 'tasks' | 'events' | 'contacts' | 'links';
const ITEM_TABLES: readonly ItemTable[] = ['tasks', 'events', 'contacts', 'links'];
const KIND_OF: Record<ItemTable, ContentKind> = { tasks: 'aufgaben', events: 'termine', contacts: 'kontakte', links: 'links' };

/** v1's foreign keys, child → parent: what its purge guarded with (the old CHILD_EDGES, reversed). */
const V1_REFS: Record<string, ReadonlyArray<readonly [column: string, parent: string]>> = {
  projects: [['artist_id', 'artists']],
  tasks: [['artist_id', 'artists'], ['project_id', 'projects'], ['parent_id', 'tasks']],
  events: [['artist_id', 'artists'], ['project_id', 'projects']],
  contacts: [['artist_id', 'artists'], ['project_id', 'projects']],
  links: [['artist_id', 'artists'], ['project_id', 'projects'], ['event_id', 'events'], ['task_id', 'tasks'], ['section_id', 'custom_sections']],
  custom_sections: [['artist_id', 'artists'], ['project_id', 'projects']],
  custom_columns: [['artist_id', 'artists'], ['project_id', 'projects']],
};

/** The v1 column set after the chain; a column outside it holding data stops the conversion. */
const V1_COLUMNS: Record<string, readonly string[]> = {
  artists: ['id', 'name', 'color', 'notes', 'image', 'layout', 'task_columns', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  projects: ['id', 'artist_id', 'code', 'name', 'status', 'description', 'color', 'layout', 'task_columns', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  contacts: ['id', 'artist_id', 'project_id', 'role', 'name', 'email', 'phone', 'notes', 'color', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  events: ['id', 'artist_id', 'project_id', 'type', 'title', 'start_at', 'end_at', 'all_day', 'location', 'notes', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  tasks: ['id', 'artist_id', 'project_id', 'title', 'status', 'priority', 'due_date', 'comment', 'color', 'custom_values', 'erledigt_am', 'parent_id', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  links: ['id', 'artist_id', 'project_id', 'event_id', 'task_id', 'section_id', 'label', 'url', 'color', 'category', 'notes', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  custom_columns: ['id', 'name', 'type', 'scope', 'artist_id', 'project_id', 'options', 'icon', 'key', 'kind', 'enabled', 'deletable', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
  custom_sections: ['id', 'artist_id', 'project_id', 'name', 'type', 'value', 'sort_order', 'created_at', 'updated_at', 'deleted_at'],
};
const V1_TABLES = Object.keys(V1_COLUMNS);

/** The v2 column lists the conversion writes, item tables minus the owner pair plus page and key. */
const V2_ITEM_COLUMNS: Record<ItemTable, readonly string[]> = {
  tasks: ['id', 'page_id', 'bereich_key', 'title', 'status', 'priority', 'due_date', 'comment', 'color', 'custom_values', 'erledigt_am', 'parent_id', 'sort_order', 'created_at', 'updated_at', 'deleted_at', 'del_batch'],
  events: ['id', 'page_id', 'bereich_key', 'type', 'title', 'start_at', 'end_at', 'all_day', 'location', 'notes', 'sort_order', 'created_at', 'updated_at', 'deleted_at', 'del_batch'],
  contacts: ['id', 'page_id', 'bereich_key', 'role', 'name', 'email', 'phone', 'notes', 'color', 'sort_order', 'created_at', 'updated_at', 'deleted_at', 'del_batch'],
  links: ['id', 'page_id', 'bereich_key', 'label', 'url', 'color', 'category', 'notes', 'sort_order', 'created_at', 'updated_at', 'deleted_at', 'del_batch'],
};

/** Where an owner's direct items showed today, best first (the Übersicht's own events: either list). */
const HOME_KEYS: Record<V1PageKind, Record<ContentKind, readonly string[]>> = {
  dash: { aufgaben: ['tasks'], termine: ['termine', 'events'], kontakte: ['kontakte'], links: ['links'] },
  artist: { aufgaben: ['aufgaben'], termine: ['termine'], kontakte: ['kontakte'], links: ['links'] },
  project: { aufgaben: ['aufgaben'], termine: ['termine'], kontakte: ['kontakte'], links: ['links'] },
};

export interface ConversionReport {
  generationFound: number;
  pages: { root: number; kuenstler: { live: number; trashed: number }; projekt: { live: number; trashed: number } };
  /** Bereiche per live page as replayed — before the hidden-content append. */
  bereiche: { festival: number[]; kuenstler: number[]; projekt: number[] };
  /** Bereiche appended for live content today's layout hides, and the rows they bring back. */
  hiddenContentAppended: { bereiche: number; rows: number };
  items: Record<ItemTable, { total: number; trashed: number; liveOn: Record<PageType, number> }>;
  liveKeyed: { total: number; listLinks: number; other: number };
  texts: { total: number; liveOn: Record<PageType, number>; rekeyedToTemplate: number };
  dropped: Dropped;
  appendedBuiltins: number;
  restamped: Record<string, number>;
  /** `kept`: batches that never expire, because v1 would never have purged their root. */
  batches: { total: number; kept: number };
  subtasks: { total: number; movedToParentPage: number; detached: number };
  homedToRoot: number;
  attachedLinks: number;
  follow: { kuenstler: [number, number]; projekt: [number, number] };
  promotedNames: { kuenstler: number; projekt: number };
  labels: { total: number; typeNames: number; titles: number; landingKept: number; dropped: number };
  columns: { customs: number; madeSeasonWide: number; keysAssigned: number; overridesDropped: number };
  settingsRemoved: number;
}

/** Named steps a gate can hook to throw (a failing conversion) or to kill the process (a crash). */
export type ConversionStep = 'pre-lock' | 'v1-chain' | 'converted' | 'verify' | 'snapshot';
let testHook: ((step: ConversionStep, db: Database) => void) | null = null;
export function setConversionHookForTests(fn: ((step: ConversionStep, db: Database) => void) | null): void {
  testHook = fn;
}

/**
 * Run the frozen v1 chain and the conversion as one transaction and stamp generation 2. Throws a
 * German message after rolling back; the file is then exactly as it was before the call. Returns
 * null when another connection converted the file between the caller's check and the lock.
 *
 * `snapshotPath` is where the way back goes (null: no snapshot, the in-memory dry runs). No
 * conversion commits without one written and verified for exactly the content it replaces.
 */
export function upgradeToV2(db: Database, snapshotPath: string | null = null): ConversionReport | null {
  testHook?.('pre-lock', db);
  // Outside the transaction, where the pragma takes effect; the chain's own toggles are no-ops inside.
  pragma(db, 'foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    // The caller decided under no lock. A second process (or window) that got here first has
    // converted already, and the v1 chain must never run over a generation-2 file.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pages'").get()) {
      db.exec('ROLLBACK');
      return null;
    }
    const generationFound = Number(pragma(db, 'user_version', { simple: true })) || 0;
    runV1Chain(db, false);
    testHook?.('v1-chain', db);
    const { report, expect } = convert(db, generationFound);
    testHook?.('converted', db);
    testHook?.('verify', db);
    verify(db, expect);
    if (snapshotPath) writeSnapshot(db, snapshotPath);
    // Inside the transaction: the stamp commits with the conversion or not at all.
    pragma(db, `user_version = ${V2_GENERATION}`);
    db.exec('COMMIT');
    return report;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw new Error(
      'Die Saison-Datenbank konnte nicht in das neue Datenformat umgestellt werden und bleibt unverändert ' +
        `(${(err as Error).message}).`,
      { cause: err },
    );
  } finally {
    pragma(db, 'foreign_keys = ON');
  }
}

/**
 * The file as it was before this conversion, beside it. Written while the conversion holds the
 * write lock, so nothing can change in between, through a second connection, which still reads the
 * last committed (generation-1) state. Staged under a temporary name, checked against the source
 * table by table, fsynced, and only then renamed into place: a kill, a full disk or a power cut
 * leaves at most a stray temporary file, never a snapshot that only looks like one.
 *
 * A snapshot already at `target` that is whole stays untouched — it is an older way back (a file
 * imported over a converted season converts again) — and this one gets a dated name beside it.
 * One that is not whole (an interrupted write of an earlier build) is replaced.
 */
function writeSnapshot(db: Database, target: string): string {
  const file = (pragma(db, 'database_list') as Array<{ name: string; file: string }>).find((d) => d.name === 'main')?.file;
  if (!file) throw new Error('keine Datei für die Sicherungskopie');
  const staged = `${target}.tmp`;
  removeWithSidecars(staged);
  try {
    const reader = openDb(file, { readonly: true });
    let want: string;
    try {
      want = tableCounts(reader);
      reader.prepare('VACUUM INTO ?').run(staged);
    } finally {
      reader.close();
    }
    testHook?.('snapshot', db);
    const written = openDb(staged, { readonly: true });
    try {
      if (pragma(written, 'integrity_check', { simple: true }) !== 'ok' || tableCounts(written) !== want) {
        throw new Error('die Sicherungskopie vor der Umstellung stimmt nicht mit der Datei überein');
      }
    } finally {
      written.close();
    }
    const fd = openSync(staged, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const final = existsSync(target) && wholeSnapshot(target) ? target.replace(/\.bak$/, `-${fileStamp()}.bak`) : target;
    // A leftover journal beside the name would be replayed into the new file on its first open.
    for (const suffix of ['-journal', '-wal', '-shm']) rmSync(final + suffix, { force: true });
    renameSync(staged, final);
    syncDir(dirname(final));
    return final;
  } catch (err) {
    removeWithSidecars(staged);
    throw err;
  }
}

/** Every table's row count, in one comparable string. */
function tableCounts(db: Database): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  return tables.map((t) => `${t.name}=${(db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n}`).join(' ');
}

/** Whether a snapshot on disk is a whole Auftakt database, not the remains of an interrupted write. */
function wholeSnapshot(path: string): boolean {
  if (existsSync(`${path}-journal`) || existsSync(`${path}-wal`)) return false;
  try {
    const db = openDb(path, { readonly: true });
    try {
      return (
        pragma(db, 'integrity_check', { simple: true }) === 'ok' &&
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()
      );
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function removeWithSidecars(path: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(path + suffix, { force: true });
}

/** The rename is durable only once its directory is; Windows cannot open a directory and needs none. */
function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    /* not supported here */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface PageModel {
  id: number;
  type: PageType;
  kind: V1PageKind;
  parentId: number | null;
  /** v1 deleted_at of the artist/project row itself. */
  deletedAt: string | null;
  src: Row | null;
  sortOrder: number;
  origin: string;
  own: OwnSection[];
  layout: Bereich[];
  storedLayout: string | null;
  delBatch: number | null;
}

interface Expect {
  totals: Record<string, number>;
  live: Record<string, number>;
}

interface BatchRoot {
  ref: string;
  table: string;
  rootId: number;
  at: string;
  note: string | null;
  absorbed: number;
  id: number;
  expires: 0 | 1;
}

const str = (v: SqlValue | null | undefined): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: SqlValue | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));
const norm = (name: string): string => name.trim().toLowerCase();

function convert(db: Database, generationFound: number): { report: ConversionReport; expect: Expect } {
  const all = (sql: string, ...p: SqlValue[]): Row[] => db.prepare(sql).all(...p) as Row[];
  const count = (sql: string): number => Number((db.prepare(sql).get() as { n: number }).n);
  const now = String((db.prepare("SELECT datetime('now', 'localtime') AS n").get() as { n: string }).n);

  // ---- guard: a column the chain does not know, holding data, would be silently dropped
  for (const t of V1_TABLES) {
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    for (const c of cols) {
      if (V1_COLUMNS[t]!.includes(c)) continue;
      if (count(`SELECT COUNT(*) AS n FROM ${t} WHERE "${c}" IS NOT NULL`) > 0) {
        throw new Error(`unbekannte Spalte ${t}.${c} mit Inhalt`);
      }
    }
  }

  // ---- read everything (small: hundreds of rows in the field)
  const settingRows = all('SELECT key, value, rev FROM settings');
  const settings = new Map(settingRows.map((r) => [String(r.key), str(r.value)]));
  const maxRev = Math.max(0, ...settingRows.map((r) => Number(r.rev ?? 0)));
  const artists = all('SELECT * FROM artists ORDER BY sort_order ASC, name ASC, id ASC');
  const projects = all('SELECT * FROM projects ORDER BY sort_order ASC, id ASC');
  const sections = all('SELECT * FROM custom_sections ORDER BY sort_order ASC, id ASC');
  const items: Record<ItemTable, Row[]> = {
    tasks: all('SELECT * FROM tasks ORDER BY id'),
    events: all('SELECT * FROM events ORDER BY id'),
    contacts: all('SELECT * FROM contacts ORDER BY id'),
    links: all('SELECT * FROM links ORDER BY id'),
  };
  const columns = all('SELECT * FROM custom_columns ORDER BY id');
  const seq = new Map(all('SELECT name, seq FROM sqlite_sequence').map((r) => [String(r.name), Number(r.seq)]));
  const imageCount = count('SELECT COUNT(*) AS n FROM images');

  const expect: Expect = {
    totals: {
      pages: artists.length + projects.length + 1,
      page_types: 3,
      texts: sections.filter((s) => s.type === 'text').length,
      custom_columns: columns.length,
      images: imageCount,
      ...Object.fromEntries(ITEM_TABLES.map((t) => [t, items[t].length])),
    },
    live: {},
  };

  // ---- pages: the root, the Künstler in today's Übersicht order, the Projekte keeping their ids
  const base = Math.max(0, seq.get('projects') ?? 0, ...projects.map((p) => Number(p.id)));
  const rootId = base + 1;
  const artistPage = new Map<number, number>();
  artists.forEach((a, i) => artistPage.set(Number(a.id), rootId + 1 + i));
  const projectIds = new Set(projects.map((p) => Number(p.id)));
  let homedToRoot = 0;

  const pages = new Map<number, PageModel>();
  pages.set(rootId, {
    id: rootId, type: 'festival', kind: 'dash', parentId: null, deletedAt: null, src: null, sortOrder: 0,
    origin: 'season', own: [], layout: [], storedLayout: settings.get('dashboard_layout') ?? null, delBatch: null,
  });
  artists.forEach((a, i) => {
    const id = artistPage.get(Number(a.id))!;
    pages.set(id, {
      id, type: 'kuenstler', kind: 'artist', parentId: rootId, deletedAt: str(a.deleted_at), src: a, sortOrder: i,
      origin: `artist:${a.id}`, own: [], layout: [], storedLayout: str(a.layout), delBatch: null,
    });
  });
  const projectOrder = new Map<number, number>();
  for (const p of projects) {
    let parent = artistPage.get(Number(p.artist_id));
    if (parent === undefined) {
      parent = rootId;
      homedToRoot++;
    }
    const n = projectOrder.get(parent) ?? 0;
    projectOrder.set(parent, n + 1);
    pages.set(Number(p.id), {
      id: Number(p.id), type: 'projekt', kind: 'project', parentId: parent, deletedAt: str(p.deleted_at), src: p,
      sortOrder: n, origin: `project:${p.id}`, own: [], layout: [], storedLayout: str(p.layout), delBatch: null,
    });
  }
  const ownerPage = (r: Row): number => {
    const pid = num(r.project_id);
    if (pid !== null) {
      if (projectIds.has(pid)) return pid;
      homedToRoot++;
      return rootId;
    }
    const aid = num(r.artist_id);
    if (aid !== null) {
      const page = artistPage.get(aid);
      if (page !== undefined) return page;
      homedToRoot++;
      return rootId;
    }
    return rootId;
  };
  /** The nearest page on the chain from `pageId` up that v1 had in the trash. */
  const trashedPageOnChain = (pageId: number): number | null => {
    for (let p = pages.get(pageId); p; p = p.parentId === null ? undefined : pages.get(p.parentId)) {
      if (p.deletedAt) return p.id;
    }
    return null;
  };
  // „Live" as the old reads saw it: own row and every ancestor untrashed.
  const visiblePage = (pageId: number): boolean => trashedPageOnChain(pageId) === null;

  // ---- sections
  const sectionPage = new Map<number, number>();
  for (const s of sections) sectionPage.set(Number(s.id), ownerPage(s));
  const liveSectionIds = new Set(sections.filter((s) => !s.deleted_at).map((s) => Number(s.id)));
  const sectionById = new Map(sections.map((s) => [Number(s.id), s]));

  // ---- labels → type names and Bereich titles
  const labels = resolveV1Labels(settings.get('labels') ?? null);
  const labelRows = (() => {
    try {
      const v: unknown = JSON.parse(settings.get('labels') ?? '[]');
      return Array.isArray(v) ? (v as Array<{ key?: unknown; label?: unknown }>) : [];
    } catch {
      return [];
    }
  })();
  const kuenstlerName = labels.get('dash.artists') ?? 'Künstler';
  const projektName = labels.get('project.kicker') ?? 'Projekt';

  // ---- named text Bereiche: a name on ≥ 2 live pages of a type joins that type's template
  const standards: Record<'artist' | 'project', V1Entry[]> = {
    artist: parseV1Layout(settings.get('artist_layout') ?? null),
    project: parseV1Layout(settings.get('project_layout') ?? null),
  };
  const livePagesOf = (kind: 'artist' | 'project'): PageModel[] =>
    [...pages.values()].filter((p) => p.kind === kind && visiblePage(p.id));
  const liveTextsOn = (pageId: number): Row[] =>
    sections.filter((s) => !s.deleted_at && s.type === 'text' && sectionPage.get(Number(s.id)) === pageId);
  const promotion: Record<'artist' | 'project', { spread: OwnSection[]; keyByName: Map<string, string> }> = {
    artist: { spread: [], keyByName: new Map() },
    project: { spread: [], keyByName: new Map() },
  };
  for (const kind of ['artist', 'project'] as const) {
    const pagesWith = new Map<string, number>();
    for (const p of livePagesOf(kind)) {
      for (const n of new Set(liveTextsOn(p.id).map((s) => norm(String(s.name))))) pagesWith.set(n, (pagesWith.get(n) ?? 0) + 1);
    }
    let k = 0;
    for (const e of standards[kind]) {
      const m = /^cs(\d+)$/.exec(e.key);
      if (!m) continue;
      const s = sectionById.get(Number(m[1]));
      if (!s || s.deleted_at || s.type !== 'text') continue;
      const n = norm(String(s.name));
      if ((pagesWith.get(n) ?? 0) < 2 || promotion[kind].keyByName.has(n)) continue;
      const key = `notiz${++k}`;
      promotion[kind].keyByName.set(n, key);
      promotion[kind].spread.push({ id: Number(s.id), type: 'text', name: String(s.name), key });
    }
  }

  // Each page's live sections, in list order, with the key their Bereich gets.
  const textKey = new Map<number, string>();
  let rekeyedToTemplate = 0;
  for (const p of pages.values()) {
    const promo = p.kind === 'dash' ? null : promotion[p.kind];
    const used = new Set<string>();
    for (const s of sections) {
      if (s.deleted_at || sectionPage.get(Number(s.id)) !== p.id) continue;
      let key = `cs${s.id}`;
      const promoted = s.type === 'text' ? promo?.keyByName.get(norm(String(s.name))) : undefined;
      if (promoted && !used.has(promoted)) {
        used.add(promoted);
        key = promoted;
        rekeyedToTemplate++;
      }
      if (s.type === 'text') textKey.set(Number(s.id), key);
      p.own.push({ id: Number(s.id), type: s.type === 'links' ? 'links' : 'text', name: String(s.name ?? ''), key });
    }
  }

  // ---- items onto pages (subtasks follow their parent's page)
  const pageOf: Record<ItemTable, Map<number, number>> = { tasks: new Map(), events: new Map(), contacts: new Map(), links: new Map() };
  for (const t of ['tasks', 'events', 'contacts'] as const) for (const r of items[t]) pageOf[t].set(Number(r.id), ownerPage(r));
  const taskById = new Map(items.tasks.map((r) => [Number(r.id), r]));
  const parentOf = new Map<number, number | null>();
  let movedToParentPage = 0;
  let detached = 0;
  for (const r of items.tasks) {
    const parent = num(r.parent_id);
    if (parent === null) continue;
    if (!taskById.has(parent)) {
      parentOf.set(Number(r.id), null);
      detached++;
      continue;
    }
    const pp = pageOf.tasks.get(parent)!;
    if (pp !== pageOf.tasks.get(Number(r.id))) movedToParentPage++;
    pageOf.tasks.set(Number(r.id), pp);
  }
  let attachedLinks = 0;
  const listSectionOf = new Map<number, number>();
  for (const r of items.links) {
    const sid = num(r.section_id);
    const tid = num(r.task_id);
    const eid = num(r.event_id);
    let page: number;
    if (sid !== null) {
      const s = sectionById.get(sid);
      if (s) {
        page = sectionPage.get(sid)!;
        if (s.type === 'links') listSectionOf.set(Number(r.id), sid);
      } else {
        page = rootId;
        homedToRoot++;
      }
    } else if (tid !== null || eid !== null) {
      attachedLinks++;
      const host = tid !== null ? pageOf.tasks.get(tid) : pageOf.events.get(eid!);
      if (host === undefined) homedToRoot++;
      page = host ?? rootId;
    } else {
      page = ownerPage(r);
    }
    pageOf.links.set(Number(r.id), page);
  }

  // ---- layouts
  const report: ConversionReport = {
    generationFound,
    pages: { root: 1, kuenstler: { live: 0, trashed: 0 }, projekt: { live: 0, trashed: 0 } },
    bereiche: { festival: [], kuenstler: [], projekt: [] },
    hiddenContentAppended: { bereiche: 0, rows: 0 },
    items: Object.fromEntries(ITEM_TABLES.map((t) => [t, { total: items[t].length, trashed: 0, liveOn: { festival: 0, kuenstler: 0, projekt: 0 } }])) as ConversionReport['items'],
    liveKeyed: { total: 0, listLinks: 0, other: 0 },
    texts: { total: expect.totals.texts!, liveOn: { festival: 0, kuenstler: 0, projekt: 0 }, rekeyedToTemplate },
    dropped: { hidden: 0, foreignCs: 0, deadCs: 0, fakten: 0, other: 0 },
    appendedBuiltins: 0,
    restamped: {},
    batches: { total: 0, kept: 0 },
    subtasks: { total: items.tasks.filter((r) => r.parent_id !== null).length, movedToParentPage, detached },
    homedToRoot,
    attachedLinks,
    follow: { kuenstler: [0, 0], projekt: [0, 0] },
    promotedNames: { kuenstler: promotion.artist.spread.length, projekt: promotion.project.spread.length },
    labels: { total: labelRows.length, typeNames: 0, titles: 0, landingKept: 0, dropped: 0 },
    columns: { customs: 0, madeSeasonWide: 0, keysAssigned: 0, overridesDropped: 0 },
    settingsRemoved: 0,
  };

  const directLive = (pageId: number, t: ItemTable): number =>
    items[t].filter((r) => !r.deleted_at && pageOf[t].get(Number(r.id)) === pageId && !(t === 'links' && listSectionOf.has(Number(r.id)))).length;
  const homeKey = new Map<string, string | null>();
  for (const p of pages.values()) {
    const own = parseV1Layout(p.storedLayout);
    const stored = p.kind === 'dash' || own.length ? own : standards[p.kind];
    const t = translateLayout({ kind: p.kind, stored, own: p.own, liveSectionIds, labels });
    const live = visiblePage(p.id);
    if (live) {
      for (const k of Object.keys(t.dropped) as Array<keyof Dropped>) report.dropped[k] += t.dropped[k];
      if (stored.length) report.appendedBuiltins += t.appendedBuiltins;
      report.bereiche[p.type].push(t.bereiche.length);
    }
    let layout = t.bereiche;
    // A content kind whose direct items have no visible Bereich today gets one, at the end:
    // generation 2 cannot hold hidden content.
    for (const table of ITEM_TABLES) {
      const kind = KIND_OF[table];
      const rows = directLive(p.id, table);
      const candidates = HOME_KEYS[p.kind][kind];
      let home = candidates.find((k) => layout.some((b) => b.key === k)) ?? null;
      if (rows > 0 && home === null) {
        const spec = V1_SPECS[p.kind].find((s) => s.key === candidates[0])!;
        const appended = translateLayout({
          kind: p.kind,
          stored: [{ key: spec.key, width: 'full' }],
          own: [],
          liveSectionIds,
          labels,
        }).bereiche.find((b) => b.key === spec.key)!;
        layout = appendBereich(layout, { key: appended.key, kind: appended.kind, title: appended.title!, ...(appended.config ? { config: appended.config } : {}) });
        home = spec.key;
        if (live) {
          report.hiddenContentAppended.bereiche++;
          report.hiddenContentAppended.rows += rows;
        }
      }
      // Keyed only where the primary rule would put the items somewhere else than today.
      homeKey.set(`${p.id}:${kind}`, home !== null && home !== primaryKey(layout, kind) ? home : null);
    }
    p.layout = layout;
  }

  // ---- a Projekt whose Künstler is gone hangs off the root, whose own lists show Künstler only:
  // without a list of its own type it would be on no page but the sidebar
  const root = pages.get(rootId)!;
  for (const type of ['kuenstler', 'projekt'] as const) {
    const homed = [...pages.values()].filter((p) => p.parentId === rootId && p.type === type && visiblePage(p.id));
    if (!homed.length || listsType(root.layout, type)) continue;
    let key = type === 'projekt' ? 'projekte' : 'kuenstler';
    while (flatBereiche(root.layout).some((b) => b.key === key)) key += '_';
    const plural = BUILTIN_TYPES.find((t) => t.key === type)!.plural;
    root.layout = appendBereich(root.layout, { key, kind: 'unterseiten', title: plural, config: { typeFilter: [type] } });
    report.hiddenContentAppended.bereiche++;
    report.hiddenContentAppended.rows += homed.length;
  }

  // ---- templates; a page equal to its type's template follows it (layout NULL)
  const templates: Record<PageType, Bereich[]> = {
    festival: root.layout,
    kuenstler: translateLayout({ kind: 'artist', stored: standards.artist.filter(keepInTemplate(promotion.artist.spread)), own: promotion.artist.spread, liveSectionIds, labels }).bereiche,
    projekt: translateLayout({ kind: 'project', stored: standards.project.filter(keepInTemplate(promotion.project.spread)), own: promotion.project.spread, liveSectionIds, labels }).bereiche,
  };
  const canonTemplate = { festival: canonLayout(templates.festival), kuenstler: canonLayout(templates.kuenstler), projekt: canonLayout(templates.projekt) };
  const layoutJson = new Map<number, string | null>();
  for (const p of pages.values()) {
    const follows = canonLayout(p.layout) === canonTemplate[p.type];
    layoutJson.set(p.id, follows ? null : JSON.stringify(p.layout));
    if (p.type !== 'festival' && visiblePage(p.id)) {
      report.follow[p.type][1]++;
      if (follows) report.follow[p.type][0]++;
    }
  }

  // ---- item keys
  const keyOf: Record<ItemTable, Map<number, string | null>> = { tasks: new Map(), events: new Map(), contacts: new Map(), links: new Map() };
  for (const t of ITEM_TABLES) {
    for (const r of items[t]) {
      const id = Number(r.id);
      const sid = t === 'links' ? listSectionOf.get(id) : undefined;
      keyOf[t].set(id, sid !== undefined ? `cs${sid}` : (homeKey.get(`${pageOf[t].get(id)}:${KIND_OF[t]}`) ?? null));
    }
  }
  for (const r of items.tasks) {
    const parent = num(r.parent_id);
    if (parent !== null && taskById.has(parent)) keyOf.tasks.set(Number(r.id), keyOf.tasks.get(parent) ?? null);
  }

  // ---- soft deletes → batches; live rows under a trashed owner join the owner's batch
  const roots = new Map<string, BatchRoot>();
  const addRoot = (ref: string, table: string, rootId_: number, at: string, note: string | null = null): void => {
    roots.set(ref, { ref, table, rootId: rootId_, at, note, absorbed: 0, id: 0, expires: 1 });
  };
  for (const p of pages.values()) if (p.deletedAt) addRoot(`pages:${p.id}`, 'pages', p.id, p.deletedAt);
  for (const s of sections) {
    if (!s.deleted_at) continue;
    const page = sectionPage.get(Number(s.id))!;
    const bereich = { key: `cs${s.id}`, kind: s.type === 'links' ? 'links' : 'notiz', ...(String(s.name ?? '').trim() ? { title: String(s.name) } : {}) };
    // The section's name lives only in its layout entry, which v2 does not keep for a trashed
    // Bereich — the note carries it so a restore can put the Bereich back.
    if (s.type === 'links') addRoot(`section:${s.id}`, 'bereich', page, String(s.deleted_at), JSON.stringify({ bereich }));
    else addRoot(`texts:${s.id}`, 'texts', Number(s.id), String(s.deleted_at), JSON.stringify({ bereich }));
  }
  for (const t of ITEM_TABLES) for (const r of items[t]) if (r.deleted_at) addRoot(`${t}:${r.id}`, t, Number(r.id), String(r.deleted_at));
  for (const c of columns) if (c.deleted_at && c.kind === 'custom') addRoot(`custom_columns:${c.id}`, 'custom_columns', Number(c.id), String(c.deleted_at));

  const pageRef = (pageId: number): string | null => {
    const hit = trashedPageOnChain(pageId);
    return hit === null ? null : `pages:${hit}`;
  };
  const restamp: Record<string, Map<number, string>> = {};
  const absorb = (table: string, id: number, ref: string | null): void => {
    if (ref === null) return;
    (restamp[table] ??= new Map()).set(id, ref);
    roots.get(ref)!.absorbed++;
  };
  for (const p of pages.values()) if (!p.deletedAt && p.parentId !== null) absorb('pages', p.id, pageRef(p.parentId));
  for (const s of sections) {
    if (s.deleted_at || s.type !== 'text') continue;
    absorb('texts', Number(s.id), pageRef(sectionPage.get(Number(s.id))!));
  }
  const taskRef = (id: number): string | null => {
    const r = taskById.get(id);
    if (!r) return null;
    if (r.deleted_at) return `tasks:${id}`;
    const parent = num(r.parent_id);
    if (parent !== null && taskById.get(parent)?.deleted_at) return `tasks:${parent}`;
    return pageRef(pageOf.tasks.get(id)!);
  };
  for (const r of items.tasks) if (!r.deleted_at) absorb('tasks', Number(r.id), taskRef(Number(r.id)));
  for (const t of ['events', 'contacts'] as const) {
    for (const r of items[t]) if (!r.deleted_at) absorb(t, Number(r.id), pageRef(pageOf[t].get(Number(r.id))!));
  }
  const eventById = new Map(items.events.map((r) => [Number(r.id), r]));
  for (const r of items.links) {
    if (r.deleted_at) continue;
    const id = Number(r.id);
    const sid = num(r.section_id);
    const tid = num(r.task_id);
    const eid = num(r.event_id);
    let ref: string | null;
    if (sid !== null && sectionById.get(sid)?.deleted_at && sectionById.get(sid)?.type === 'links') ref = `section:${sid}`;
    else if (tid !== null && taskById.has(tid)) ref = taskRef(tid);
    else if (eid !== null && eventById.get(eid)?.deleted_at) ref = `events:${eid}`;
    else ref = pageRef(pageOf.links.get(id)!);
    absorb('links', id, ref);
  }
  // What v1's purge would never have taken: it skipped a trashed row anything still referenced
  // (the old CHILD_EDGES), so a trashed row a live row reaches through the v1 graph stayed until
  // deleted by hand. Read off the v1 graph rather than the batches, because not every such
  // reference survives the conversion — a scoped column becomes season-wide, a link loses its
  // task or event, a link list stops being a row.
  const v1Rows: Record<string, Row[]> = { artists, projects, custom_sections: sections, ...items, custom_columns: columns };
  const v1Row = new Map<string, [string, Row]>();
  for (const [t, rs] of Object.entries(v1Rows)) for (const r of rs) v1Row.set(`${t}:${r.id}`, [t, r]);
  const pinned = new Set<string>();
  const reach: Array<[string, Row]> = [];
  for (const [t, rs] of Object.entries(v1Rows)) for (const r of rs) if (!r.deleted_at) reach.push([t, r]);
  for (let next = reach.pop(); next; next = reach.pop()) {
    const [t, r] = next;
    for (const [col, parent] of V1_REFS[t] ?? []) {
      const key = `${parent}:${num(r[col])}`;
      const hit = v1Row.get(key);
      if (!hit || !hit[1].deleted_at || pinned.has(key)) continue;
      pinned.add(key);
      reach.push(hit);
    }
  }
  const v1KeyOf = (ref: string): string => {
    const [kind, id] = ref.split(':') as [string, string];
    if (kind === 'pages') {
      const origin = pages.get(Number(id))!.origin;
      return origin.startsWith('artist:') ? `artists:${origin.slice(7)}` : `projects:${origin.slice(8)}`;
    }
    return kind === 'texts' || kind === 'section' ? `custom_sections:${id}` : ref;
  };
  // Such a batch never expires; one that took in live rows is always such a batch. Its rows join
  // with the owner's date, the day they disappeared from view.
  const ordered = [...roots.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.ref < b.ref ? -1 : 1));
  ordered.forEach((b, i) => {
    b.id = i + 1;
    if (b.absorbed > 0 || pinned.has(v1KeyOf(b.ref))) b.expires = 0;
  });
  report.batches.total = ordered.length;
  report.batches.kept = ordered.filter((b) => b.expires === 0).length;
  const batchOfRoot = (ref: string): number | null => roots.get(ref)?.id ?? null;
  const restampOf = (table: string, id: number): { deletedAt: string; batch: number } | null => {
    const ref = restamp[table]?.get(id);
    return ref ? { deletedAt: roots.get(ref)!.at, batch: roots.get(ref)!.id } : null;
  };
  for (const [table, m] of Object.entries(restamp)) report.restamped[table] = m.size;

  // ---- report: what lives where (v1-live rows, by the page type they land on)
  for (const p of pages.values()) {
    if (p.type === 'festival') continue;
    if (visiblePage(p.id)) report.pages[p.type].live++;
    else if (p.deletedAt) report.pages[p.type].trashed++;
  }
  for (const t of ITEM_TABLES) {
    for (const r of items[t]) {
      if (r.deleted_at) {
        report.items[t].trashed++;
        continue;
      }
      const id = Number(r.id);
      report.items[t].liveOn[pages.get(pageOf[t].get(id)!)!.type]++;
      if (restampOf(t, id)) continue;
      const key = keyOf[t].get(id) ?? null;
      if (key === null) continue;
      report.liveKeyed.total++;
      if (t === 'links' && listSectionOf.has(id)) report.liveKeyed.listLinks++;
      else report.liveKeyed.other++;
    }
  }
  for (const s of sections) {
    if (s.deleted_at || s.type !== 'text') continue;
    report.texts.liveOn[pages.get(sectionPage.get(Number(s.id))!)!.type]++;
  }

  // ---- expected live counts: v1-live minus what joined a batch
  const v1Live = (rows: Row[]): number => rows.filter((r) => !r.deleted_at).length;
  expect.live = {
    pages: 1 + v1Live(artists) + v1Live(projects) - (restamp.pages?.size ?? 0),
    texts: sections.filter((s) => s.type === 'text' && !s.deleted_at).length - (restamp.texts?.size ?? 0),
    ...Object.fromEntries(ITEM_TABLES.map((t) => [t, v1Live(items[t]) - (restamp[t]?.size ?? 0)])),
  };

  // ---- swap the tables: v1 out of the way, the generation-2 schema in, rows across
  for (const t of V1_TABLES) db.exec(`ALTER TABLE ${t} RENAME TO v1_${t}`);
  // Renamed tables keep their indexes, whose names the v2 schema reuses — drop them first, or
  // CREATE INDEX IF NOT EXISTS would silently skip the new ones.
  for (const r of all(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name LIKE 'v1\\_%' ESCAPE '\\'`)) {
    db.exec(`DROP INDEX ${String(r.name)}`);
  }
  db.exec(SCHEMA_V2);

  const insert = (table: string, cols: readonly string[]) =>
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`);

  const insBatch = insert('trash_batches', ['id', 'at', 'root_table', 'root_id', 'reason', 'note', 'expires', 'created_at', 'updated_at']);
  for (const b of ordered) {
    insBatch.run({ id: b.id, at: b.at, root_table: b.table, root_id: b.rootId, reason: 'delete', note: b.note, expires: b.expires, created_at: now, updated_at: now });
  }

  const typeId: Record<PageType, number> = { festival: 1, kuenstler: 2, projekt: 3 };
  const insType = insert('page_types', ['id', 'key', 'name', 'plural', 'icon', 'color', 'template', 'builtin', 'sort_order', 'created_at', 'updated_at']);
  for (const t of BUILTIN_TYPES) {
    insType.run({
      id: typeId[t.key],
      key: t.key,
      name: t.key === 'kuenstler' ? kuenstlerName : t.key === 'projekt' ? projektName : t.name,
      plural: t.key === 'kuenstler' ? kuenstlerName : t.plural,
      icon: t.icon,
      color: t.color,
      template: JSON.stringify(templates[t.key]),
      builtin: 1,
      sort_order: t.sort_order,
      created_at: now,
      updated_at: now,
    });
  }

  const insPage = insert('pages', ['id', 'type_id', 'parent_id', 'sort_order', 'name', 'code', 'status', 'color', 'icon', 'image', 'notes', 'layout', 'origin', 'created_at', 'updated_at', 'deleted_at', 'del_batch']);
  for (const p of pages.values()) {
    const s = p.src;
    const re = restampOf('pages', p.id);
    insPage.run({
      id: p.id,
      type_id: typeId[p.type],
      parent_id: p.parentId,
      sort_order: p.sortOrder,
      name: s ? String(s.name ?? '') : (settings.get('saison') ?? 'Festival'),
      code: p.type === 'projekt' ? str(s?.code) : null,
      status: p.type === 'projekt' ? str(s?.status) : null,
      color: s ? str(s.color) : null,
      icon: null,
      image: p.type === 'kuenstler' ? str(s?.image) : null,
      notes: p.type === 'kuenstler' ? str(s?.notes) : p.type === 'projekt' ? str(s?.description) : null,
      layout: layoutJson.get(p.id) ?? null,
      origin: p.origin,
      created_at: s ? String(s.created_at) : now,
      updated_at: s ? String(s.updated_at) : now,
      deleted_at: re ? re.deletedAt : p.deletedAt,
      del_batch: re ? re.batch : p.deletedAt ? batchOfRoot(`pages:${p.id}`) : null,
    });
  }

  const insText = insert('texts', ['id', 'page_id', 'bereich_key', 'body', 'created_at', 'updated_at', 'deleted_at', 'del_batch']);
  for (const s of sections) {
    if (s.type !== 'text') continue;
    const id = Number(s.id);
    const re = restampOf('texts', id);
    insText.run({
      id,
      page_id: sectionPage.get(id)!,
      bereich_key: textKey.get(id) ?? `cs${id}`,
      body: str(s.value),
      created_at: String(s.created_at),
      updated_at: String(s.updated_at),
      deleted_at: re ? re.deletedAt : str(s.deleted_at),
      del_batch: re ? re.batch : s.deleted_at ? batchOfRoot(`texts:${id}`) : null,
    });
  }

  for (const t of ITEM_TABLES) {
    const cols = V2_ITEM_COLUMNS[t];
    const ins = insert(t, cols);
    for (const r of items[t]) {
      const id = Number(r.id);
      const re = restampOf(t, id);
      const row: Record<string, SqlValue | null> = {};
      for (const c of cols) row[c] = (r[c] ?? null) as SqlValue | null;
      row.page_id = pageOf[t].get(id)!;
      row.bereich_key = keyOf[t].get(id) ?? null;
      if (t === 'tasks' && parentOf.has(id)) row.parent_id = parentOf.get(id) ?? null;
      row.deleted_at = re ? re.deletedAt : str(r.deleted_at);
      row.del_batch = re ? re.batch : r.deleted_at ? batchOfRoot(`${t}:${id}`) : null;
      ins.run(row);
    }
  }

  const colCols = ['id', 'name', 'type', 'options', 'icon', 'key', 'kind', 'enabled', 'deletable', 'sort_order', 'created_at', 'updated_at', 'deleted_at', 'del_batch'];
  const insCol = insert('custom_columns', colCols);
  const usedKeys = new Set(columns.map((c) => str(c.key)).filter((k): k is string => !!k));
  for (const c of columns) {
    let key = str(c.key);
    if (!key) {
      do key = `c${Math.random().toString(16).slice(2, 12).padEnd(10, '0')}`;
      while (usedKeys.has(key));
      usedKeys.add(key);
      report.columns.keysAssigned++;
    }
    if (c.kind === 'custom') report.columns.customs++;
    if (c.scope !== 'global' || c.artist_id !== null || c.project_id !== null) report.columns.madeSeasonWide++;
    const row: Record<string, SqlValue | null> = {};
    for (const col of colCols) row[col] = (c[col] ?? null) as SqlValue | null;
    row.key = key;
    row.del_batch = c.deleted_at && c.kind === 'custom' ? batchOfRoot(`custom_columns:${c.id}`) : null;
    insCol.run(row);
  }
  for (const r of [...artists, ...projects]) {
    const tc = str(r.task_columns);
    if (tc && tc !== '{}' && tc !== 'null') report.columns.overridesDropped++;
  }

  // ---- settings: one new generation, never below the old MAX(rev) (WP-R5)
  for (const row of labelRows) {
    const key = typeof row.key === 'string' ? row.key : '';
    if (key.startsWith('landing.')) report.labels.landingKept++;
    else if (key === 'dash.artists' || key === 'artist.kicker' || key === 'project.kicker') report.labels.typeNames++;
    else if (V1_SPECS.dash.some((s) => s.labelKey === key) || V1_SPECS.artist.some((s) => s.labelKey === key) || V1_SPECS.project.some((s) => s.labelKey === key)) report.labels.titles++;
    else report.labels.dropped++;
  }
  const rev = maxRev + 1;
  const del = db.prepare('DELETE FROM settings WHERE key = ?');
  for (const k of SETTINGS_REMOVED_IN_V2) report.settingsRemoved += Number(del.run(k).changes);
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, rev) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = excluded.rev`,
  );
  upsert.run('page_statuses', settings.get('project_statuses') ?? null, rev);
  if (settings.has('labels')) {
    upsert.run('labels', JSON.stringify(labelRows.filter((r) => typeof r.key === 'string' && r.key.startsWith('landing.'))), rev);
  }

  // ---- old tables out; AUTOINCREMENT never hands out an id it gave before (custom_values keys)
  for (const t of V1_TABLES) db.exec(`DROP TABLE v1_${t}`);
  db.exec(`DELETE FROM sqlite_sequence WHERE name LIKE 'v1\\_%' ESCAPE '\\'`);
  const carry: Record<string, number> = {
    pages: Math.max(base, rootId + artists.length),
    tasks: seq.get('tasks') ?? 0,
    events: seq.get('events') ?? 0,
    contacts: seq.get('contacts') ?? 0,
    links: seq.get('links') ?? 0,
    custom_columns: seq.get('custom_columns') ?? 0,
    texts: seq.get('custom_sections') ?? 0,
    trash_batches: ordered.length,
    page_types: 3,
  };
  const getSeq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?');
  const setSeq = db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?');
  const addSeq = db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
  for (const [name, value] of Object.entries(carry)) {
    const cur = getSeq.get(name) as { seq: number } | undefined;
    if (!cur) addSeq.run(name, value);
    else if (Number(cur.seq) < value) setSeq.run(value, name);
  }

  return { report, expect };
}

/** Whether a layout has an Unterseiten Bereich that shows pages of `type`. */
function listsType(layout: readonly Bereich[], type: string): boolean {
  return flatBereiche(layout).some((b) => b.kind === 'unterseiten' && (!b.config?.typeFilter || b.config.typeFilter.includes(type)));
}

function keepInTemplate(spread: readonly OwnSection[]): (e: V1Entry) => boolean {
  return (e) => !/^cs\d+$/.test(e.key) || spread.some((s) => `cs${s.id}` === e.key);
}

/** The effective layout of a page: its own, else its type's template. */
export function effectiveLayout(db: Database, pageId: number): Bereich[] {
  const row = db
    .prepare('SELECT p.layout, t.template FROM pages p JOIN page_types t ON t.id = p.type_id WHERE p.id = ?')
    .get(pageId) as { layout: string | null; template: string } | undefined;
  if (!row) return [];
  const parsed = validateLayout(JSON.parse(row.layout ?? row.template));
  return parsed.ok ? parsed.layout : [];
}

/** Every invariant the conversion promises, checked inside the transaction before the stamp. */
function verify(db: Database, expect: Expect): void {
  const n = (sql: string): number => Number((db.prepare(sql).get() as { n: number }).n);
  const fail: string[] = [];
  for (const [t, want] of Object.entries(expect.totals)) {
    const got = n(`SELECT COUNT(*) AS n FROM ${t}`);
    if (got !== want) fail.push(`${t}: ${got} statt ${want} Zeilen`);
  }
  for (const [t, want] of Object.entries(expect.live)) {
    const got = n(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NULL`);
    if (got !== want) fail.push(`${t}: ${got} statt ${want} lebende Zeilen`);
  }
  if (n('SELECT COUNT(*) AS n FROM pages WHERE parent_id IS NULL') !== 1) fail.push('nicht genau eine Wurzelseite');
  const liveUnderTrashed =
    n('SELECT COUNT(*) AS n FROM pages c JOIN pages p ON p.id = c.parent_id WHERE c.deleted_at IS NULL AND p.deleted_at IS NOT NULL') +
    n('SELECT COUNT(*) AS n FROM texts x JOIN pages p ON p.id = x.page_id WHERE x.deleted_at IS NULL AND p.deleted_at IS NOT NULL') +
    ITEM_TABLES.reduce((s, t) => s + n(`SELECT COUNT(*) AS n FROM ${t} x JOIN pages p ON p.id = x.page_id WHERE x.deleted_at IS NULL AND p.deleted_at IS NOT NULL`), 0) +
    n('SELECT COUNT(*) AS n FROM tasks c JOIN tasks p ON p.id = c.parent_id WHERE c.deleted_at IS NULL AND p.deleted_at IS NOT NULL');
  if (liveUnderTrashed) fail.push(`${liveUnderTrashed} lebende Zeilen unter gelöschten`);
  const subtaskOff = n(
    'SELECT COUNT(*) AS n FROM tasks c JOIN tasks p ON p.id = c.parent_id WHERE c.page_id <> p.page_id OR c.bereich_key IS NOT p.bereich_key',
  );
  if (subtaskOff) fail.push(`${subtaskOff} Unteraufgaben nicht auf der Seite ihrer Aufgabe`);
  const unbatched =
    ['pages', 'texts', ...ITEM_TABLES].reduce((s, t) => s + n(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NOT NULL AND del_batch IS NULL`), 0) +
    n("SELECT COUNT(*) AS n FROM custom_columns WHERE deleted_at IS NOT NULL AND kind = 'custom' AND del_batch IS NULL");
  if (unbatched) fail.push(`${unbatched} gelöschte Zeilen ohne Papierkorb-Eintrag`);

  // Layouts: every stored one valid, and nothing live without a Bereich that shows it.
  for (const r of db.prepare('SELECT id, layout FROM pages WHERE layout IS NOT NULL').all() as Array<{ id: number; layout: string }>) {
    if (!validateLayout(JSON.parse(r.layout)).ok) fail.push(`Seite ${r.id}: ungültiges Layout`);
  }
  for (const r of db.prepare('SELECT key, template FROM page_types').all() as Array<{ key: string; template: string }>) {
    if (!validateLayout(JSON.parse(r.template)).ok) fail.push(`Typ ${r.key}: ungültige Vorlage`);
  }
  const layouts = new Map<number, Bereich[]>();
  const layoutOf = (pageId: number): Bereich[] => {
    let l = layouts.get(pageId);
    if (!l) layouts.set(pageId, (l = effectiveLayout(db, pageId)));
    return l;
  };
  let hiddenItems = 0;
  let firstHidden = '';
  for (const t of ITEM_TABLES) {
    for (const r of db.prepare(`SELECT page_id FROM ${t} WHERE deleted_at IS NULL`).all() as Array<{ page_id: number }>) {
      if (primaryKey(layoutOf(r.page_id), KIND_OF[t]) !== null) continue;
      hiddenItems++;
      firstHidden ||= `${t} auf Seite ${r.page_id}`;
    }
  }
  if (hiddenItems) fail.push(`${hiddenItems} Einträge ohne Bereich, zuerst ${firstHidden}`);
  let hiddenTexts = 0;
  for (const r of db.prepare('SELECT page_id, bereich_key FROM texts WHERE deleted_at IS NULL').all() as Array<{ page_id: number; bereich_key: string }>) {
    if (!flatBereiche(layoutOf(r.page_id)).some((b) => b.kind === 'notiz' && b.key === r.bereich_key)) hiddenTexts++;
  }
  if (hiddenTexts) fail.push(`${hiddenTexts} Notizen ohne Bereich`);

  // Pages: everything on the Übersicht is listed there, and every live page is reachable from the
  // root. Deeper down a page may sit in no list — a Künstler whose v1 page hid its project list
  // keeps it hidden, that was the customer's arrangement — but never outside the tree.
  const rootId = (db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get() as { id: number } | undefined)?.id;
  if (rootId !== undefined) {
    const children = db
      .prepare('SELECT t.key FROM pages p JOIN page_types t ON t.id = p.type_id WHERE p.parent_id = ? AND p.deleted_at IS NULL')
      .all(rootId) as Array<{ key: string }>;
    const unlisted = children.filter((c) => !listsType(layoutOf(rootId), c.key)).length;
    if (unlisted) fail.push(`${unlisted} Seiten auf der Übersicht in keiner Liste`);
  }
  const reachable = n(
    `WITH RECURSIVE r(id) AS (SELECT id FROM pages WHERE parent_id IS NULL
       UNION SELECT p.id FROM pages p JOIN r ON p.parent_id = r.id WHERE p.deleted_at IS NULL)
     SELECT COUNT(*) AS n FROM r`,
  );
  const livePages = n('SELECT COUNT(*) AS n FROM pages WHERE deleted_at IS NULL');
  if (reachable !== livePages) fail.push(`${livePages - reachable} lebende Seiten nicht erreichbar`);

  const fk = db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; parent: string }>;
  if (fk.length) fail.push(`${fk.length} verletzte Fremdschlüssel (${[...new Set(fk.map((r) => `${r.table}→${r.parent}`))].join(', ')})`);
  if (fail.length) throw new Error(fail.join('; '));
}
