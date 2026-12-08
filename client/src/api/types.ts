// The only import here, and deliberately one-way: selectOptions.ts imports from this file
// type-only, so the edge is erased at build and no runtime cycle exists.
import { normalizeSelectOptions } from '../lib/selectOptions';

export type ID = number;

interface Timestamps {
  created_at: string;
  updated_at: string;
}

interface SoftDeletable extends Timestamps {
  id: ID;
  deleted_at: string | null;
}

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * The page tree (core v2) — mirrors server/src/schema.ts and server/src/lib/bereiche.ts. There is
 * no shared type package: the REST boundary is the boundary, and these are kept in step by hand.
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

export type BereichKind =
  | 'aufgaben'
  | 'termine'
  | 'kontakte'
  | 'links'
  | 'notiz'
  | 'unterseiten'
  | 'aufmerksamkeit'
  | 'statistik'
  | 'gruppe';

/** The kinds items live in; `notiz` holds a `texts` row instead. */
export type ContentKind = 'aufgaben' | 'termine' | 'kontakte' | 'links';

export interface BereichConfig {
  /** „inkl. Unterseiten"; on Unterseiten: all levels instead of direct children. */
  rollup?: boolean;
  /** Unterseiten: page-type *keys*, so a template copies across seasons unchanged. */
  typeFilter?: string[];
}

export interface Bereich {
  /** Unique across the layout incl. Gruppe children; items and texts point here via `bereich_key`. */
  key: string;
  kind: BereichKind;
  x: number;
  w: number;
  /** Order key of the masonry flow (reading order is by y, then x), not a row. */
  y: number;
  /** Fixed height in px; absent = grows with its content. */
  h?: number;
  title?: string;
  config?: BereichConfig;
  /** `gruppe` only, one level deep. */
  children?: Bereich[];
}

export interface PageType extends SoftDeletable {
  /** Stable across seasons: built-ins 'festival', 'kuenstler', 'projekt'; user types random. */
  key: string;
  name: string;
  plural: string;
  icon: string | null;
  color: string;
  /** `Bereich[]` as JSON text — read through `parseLayout` (lib/bereiche.ts). */
  template: string;
  builtin: number;
  sort_order: number;
}

/** A page as `GET /api/pages` lists it: no `notes` (long text stays out of lists), plus `refs`. */
export interface TreePage extends Timestamps {
  id: ID;
  type_id: ID;
  /** NULL only for the season's one root page. */
  parent_id: ID | null;
  sort_order: number;
  name: string;
  code: string | null;
  /** A `page_statuses` option value; any type may carry one. */
  status: string | null;
  color: string | null;
  icon: string | null;
  image: string | null;
  /** `Bereich[]` as JSON text, or NULL = follows the type's template. */
  layout: string | null;
  /** 'season' | 'artist:<id>' | 'project:<id>' for converted pages — legacy URLs resolve by it. */
  origin: string | null;
  /** The pages this one is *also* shown under („Erscheint auch hier"), both ends live. */
  refs: ID[];
}

/** One page as `GET /api/pages/:id` answers: the whole row. */
export interface Page extends Omit<TreePage, 'refs'> {
  notes: string | null;
  deleted_at: string | null;
}

/** The content of a named Notiz Bereich: one live row per `(page_id, bereich_key)`. */
export interface TextRow extends SoftDeletable {
  page_id: ID;
  bereich_key: string;
  body: string | null;
}

/** Where an item lives: one page, and a Bereich key there (NULL or unknown = the primary of its kind). */
interface Placed {
  page_id: ID;
  bereich_key: string | null;
}

export interface Contact extends SoftDeletable, Placed {
  role: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  notes: string | null;
  color: string | null;
  sort_order: number;
}

export interface EventItem extends SoftDeletable, Placed {
  type: string;
  title: string;
  /** NULL = kein festes Datum („Datum offen"). */
  start_at: string | null;
  end_at: string | null;
  all_day: number;
  location: string | null;
  notes: string | null;
  sort_order: number;
}

/** Status/priority are user-editable category values, so both are free strings. */
export type TaskStatus = string;
export type TaskPriority = string;

export interface Task extends SoftDeletable, Placed {
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: string | null;
  comment: string | null;
  color: string | null;
  custom_values: string; // JSON string keyed by custom column id
  erledigt_am: string | null;
  /** Subtask link; a subtask always carries its parent's page and Bereich. */
  parent_id: ID | null;
  sort_order: number;
}

