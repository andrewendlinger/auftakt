import { randomBytes } from 'node:crypto';
import { doneStatusValue, getSetting, writeSettings } from '../db';
import { parseCustomValues } from './customValues';
import type { Database, SqlValue } from './sqlite';

/**
 * How one season's rows map onto another's (SPEC §4, C8) — the one matcher the season copy and
 * every cross-season transfer go through. Page types and custom columns match by their stable key,
 * then by name; option values (status, priority, event type, page status, link category, a select
 * column's choices) by value, then label. What the target lacks it gets — a type with its
 * template, a column, an option appended — so nothing a row carries is lost on the way.
 */

type Row = Record<string, SqlValue | null>;

interface TypeRow {
  id: number;
  key: string;
  name: string;
  plural: string;
  icon: string | null;
  color: string;
  template: string;
  builtin: number;
  sort_order: number;
  deleted_at: string | null;
}

interface ColumnRow {
  id: number;
  name: string;
  type: string;
  options: string | null;
  icon: string | null;
  key: string;
  kind: string;
  enabled: number;
  deletable: number;
  sort_order: number;
  deleted_at: string | null;
  del_batch: number | null;
}

interface Option {
  value: string;
  label: string;
  done?: boolean;
  [k: string]: unknown;
}

/** What „Einrichtung übernehmen" carries besides types and columns (SPEC §4 „setup ="). */
export const SETUP_SETTINGS = [
  'task_sort',
  'task_group',
  'task_stats',
  'attention_window_days',
  'event_types',
  'page_statuses',
  'link_categories',
  'labels',
] as const;

const fold = (s: string): string => s.trim().toLocaleLowerCase('de');

