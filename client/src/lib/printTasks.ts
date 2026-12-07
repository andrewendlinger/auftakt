import { customValueOf, parseColumnOptions, type CustomColumn, type Task } from '../api/types';
import { formatDate } from './dates';

export interface StatusGroup {
  label: string;
  color: string;
  tasks: Task[];
}

/**
 * The Ein-Pager's open tasks, one block per Status option in the column's order, empty ones
 * skipped. A status no open option knows lands in a trailing „Ohne Status" — keyed on the grouped
 * options, so a second done-flagged option cannot make a task vanish from the sheet (PGS-14).
 */
export function groupByStatus(tasks: readonly Task[], columns: readonly CustomColumn[]): StatusGroup[] {
  const statusCol = columns.find((c) => c.kind === 'builtin' && c.key === 'status');
  const grouped = parseColumnOptions(statusCol?.options).filter((o) => !o.done);
  const groups = grouped
    .map((o) => ({ label: o.label, color: o.color, tasks: tasks.filter((t) => t.status === o.value) }))
    .filter((g) => g.tasks.length > 0);
  const known = new Set(grouped.map((o) => o.value));
  const rest = tasks.filter((t) => !known.has(t.status));
  if (rest.length > 0) groups.push({ label: 'Ohne Status', color: '#d4d4d4', tasks: rest });
  return groups;
}

/** A custom column's value as printed text: ✓ for a ticked checkbox, an option's label, a German date. */
export function printCustomValue(task: Task, col: CustomColumn): string {
  const raw = customValueOf(task, col.id);
  if (!raw) return '';
  if (col.type === 'checkbox') return raw === 'true' ? '✓' : '';
  if (col.type === 'select') return parseColumnOptions(col.options).find((o) => o.value === raw)?.label ?? raw;
  if (col.type === 'date') return formatDate(raw);
  return raw;
}
