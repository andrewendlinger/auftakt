import { parse } from 'csv-parse/sync';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pragma, transaction, type Database, type SqlValue } from './lib/sqlite';
import {
  getDb,
  setSetting,
  getSetting,
  ensureBuiltinColumns,
  DEFAULT_EVENT_TYPES,
  DEFAULT_PAGE_STATUSES,
} from './db';
import { localStamp } from '../../shared/time';
import { DELETE_ORDER } from './lib/cascade';
import { ensureVisible } from './lib/pages';

const here = dirname(fileURLToPath(import.meta.url));

/** Import folder: AUFTAKT_IMPORT_DIR env, else <repo>/files. */
function importDir(): string {
  if (process.env.AUFTAKT_IMPORT_DIR && process.env.AUFTAKT_IMPORT_DIR.trim() !== '') {
    return process.env.AUFTAKT_IMPORT_DIR;
  }
  return resolve(here, '../../files');
}

type Row = Record<string, string>;

/**
 * The only file names the importer reads. Branch selection has to agree with this list rather
 * than with "anything ending in .csv": an import dir holding only differently-named exports
 * (singular `artist.csv`, a Notion export, `Aufgaben.csv`) used to take the CSV branch, wipe
 * the database and insert nothing (SDB-03).
 */
const CSV_FILES = ['artists.csv', 'projects.csv', 'contacts.csv', 'events.csv', 'tasks.csv', 'links.csv'];

function readCsv(dir: string, file: string): Row[] {
  const path = join(dir, file);
  if (!existsSync(path)) return [];
  const content = readFileSync(path, 'utf8');
  return parse(content, { columns: true, skip_empty_lines: true, bom: true, trim: true }) as Row[];
}

/** '' → null; otherwise the trimmed string. */
function nn(v: string | undefined): string | null {
  if (v === undefined) return null;
  const t = v.trim();
  return t === '' ? null : t;
}

/**
 * Map legacy German project statuses in the CSVs onto the current 3-state default
 * (Not Started / In Progress / Done). Only `aktiv` occurs in the sample data; any
 * other value is passed through unchanged.
 */
function mapProjectStatus(v: string | null): string | null {
  return v === 'aktiv' ? 'In Progress' : v;
}

/**
 * Problems found while reading the CSVs, collected rather than thrown one at a time so a bad
 * file can be fixed in one pass. They are reported before the transaction opens, so a
 * malformed cell never reaches the database at all.
 */
type Problems = string[];

/** `index` is the 0-based data row; CSV line numbers count the header and start at 1. */
function problem(p: Problems, file: string, index: number, message: string): void {
  p.push(`${file} line ${index + 2}: ${message}`);
}

function throwProblems(p: Problems): void {
  if (p.length === 0) return;
  throw new Error(`${p.length} problem(s) in the import CSVs:\n  ${p.join('\n  ')}`);
}

/**
 * Optional integer FK: an empty cell is a legitimate NULL, anything non-numeric is not.
 * Number() used to take both — it turns '' into 0 and a missing column into NaN (SDB-04).
 */
function optId(p: Problems, file: string, index: number, field: string, v: string | undefined): number | null {
  const s = nn(v);
  if (s === null) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) {
    problem(p, file, index, `${field} "${s}" is not a positive whole number`);
    return null;
  }
  return n;
}

/**
 * Required NOT NULL text cell. Binding it straight from the CSV meant a blank name/title/label
 * bound null and raised "NOT NULL constraint failed" mid-insert (SDB-05).
 */
function reqText(p: Problems, file: string, index: number, field: string, v: string | undefined): string {
  const s = nn(v);
  if (s === null) {
    problem(p, file, index, `${field} is empty`);
    return ''; // never inserted: throwProblems() runs before anything is written
  }
  return s;
}