function rawList(json: string | null | undefined): unknown[] {
  try {
    const v: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** An option list read for matching; legacy entries are bare strings. */
function optionsOf(list: readonly unknown[]): Option[] {
  return list.flatMap((o): Option[] => {
    if (typeof o === 'string') return [{ value: o, label: o }];
    if (o && typeof o === 'object' && typeof (o as Option).value === 'string') {
      const opt = o as Option;
      return [{ ...opt, label: typeof opt.label === 'string' ? opt.label : opt.value }];
    }
    return [];
  });
}

/** Where one option list lives in a season, read and written back whole. */
interface OptionList {
  get(db: Database): unknown[];
  set(db: Database, next: unknown[]): void;
}

const columnOptions = (where: string, ...args: Array<string | number>): OptionList => ({
  get: (db) => rawList((db.prepare(`SELECT options FROM custom_columns WHERE ${where}`).get(...args) as { options: string | null } | undefined)?.options),
  set: (db, next) => {
    db.prepare(`UPDATE custom_columns SET options = ?, updated_at = datetime('now', 'localtime') WHERE ${where}`).run(JSON.stringify(next), ...args);
  },
});

const settingOptions = (key: string): OptionList => ({
  get: (db) => rawList(getSetting(db, key)),
  set: (db, next) => {
    writeSettings(db, [[key, JSON.stringify(next)]]);
  },
});

const BUILTIN_STATUS = "key = 'status' AND kind = 'builtin' AND deleted_at IS NULL";
const BUILTIN_PRIORITY = "key = 'priority' AND kind = 'builtin' AND deleted_at IS NULL";

export class SeasonMatcher {
  /** Page types the target did not have and got, by target id. */
  readonly createdTypes: number[] = [];
  /** Custom columns the target did not have and got, by target id. */
  readonly createdColumns: number[] = [];
  /**
   * Columns created in the target's Papierkorb for values of a trashed source column (`columnId`,
   * on a move), each with the batch it lies in.
   */
  readonly trashedColumns: Array<{ id: number; batch: number }> = [];
  /** A move keeps the values of a column in the source's Papierkorb; a copy drops them. */
  keepTrashedValues = false;
  private readonly types = new Map<number, number>();
  /** Source type key → target type key; differs only for a type matched by name. */
  private readonly keys = new Map<string, string>();
  private readonly columns = new Map<number, number | null>();
  private readonly images = new Set<string>();
  /** Created types whose template is still to be written (`writeTemplates`), source id → target id. */
  private readonly unwritten: Array<[number, number]> = [];
  private writing = false;

  constructor(
    readonly src: Database,
    readonly dst: Database,
  ) {}

  /* ---------- page types ---------- */

  private srcTypes(): TypeRow[] {
    return this.src.prepare('SELECT * FROM page_types ORDER BY builtin DESC, sort_order, id').all() as unknown as TypeRow[];
  }

  /**
   * The target's live type for a source type: by key, then by name — but never by name onto a type
   * whose key a source type carries, so a user type called „Künstler" does not land on the built-in
   * Künstler of a season that renamed its own.
   */
  private matchType(t: TypeRow): TypeRow | undefined {
    const live = this.dst.prepare('SELECT * FROM page_types WHERE deleted_at IS NULL ORDER BY builtin DESC, sort_order, id').all() as unknown as TypeRow[];
    const byKey = live.find((x) => x.key === t.key);
    if (byKey) return byKey;
    const claimed = new Set(this.srcTypes().map((x) => x.key));
    return live.find((x) => !claimed.has(x.key) && fold(x.name) === fold(t.name));
  }

  /**
   * Map every type the carried pages use before any layout is written: a type created on the way
   * may take a fresh key (`typeId`), and a filter written before it would name the dead one.
   */
  settleTypes(srcIds: Iterable<number>): void {
    for (const id of srcIds) this.typeId(id);
    this.writeTemplates();
  }

  /**
   * The target's id for a source page type; created from the source when missing. A created
   * type's template is written once the map stands (`writeTemplates`) — its lists may name types
   * that are created only for them.
   */
  typeId(srcId: number): number {
    const known = this.types.get(srcId);
    if (known !== undefined) return known;
    const t = this.src.prepare('SELECT * FROM page_types WHERE id = ?').get(srcId) as unknown as TypeRow;
    const hit = this.matchType(t);
    let id: number;
    if (hit) {
      id = hit.id;
      this.keys.set(t.key, hit.key);
    } else {
      // A trashed type can still hold the key (it is UNIQUE); the new one then takes a fresh key,
      // and the key map points every type filter at it.
      const taken = !!this.dst.prepare('SELECT 1 FROM page_types WHERE key = ?').get(t.key);
      const key = taken ? `t${randomBytes(5).toString('hex')}` : t.key;
      this.keys.set(t.key, key);
      const sort = (this.dst.prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS n FROM page_types').get() as { n: number }).n;
      id = Number(
        this.dst
          .prepare("INSERT INTO page_types (key, name, plural, icon, color, template, builtin, sort_order) VALUES (?, ?, ?, ?, ?, '[]', 0, ?)")
          .run(key, t.name, t.plural, t.icon, t.color, sort).lastInsertRowid,
      );
      this.createdTypes.push(id);
      this.unwritten.push([srcId, id]);
    }
    this.types.set(srcId, id);
    return id;
  }

  /** Templates of the types created so far; one may create more through its lists, written in turn. */
  private writeTemplates(): void {
    if (this.writing) return;
    this.writing = true;
    try {
      const write = this.dst.prepare('UPDATE page_types SET template = ? WHERE id = ?');
      for (let next = this.unwritten.shift(); next; next = this.unwritten.shift()) {
        const [srcId, id] = next;
        const t = this.src.prepare('SELECT template FROM page_types WHERE id = ?').get(srcId) as { template: string };
        write.run(this.layout(t.template) ?? '[]', id);
      }
    } finally {
      this.writing = false;
    }
  }

  /** The target's live key for a source type key, creating nothing; null where no live type there answers. */
  typeKey(srcKey: string): string | null {
    const known = this.keys.get(srcKey);
    if (known !== undefined) return known;
    const t = this.src.prepare('SELECT * FROM page_types WHERE key = ?').get(srcKey) as unknown as TypeRow | undefined;
    return (t && this.matchType(t)?.key) ?? null;
  }

  /**
   * A list's type in the target: a live source type is mapped — created there if need be, so the
   * list keeps meaning what it meant; a trashed one maps onto a live match only. A key nothing
   * answers to stays as it is: it lists nothing on either side.
   */
  private filterKey(srcKey: string): string {
    const t = this.src.prepare('SELECT * FROM page_types WHERE key = ?').get(srcKey) as unknown as TypeRow | undefined;
    if (t && !t.deleted_at) {
      this.typeId(t.id);
      return this.keys.get(srcKey)!;
    }
    return this.typeKey(srcKey) ?? srcKey;
  }

  /**
   * A stored layout or template with its Unterseiten type filters pointed at the target's types
   * (`filterKey`). A filter is never left empty, which would read as „every type". Read
   * tolerantly: whatever does not parse travels as it is, like any other text.
   */
  layout(raw: string | null): string | null {
    if (raw === null) return null;
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (!v || typeof v !== 'object') return v;
      const b = { ...(v as Record<string, unknown>) };
      const config = b.config as { typeFilter?: unknown } | undefined;
      if (config && Array.isArray(config.typeFilter)) {
        const keys = [...new Set(config.typeFilter.flatMap((k) => (typeof k === 'string' ? [this.filterKey(k)] : [])))];
        if (keys.length) b.config = { ...config, typeFilter: keys };
        else if (!config.typeFilter.length) b.config = Object.fromEntries(Object.entries(config).filter(([k]) => k !== 'typeFilter'));
      }
      if (Array.isArray(b.children)) b.children = b.children.map(walk);
      return b;
    };
    let out: string;
    try {
      out = JSON.stringify(walk(JSON.parse(raw)));
    } catch {
      return raw;
    }
    this.writeTemplates();
    return out;
  }

  /* ---------- custom columns ---------- */

  private matchColumn(c: ColumnRow): ColumnRow | undefined {
    const live = this.dst
      .prepare("SELECT * FROM custom_columns WHERE kind = ? AND deleted_at IS NULL ORDER BY sort_order, id")
      .all(c.kind) as unknown as ColumnRow[];
    const byKey = live.find((x) => x.key === c.key);
    if (byKey || c.kind === 'builtin') return byKey;
    const claimed = new Set(
      (this.src.prepare("SELECT key FROM custom_columns WHERE kind = 'custom'").all() as Array<{ key: string }>).map((r) => r.key),
    );
    return live.find((x) => !claimed.has(x.key) && fold(x.name) === fold(c.name) && x.type === c.type);
  }

  /**
   * The target's id for a source custom column — by key, then by name and type, else created. A
   * column in the source's Papierkorb maps onto a live match, else — on a move — onto a copy of it
   * in the target's Papierkorb (`trashedColumn`); a copy drops its values.
   */
  columnId(srcId: number): number | null {
    const known = this.columns.get(srcId);
    if (known !== undefined) return known;
    const c = this.src.prepare('SELECT * FROM custom_columns WHERE id = ?').get(srcId) as unknown as ColumnRow | undefined;
    let id: number | null = null;
    if (c && c.kind === 'custom') {
      const hit = this.matchColumn(c);
      if (hit) id = hit.id;
      else if (!c.deleted_at) id = this.createColumn(c);
      else if (this.keepTrashedValues) id = this.trashedColumn(c);
    }
    this.columns.set(srcId, id);
    return id;
  }

  /**
   * A trashed source column in the target's Papierkorb: one still lying there under its key since
   * an earlier move, else a new one in a batch of its own that is purged when the source's is.
   */
  private trashedColumn(c: ColumnRow): number {
    const earlier = this.dst
      .prepare("SELECT id FROM custom_columns WHERE key = ? AND type = ? AND kind = 'custom' AND deleted_at IS NOT NULL AND del_batch IS NOT NULL")
      .get(c.key, c.type) as { id: number } | undefined;
    if (earlier) return earlier.id;
    const id = this.createColumn(c, false);
    const from = this.src.prepare('SELECT at, expires FROM trash_batches WHERE id = ?').get(c.del_batch) as { at: string; expires: number } | undefined;
    const at = from?.at ?? c.deleted_at!;
    const batch = Number(
      this.dst
        .prepare(
          `INSERT INTO trash_batches (at, root_table, root_id, reason, expires, created_at, updated_at)
           VALUES (?, 'custom_columns', ?, 'delete', ?, ?, ?)`,
        )
        .run(at, id, from?.expires ?? 1, at, at).lastInsertRowid,
    );
    this.dst.prepare('UPDATE custom_columns SET deleted_at = ?, del_batch = ? WHERE id = ?').run(at, batch, id);
    this.trashedColumns.push({ id, batch });
    return id;
  }

  private createColumn(c: ColumnRow, listed = true): number {
    const taken = !!this.dst.prepare('SELECT 1 FROM custom_columns WHERE key = ?').get(c.key);
    const sort = (this.dst.prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS n FROM custom_columns').get() as { n: number }).n;
    const info = taken
      ? this.dst
          .prepare("INSERT INTO custom_columns (name, type, options, icon, kind, enabled, deletable, sort_order) VALUES (?, ?, ?, ?, 'custom', ?, ?, ?)")
          .run(c.name, c.type, c.options, c.icon, c.enabled, c.deletable, sort)
      : this.dst
          .prepare("INSERT INTO custom_columns (name, type, options, icon, key, kind, enabled, deletable, sort_order) VALUES (?, ?, ?, ?, ?, 'custom', ?, ?, ?)")
          .run(c.name, c.type, c.options, c.icon, c.key, c.enabled, c.deletable, sort);
    const id = Number(info.lastInsertRowid);
    if (listed) this.createdColumns.push(id);
    return id;
  }

  /** A task's `custom_values`, keyed by the target's column ids; empty values do not create columns. */
  customValues(raw: SqlValue | null): string {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parseCustomValues(raw))) {
      if (v === null || v === undefined || v === '') continue;
      const srcId = Number(k);
      const id = Number.isSafeInteger(srcId) ? this.columnId(srcId) : null;
      if (id === null) continue;
      const type = (this.src.prepare('SELECT type FROM custom_columns WHERE id = ?').get(srcId) as { type: string }).type;
      out[String(id)] =
        type === 'select' && typeof v === 'string'
          ? this.mapOption(v, columnOptions('id = ?', srcId), columnOptions('id = ?', id))
          : v;
    }
    return JSON.stringify(out);
  }

  /* ---------- option values ---------- */

  /**
   * A value through two option lists: a done status becomes the target's done status, whatever the
   * target means by the same value; any other is kept where the target has it, else the target's
   * option of the same label, else the source's option is appended (not done) and the value kept.
   * A value the source does not list either stays as it is.
   */
  private mapOption(value: string, from: OptionList, to: OptionList, done?: { src: string; dst: string }): string {
    const target = to.get(this.dst);
    const dstOpts = optionsOf(target);
    const own = optionsOf(from.get(this.src)).find((o) => o.value === value);
    if (done && (value === done.src || own?.done)) return done.dst;
    if (dstOpts.some((o) => o.value === value)) return value;
    if (own) {
      const byLabel = dstOpts.find((o) => fold(o.label) === fold(own.label));
      if (byLabel) return byLabel.value;
    }
    if (!own) return value;
    const { done: _done, ...appended } = own;
    to.set(this.dst, [...target, appended]);
    return value;
  }

  taskStatus(value: string): string {
    const list = columnOptions(BUILTIN_STATUS);
    return this.mapOption(value, list, list, { src: doneStatusValue(this.src), dst: doneStatusValue(this.dst) });
  }

  priority(value: string): string {
    const list = columnOptions(BUILTIN_PRIORITY);
    return this.mapOption(value, list, list);
  }

  eventType(value: string): string {
    return this.mapOption(value, settingOptions('event_types'), settingOptions('event_types'));
  }

  pageStatus(value: string): string {
    return this.mapOption(value, settingOptions('page_statuses'), settingOptions('page_statuses'));
  }

  linkCategory(value: string): string {
    return this.mapOption(value, settingOptions('link_categories'), settingOptions('link_categories'));
  }

  /* ---------- images ---------- */

  /** Copy every image a row's text names (content tokens; the target may have it already). */
  imagesOf(row: Row): void {
    for (const v of Object.values(row)) {
      if (typeof v !== 'string') continue;
      for (const [token] of v.matchAll(/[0-9a-f]{32}/g)) {
        if (this.images.has(token)) continue;
        this.images.add(token);
        const img = this.src
          .prepare('SELECT token, mime, bytes, byte_size, width, height, name FROM images WHERE token = ? AND deleted_at IS NULL')
          .get(token) as Row | undefined;
        if (!img) continue;
        this.dst
          .prepare(
            `INSERT INTO images (token, mime, bytes, byte_size, width, height, name) VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(token) DO NOTHING`,
          )
          .run(img.token ?? null, img.mime ?? null, img.bytes ?? null, img.byte_size ?? null, img.width ?? null, img.height ?? null, img.name ?? null);
      }
    }
  }

  /* ---------- the setup ---------- */

  /**
   * „Einrichtung übernehmen" (SPEC §4): the source's page types with their templates and its task
   * columns land on the target's matches in place, or are created; the setup settings are copied
   * as they are. Not `saison`, `backup_dir` or `first_run_done` — they belong to the season.
   */
  copySetup(): void {
    this.settleTypes(this.srcTypes().filter((x) => !x.deleted_at).map((t) => t.id));
    for (const t of this.srcTypes().filter((x) => !x.deleted_at)) {
      const id = this.types.get(t.id)!;
      if (this.createdTypes.includes(id)) continue;
      this.dst
        .prepare(
          `UPDATE page_types SET name = ?, plural = ?, icon = ?, color = ?, template = ?, sort_order = ?,
             updated_at = datetime('now', 'localtime') WHERE id = ?`,
        )
        .run(t.name, t.plural, t.icon, t.color, this.layout(t.template) ?? '[]', t.sort_order, id);
    }
    const cols = this.src.prepare('SELECT * FROM custom_columns WHERE deleted_at IS NULL ORDER BY sort_order, id').all() as unknown as ColumnRow[];
    for (const c of cols) {
      const hit = this.matchColumn(c);
      if (!hit) {
        if (c.kind === 'custom') this.columns.set(c.id, this.createColumn(c));
        continue;
      }
      this.columns.set(c.id, hit.id);
      this.dst
        .prepare(
          `UPDATE custom_columns SET name = ?, options = ?, icon = ?, enabled = ?, sort_order = ?,
             updated_at = datetime('now', 'localtime') WHERE id = ?`,
        )
        .run(c.name, c.options, c.icon, c.enabled, c.sort_order, hit.id);
    }
    const entries: Array<[string, string | null]> = [];
    for (const key of SETUP_SETTINGS) {
      const value = getSetting(this.src, key);
      if (value !== null) entries.push([key, key === 'task_group' ? this.groupId(value) : value]);
    }
    if (entries.length) writeSettings(this.dst, entries);
  }

  /** „Gruppieren nach" names a custom column by its id, which the target has under another. */
  private groupId(id: string): string {
    const m = /^custom:(\d+)$/.exec(id);
    if (!m) return id;
    const to = this.columns.get(Number(m[1]));
    return to == null ? '' : `custom:${to}`;
  }
}
