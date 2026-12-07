import { pragma, transaction, type Database } from '../lib/sqlite';

/**
 * Generation 1 of the season database, frozen: the schema and migration chain of the last build
 * before core v2 (origin/main b4ccbdd), moved here unchanged in behaviour. The core-v2 conversion
 * runs this chain first so it always reads one known shape — a season last opened by an old build
 * can still be at generation 0 (SPEC §3 step 3).
 *
 * Do not change it: a fix here changes what an old file converts to. Self-contained on purpose
 * (its own settings helpers) so later edits to `db.ts` cannot reach it.
 */

/** The generation this chain stamps; the old build refused anything above it. */
export const V1_GENERATION = 1;

export const V1_SCHEMA = /* sql */ `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT,
  rev   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS artists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT '#888888',
  notes      TEXT,
  image      TEXT,
  layout     TEXT,
  task_columns TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id   INTEGER NOT NULL REFERENCES artists(id),
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  status      TEXT,
  description TEXT,
  color       TEXT,
  layout      TEXT,
  task_columns TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at  TEXT
);

CREATE TABLE IF NOT EXISTS contacts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id  INTEGER REFERENCES artists(id),
  project_id INTEGER REFERENCES projects(id),
  role       TEXT,
  name       TEXT NOT NULL,
  email      TEXT,
  phone      TEXT,
  notes      TEXT,
  color      TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id  INTEGER REFERENCES artists(id),
  project_id INTEGER REFERENCES projects(id),
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  start_at   TEXT,
  end_at     TEXT,
  all_day    INTEGER NOT NULL DEFAULT 0,
  location   TEXT,
  notes      TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
);

CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id     INTEGER REFERENCES artists(id),
  project_id    INTEGER REFERENCES projects(id),
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'new',
  priority      TEXT NOT NULL DEFAULT 'mittel',
  due_date      TEXT,
  comment       TEXT,
  color         TEXT,
  custom_values TEXT NOT NULL DEFAULT '{}',
  erledigt_am   TEXT,
  parent_id     INTEGER REFERENCES tasks(id),
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at    TEXT,
  CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
);

CREATE TABLE IF NOT EXISTS custom_columns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'global',
  artist_id  INTEGER REFERENCES artists(id),
  project_id INTEGER REFERENCES projects(id),
  options    TEXT,
  icon       TEXT,
  key        TEXT,
  kind       TEXT NOT NULL DEFAULT 'custom',
  enabled    INTEGER NOT NULL DEFAULT 1,
  deletable  INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  CHECK ((scope = 'global'  AND artist_id IS NULL     AND project_id IS NULL)
      OR (scope = 'artist'  AND artist_id IS NOT NULL AND project_id IS NULL)
      OR (scope = 'project' AND project_id IS NOT NULL AND artist_id IS NULL))
);

CREATE TABLE IF NOT EXISTS custom_sections (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id  INTEGER REFERENCES artists(id),
  project_id INTEGER REFERENCES projects(id),
  name       TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('text', 'links')),
  value      TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
);

CREATE TABLE IF NOT EXISTS images (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token      TEXT NOT NULL UNIQUE,
  mime       TEXT NOT NULL,
  bytes      BLOB NOT NULL,
  byte_size  INTEGER NOT NULL,
  width      INTEGER,
  height     INTEGER,
  name       TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS links (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  artist_id  INTEGER REFERENCES artists(id),
  project_id INTEGER REFERENCES projects(id),
  event_id   INTEGER REFERENCES events(id),
  task_id    INTEGER REFERENCES tasks(id),
  section_id INTEGER REFERENCES custom_sections(id),
  label      TEXT NOT NULL,
  url        TEXT,
  color      TEXT,
  category   TEXT,
  notes      TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) + (event_id IS NOT NULL) + (task_id IS NOT NULL) + (section_id IS NOT NULL) <= 1)
);

CREATE INDEX IF NOT EXISTS idx_projects_artist  ON projects(artist_id);
CREATE INDEX IF NOT EXISTS idx_contacts_artist  ON contacts(artist_id);
CREATE INDEX IF NOT EXISTS idx_contacts_project ON contacts(project_id);
CREATE INDEX IF NOT EXISTS idx_events_artist    ON events(artist_id);
CREATE INDEX IF NOT EXISTS idx_events_project   ON events(project_id);
CREATE INDEX IF NOT EXISTS idx_events_start     ON events(start_at);
CREATE INDEX IF NOT EXISTS idx_tasks_artist     ON tasks(artist_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project    ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_sort       ON tasks(status, priority, due_date);
CREATE INDEX IF NOT EXISTS idx_links_parents    ON links(artist_id, project_id, event_id, task_id);
CREATE INDEX IF NOT EXISTS idx_sections_artist  ON custom_sections(artist_id);
CREATE INDEX IF NOT EXISTS idx_sections_project ON custom_sections(project_id);
`;