export interface LinkItem extends SoftDeletable, Placed {
  label: string;
  url: string | null;
  color: string | null;
  /** A `link_categories` option `value` (rename-safe), or null for "Ohne Kategorie". */
  category: string | null;
  notes: string | null;
  sort_order: number;
}

/** Custom column widgets, plus the built-in bindings (status/title/priority/due/comment). */
export type CustomColumnType =
  | 'text'
  | 'date'
  | 'checkbox'
  | 'select'
  | 'status'
  | 'title'
  | 'priority'
  | 'due'
  | 'comment'
  // Read-only built-ins bound to the task's timestamps.
  | 'created'
  | 'updated';
export type CustomColumnKind = 'builtin' | 'custom';

export interface CustomColumnOption {
  label: string;
  value: string;
  color: string;
  /** Status column only: the single terminal "done" category. */
  done?: boolean;
}

/** Every task column, season-wide — v2 has no per-page columns and no per-page visibility. */
export interface CustomColumn extends SoftDeletable {
  name: string;
  type: CustomColumnType;
  options: string | null; // JSON string of CustomColumnOption[]
  icon: string | null;
  /** Built-ins bind to a task field by key; customs carry a random key a season copy matches by. */
  key: string;
  kind: CustomColumnKind;
  enabled: number; // 0/1 — hidden columns are kept but not shown
  deletable: number; // 0/1 — Status & Aufgabe can't be removed
  sort_order: number;
}

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Write payloads — the client half of the server's `writable` allowlists (CCL-24): the crud
 * router drops anything not on its list *silently*, so a column missing here is unreachable and
 * one added here that the server lacks is a no-op on the wire. `…Update` is the allowlist, all
 * optional; `…Create` adds the router's `required` list.
 *
 * **Invariant:** every `…Update` *widens* its row type — same key, same or wider value type —
 * so a set of raw row values is always a legal patch (`useUndoablePatch` builds inverses so).
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

/** The server stringifies an array and stores NULL as-is, so a writer may send either. */
type LayoutPatch = { layout?: string | Bereich[] | null };

export type PageUpdate = Partial<
  Pick<Page, 'name' | 'code' | 'status' | 'color' | 'icon' | 'image' | 'notes'>
> &
  LayoutPatch;
/** `type_id`/`parent_id` are create-only: a page changes place through `move`. */
export type PageCreate = PageUpdate & Pick<Page, 'type_id' | 'name'> & { parent_id: ID };

type TemplatePatch = { template?: string | Bereich[] };
export type PageTypeUpdate = Partial<Pick<PageType, 'name' | 'plural' | 'icon' | 'color' | 'sort_order'>> &
  TemplatePatch;
export type PageTypeCreate = PageTypeUpdate & Pick<PageType, 'name' | 'plural' | 'color'>;

/** `page_id` and `bereich_key` are create-only on a text: it belongs to one Notiz for good. */
export type TextUpdate = Partial<Pick<TextRow, 'body'>>;
export type TextCreate = TextUpdate & Pick<TextRow, 'page_id' | 'bereich_key'>;

/** `page_id` is create-only on every item (a page change is a transfer); `bereich_key` is not. */
type ItemPlace = { bereich_key?: string | null };

export type ContactUpdate = Partial<
  Pick<Contact, 'role' | 'name' | 'email' | 'phone' | 'notes' | 'color' | 'sort_order'>
> &
  ItemPlace;
export type ContactCreate = ContactUpdate & Pick<Contact, 'page_id' | 'name'>;

export type EventUpdate = Partial<
  Pick<EventItem, 'type' | 'title' | 'start_at' | 'end_at' | 'all_day' | 'location' | 'notes' | 'sort_order'>
> &
  ItemPlace;
export type EventCreate = EventUpdate & Pick<EventItem, 'page_id' | 'type' | 'title'>;

export type LinkUpdate = Partial<
  Pick<LinkItem, 'label' | 'url' | 'color' | 'category' | 'notes' | 'sort_order'>
> &
  ItemPlace;
export type LinkCreate = LinkUpdate & Pick<LinkItem, 'page_id' | 'label'>;

export type CustomColumnUpdate = Partial<
  Pick<CustomColumn, 'name' | 'type' | 'icon' | 'enabled' | 'deletable' | 'sort_order'>
