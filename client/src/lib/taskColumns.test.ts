import { describe, expect, it } from 'vitest';
import type { CustomColumn } from '../api/types';
import { columnVisible, visibleColumns } from './taskColumns';

// Only the fields the module reads; a real CustomColumn carries a dozen more.
const builtin = (key: string, enabled = 1): CustomColumn =>
  ({ id: 0, kind: 'builtin', key, name: key, enabled, sort_order: 0 }) as unknown as CustomColumn;
const custom = (id: number, enabled = 1, sort_order = 0): CustomColumn =>
  ({ id, kind: 'custom', key: `c${id}`, name: `Spalte ${id}`, enabled, sort_order }) as unknown as CustomColumn;

describe('columnVisible', () => {
  it('follows the column’s own switch — the one season-wide setting', () => {
    expect(columnVisible(builtin('due', 0))).toBe(false);
    expect(columnVisible(builtin('status'))).toBe(true);
    expect(columnVisible(custom(7, 0))).toBe(false);
  });
});

describe('visibleColumns', () => {
  it('filters and orders in one go, by sort_order then id (TTU-21)', () => {
    const cols = [custom(2, 1, 3), custom(1, 1, 5), custom(3, 0, 1), custom(4, 1, 3)];
    expect(visibleColumns(cols).map((c) => c.id)).toEqual([2, 4, 1]);
  });

  it('never mutates its input', () => {
    const cols = [custom(2), custom(1)];
    visibleColumns(cols);
    expect(cols.map((c) => c.id)).toEqual([2, 1]);
  });
});