interface Option {
  value: string;
  label: string;
  color: string;
  done?: boolean;
}

const STATUS_OPTIONS: Option[] = [
  { value: 'new', label: 'Not Started', color: '#e2e8f0' },
  { value: 'active', label: 'In Progress', color: '#dbeafe' },
  { value: 'done', label: 'Done', color: '#dcfce7', done: true },
];

const PRIORITY_OPTIONS: Option[] = [
  { value: 'hoch', label: 'hoch', color: '#fee2e2' },
  { value: 'mittel', label: 'mittel', color: '#fef3c7' },
  { value: 'niedrig', label: 'niedrig', color: '#e2e8f0' },
];

const BUILTIN_COLUMNS: Array<{
  key: string;
  name: string;
  type: string;
  sort_order: number;
  enabled: number;
  deletable: number;
  options: Option[] | null;
}> = [
  { key: 'status', name: 'Status', type: 'status', sort_order: 0, enabled: 1, deletable: 0, options: STATUS_OPTIONS },
  { key: 'title', name: 'Aufgabe', type: 'title', sort_order: 1, enabled: 1, deletable: 0, options: null },
  { key: 'priority', name: 'Priorität', type: 'priority', sort_order: 2, enabled: 0, deletable: 1, options: PRIORITY_OPTIONS },
  { key: 'due', name: 'Fällig', type: 'due', sort_order: 3, enabled: 0, deletable: 1, options: null },
  { key: 'comment', name: 'Kommentar', type: 'comment', sort_order: 4, enabled: 1, deletable: 1, options: null },
  { key: 'updated', name: 'Zuletzt bearbeitet', type: 'updated', sort_order: 5, enabled: 1, deletable: 1, options: null },
  { key: 'created', name: 'Erstellt am', type: 'created', sort_order: 6, enabled: 0, deletable: 1, options: null },
];

const DEFAULT_SETTINGS: Record<string, string> = {
  saison: 'Festival 2026',
  event_types: JSON.stringify([
    { value: 'Auftritt', label: 'Auftritt', color: '#fef3c7' },
    { value: 'Termin', label: 'Termin', color: '#e2e8f0' },
    { value: 'Anreise', label: 'Anreise', color: '#e0f2fe' },
    { value: 'Deadline', label: 'Deadline', color: '#fee2e2' },
  ]),
  project_statuses: JSON.stringify([
    { value: 'Not Started', label: 'Not Started', color: '#e2e8f0' },
    { value: 'In Progress', label: 'In Progress', color: '#dbeafe' },
    { value: 'Done', label: 'Done', color: '#dcfce7' },
  ]),
  task_sort: JSON.stringify([{ id: 'status', dir: 'asc' }]),
};

/** The old build's open path exactly: refuse a newer file, then pragmas, chain and stamp. */
export function v1InitDb(db: Database, isFresh: boolean): void {
  const found = Number(pragma(db, 'user_version', { simple: true })) || 0;
  if (found > V1_GENERATION) {
    throw new Error(
      `Diese Saison-Datenbank wurde mit einer neueren Version von Auftakt gespeichert ` +
        `(Datenformat ${found}, diese App: ${V1_GENERATION}). Bitte aktualisiere Auftakt.`,
    );
  }
  pragma(db, 'journal_mode = WAL');
  pragma(db, 'synchronous = NORMAL');
  pragma(db, 'foreign_keys = ON');
  runV1Chain(db, isFresh);
  if (Number(pragma(db, 'user_version', { simple: true })) !== V1_GENERATION) {
    pragma(db, `user_version = ${V1_GENERATION}`);
  }
}

