import { describe, expect, it } from 'vitest';
import type { CustomColumn, Task } from '../api/types';
import { NO_CATEGORY, groupColumn, groupTasks, groupableColumns } from './taskGroups';

// Only the fields the module reads.
const col = (over: Partial<CustomColumn>): CustomColumn =>
  ({ id: 0, kind: 'custom', key: null, name: '', enabled: 1, sort_order: 0, options: null, ...over }) as CustomColumn;
const options = (...values: string[]) =>
  JSON.stringify(values.map((v) => ({ value: v, label: v.toUpperCase(), color: '#eeeeee' })));

const status = col({ id: 1, kind: 'builtin', key: 'status', type: 'status', options: options('new', 'done') });
const priority = col({ id: 3, kind: 'builtin', key: 'priority', type: 'priority', enabled: 0, options: options('hoch') });
const title = col({ id: 2, kind: 'builtin', key: 'title', type: 'title' });
const wer = col({ id: 8, name: 'Wer ist dran?', type: 'select', sort_order: 5, options: options('ich', 'haus') });
const text = col({ id: 9, type: 'text', sort_order: 6 });

const task = (id: number, wer?: string, st = 'new'): Task =>
  ({ id, status: st, priority: 'hoch', custom_values: JSON.stringify(wer === undefined ? {} : { 8: wer }) }) as unknown as Task;
const ids = (tasks: Task[]) => tasks.map((t) => t.id);

describe('groupableColumns', () => {
  it('offers the visible columns with categories, in display order', () => {
    expect(groupableColumns([wer, text, title, priority, status]).map((c) => c.id)).toEqual([1, 8]);
  });
});

describe('groupColumn', () => {
  it('resolves a stored id to its column', () => {
    expect(groupColumn('custom:8', [status, wer])).toBe(wer);
    expect(groupColumn('status', [status, wer])).toBe(status);
  });

  it('groups by nothing for an empty, hidden, deleted or ungroupable column', () => {
    expect(groupColumn('', [status, wer])).toBeNull();
    expect(groupColumn('priority', [status, priority])).toBeNull();
    expect(groupColumn('custom:8', [status])).toBeNull();
    expect(groupColumn('custom:9', [status, text])).toBeNull();
  });
});

describe('groupTasks', () => {
  it('follows the category order, keeps each section in the order given, and ends with the rest', () => {
    const sections = groupTasks([task(1, 'haus'), task(2), task(3, 'ich'), task(4, 'haus'), task(5, 'weg')], wer);
    expect(sections.map((s) => [s.label, ids(s.tasks)])).toEqual([
      ['ICH', [3]],
      ['HAUS', [1, 4]],
      [NO_CATEGORY, [2, 5]],
    ]);
  });

  it('leaves out a category no task carries', () => {
    expect(groupTasks([task(1, 'ich')], wer).map((s) => s.key)).toEqual(['ich']);
    expect(groupTasks([], wer)).toEqual([]);
  });

  it('reads a built-in column from the task itself', () => {
    const sections = groupTasks([task(1, undefined, 'done'), task(2)], status);
    expect(sections.map((s) => [s.key, ids(s.tasks)])).toEqual([
      ['new', [2]],
      ['done', [1]],
    ]);
  });
});