/**
 * contacts, events and links each carry a CHECK demanding exactly one parent (tasks are the
 * exception, relaxed to <= 1 for season-wide todos). A legacy festival-wide row with every
 * parent column blank binds all-null, sums to 0 and fails the CHECK mid-insert (SDB-06).
 */
function requireOneParent(p: Problems, file: string, index: number, parents: Record<string, number | null>): void {
  const columns = Object.keys(parents);
  const set = columns.filter((c) => parents[c] != null);
  if (set.length === 1) return;
  problem(
    p,
    file,
    index,
    set.length === 0
      ? `no parent set — exactly one of ${columns.join(', ')} is required`
      : `${set.join(' and ')} are set — exactly one of ${columns.join(', ')} is allowed`,
  );
}

/** Required integer id or FK — an empty cell is a problem, not a 0. */
function reqId(p: Problems, file: string, index: number, field: string, v: string | undefined): number {
  if (nn(v) === null) {
    problem(p, file, index, `${field} is empty`);
    return 0; // never inserted: throwProblems() runs before anything is written
  }
  return optId(p, file, index, field, v) ?? 0;
}

/** A value like "2026-08-31" is date-only (all-day); "2026-09-04 22:00" is timed. */
function isDateOnly(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
}

/** Normalise a datetime cell to ISO local: "2026-09-04 22:00" → "2026-09-04T22:00". */
function toIsoLocal(v: string): string {
  return v.trim().replace(' ', 'T');
}

/**
 * Wipe every seeded data table (settings and page types deliberately survive). The table list is
 * DELETE_ORDER from lib/cascade.ts — the tables the trash and the purge walk — so a table added
 * there can never be forgotten here. The root page stays: it is the season itself, and its
 * Übersicht arrangement survives a re-seed the way settings do.
 *
 * Deliberately NOT its own transaction: it must run inside main()'s, under
 * `defer_foreign_keys = ON`. Committing the wipe separately from the insert is what used to
 * leave a real database empty when a single CSV row failed (SDB-01).
 */