/**
 * Schema, defaults, built-in columns and every migration of generation 1, in the old order. No
 * pragmas and no stamp, so the conversion can run it inside its own transaction: there the
 * rebuilds' `foreign_keys` toggles are no-ops and the caller has foreign keys off already.
 */
export function runV1Chain(db: Database, isFresh: boolean): void {
  db.exec(V1_SCHEMA);
  ensureDefaultSettings(db);
  db.prepare("DELETE FROM settings WHERE key = 'timezone'").run();
  ensureColumn(db, 'settings', 'rev', 'rev INTEGER NOT NULL DEFAULT 0');
  migrateStampsToLocal(db, isFresh);
  migrateColumns(db);
  ensureBuiltinColumns(db);
  db.prepare("UPDATE tasks SET status = 'active' WHERE status = 'offen'").run();
  db.prepare("UPDATE tasks SET status = 'done' WHERE status = 'erledigt'").run();
  migrateTasksAllowGeneral(db);
  ensureColumn(db, 'artists', 'image', 'image TEXT');
  ensureColumn(db, 'tasks', 'color', 'color TEXT');
  ensureColumn(db, 'contacts', 'color', 'color TEXT');
  ensureColumn(db, 'links', 'color', 'color TEXT');
  ensureColumn(db, 'tasks', 'parent_id', 'parent_id INTEGER REFERENCES tasks(id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)');
  flattenDeepSubtasks(db);
  migrateEventsOptionalStart(db);
  migrateProjectsMergeNotes(db);
  ensureColumn(db, 'links', 'category', 'category TEXT');
  migrateLinksSectionParent(db);
  // After the rebuild above, whose column list does not name `notes`.
  ensureColumn(db, 'links', 'notes', 'notes TEXT');
  ensureColumn(db, 'artists', 'layout', 'layout TEXT');
  ensureColumn(db, 'projects', 'layout', 'layout TEXT');
  // After migrateProjectsMergeNotes, which rebuilds `projects` from its own column list.
  ensureColumn(db, 'artists', 'task_columns', 'task_columns TEXT');
  ensureColumn(db, 'projects', 'task_columns', 'task_columns TEXT');
  // The rebuilds last: each copies its table's current full column set.
  relaxParentCheck(db, 'contacts', CONTACTS_V1);
  relaxParentCheck(db, 'events', EVENTS_V1);
  relaxParentCheck(db, 'links', LINKS_V1);
  migrateColumnsArtistScope(db);
}

// ---------------------------------------------------------------- settings helpers (frozen)

function getSetting(db: Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined;
  return row ? row.value : null;
}

function setSetting(db: Database, key: string, value: string): void {
  const rev = Number((db.prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM settings').get() as { rev: number }).rev) + 1;
  db.prepare(
    `INSERT INTO settings (key, value, rev) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = excluded.rev`,
  ).run(key, value, rev);
}

function ensureDefaultSettings(db: Database): void {
  const stmt = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  transaction(db, () => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) stmt.run(key, value);
  })();
}

function ensureColumn(db: Database, table: string, name: string, ddl: string): void {
  const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
  if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

function tableSql(db: Database, table: string): string | undefined {
  return (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
    | { sql?: string }
    | undefined)?.sql;
}

// ---------------------------------------------------------------- the chain (frozen)

const STAMP_COLUMNS = new Set(['created_at', 'updated_at', 'deleted_at', 'erledigt_am']);

/** UTC stamps from before FIX-06 → naive local, once; the marker is what makes it once. */
function migrateStampsToLocal(db: Database, isFresh: boolean): void {
  if (getSetting(db, 'stamps_localtime') === '1') return;
  if (!isFresh) {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
        name: string;
      }>
    ).map((t) => t.name);
    transaction(db, () => {
      for (const table of tables) {
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
          .map((c) => c.name)
          .filter((c) => STAMP_COLUMNS.has(c));
        if (cols.length === 0) continue;
        const set = cols.map((c) => `${c} = COALESCE(datetime(${c}, 'localtime'), ${c})`).join(', ');
        db.prepare(`UPDATE ${table} SET ${set}`).run();
      }
    })();
  }
  setSetting(db, 'stamps_localtime', '1');
}