> & {
  /** Written as the option array (`jsonColumns`); the string arm keeps a raw row value a legal patch. */
  options?: CustomColumnOption[] | string | null;
};
/** `key` and `kind` are absent on purpose: not writable, and a create is always `kind: 'custom'`. */
export type CustomColumnCreate = CustomColumnUpdate & Pick<CustomColumn, 'name' | 'type'>;

export type TaskUpdate = Partial<
  Pick<
    Task,
    | 'title'
    | 'status'
    | 'priority'
    | 'due_date'
    | 'comment'
    | 'color'
    | 'parent_id'
    | 'sort_order'
    /** Only the undo stack's restore of the original date is accepted server-side (SDL-02). */
    | 'erledigt_am'
  >
> &
  ItemPlace & {
    /** An object merges the named keys server-side; a string replaces the blob (the undo arm). */
    custom_values?: Record<string, unknown> | string;
  };
/** `page_id` is required even for a subtask, which the server then puts on its parent's page. */
export type TaskCreate = TaskUpdate & Pick<Task, 'page_id' | 'title'>;

/* ---------- deletes, undo and the Papierkorb ---------- */

/** `DELETE` on any row: a no-op (already gone) answers `deleted: false` and no batch. */
export interface DeleteResult {
  id: ID;
  deleted: boolean;
  /** The trash batch the action opened — the row's `/restore` brings the whole batch back. */
  batch: number | null;
}

/** What a page delete would take with it — live rows only, the page itself not counted. */
export interface PageDependents {
  total: number;
  byType: Partial<Record<'page' | 'task' | 'event' | 'contact' | 'link' | 'text', number>>;
  /** Subpages per type key. */
  pageTypes: Record<string, number>;
}

/** One Papierkorb entry: a whole user action, restored or destroyed as one. */
export interface BatchView {
  id: number;
  at: string;
  /** NULL for a batch the sweep never takes. */
  purge_at: string | null;
  reason: string;
  note: unknown;
  root: {
    table: string;
    id: ID;
    type: string;
    label: string;
    page: { id: ID; name: string } | null;
    page_type: string | null;
  };
  counts: Record<string, number>;
  destroys: Record<string, number>;
  blocked_by: { id: ID; name: string } | null;
}

/** Undone through `api.undoToken` (`POST /api/transfer/:token/undo`), whichever route issued it. */
export interface UndoToken {
  token: string;
}

/** `DELETE /api/pages/:id/bereiche/:key`. */
export interface BereichRemoval extends UndoToken {
  /** The page's stored layout afterwards (NULL = back to following the template). */
  layout: string | null;
  batch: number | null;
  moved: number;
}

/** `POST /api/types/:id/adopt` — „Als Vorlage für alle <Typ>". */
export interface TemplateAdoption extends UndoToken {
  type: PageType;
  before: { template: string; pages: Array<{ id: ID; layout: string | null }> };
  frozen: ID[];
  collapsed: ID[];
}

export interface PageRef {
  page_id: ID;
  under_id: ID;
}

/** `POST /api/pages/:id/move` answers the old place as `before`; posting it back is the undo. */
export interface PagePlace {
  parent_id: ID;
  index: number;
  refs: PageRef[];
}

export type TransferWhat =
  | { kind: 'page'; id: ID }
  | { kind: 'bereich'; page_id: ID; key: string }
  | { kind: 'task' | 'event' | 'contact' | 'link'; id: ID };

/** `POST /api/transfer` → 201. */
export interface TransferResult extends UndoToken {
  id: ID | null;
  key: string | null;
  created_bereich: string | null;
  created_types: ID[];
  created_columns: ID[];
}

/* ---------- the overview (`/api/dashboard`) ---------- */

/** Counts over a set of pages; `pct` is done/total as a whole percentage. */
export interface TaskStats {
  offen: number;
  ueberfaellig: number;
  baldfaellig: number;
  done: number;
  total: number;
  pct: number;
}

/**
 * A row of „Nächste Termine" — deliberately not an `EventItem`: the server selects these columns
 * only (no `notes`), from today on, undated first. Widen it only together with `upcomingEvents`.
 */
export type UpcomingEvent = Pick<
  EventItem,
  'id' | 'page_id' | 'bereich_key' | 'type' | 'title' | 'start_at' | 'end_at' | 'all_day' | 'location'
>;

