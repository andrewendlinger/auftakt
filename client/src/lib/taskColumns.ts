import type { CustomColumn } from '../api/types';
import { compareColumns } from '../api/types';

/**
 * Column identity and visibility. Pure — no React, no DOM — so `check:unit` reaches it,
 * and so `lib/taskSort.ts` can build the „a column you cannot see does not order the table" rule
 * on top of it without either file importing the other twice.
 */

/**
 * Stable column id: built-ins use their `key`, custom columns `custom:<id>`.
 *
 * The delimiter is the point. With customs encoded as `c<id>` the two namespaces overlapped —
 * `BUILTIN_COLUMNS` holds `comment` and `created` — so the built-in Kommentar key decoded as
 * "custom column number `omment`": `Number('omment')` is NaN, `customValueOf` returns '', and
 * that level of the sort hierarchy silently compared every task equal. Only `comment`'s absence
 * from SORTABLE_TASK_COLUMNS kept it unreachable, and a hand-edited or imported `task_sort` does
 * not respect that list (TTU-31). `:` cannot appear in a built-in key.
 */
const CUSTOM_PREFIX = 'custom:';

export function colId(col: CustomColumn): string {
  return col.kind === 'builtin' && col.key ? col.key : `${CUSTOM_PREFIX}${col.id}`;
}

/** The inverse of `colId` — the custom column's id, or null for a built-in key. */
export function customColId(id: string): number | null {
  if (!id.startsWith(CUSTOM_PREFIX)) return null;
  const n = Number(id.slice(CUSTOM_PREFIX.length));
  return Number.isInteger(n) ? n : null;
}

/**
 * **The one visibility rule**: `custom_columns.enabled`. v2 columns are season-wide and pages
 * carry no visibility of their own. Every reader of „does this column render" goes through this —
 * the table, the sort rules in effect, print and export.
 */
export function columnVisible(col: CustomColumn): boolean {
  return col.enabled !== 0;
}

/** The columns a table renders, in display order (`compareColumns`). Never mutates its input. */
export function visibleColumns(columns: CustomColumn[]): CustomColumn[] {
  return columns.filter(columnVisible).sort(compareColumns);
}