function clearTables(db: Database): void {
  for (const t of DELETE_ORDER) {
    db.prepare(t === 'pages' ? 'DELETE FROM pages WHERE parent_id IS NOT NULL' : `DELETE FROM ${t}`).run();
  }
  // Rows nothing refers to once the content is gone: references, Papierkorb batches, undo tokens.
  for (const t of ['page_refs', 'trash_batches', 'undo_journal']) db.prepare(`DELETE FROM ${t}`).run();
  // Pages keep counting: the root holds an id the new pages must not reuse.
  const reset = [...DELETE_ORDER.filter((t) => t !== 'pages'), 'trash_batches'];
  db.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${reset.map(() => '?').join(',')})`).run(...reset);
}

type ArtistIns = {
  id: number;
  name: string;
  color: string | null;
  notes: string | null;
  sort_order: number;
};
type ProjectIns = {
  id: number;
  artist_id: number;
  code: string;
  name: string;
  status: string | null;
  description: string | null;
  color: string | null;
  sort_order: number;
};
type ContactIns = {
  id: number;
  artist_id: number | null;
  project_id: number | null;
  role: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  notes: string | null;
  sort_order: number;
};
type EventIns = {
  id: number;
  artist_id: number | null;
  project_id: number | null;
  type: string;
  title: string;
  start_at: string | null;
  end_at: string | null;
  all_day: number;
  location: string | null;
  notes: string | null;
  sort_order: number;
};
type TaskIns = {
  id: number;
  artist_id: number | null;
  project_id: number | null;
  title: string;
  status: string;
  priority: string;
  due_date: string | null;
  comment: string | null;
  erledigt_am: string | null;
  sort_order: number;
};
type LinkIns = {
  id: number;
  artist_id: number | null;
  project_id: number | null;
  event_id: number | null;
  task_id: number | null;
  label: string;
  url: string | null;
  sort_order: number;
};

interface SeedData {
  artists: ArtistIns[];
  projects: ProjectIns[];
  contacts: ContactIns[];
  events: EventIns[];
  tasks: TaskIns[];
  links: LinkIns[];
  /** Event types found in the data, absorbed into the editable list after the insert. */
  eventTypes: Set<string>;
}

/**
 * Parse, validate and map every CSV into rows ready to bind. Deliberately runs BEFORE the
 * transaction opens: a malformed cell is reported without the database being touched at all,
 * rather than surfacing as a constraint failure halfway through the insert (SDB-04).
 */
function readSeedData(dir: string): SeedData {
  // Naive local, SQLite space format — the one convention (shared/time.ts). An ISO string was
  // both UTC and 'T'-separated, and the archive filter string-compares erledigt_am against
  // datetime(), where 'T' sorts after ' ' — so a seeded done task lingered in the live views up
  // to a day past its archive point (SDB-07, re-introducing SRV-08).
  const now = localStamp();
  const p: Problems = [];
  const eventTypes = new Set<string>();

  const rawArtists = readCsv(dir, 'artists.csv');
  const rawProjects = readCsv(dir, 'projects.csv');
  const rawContacts = readCsv(dir, 'contacts.csv');
  const rawEvents = readCsv(dir, 'events.csv');
  const rawTasks = readCsv(dir, 'tasks.csv');
  const rawLinks = readCsv(dir, 'links.csv');

  // A CSV set that parses to nothing would replace the database with an empty one and still
  // report "Seed complete" (SDB-03) — an empty import dir is what the sample branch is for.
  const total =
    rawArtists.length + rawProjects.length + rawContacts.length + rawEvents.length + rawTasks.length + rawLinks.length;
  if (total === 0) {
    throw new Error(`The CSVs in ${dir} hold no rows — refusing to replace the database with an empty one.`);
  }

  const artists: ArtistIns[] = rawArtists.map((r, i) => ({
    id: reqId(p, 'artists.csv', i, 'id', r.id),
    name: reqText(p, 'artists.csv', i, 'name', r.name),
    color: nn(r.color), // NULL => the Künstler type's colour
    notes: nn(r.notes),
    sort_order: i,
  }));

  const projects: ProjectIns[] = rawProjects.map((r, i) => {
    // Legacy CSVs carry description AND notes; the schema keeps one field, so merge.
    const description = nn(r.description);
    const notes = nn(r.notes);
    return {
      id: reqId(p, 'projects.csv', i, 'id', r.id),
      artist_id: reqId(p, 'projects.csv', i, 'artist_id', r.artist_id),
      code: reqText(p, 'projects.csv', i, 'code', r.code),
      name: reqText(p, 'projects.csv', i, 'name', r.name),
      status: mapProjectStatus(nn(r.status)),
      description: description && notes ? `${description}\n\n${notes}` : (description ?? notes),
      color: nn(r.color), // NULL => auto-derived shade at render time
      sort_order: i,
    };
  });

  const contacts: ContactIns[] = rawContacts.map((r, i) => {
    const artist_id = optId(p, 'contacts.csv', i, 'artist_id', r.artist_id);
    const project_id = optId(p, 'contacts.csv', i, 'project_id', r.project_id);
    requireOneParent(p, 'contacts.csv', i, { artist_id, project_id });
    return {
      id: reqId(p, 'contacts.csv', i, 'id', r.id),
      artist_id,
      project_id,
      role: nn(r.role),
      name: reqText(p, 'contacts.csv', i, 'name', r.name),
      email: nn(r.email),
      phone: nn(r.phone),
      notes: nn(r.notes),
      sort_order: i,
    };
  });

  const events: EventIns[] = rawEvents.map((r, i) => {
    const startRaw = r.start ?? '';
    const endRaw = nn(r.end);
    const allDay = isDateOnly(startRaw) ? 1 : 0;
    const eventType = nn(r.type);
    if (eventType) eventTypes.add(eventType);
    const artist_id = optId(p, 'events.csv', i, 'artist_id', r.artist_id);
    const project_id = optId(p, 'events.csv', i, 'project_id', r.project_id);
    requireOneParent(p, 'events.csv', i, { artist_id, project_id });
    return {
      id: reqId(p, 'events.csv', i, 'id', r.id),
      artist_id,
      project_id,
      type: eventType ?? 'Termin',
      title: reqText(p, 'events.csv', i, 'title', r.title),
      start_at: startRaw.trim() === '' ? null : allDay ? startRaw.trim() : toIsoLocal(startRaw), // NULL = "Datum offen" (TBD)
      end_at: endRaw === null ? null : allDay ? endRaw : toIsoLocal(endRaw),
      all_day: allDay,
      location: nn(r.location),
      notes: nn(r.notes),
      sort_order: i,
    };
  });

  const tasks: TaskIns[] = rawTasks.map((r, i) => {
    // Map the legacy CSV status (offen/erledigt) to the New/Active/Done model. A missing cell
    // is not "offen": it means the export never said, so it takes the schema default 'new'
    // (Not Started) rather than landing in In Progress (SDB-11).
    const rawStatus = nn(r.status);
    const status =
      rawStatus === null ? 'new' : rawStatus === 'erledigt' ? 'done' : rawStatus === 'offen' ? 'active' : rawStatus;
    // Confirmed decision: completed tasks with no completion date get erledigt_am = seed date.
    const erledigt_am = status === 'done' ? now : null;
    return {
      id: reqId(p, 'tasks.csv', i, 'id', r.id),
      artist_id: optId(p, 'tasks.csv', i, 'artist_id', r.artist_id),
      project_id: optId(p, 'tasks.csv', i, 'project_id', r.project_id),
      title: reqText(p, 'tasks.csv', i, 'title', r.title),
      status,
      priority: nn(r.priority) ?? 'mittel',
      due_date: nn(r.due_date),
      comment: nn(r.comment),
      erledigt_am,
      sort_order: i,
    };
  });

  const links: LinkIns[] = rawLinks.map((r, i) => {
    const artist_id = optId(p, 'links.csv', i, 'artist_id', r.artist_id);
    const project_id = optId(p, 'links.csv', i, 'project_id', r.project_id);
    const event_id = optId(p, 'links.csv', i, 'event_id', r.event_id);
    const task_id = optId(p, 'links.csv', i, 'task_id', r.task_id);
    // section_id is the fifth parent in the CHECK, but the importer cannot express widgets.
    requireOneParent(p, 'links.csv', i, { artist_id, project_id, event_id, task_id });
    return {
      id: reqId(p, 'links.csv', i, 'id', r.id),
      artist_id,
      project_id,
      event_id,
      task_id,
      label: reqText(p, 'links.csv', i, 'label', r.label),
      url: nn(r.url), // label-only placeholders keep url = NULL
      sort_order: i,
    };
  });

  // Every parent id has to name a row of the CSVs: the pages are built from them, so a dangling one
  // has no page to land on (in generation 1 the deferred FK check refused it at COMMIT).
  const known = (rows: Array<{ id: number }>, file: string): Set<number> => {
    const seen = new Set<number>();
    rows.forEach((r, i) => {
      if (seen.has(r.id)) problem(p, file, i, `id ${r.id} appears twice`);
      seen.add(r.id);
    });
    return seen;
  };
  const ids: Record<string, Set<number>> = {
    artist_id: known(artists, 'artists.csv'),
    project_id: known(projects, 'projects.csv'),
    event_id: known(events, 'events.csv'),
    task_id: known(tasks, 'tasks.csv'),
  };
  const dangling = (file: string, rows: ReadonlyArray<Partial<Record<string, unknown>>>): void => {
    rows.forEach((r, i) => {
      for (const [field, set] of Object.entries(ids)) {
        const v = r[field];
        if (typeof v === 'number' && v > 0 && !set.has(v)) problem(p, file, i, `${field} ${v} names no row of its CSV`);
      }
    });
  };
  dangling('projects.csv', projects);
  dangling('contacts.csv', contacts);
  dangling('events.csv', events);
  dangling('tasks.csv', tasks);
  dangling('links.csv', links);

  throwProblems(p);
  return { artists, projects, contacts, events, tasks, links, eventTypes };
}

/**
 * Insert pre-validated rows onto the page tree: each artist a Künstler page under the root, each
 * project a Projekt page under its artist's, and every contact, event, task and link on the page
 * of its parent — a task with neither on the root, as a season-wide Festival todo. A link to an
 * event or a task lands on that row's page (generation 2 has no item-attached links). Items keep
 * their CSV ids; pages get fresh ones, since the root already holds one. Must run inside main()'s
 * transaction.
 *
 * Every statement stamps created_at/updated_at rather than leaving them to the column DEFAULT, so a
 * seeded row carries the naive-local stamp whatever the file's history (FIX-06).
 */
function insertSeedData(db: Database, data: SeedData): void {
  const STAMPS = "datetime('now', 'localtime'), datetime('now', 'localtime')";
  const root = (db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get() as { id: number }).id;
  const typeId = (key: string): number =>
    (db.prepare('SELECT id FROM page_types WHERE key = ?').get(key) as { id: number }).id;
  const insPage = db.prepare(
    `INSERT INTO pages (type_id, parent_id, sort_order, name, code, status, color, notes, created_at, updated_at)
     VALUES (@type_id, @parent_id, @sort_order, @name, @code, @status, @color, @notes, ${STAMPS})`,
  );
  const page = (row: Record<string, SqlValue>): number => Number(insPage.run(row).lastInsertRowid);

  const artistPage = new Map<number, number>();
  for (const a of data.artists) {
    artistPage.set(
      a.id,
      page({ type_id: typeId('kuenstler'), parent_id: root, sort_order: a.sort_order, name: a.name, code: null, status: null, color: a.color, notes: a.notes }),
    );
  }
  const projectPage = new Map<number, number>();
  for (const p of data.projects) {
    projectPage.set(
      p.id,
      page({
        type_id: typeId('projekt'),
        parent_id: artistPage.get(p.artist_id)!,
        sort_order: p.sort_order,
        name: p.name,
        code: p.code,
        status: p.status,
        color: p.color,
        notes: p.description,
      }),
    );
  }
  const owner = (r: { artist_id: number | null; project_id: number | null }): number =>
    r.project_id !== null ? projectPage.get(r.project_id)! : r.artist_id !== null ? artistPage.get(r.artist_id)! : root;

  const insContact = db.prepare(
    `INSERT INTO contacts (id, page_id, role, name, email, phone, notes, sort_order, created_at, updated_at)
     VALUES (@id, @page_id, @role, @name, @email, @phone, @notes, @sort_order, ${STAMPS})`,
  );
  const insEvent = db.prepare(
    `INSERT INTO events (id, page_id, type, title, start_at, end_at, all_day, location, notes, sort_order, created_at, updated_at)
     VALUES (@id, @page_id, @type, @title, @start_at, @end_at, @all_day, @location, @notes, @sort_order, ${STAMPS})`,
  );
  const insTask = db.prepare(
    `INSERT INTO tasks (id, page_id, title, status, priority, due_date, comment, custom_values, erledigt_am, sort_order, created_at, updated_at)
     VALUES (@id, @page_id, @title, @status, @priority, @due_date, @comment, '{}', @erledigt_am, @sort_order, ${STAMPS})`,
  );
  const insLink = db.prepare(
    `INSERT INTO links (id, page_id, label, url, sort_order, created_at, updated_at)
     VALUES (@id, @page_id, @label, @url, @sort_order, ${STAMPS})`,
  );

  const itemPage = { events: new Map<number, number>(), tasks: new Map<number, number>() };
  for (const { artist_id, project_id, ...r } of data.contacts) insContact.run({ ...r, page_id: owner({ artist_id, project_id }) });
  for (const { artist_id, project_id, ...r } of data.events) {
    const page_id = owner({ artist_id, project_id });
    itemPage.events.set(r.id, page_id);
    insEvent.run({ ...r, page_id });
  }
  for (const { artist_id, project_id, ...r } of data.tasks) {
    const page_id = owner({ artist_id, project_id });
    itemPage.tasks.set(r.id, page_id);
    insTask.run({ ...r, page_id });
  }
  for (const { artist_id, project_id, event_id, task_id, ...r } of data.links) {
    const page_id =
      event_id !== null ? itemPage.events.get(event_id)! : task_id !== null ? itemPage.tasks.get(task_id)! : owner({ artist_id, project_id });
    insLink.run({ ...r, page_id });
  }
  // A row of a kind its page's template has no Bereich for (an event on a Künstler page) gets one
  // appended, as a restore or a move does — nothing seeded lands invisible — and every row's key
  // is stored, as the app writes it.
  for (const id of [root, ...artistPage.values(), ...projectPage.values()]) ensureVisible(db, id);

  // Absorb any event types found in the data (e.g. "Probe") into the editable list as
  // coloured options (WP-I): defaults first, then any novel imported type, deduped by value.
  const LEGACY_EVENT_COLORS: Record<string, string> = {
    Auftritt: '#fef3c7', Termin: '#e2e8f0', Anreise: '#e0f2fe', Deadline: '#fee2e2', Probe: '#ede9fe',
  };
  const FALLBACK_COLORS = ['#fee2e2', '#fef3c7', '#dcfce7', '#e0f2fe', '#ede9fe', '#fce7f3', '#f1f5f9'];
  const byValue = new Map(DEFAULT_EVENT_TYPES.map((o) => [o.value, o]));
  let fi = 0;
  for (const name of data.eventTypes) {
    if (byValue.has(name)) continue;
    byValue.set(name, { value: name, label: name, color: LEGACY_EVENT_COLORS[name] ?? FALLBACK_COLORS[fi++ % FALLBACK_COLORS.length]! });
  }
  setSetting(db, 'event_types', JSON.stringify([...byValue.values()]));
}

/** Minimal sample data when ./files is empty — keeps a fresh install usable. */
const SAMPLE: SeedData = {
  artists: [{ id: 1, name: 'Beispiel-Künstlerin', color: '#4F7CAC', notes: 'Automatisch erzeugte Beispieldaten', sort_order: 0 }],
  projects: [
    { id: 1, artist_id: 1, code: 'B1', name: 'Beispielprojekt', status: 'In Progress', description: 'Beispielbeschreibung', color: null, sort_order: 0 },
  ],
  contacts: [
    { id: 1, artist_id: null, project_id: 1, role: 'Management', name: 'Max Mustermann', email: 'max@example.com', phone: null, notes: null, sort_order: 0 },
  ],
  events: [
    {
      id: 1,
      artist_id: null,
      project_id: 1,
      type: 'Auftritt',
      title: 'Beispielkonzert',
      start_at: '2026-09-01T20:00',
      end_at: '2026-09-01T21:30',
      all_day: 0,
      location: 'Konzerthaus',
      notes: null,
      sort_order: 0,
    },
  ],
  tasks: [
    {
      id: 1,
      artist_id: null,
      project_id: 1,
      title: 'Beispielaufgabe',
      status: 'active',
      priority: 'hoch',
      due_date: null,
      comment: 'Notiz mit Link https://example.com',
      erledigt_am: null,
      sort_order: 0,
    },
  ],
  links: [],
  eventTypes: new Set(),
};

function count(db: Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/**
 * True when `dir` holds at least one of the files the importer actually reads. Throws when it
 * holds CSVs under other names: falling through to the sample branch there would wipe a real
 * database and replace it with five rows, and taking the CSV branch would empty it outright.
 */
function hasImportCsvs(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const present = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.csv'));
  if (present.some((f) => CSV_FILES.includes(f))) return true;
  if (present.length > 0) {
    throw new Error(
      `${dir} holds CSV files, but none the importer reads (${CSV_FILES.join(', ')}):\n` +
        `  ${present.join('\n  ')}\n` +
        'Rename them or point AUFTAKT_IMPORT_DIR somewhere else — seeding would have replaced the database with nothing.',
    );
  }
  return false;
}

function main(): void {
  const db = getDb();
  const dir = importDir();
  const hasCsv = hasImportCsvs(dir);

  console.log(hasCsv ? `Seeding from CSVs in ${dir}` : `No CSVs found in ${dir} — generating sample data`);

  // Read and validate everything first: a malformed CSV must fail with the database untouched.
  const data = hasCsv ? readSeedData(dir) : SAMPLE;

  // Destructive by decision (docs/DECISIONS.md „Pre-seed snapshot — declined"): say so before the
  // wipe, naming the file, since that is the one thing the command never asks.
  const file = (db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get() as { file: string }).file;
  console.log(`Replacing every page and entry in ${file}`);

  // One transaction over the wipe AND the insert. Anything that throws — a constraint on a
  // malformed row, a dangling FK the deferred check catches at COMMIT — takes the wipe with
  // it, so a failed seed leaves the database exactly as it was instead of empty (SDB-01).
  const seed = transaction(db, () => {
    // PRAGMA foreign_keys is a no-op inside a transaction; defer_foreign_keys is not. It
    // moves every FK check to COMMIT, which is what lets clearTables() drop parents and
    // children together while the rows replacing them are still validated.
    pragma(db, 'defer_foreign_keys = ON');
    clearTables(db);
    // Settings survive clearTables, so re-seeding an existing DB keeps stale defaults. Reset
    // both option lists to the current defaults before seeding: the page-status list for the
    // label/default migration, the event-type list because the sample event's 'Auftritt' has
    // to match a surviving option (SDB-09). insertSeedData() then merges the types found in
    // the CSVs back into that list.
    setSetting(db, 'event_types', JSON.stringify(DEFAULT_EVENT_TYPES));
    setSetting(db, 'page_statuses', JSON.stringify(DEFAULT_PAGE_STATUSES));
    insertSeedData(db, data);
    // clearTables wipes custom_columns, so re-create the built-in task columns.
    ensureBuiltinColumns(db);
  });
  seed();

  console.log('\nSeed complete. Row counts:');
  const pages = db
    .prepare(
      `SELECT t.plural AS label, COUNT(p.id) AS n FROM page_types t
         LEFT JOIN pages p ON p.type_id = t.id AND p.parent_id IS NOT NULL AND p.deleted_at IS NULL
        GROUP BY t.id ORDER BY t.sort_order, t.id`,
    )
    .all() as Array<{ label: string; n: number }>;
  for (const r of pages) if (r.n > 0) console.log(`  ${r.label.padEnd(10)} ${r.n}`);
  for (const t of ['contacts', 'events', 'tasks', 'links']) {
    console.log(`  ${t.padEnd(10)} ${count(db, t)}`);
  }
  console.log(`\n  Saison             ${getSetting(db, 'saison')}`);
  console.log(`  event_types        ${getSetting(db, 'event_types')}`);
  console.log(`  page_statuses      ${getSetting(db, 'page_statuses')}`);
}

try {
  main();
} catch (err) {
  // The wipe and the insert share one transaction, so a failure here rolled both back —
  // say so, and print the reason rather than a stack trace.
  console.error(`\nSeed failed — the database was left unchanged.\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