/** `GET /api/dashboard?page_id=&below=` — the numbers a page's roll-up Bereiche display. */
export interface DashboardData {
  page_id: ID;
  /** The page ids the numbers cover: the page, or with `below` its home subtree plus references. */
  scope: ID[];
  stats: TaskStats;
  /** Overdue and due-soon open tasks, most overdue first; unbounded. */
  attention: Task[];
  upcoming: UpcomingEvent[];
  /**
   * Every page in the roll-up scope except this one, each over its own roll-up, with the first
   * characters of its `notes` (raw Markdown, `null` without any) for the card's preview.
   */
  cards: Record<string, TaskStats & { children: number; notes_head: string | null; notes_cut: boolean }>;
}

/* ---------- seasons and the landing ---------- */

export interface Season {
  id: ID;
  label: string;
  file: string;
  /** Naive local „YYYY-MM-DD HH:MM:SS" — formatDate takes it as-is. */
  createdAt: string;
  /** User override for the card's „Angelegt am …" line; absent = auto text. */
  subtitle?: string;
  /** User override for the card's auto Zeitraum line; absent = auto text. */
  period?: string;
  /** Set when the season was created but copying into it failed. */
  copyError?: string;
}

export interface SeasonPatch {
  label?: string;
  subtitle?: string | null; // null clears the override
  period?: string | null;
}

/**
 * „Neue Saison" — `setup_from` takes another season's types, columns and options along;
 * `pages_from` the pages picked there, with what `include` says (server defaults where absent).
 */
export interface SeasonCreate {
  label: string;
  period?: string;
  setup_from?: ID;
  pages_from?: { season: ID; page_ids: ID[]; include?: Partial<Omit<TransferInclude, 'subpages'>> };
}

/** The user-renameable word for a season („Saison"/„Saisons" by default). */
export interface SeasonTerms {
  season?: string;
  seasonPlural?: string;
}

export interface SeasonList {
  activeId: ID;
  activeFile: string;
  seasons: Season[];
  terms?: SeasonTerms;
}

/** Per-season Kennzahlen for the landing page; null when the file can't be read. */
export interface SeasonStats {
  /** Pages of the built-in Künstler / Projekt types. */
  artists: number;
  projects: number;
  /** Live pages per type, in type order, by that season's plural — not the root's type, none at 0. */
  types: Array<{ key: string; plural: string; n: number }>;
  openTasks: number;
  firstEvent: string | null;
  lastEvent: string | null;
}

export type SeasonStatsMap = Record<ID, SeasonStats | null>;

/** Cross-season landing-page content, stored in the seasons.json registry. */
export interface LandingDoc {
  id: ID;
  label: string;
  url: string | null;
}

/** A user-created section on the landing page: a Textfeld or its own Dokumente list. */
export interface LandingSection {
  id: ID;
  name: string;
  type: 'text' | 'links';
  value: string | null; // Markdown; text sections only
  documents?: LandingDoc[]; // links sections only
}

export interface LandingContent {
  notes: string | null; // Markdown
  documents: LandingDoc[];
  layout: LayoutEntry[];
  sections: LandingSection[];
  /** The generation, bumped by every write; a patch that names a stale one is refused (409). */
  rev: number;
}

/** New documents/sections are sent id-less; the server assigns max+1. */
export type LandingDocInput = Omit<LandingDoc, 'id'> & { id?: ID };
export type LandingSectionInput = Omit<LandingSection, 'id' | 'documents'> & {
  id?: ID;
  documents?: LandingDocInput[];
};

/** A landing write. Every key present replaces its whole value — the registry does not merge. */
export interface LandingPatch {
  notes?: string | null;
  documents?: LandingDocInput[];
  layout?: LayoutEntry[];
  sections?: LandingSectionInput[];
}

/** One announcement — the „Was ist neu" card after an update, or a dated greeting (WP-63). */
export interface Announcement {
  id: string;
  title: string;
  /** Markdown, rendered through `Markdown`. */
  body: string;
  celebrate?: boolean;
  version?: string;
  date?: string;
}

/** What `GET /api/announcements` answers. `version === null` means: no start has recorded one yet. */
export interface AnnouncementFeed {
  version: string | null;
  dated: Announcement[];
}

/** One section's placement in the landing page's arrangement: its key and how wide it renders. */
export interface LayoutEntry {
  key: string;
  width: 'full' | 'half';
  /** Section removed by the user. Built-ins only. */
  hidden?: boolean;
}

/**
 * One renamed UI heading. An array rather than a `Record`, because the settings PATCH only
 * JSON-stringifies arrays — an object would be persisted as "[object Object]".
 */
export interface LabelOverride {
  /** A `LabelKey` from `lib/labels.ts`; unknown ids are ignored on read. */
  key: string;
  label: string;
}

