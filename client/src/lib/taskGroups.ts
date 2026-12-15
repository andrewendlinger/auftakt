import type { CustomColumn, Task, TaskUpdate } from '../api/types';
import { customValueOf, parseColumnOptions } from '../api/types';
import { colId, visibleColumns } from './taskColumns';

/**
 * The task table's sections: „Gruppieren nach" (one heading per category of Status, Priorität or
 * an Auswahl column) and „Erledigt" at the end. Pure, so `check:unit` reaches it.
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
  /**
   * The category's value; `''` for the tasks with none of the column's categories (and for the
   * one unheaded section of an ungrouped table); `DONE_SECTION` for „Erledigt".
   */
  key: string;
  label: string;
  color: string | null;
  tasks: Task[];
}

/** Heading of the tasks that carry none of the column's categories. */
export const NO_CATEGORY = 'Ohne Angabe';

/** „Erledigt"'s key. A NUL, so no category's value can be it: those come from typed labels. */
export const DONE_SECTION = '\u0000done';
export const DONE_LABEL = 'Erledigt';

export function groupValueOf(task: Task, col: CustomColumn): string {
  if (col.type === 'status') return task.status;
  if (col.type === 'priority') return task.priority;
  return customValueOf(task, col.id);
}

/**
 * Split the already-sorted top-level tasks into the table's sections. The open tasks come first:
 * ungrouped as one section without a heading, grouped as one section per category in the
 * column's category order, then „Ohne Angabe" for the empty value and a value no longer in the
 * list. The done tasks follow under „Erledigt". Each section keeps the order it was given.
 *
 * Every category keeps its heading even when nothing is in it, because a heading is where a task
 * is dragged to take that category. Two exceptions: „Ohne Angabe" only appears when something is
 * in it, and Status's done category is not a heading of its own — „Erledigt" is that category.
 */
export function sectionTasks(sorted: Task[], col: CustomColumn | null, doneValue: string): TaskSection[] {
  const open = sorted.filter((t) => t.status !== doneValue);
  const done = sorted.filter((t) => t.status === doneValue);
  const sections: TaskSection[] = [];
  if (!col) {
    sections.push({ key: '', label: '', color: null, tasks: open });
  } else {
    const options = parseColumnOptions(col.options).filter((o) => !(col.type === 'status' && o.value === doneValue));
    const categories: TaskSection[] = options.map((o) => ({ key: o.value, label: o.label, color: o.color, tasks: [] }));
    const rest: TaskSection = { key: '', label: NO_CATEGORY, color: null, tasks: [] };
    const byValue = new Map(categories.map((s) => [s.key, s]));
    for (const t of open) (byValue.get(groupValueOf(t, col)) ?? rest).tasks.push(t);
    sections.push(...categories);
    if (rest.tasks.length > 0) sections.push(rest);
  }
  if (done.length > 0) sections.push({ key: DONE_SECTION, label: DONE_LABEL, color: null, tasks: done });
  return sections;
}

/**
 * Whether a task may be dragged under this section's heading, i.e. take its category. Not into
 * „Erledigt" (the circle does that), and not a blank Status, which the server refuses.
 */
export function canMoveInto(col: CustomColumn, key: string): boolean {
  if (key === DONE_SECTION) return false;
  return !(col.type === 'status' && key === '');
}

/** The write that gives a task the category `value` of the grouping column. */
export function groupPatch(col: CustomColumn, value: string): TaskUpdate {
  if (col.type === 'status') return { status: value };
  if (col.type === 'priority') return { priority: value };
  return { custom_values: { [String(col.id)]: value } };
}
