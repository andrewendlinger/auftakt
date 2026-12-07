import { describe, expect, it } from 'vitest';
import type { CustomColumn, Task } from '../api/types';
import { groupByStatus, printCustomValue } from './printTasks';

const status = {
  id: 1,
  kind: 'builtin',
  key: 'status',
  options: JSON.stringify([
    { value: 'neu', label: 'Neu', color: '#eee' },
    { value: 'arbeit', label: 'In Arbeit', color: '#ccf' },
    { value: 'fertig', label: 'Fertig', color: '#cfc', done: true },
    { value: 'auch-fertig', label: 'Auch fertig', color: '#cfc', done: true },
  ]),
} as CustomColumn;
const task = (id: number, s: string, custom: Record<string, string> = {}): Task =>
  ({ id, status: s, title: `T${id}`, custom_values: JSON.stringify(custom) }) as unknown as Task;

describe('groupByStatus', () => {
  it('groups by the open options in their order, skipping empty ones', () => {
    const g = groupByStatus([task(1, 'arbeit'), task(2, 'arbeit'), task(3, 'neu')], [status]);
    expect(g.map((x) => [x.label, x.tasks.map((t) => t.id)])).toEqual([
      ['Neu', [3]],
      ['In Arbeit', [1, 2]],
    ]);
  });
  it('catches unknown and second-done statuses instead of dropping them', () => {
    const g = groupByStatus([task(1, 'weg'), task(2, 'auch-fertig')], [status]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ label: 'Ohne Status' });
    expect(g[0]!.tasks.map((t) => t.id)).toEqual([1, 2]);
  });
});

describe('printCustomValue', () => {
  const col = (id: number, type: string, options?: unknown): CustomColumn =>
    ({ id, type, kind: 'custom', options: options ? JSON.stringify(options) : null }) as unknown as CustomColumn;
  it('prints checkboxes, options and dates readably', () => {
    const t = task(1, 'neu', { 5: 'true', 6: 'b', 7: '2026-12-24', 8: 'frei' });
    expect(printCustomValue(t, col(5, 'checkbox'))).toBe('✓');
    expect(printCustomValue(t, col(6, 'select', [{ value: 'b', label: 'Bestätigt' }]))).toBe('Bestätigt');
    expect(printCustomValue(t, col(7, 'date'))).toBe('24.12.2026');
    expect(printCustomValue(t, col(8, 'text'))).toBe('frei');
    expect(printCustomValue(t, col(9, 'text'))).toBe('');
  });
});
