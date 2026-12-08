import type { Bereich } from './lib/bereiche';

/**
 * Generation 2 of the season database (core v2): a typed page tree instead of artists/projects.
 * Pure constants — `db.ts` creates fresh files from it and `legacy/convertV2.ts` builds the same
 * tables when it converts a generation-1 file, so both paths end in one schema.
 *
 * Every item table carries `page_id` (the one owner) and a nullable `bereich_key`: NULL, or a key
 * the page's layout does not hold, places the item in the page's first Bereich of its kind — a
 * read-time safety net only; every write stores the key (`pinKeys`).
 * `del_batch` ties a soft-deleted row to the `trash_batches` row of the action that trashed it.
 */
export const SCHEMA_V2 = /* sql */ `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT,
  -- The settings generation is MAX(rev) over the rows (WP-R5).
  rev   INTEGER NOT NULL DEFAULT 0
);

-- One row per user action that trashed something; its rows carry del_batch. reason 'moved-out' is
-- the source side of a cross-season move.
CREATE TABLE IF NOT EXISTS trash_batches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  root_table TEXT NOT NULL,
  root_id    INTEGER NOT NULL,
  reason     TEXT NOT NULL DEFAULT 'delete' CHECK (reason IN ('delete', 'moved-out')),
  note       TEXT,
  -- 0: never purged automatically, stays until deleted by hand. Only the conversion writes it, for
  -- what generation 1 kept indefinitely (a trashed owner something live still pointed at).
  expires    INTEGER NOT NULL DEFAULT 1 CHECK (expires IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- Inverses of cross-season transfers, keyed by the token the client's undo sends back.
CREATE TABLE IF NOT EXISTS undo_journal (
  token   TEXT PRIMARY KEY,
  at      TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  inverse TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_types (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Stable across seasons (C8): built-ins 'festival', 'kuenstler', 'projekt'; user types random.
  key        TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  plural     TEXT NOT NULL,
  icon       TEXT,
  color      TEXT NOT NULL,
  template   TEXT NOT NULL DEFAULT '[]',
  builtin    INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS pages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type_id    INTEGER NOT NULL REFERENCES page_types(id),
  parent_id  INTEGER REFERENCES pages(id),
  sort_order INTEGER NOT NULL DEFAULT 0,
  name       TEXT NOT NULL,
  code       TEXT,
  status     TEXT,
  color      TEXT,
  icon       TEXT,
  image      TEXT,
  notes      TEXT,
  -- Bereich JSON (lib/bereiche.ts); NULL = follows the type's template.
  layout     TEXT,
  -- Provenance of a converted page: 'season' | 'artist:<id>' | 'project:<id>'; legacy URLs resolve by it.
  origin     TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  del_batch  INTEGER REFERENCES trash_batches(id)
);
-- Exactly one root per season.
CREATE UNIQUE INDEX IF NOT EXISTS idx_pages_root ON pages((parent_id IS NULL)) WHERE parent_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_pages_parent ON pages(parent_id);
CREATE INDEX IF NOT EXISTS idx_pages_batch  ON pages(del_batch);

-- „Erscheint auch hier": page_id is additionally shown under under_id. Not soft-deleted — hidden
-- while either end is trashed.
CREATE TABLE IF NOT EXISTS page_refs (
  page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  under_id   INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  PRIMARY KEY (page_id, under_id),
  CHECK (page_id <> under_id)
);
CREATE INDEX IF NOT EXISTS idx_page_refs_under ON page_refs(under_id);

-- The content of a named text Bereich (Notiz); the Bereich's title lives in the layout.
CREATE TABLE IF NOT EXISTS texts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id     INTEGER NOT NULL REFERENCES pages(id),
  bereich_key TEXT NOT NULL,
  body        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at  TEXT,
  del_batch   INTEGER REFERENCES trash_batches(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_texts_live_key ON texts(page_id, bereich_key) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_texts_batch ON texts(del_batch);

CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id       INTEGER NOT NULL REFERENCES pages(id),
  bereich_key   TEXT,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'new',
  -- Only reached by writers that omit priority; the composer sends the middle configured option (TTU-11).
  priority      TEXT NOT NULL DEFAULT 'mittel',
  due_date      TEXT,
  comment       TEXT,
  color         TEXT,
  custom_values TEXT NOT NULL DEFAULT '{}',
  erledigt_am   TEXT,
  -- At most two levels; a subtask carries its parent's page_id and bereich_key.
  parent_id     INTEGER REFERENCES tasks(id),
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at    TEXT,
  del_batch     INTEGER REFERENCES trash_batches(id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_page   ON tasks(page_id, bereich_key);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_sort   ON tasks(status, priority, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_batch  ON tasks(del_batch);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id     INTEGER NOT NULL REFERENCES pages(id),
  bereich_key TEXT,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  start_at    TEXT,
  end_at      TEXT,
  all_day     INTEGER NOT NULL DEFAULT 0,
  location    TEXT,
  notes       TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at  TEXT,
  del_batch   INTEGER REFERENCES trash_batches(id)
);
CREATE INDEX IF NOT EXISTS idx_events_page  ON events(page_id, bereich_key);
CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_at);
CREATE INDEX IF NOT EXISTS idx_events_batch ON events(del_batch);

CREATE TABLE IF NOT EXISTS contacts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id     INTEGER NOT NULL REFERENCES pages(id),
  bereich_key TEXT,
  role        TEXT,
  name        TEXT NOT NULL,
  email       TEXT,
  phone       TEXT,
  notes       TEXT,
  color       TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at  TEXT,
  del_batch   INTEGER REFERENCES trash_batches(id)
);
CREATE INDEX IF NOT EXISTS idx_contacts_page  ON contacts(page_id, bereich_key);
CREATE INDEX IF NOT EXISTS idx_contacts_batch ON contacts(del_batch);

CREATE TABLE IF NOT EXISTS links (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id     INTEGER NOT NULL REFERENCES pages(id),
  bereich_key TEXT,
  label       TEXT NOT NULL,
  url         TEXT,
  color       TEXT,
  category    TEXT,
  notes       TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at  TEXT,
  del_batch   INTEGER REFERENCES trash_batches(id)
);
CREATE INDEX IF NOT EXISTS idx_links_page  ON links(page_id, bereich_key);
CREATE INDEX IF NOT EXISTS idx_links_batch ON links(del_batch);

-- Every task column, season-wide. Built-ins bind to task fields by key; customs bind to
-- tasks.custom_values by id and get a random key so a season copy can match them (C8).
CREATE TABLE IF NOT EXISTS custom_columns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  options    TEXT,
  icon       TEXT,
  key        TEXT NOT NULL DEFAULT ('c' || lower(hex(randomblob(5)))),
  kind       TEXT NOT NULL DEFAULT 'custom',
  enabled    INTEGER NOT NULL DEFAULT 1,
  deletable  INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT,
  del_batch  INTEGER REFERENCES trash_batches(id)
);

-- Images pasted into flowing text (WP-37), addressed by content token. Deliberately outside every
-- cascade: a reference lives inside a TEXT column no foreign key describes.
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
`;

