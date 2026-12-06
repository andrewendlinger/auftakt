import type { ColumnOverrides, CustomColumn, TaskSortRule } from '../api/types';
import { colId, columnVisible, customColId } from './taskColumns';

/**
 * Rule id for the manual drag order. Excluded when deciding whether two rows are of equal rank
 * — including it would make every pair differ, so no row could ever be dropped on another.
 */
export const MANUAL_SORT_ID = 'manual';

/**
 * The built-in task columns that can drive automatic ordering, for the Settings hierarchy editor
 * and the table's click-sortable headers. Ids are the built-in column `key`s; `label` is only a
 * fallback, since the shown name comes from the `custom_columns` row (CCL-18). Custom columns are
 * click-sortable in the table but not offered in the hierarchy.
 */
export const SORTABLE_TASK_COLUMNS: { id: string; label: string }[] = [
  { id: 'status', label: 'Status' },
  { id: 'priority', label: 'Priorität' },
  { id: 'due', label: 'Fällig' },
  { id: 'title', label: 'Titel' },
  { id: 'created', label: 'Erstellt am' },
  { id: 'updated', label: 'Zuletzt bearbeitet' },
  // Not a column — the hand-dragged row order (`tasks.sort_order`). It is the implicit last
  // tiebreaker even when absent from the hierarchy; listing it lets a user promote it, and at
  // position 1 the table becomes fully hand-ordered. Has no header, so it is never click-sorted.
  { id: MANUAL_SORT_ID, label: 'Manuelle Reihenfolge' },
];

/** Whether a rule is in effect, and if not, why the user cannot see it working. */
export type SortRuleState = 'active' | 'hidden' | 'gone';

/**
 * A column you cannot see does not order the table (WP-32; docs/DECISIONS.md under that heading):
 * a rule is in effect only while its column is visible. Filtered, never rewritten, so showing the
 * column wakes the rule again. `manual` is exempt — it has no column to be hidden by.
 *
 * The caller's columns and `overrides` define the scope, since visibility belongs to the (column,
 * page) pair (WP-59): Settings asks about the global columns, a project table about its own, so the
 * same rule can be `'gone'` in one and `'active'` in the other. `columnVisible` is the one decider.
 */
export function sortRuleState(
  id: string,
  columns: CustomColumn[],
  overrides: ColumnOverrides = {},
): SortRuleState {
  if (id === MANUAL_SORT_ID) return 'active';
  // One lookup for both halves: `colId` yields the built-in key or `custom:<id>`, so an unknown
  // id — a deleted built-in, an imported rule for a column that never arrived — finds nothing.
  const col = columns.find((c) => colId(c) === id);
  if (!col) return 'gone';
  return columnVisible(col, overrides) ? 'active' : 'hidden';
}

/** The rules that actually order the table, in their configured order. Never mutates its input. */
export function activeSortRules(
  rules: TaskSortRule[],
  columns: CustomColumn[],
  overrides: ColumnOverrides = {},
): TaskSortRule[] {
  return rules.filter((r) => sortRuleState(r.id, columns, overrides) === 'active');
}

/**
 * What to call a sortable column, and whether its rule is doing anything. The name comes from the
 * `custom_columns` row (docs/ARCHITECTURE.md), so a renamed built-in reads the same here as in the
 * table (CCL-18, TTU-20).
 *
 * An empty `columns` means „not loaded", not „all deleted" — `useGlobalColumns()` returns `[]` in
 * flight and on failure — so say nothing rather than report every rule `'gone'`. The one caller,
 * `TaskSortEditor`, passes no overrides on purpose: `task_sort` is season-wide, so this is the
 * season default's state, and `'hidden'` reads „sorts only where the column is shown".
 */
export function describeSortColumn(
  id: string,
  columns: CustomColumn[],
): { label: string; state: SortRuleState } {
  // A custom column's id is a wire format („custom:9"), never a name to show a user.
  const fallback =
    SORTABLE_TASK_COLUMNS.find((c) => c.id === id)?.label ??
    (customColId(id) !== null ? 'Gelöschte Spalte' : id);
  if (columns.length === 0) return { label: fallback, state: 'active' };
  const col = columns.find((c) => colId(c) === id);
  return { label: col?.name || fallback, state: sortRuleState(id, columns) };
}