function migrateColumns(db: Database): void {
  ensureColumn(db, 'custom_columns', 'key', 'key TEXT');
  ensureColumn(db, 'custom_columns', 'kind', "kind TEXT NOT NULL DEFAULT 'custom'");
  ensureColumn(db, 'custom_columns', 'enabled', 'enabled INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'custom_columns', 'deletable', 'deletable INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'custom_columns', 'icon', 'icon TEXT');
}

function hasStoredOptions(json: unknown): boolean {
  if (typeof json !== 'string' || !json) return false;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.length > 0;
  } catch {
    return false;
  }
}

/** Missing built-ins inserted; a built-in whose options were wiped gets the defaults back (TTU-02). */
function ensureBuiltinColumns(db: Database): void {
  const find = db.prepare('SELECT id, options FROM custom_columns WHERE key = ? AND deleted_at IS NULL LIMIT 1');
  const ins = db.prepare(
    `INSERT INTO custom_columns (name, type, scope, project_id, options, key, kind, enabled, deletable, sort_order,
                                 created_at, updated_at)
     VALUES (@name, @type, 'global', NULL, @options, @key, 'builtin', @enabled, @deletable, @sort_order,
             datetime('now', 'localtime'), datetime('now', 'localtime'))`,
  );
  const repair = db.prepare("UPDATE custom_columns SET options = ?, updated_at = datetime('now', 'localtime') WHERE id = ?");
  transaction(db, () => {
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
  })();
}

/** Every task deeper than one level lifted to its root, to a fixpoint (bounded against cycles). */
function flattenDeepSubtasks(db: Database): void {
  const lift = db.prepare(`
    UPDATE tasks SET parent_id = (SELECT p.parent_id FROM tasks p WHERE p.id = tasks.parent_id)
    WHERE parent_id IS NOT NULL
      AND (SELECT p.parent_id FROM tasks p WHERE p.id = tasks.parent_id) IS NOT NULL`);
  transaction(db, () => {
    for (let pass = 0; pass < 100; pass++) {
      if (Number(lift.run().changes) === 0) return;
    }
    console.warn('Unteraufgaben-Migration abgebrochen: Zyklus in tasks.parent_id?');
  })();
}

/** A table rebuild: the parent CHECK cannot be ALTERed. `foreign_keys` toggles outside a transaction. */
function rebuild(db: Database, sql: string): void {
  pragma(db, 'foreign_keys = OFF');
  transaction(db, () => db.exec(sql))();
  pragma(db, 'foreign_keys = ON');
}

/** Season-wide ("Festival") todos: tasks' parent CHECK `= 1` relaxed to `<= 1`. */
function migrateTasksAllowGeneral(db: Database): void {
  const sql = tableSql(db, 'tasks');
  if (!sql || sql.includes('<= 1')) return;
  rebuild(
    db,
    `CREATE TABLE tasks_new (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id     INTEGER REFERENCES artists(id),
        project_id    INTEGER REFERENCES projects(id),
        title         TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'new',
        priority      TEXT NOT NULL DEFAULT 'mittel',
        due_date      TEXT,
        comment       TEXT,
        custom_values TEXT NOT NULL DEFAULT '{}',
        erledigt_am   TEXT,
        sort_order    INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at    TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
      );
      INSERT INTO tasks_new SELECT
        id, artist_id, project_id, title, status, priority, due_date, comment,
        custom_values, erledigt_am, sort_order, created_at, updated_at, deleted_at
      FROM tasks;
      DROP TABLE tasks;
      ALTER TABLE tasks_new RENAME TO tasks;
      CREATE INDEX IF NOT EXISTS idx_tasks_artist  ON tasks(artist_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_sort    ON tasks(status, priority, due_date);`,
  );
}

