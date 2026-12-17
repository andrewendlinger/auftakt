import { describe, expect, it } from 'vitest';
import type { Bereich } from '../api/types';
import { OVERVIEW, pageTabs, resolveTab, tabLayout, tabOf } from './pageTabs';

const b = (key: string, kind: Bereich['kind'], x: number, y: number, extra: Partial<Bereich> = {}): Bereich => ({
  key,
  kind,
  x,
  w: 6,
  y,
  ...extra,
});

// The second Gruppe reads first (lower y); Aufgaben outside, one more inside the Technik Gruppe.
const layout: Bereich[] = [
  b('aufgaben', 'aufgaben', 0, 0, { w: 12 }),
  b('technik', 'gruppe', 6, 2, { title: 'Technik', children: [b('tn', 'notiz', 0, 0), b('ta', 'aufgaben', 6, 0)] }),
  b('programm', 'gruppe', 0, 1, { title: 'Programm', children: [b('pn', 'notiz', 0, 0), b('pl', 'links', 6, 0)] }),
  b('kontakte', 'kontakte', 0, 3),
];

describe('pageTabs', () => {
  it('puts „Überblick" first, then one tab per Gruppe in reading order', () => {
    expect(pageTabs(layout, [])).toEqual([
      { key: OVERVIEW, title: 'Überblick' },
      { key: 'programm', title: 'Programm' },
      { key: 'technik', title: 'Technik' },
    ]);
  });

  it('leaves out „Überblick" when everything stands in a Gruppe', () => {
    const groups = layout.filter((x) => x.kind === 'gruppe');
    expect(pageTabs(groups, []).map((t) => t.key)).toEqual(['programm', 'technik']);
  });

  it('shows no tabs for a page without Gruppen, or one that would get a single tab', () => {
    expect(pageTabs([b('aufgaben', 'aufgaben', 0, 0)], [])).toEqual([]);
    expect(pageTabs([layout[1]!], [])).toEqual([]);
    expect(pageTabs([], [])).toEqual([]);
  });

  it('names an untitled Gruppe by its kind', () => {
    expect(pageTabs([b('a', 'aufgaben', 0, 0), b('g', 'gruppe', 0, 1)], [])[1]).toEqual({ key: 'g', title: 'Gruppe' });
  });
});

describe('resolveTab', () => {
  const tabs = pageTabs(layout, []);
  it('keeps a tab the page has and falls back to the first otherwise', () => {
    expect(resolveTab(tabs, 'technik')).toBe('technik');
    expect(resolveTab(tabs, 'weg')).toBe(OVERVIEW);
    expect(resolveTab(tabs, undefined)).toBe(OVERVIEW);
  });
});

describe('tabLayout', () => {
  it('shows the Bereiche outside the Gruppen where they stand under „Überblick"', () => {
    expect(tabLayout(layout, OVERVIEW)).toEqual([layout[0], layout[3]]);
  });

  it('shows one Gruppe across the full width and leaves the layout untouched', () => {
    expect(tabLayout(layout, 'technik')).toEqual([{ ...layout[1], x: 0, w: 12 }]);
    expect(layout[1]).toMatchObject({ x: 6, w: 6 });
  });
});

describe('tabOf', () => {
  it('finds the tab of an item by the placement rule, a Gruppe child included', () => {
    expect(tabOf(layout, 'aufgaben', 'ta')).toBe('technik');
    expect(tabOf(layout, 'links', 'pl')).toBe('programm');
    expect(tabOf(layout, 'notiz', 'tn')).toBe('technik');
    expect(tabOf(layout, 'aufgaben', 'aufgaben')).toBe(OVERVIEW);
  });

  it('sends NULL and unknown keys where the primary Bereich of the kind is', () => {
    expect(tabOf(layout, 'aufgaben', null)).toBe(OVERVIEW);
    expect(tabOf(layout, 'links', 'weg')).toBe('programm');
  });

  it('answers null for a kind the page has no Bereich of', () => {
    expect(tabOf(layout, 'termine', null)).toBeNull();
  });
});