/** The tables a generation-2 file has and a generation-1 file lacks — the shape test. */
export const V2_MARKER_TABLE = 'pages';

export interface BuiltinType {
  key: 'festival' | 'kuenstler' | 'projekt';
  name: string;
  plural: string;
  icon: string;
  color: string;
  sort_order: number;
}

/** Icons and colours from the round-2 mockup; names are what a fresh season starts with. */
export const BUILTIN_TYPES: readonly BuiltinType[] = [
  { key: 'festival', name: 'Festival', plural: 'Festivals', icon: '🎪', color: '#be123c', sort_order: 0 },
  { key: 'kuenstler', name: 'Künstler', plural: 'Künstler', icon: '🎤', color: '#2563eb', sort_order: 1 },
  { key: 'projekt', name: 'Projekt', plural: 'Projekte', icon: '📋', color: '#059669', sort_order: 2 },
];

/**
 * The built-in types' templates — the round-2 mockup's (SPEC §7, Option C), with long content
 * (Aufgaben, Notizen) at full width, the short lists sharing rows, and Künstler keeping v1's Termine
 * roll-up (both decided 2026-12-08). A fresh season starts with them, and a converted season moves
 * onto them too (`legacy/cutover.ts`), its Projekt text slot named after the season's recurring
 * text instead of „Notizen".
 */
export function defaultTemplate(type: BuiltinType['key']): Bereich[] {
  switch (type) {
    case 'festival':
      return [
        { key: 'aufmerksamkeit', kind: 'aufmerksamkeit', x: 0, w: 7, y: 0, config: { rollup: true } },
        { key: 'termine', kind: 'termine', x: 7, w: 5, y: 1, h: 468, title: 'Nächste Termine', config: { rollup: true } },
        { key: 'links', kind: 'links', x: 0, w: 7, y: 2, title: 'Dokumente' },
        { key: 'kuenstler', kind: 'unterseiten', x: 0, w: 12, y: 3, config: { rollup: true, typeFilter: ['kuenstler'] } },
        { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 12, y: 4, title: 'Festival-Aufgaben' },
      ];
    case 'kuenstler':
      return [
        { key: 'projekte', kind: 'unterseiten', x: 0, w: 12, y: 0, title: 'Projekte', config: { typeFilter: ['projekt'] } },
        { key: 'termine', kind: 'termine', x: 0, w: 6, y: 1, config: { rollup: true } },
        { key: 'kontakte', kind: 'kontakte', x: 6, w: 6, y: 2 },
        { key: 'links', kind: 'links', x: 6, w: 6, y: 3, title: 'Dokumente' },
        { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 12, y: 4 },
      ];
    case 'projekt':
      return [
        { key: 'notiz1', kind: 'notiz', x: 0, w: 12, y: 0, title: 'Notizen' },
        { key: 'termine', kind: 'termine', x: 0, w: 6, y: 1 },
        { key: 'kontakte', kind: 'kontakte', x: 6, w: 6, y: 2 },
        { key: 'links', kind: 'links', x: 6, w: 6, y: 3, title: 'Dokumente' },
        { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 12, y: 4 },
      ];
  }
}

/** Settings keys generation 2 no longer reads (SPEC §1); `project_statuses` became `page_statuses`. */
export const SETTINGS_REMOVED_IN_V2 = [
  'artist_layout',
  'project_layout',
  'dashboard_layout',
  'artist_layout_saved',
  'project_layout_saved',
  'project_statuses',
  'event_window_days',
] as const;