/** One level of the automatic task-ordering hierarchy (Settings → Automatische Sortierung). */
export interface TaskSortRule {
  /** A sortable builtin column id: status | priority | due | title | created | updated. */
  id: string;
  dir: 'asc' | 'desc';
}

/**
 * Every settings key a client may write — the mirror of `WRITABLE_SETTINGS` in
 * server/src/routes/settings.ts, which drops anything else *silently* (CCL-22).
 */
export interface WritableSettings {
  saison: string;
  /** Coloured options; older seasons may still hold plain strings — read via the option hooks. */
  event_types: Array<string | CustomColumnOption>;
  /** Page statuses — any page type may carry one. Read via `usePageStatusOptions`. */
  page_statuses?: Array<string | CustomColumnOption>;
  link_categories?: Array<string | CustomColumnOption>;
  task_sort?: TaskSortRule[];
  /** User-renamed headings; only overrides are stored, defaults live in `lib/labels.ts`. */
  labels?: LabelOverride[];
  /** Enabled task-insight metric keys (`TaskMetric`); parsed via `useTaskStatsConfig`. */
  task_stats?: string[];
  /** „Braucht Aufmerksamkeit" window in days, stored as a scalar string. */
  attention_window_days?: string;
}

/** `GET /api/settings`: every writable setting plus read-only values the server splices in. */
export interface Settings extends WritableSettings {
  /** The configured backup folder, `''` while none is set; saved through IPC, never here. */
  backup_dir: string;
  readonly archive_after_days?: number;
  readonly purge_after_days?: number;
  /** The generation these values were read at; a PATCH carrying it is refused (409) if stale. */
  readonly rev?: number;
}

/** The settings whose value is a JSON array — the mirror of `ARRAY_KEYS` on the server. */
export type SettingsArrayKey =
  | 'event_types'
  | 'page_statuses'
  | 'link_categories'
  | 'task_sort'
  | 'labels'
  | 'task_stats';

/** The array a settings key holds, with the optionality-induced `undefined` stripped. */
export type SettingsArrayValue<K extends SettingsArrayKey> = NonNullable<WritableSettings[K]>;

/**
 * A task's `custom_values` blob, parsed defensively: `JSON.parse('null')` parses fine, and a
 * cast that hid it blanked the whole task table (CCL-07).
 */