/** Date-less ("Datum offen") events: NOT NULL dropped from start_at. */
function migrateEventsOptionalStart(db: Database): void {
  const sql = tableSql(db, 'events');
  if (!sql || !/start_at\s+TEXT\s+NOT\s+NULL/.test(sql)) return;
  rebuild(
    db,
    `CREATE TABLE events_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        type       TEXT NOT NULL,
        title      TEXT NOT NULL,
        start_at   TEXT,
        end_at     TEXT,
        all_day    INTEGER NOT NULL DEFAULT 0,
        location   TEXT,
        notes      TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) = 1)
      );
      INSERT INTO events_new SELECT
        id, artist_id, project_id, type, title, start_at, end_at, all_day,
        location, notes, sort_order, created_at, updated_at, deleted_at
      FROM events;
      DROP TABLE events;
      ALTER TABLE events_new RENAME TO events;
      CREATE INDEX IF NOT EXISTS idx_events_artist  ON events(artist_id);
      CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id);
      CREATE INDEX IF NOT EXISTS idx_events_start   ON events(start_at);`,
  );
}

/** projects.notes folded into description, then dropped. */
function migrateProjectsMergeNotes(db: Database): void {
  const have = new Set((db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name));
  if (!have.has('notes')) return;
  db.exec(`
    UPDATE projects SET description =
      CASE WHEN description IS NOT NULL AND description != ''
           THEN description || char(10) || char(10) || notes
           ELSE notes END
    WHERE notes IS NOT NULL AND notes != '';
    ALTER TABLE projects DROP COLUMN notes;
  `);
}

/** section_id as the fifth exclusive link parent (WP-S). */
function migrateLinksSectionParent(db: Database): void {
  const sql = tableSql(db, 'links');
  if (!sql || sql.includes('section_id')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_links_section ON links(section_id)');
    return;
  }
  rebuild(
    db,
    `CREATE TABLE links_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        event_id   INTEGER REFERENCES events(id),
        task_id    INTEGER REFERENCES tasks(id),
        section_id INTEGER REFERENCES custom_sections(id),
        label      TEXT NOT NULL,
        url        TEXT,
        color      TEXT,
        category   TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) + (event_id IS NOT NULL) + (task_id IS NOT NULL) + (section_id IS NOT NULL) = 1)
      );
      INSERT INTO links_new (id, artist_id, project_id, event_id, task_id, label, url, color, category,
                             sort_order, created_at, updated_at, deleted_at)
        SELECT id, artist_id, project_id, event_id, task_id, label, url, color, category,
               sort_order, created_at, updated_at, deleted_at
        FROM links;
      DROP TABLE links;
      ALTER TABLE links_new RENAME TO links;
      CREATE INDEX IF NOT EXISTS idx_links_parents ON links(artist_id, project_id, event_id, task_id);
      CREATE INDEX IF NOT EXISTS idx_links_section ON links(section_id);`,
  );
}

const CONTACTS_V1 = `CREATE TABLE contacts_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        role       TEXT,
        name       TEXT NOT NULL,
        email      TEXT,
        phone      TEXT,
        notes      TEXT,
        color      TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
      );
      INSERT INTO contacts_new SELECT
        id, artist_id, project_id, role, name, email, phone, notes, color,
        sort_order, created_at, updated_at, deleted_at
      FROM contacts;
      DROP TABLE contacts;
      ALTER TABLE contacts_new RENAME TO contacts;
      CREATE INDEX IF NOT EXISTS idx_contacts_artist  ON contacts(artist_id);
      CREATE INDEX IF NOT EXISTS idx_contacts_project ON contacts(project_id);`;

