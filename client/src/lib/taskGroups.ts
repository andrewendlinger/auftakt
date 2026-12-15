import type { CustomColumn, Task } from '../api/types';
import { customValueOf, parseColumnOptions } from '../api/types';
import { colId, visibleColumns } from './taskColumns';

/**
 * „Gruppieren nach" in the task table: one heading per category of a column with categories
 * (Status, Priorität, an Auswahl column). Pure, so `check:unit` reaches it.
 */

/** A column the table can be grouped by: one whose value is one of its categories. */
export function groupableColumns(columns: CustomColumn[]): CustomColumn[] {
  return visibleColumns(columns).filter((c) => c.type === 'status' || c.type === 'priority' || c.type === 'select');
}

/**
 * The column the stored `task_group` id groups by, or null. Like a sort rule (WP-32), a grouping
 * by a hidden or deleted column is in effect nowhere, so the table never splits by a value it
 * does not show.
 */
export function groupColumn(id: string, columns: CustomColumn[]): CustomColumn | null {
  if (!id) return null;
  return groupableColumns(columns).find((c) => colId(c) === id) ?? null;
}

export interface TaskSection {
  /** The category's value; `''` for the tasks with none of the column's categories. */
  key: string;
  label: string;
  color: string | null;
  tasks: Task[];
}

/** Heading of the tasks that carry none of the column's categories. */
export const NO_CATEGORY = 'Ohne Angabe';

export function groupValueOf(task: Task, col: CustomColumn): string {
  if (col.type === 'status') return task.status;
  if (col.type === 'priority') return task.priority;
  return customValueOf(task, col.id);
}

/**
 * Split the already-sorted top-level tasks into one section per category, in the column's
 * category order, then „Ohne Angabe" — the empty value and a value no longer in the list alike.
 * Each section keeps the order it was given, and empty sections are left out.
 */
export function groupTasks(sorted: Task[], col: CustomColumn): TaskSection[] {
  const options = parseColumnOptions(col.options);
  const sections: TaskSection[] = options.map((o) => ({ key: o.value, label: o.label, color: o.color, tasks: [] }));
  const rest: TaskSection = { key: '', label: NO_CATEGORY, color: null, tasks: [] };
  const byValue = new Map(sections.map((s) => [s.key, s]));
  for (const t of sorted) (byValue.get(groupValueOf(t, col)) ?? rest).tasks.push(t);
  return [...sections, rest].filter((s) => s.tasks.length > 0);
}