export function parseCustomValues(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A column's `options` blob, through the same normalisation as the option settings (CCL-07). */
export function parseColumnOptions(json: string | null | undefined): CustomColumnOption[] {
  if (!json) return [];
  try {
    return normalizeSelectOptions(JSON.parse(json));
  } catch {
    return [];
  }
}

/**
 * How many rows still hold each option value, counted over *every* row — trashed and archived
 * ones included, because those come back. Read through `useOptionUsage()`.
 */
export interface OptionUsage {
  event_types: Record<string, number>;
  page_statuses: Record<string, number>;
  link_categories: Record<string, number>;
  task_status: Record<string, number>;
  task_priority: Record<string, number>;
  /** Column id → value → count, scanned out of the `tasks.custom_values` blobs. */
  custom_columns: Record<string, Record<string, number>>;
}

/** Which store a bulk option rewrite targets. Matches the server's allowlist. */
export type ReassignField =
  | 'event_type'
  | 'page_status'
  | 'link_category'
  | 'task_status'
  | 'task_priority'
  | 'custom_column';

/** One „move everything on this value over to that one" step. */
export interface OptionReassign {
  field: ReassignField;
  /** Required for `field: 'custom_column'`. */
  columnId?: ID;
  from: string;
  to: string;
}

/**
 * A task's parsed `custom_values`, cached per row object so sorting a large table does not
 * re-parse the same blobs per comparison (TTU-22). Treat the result as read-only.
 */
const CUSTOM_VALUE_CACHE = new WeakMap<Task, Record<string, unknown>>();

export function customValues(task: Task): Record<string, unknown> {
  let parsed = CUSTOM_VALUE_CACHE.get(task);
  if (!parsed) {
    parsed = parseCustomValues(task.custom_values);
    CUSTOM_VALUE_CACHE.set(task, parsed);
  }
  return parsed;
}

/** A custom column's value on one task, stringified. Custom values are keyed by column id. */
export function customValueOf(task: Task, colId: ID): string {
  const v = customValues(task)[String(colId)];
  return v == null ? '' : String(v);
}

/** The display order of the task columns; id breaks a `sort_order` tie so every surface agrees (TTU-21). */
export function compareColumns(a: CustomColumn, b: CustomColumn): number {
  return a.sort_order - b.sort_order || a.id - b.id;
}

/** The Status column's option flagged `done` — drives gray-out, sink-to-bottom, archiving. */
export function doneValueOf(cols: CustomColumn[]): string {
  const status = cols.find((c) => c.kind === 'builtin' && c.key === 'status');
  return parseColumnOptions(status?.options).find((o) => o.done)?.value ?? 'done';
}

/** An image being stored for the flowing text (WP-37); `data` is a data URL or bare base64. */
export interface ImageUpload {
  data: string;
  name?: string;
  width?: number;
  height?: number;
}

/** What the server stored. `url` is root-relative and season-free, so it survives a season copy. */
export interface ImageUploaded {
  token: string;
  url: string;
  width: number | null;
  height: number | null;
  bytes: number;
}

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Seasons and surfaces (M4-C): the cross-season transfer, „Neue Saison", search and the Ein-Pager.
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

/** What a page copy takes along — the server's `DEFAULT_INCLUDE` where a field is absent. Termine never come. */
export interface TransferInclude {
  subpages: boolean;
  texts: boolean;
  contacts: boolean;
  links: boolean;
  openTasks: boolean;
}

export const DEFAULT_INCLUDE: TransferInclude = { subpages: true, texts: true, contacts: true, links: true, openTasks: false };

/**
 * `POST /api/transfer` with `to.season` → 201. `token: null` with `sourceError`: the target took the
 * content but the source could not be written — it is in both seasons now, and there is no undo.
 */
export interface AcrossResult extends Omit<TransferResult, 'token'> {
  token: string | null;
  sourceError?: string;
}

/** `POST /api/seasons` → 201: the registry row, plus what a copy brought — or why it stopped. */
export interface SeasonCreated extends Season {
  pages?: number;
  created_types?: ID[];
  /** Which step failed: the setup (nothing was copied), or the pages (the setup is there). */
  copyStep?: 'setup' | 'pages' | null;
}

/** A `moved-out` batch's note: where the content went („Verschoben nach …"). */
export interface MovedOutNote {
  moved_to?: { season: ID; label: string; page_id: ID };
}

/** `GET /api/search?q=` — every hit names its page; the client names and colours it from its tree. */
export interface SearchResults {
  pages: Array<Pick<TreePage, 'id' | 'type_id' | 'parent_id' | 'name' | 'code'>>;
  tasks: Array<Pick<Task, 'id' | 'page_id' | 'title' | 'status'>>;
  events: Array<Pick<EventItem, 'id' | 'page_id' | 'title' | 'type' | 'start_at' | 'all_day'>>;
  contacts: Array<Pick<Contact, 'id' | 'page_id' | 'name' | 'role' | 'email'>>;
  links: Array<Pick<LinkItem, 'id' | 'page_id' | 'label' | 'url'>>;
  /** A Notiz's text, with the heading it shows on its page. */
  texts: Array<{ id: ID; page_id: ID; bereich_key: string; title: string }>;
}

/** One Unterseiten row of a printed sheet: the page, with its roll-up's task numbers. */
export type PrintSubpage = Pick<Page, 'id' | 'type_id' | 'parent_id' | 'name' | 'code' | 'status' | 'color'> &
  TaskStats & { children: number };

/** One Bereich of a printed sheet, as `lib/print.ts` builds it. */
export type PrintBereich = {
  key: string;
  title: string | null;
  /** Rows from the pages below are in it. */
  rollup: boolean;
} & (
  | { kind: 'aufgaben' | 'aufmerksamkeit'; rows: Task[] }
  | { kind: 'termine'; rows: EventItem[] }
  | { kind: 'kontakte'; rows: Contact[] }
  | { kind: 'links'; rows: LinkItem[] }
  | { kind: 'unterseiten'; rows: PrintSubpage[] }
  | { kind: 'notiz'; body: string | null }
  | { kind: 'statistik'; stats: TaskStats }
  | { kind: 'gruppe'; children: PrintBereich[] }
);

/** `GET /api/print/:id?unterseiten=` — the page's sheet, and with „mit Unterseiten" every page below in reading order. */
export interface PrintData {
  page_id: ID;
  has_unterseiten: boolean;
  unterseiten: boolean;
  sheets: Array<{ page: Page; depth: number; bereiche: PrintBereich[] }>;
}
