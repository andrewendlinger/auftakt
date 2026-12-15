import { describe, expect, it } from 'vitest';
import type { CustomColumn, Task } from '../api/types';
import {
  DONE_LABEL,
  DONE_SECTION,
  NO_CATEGORY,
  canMoveInto,
  groupColumn,
  groupPatch,
  groupableColumns,
  sectionTasks,
} from './taskGroups';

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

describe('sectionTasks', () => {
  it('follows the category order, keeps each section in the order given, and ends with the rest', () => {
    const sections = sectionTasks([task(1, 'haus'), task(2), task(3, 'ich'), task(4, 'haus'), task(5, 'weg')], wer, 'done');
    expect(sections.map((s) => [s.label, ids(s.tasks)])).toEqual([
      ['ICH', [3]],
      ['HAUS', [1, 4]],
      [NO_CATEGORY, [2, 5]],
    ]);
  });

  it('keeps an empty category as a heading to drag to, but „Ohne Angabe" only when it holds something', () => {
    expect(sectionTasks([task(1, 'ich')], wer, 'done').map((s) => [s.key, ids(s.tasks)])).toEqual([
      ['ich', [1]],
      ['haus', []],
    ]);
    expect(sectionTasks([], wer, 'done').map((s) => s.key)).toEqual(['ich', 'haus']);
  });

  it('collects the done tasks under „Erledigt" at the end, whatever their category', () => {
    const sections = sectionTasks([task(1, 'ich', 'done'), task(2, 'haus'), task(3, 'ich')], wer, 'done');
    expect(sections.map((s) => [s.key, s.label, ids(s.tasks)])).toEqual([
      ['ich', 'ICH', [3]],
      ['haus', 'HAUS', [2]],
      [DONE_SECTION, DONE_LABEL, [1]],
    ]);
  });

  it('ungrouped, splits only the done tasks off, under „Erledigt"', () => {
    expect(sectionTasks([task(1, 'ich', 'done'), task(2), task(3)], null, 'done').map((s) => [s.key, ids(s.tasks)])).toEqual([
      ['', [2, 3]],
      [DONE_SECTION, [1]],
    ]);
    expect(sectionTasks([task(2)], null, 'done').map((s) => s.key)).toEqual(['']);
  });

  it('reads a built-in column from the task itself, and Status’s done category is „Erledigt"', () => {
    const sections = sectionTasks([task(1, undefined, 'done'), task(2)], status, 'done');
    expect(sections.map((s) => [s.key, ids(s.tasks)])).toEqual([
      ['new', [2]],
      [DONE_SECTION, [1]],
    ]);
  });
});

describe('canMoveInto', () => {
  it('takes any category, but not „Erledigt" and not a blank Status', () => {
    expect(canMoveInto(wer, 'ich')).toBe(true);
    expect(canMoveInto(wer, '')).toBe(true);
    expect(canMoveInto(wer, DONE_SECTION)).toBe(false);
    expect(canMoveInto(status, 'new')).toBe(true);
    expect(canMoveInto(status, '')).toBe(false);
    expect(canMoveInto(status, DONE_SECTION)).toBe(false);
  });
});

describe('groupPatch', () => {
  it('writes the grouping column, and for a custom one only its own key', () => {
    expect(groupPatch(status, 'new')).toEqual({ status: 'new' });
    expect(groupPatch(priority, 'hoch')).toEqual({ priority: 'hoch' });
    expect(groupPatch(wer, '')).toEqual({ custom_values: { '8': '' } });
  });
});