const EVENTS_V1 = `CREATE TABLE events_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        type       TEXT NOT NULL,
        title      TEXT NOT NULL,
        start_at   TEXT,
        end_at     TEXT,
        all_day    INTEGER NOT NULL DEFAULT 0,
        location   TEXT,
        notes      TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) <= 1)
      );
      INSERT INTO events_new SELECT
        id, artist_id, project_id, type, title, start_at, end_at, all_day, location, notes,
        sort_order, created_at, updated_at, deleted_at
      FROM events;
      DROP TABLE events;
      ALTER TABLE events_new RENAME TO events;
      CREATE INDEX IF NOT EXISTS idx_events_artist  ON events(artist_id);
      CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id);
      CREATE INDEX IF NOT EXISTS idx_events_start   ON events(start_at);`;

const LINKS_V1 = `CREATE TABLE links_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        event_id   INTEGER REFERENCES events(id),
        task_id    INTEGER REFERENCES tasks(id),
        section_id INTEGER REFERENCES custom_sections(id),
        label      TEXT NOT NULL,
        url        TEXT,
        color      TEXT,
        category   TEXT,
        notes      TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at TEXT,
        CHECK ((artist_id IS NOT NULL) + (project_id IS NOT NULL) + (event_id IS NOT NULL) + (task_id IS NOT NULL) + (section_id IS NOT NULL) <= 1)
      );
      INSERT INTO links_new SELECT
        id, artist_id, project_id, event_id, task_id, section_id, label, url, color, category,
        notes, sort_order, created_at, updated_at, deleted_at
      FROM links;
      DROP TABLE links;
      ALTER TABLE links_new RENAME TO links;
      CREATE INDEX IF NOT EXISTS idx_links_parents ON links(artist_id, project_id, event_id, task_id);
      CREATE INDEX IF NOT EXISTS idx_links_section ON links(section_id);`;

/** Season-level rows (WP-47): the parent CHECK `= 1` relaxed to `<= 1`. */
function relaxParentCheck(db: Database, table: string, sql: string): void {
  const current = tableSql(db, table);
  if (!current || current.includes('<= 1')) return;
  rebuild(db, sql);
}

/**
 * custom_columns gains the artist scope and the CHECK tying scope to its parent (WP-51). Mismatched
 * pairs are normalised first — the scope is authoritative, a scope without its parent falls back
 * to global — or the rebuild would fail the CHECK.
 */
function migrateColumnsArtistScope(db: Database): void {
  ensureColumn(db, 'custom_columns', 'artist_id', 'artist_id INTEGER REFERENCES artists(id)');
  const sql = tableSql(db, 'custom_columns');
  if (!sql || sql.includes("scope = 'artist'")) return;
  db.exec(`
    UPDATE custom_columns SET project_id = NULL WHERE scope <> 'project' AND project_id IS NOT NULL;
    UPDATE custom_columns SET artist_id  = NULL WHERE scope <> 'artist'  AND artist_id  IS NOT NULL;
    UPDATE custom_columns SET scope = 'global'
     WHERE scope NOT IN ('global', 'artist', 'project')
        OR (scope = 'project' AND project_id IS NULL)
        OR (scope = 'artist'  AND artist_id  IS NULL)
  `);
  rebuild(
    db,
    `CREATE TABLE custom_columns_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT NOT NULL,
        type       TEXT NOT NULL,
        scope      TEXT NOT NULL DEFAULT 'global',
        artist_id  INTEGER REFERENCES artists(id),
        project_id INTEGER REFERENCES projects(id),
        options    TEXT,
        icon       TEXT,
        key        TEXT,
        kind       TEXT NOT NULL DEFAULT 'custom',
        enabled    INTEGER NOT NULL DEFAULT 1,
        deletable  INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        deleted_at TEXT,
        CHECK ((scope = 'global'  AND artist_id IS NULL     AND project_id IS NULL)
            OR (scope = 'artist'  AND artist_id IS NOT NULL AND project_id IS NULL)
            OR (scope = 'project' AND project_id IS NOT NULL AND artist_id IS NULL))
      );
      INSERT INTO custom_columns_new SELECT
        id, name, type, scope, artist_id, project_id, options, icon, key, kind, enabled,
        deletable, sort_order, created_at, updated_at, deleted_at
      FROM custom_columns;
      DROP TABLE custom_columns;
      ALTER TABLE custom_columns_new RENAME TO custom_columns;`,
  );
}
