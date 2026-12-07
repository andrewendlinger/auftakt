import { describe, expect, it } from 'vitest';
import type { Bereich } from '../api/types';
import { bereichTitle, parseLayout, placementKey, withConfig } from './bereiche';

/**
 * Placement decides which list an item shows in. The client restates the server's rule
 * (server/src/lib/bereiche.ts), so a drift here shows an item in one Bereich while the server
 * counts it in another — these cases pin the rule as SPEC §1 states it.
 */

const b = (key: string, kind: Bereich['kind'], x: number, y: number, extra: Partial<Bereich> = {}): Bereich => ({
  key,
  kind,
  x,
  w: 6,
  y,
  ...extra,
});

// Two Aufgaben Bereiche — the second one first in reading order — and a third inside a Gruppe.
const layout: Bereich[] = [
  b('a2', 'aufgaben', 6, 0),
  b('a1', 'aufgaben', 0, 0),
  b('g', 'gruppe', 0, 1, { children: [b('a3', 'aufgaben', 0, 0), b('k', 'kontakte', 6, 0)] }),
];

describe('placementKey', () => {
  it('sends NULL to the first Bereich of its kind in reading order (y, then x)', () => {
    expect(placementKey(layout, 'aufgaben', null)).toBe('a1');
  });

  it('keeps a key that names a Bereich of the same kind, a Gruppe child included', () => {
    expect(placementKey(layout, 'aufgaben', 'a2')).toBe('a2');
    expect(placementKey(layout, 'aufgaben', 'a3')).toBe('a3');
  });

  it('sends an unknown key, or one naming another kind, to the primary', () => {
    expect(placementKey(layout, 'aufgaben', 'weg')).toBe('a1');
    expect(placementKey(layout, 'aufgaben', 'k')).toBe('a1');
  });

  it('answers null when the page has no Bereich of the kind', () => {
    expect(placementKey(layout, 'termine', null)).toBeNull();
  });
});

describe('parseLayout', () => {
  it('reads null, junk and the wrong shape as an empty layout', () => {
    for (const raw of [null, undefined, '', 'nonsense', '{}', '3']) expect(parseLayout(raw)).toEqual([]);
  });

  it('drops entries without a key or with an unknown kind, keeping the rest', () => {
    const raw = JSON.stringify([{ kind: 'aufgaben' }, { key: 'x', kind: 'zauberei' }, { key: 'n', kind: 'notiz', x: 0, w: 4, y: 2 }]);
    expect(parseLayout(raw)).toEqual([{ key: 'n', kind: 'notiz', x: 0, w: 4, y: 2 }]);
  });

  it('does not nest a Gruppe inside a Gruppe', () => {
    const raw = JSON.stringify([{ key: 'g', kind: 'gruppe', x: 0, w: 12, y: 0, children: [{ key: 'h', kind: 'gruppe', x: 0, w: 6, y: 0, children: [{ key: 'z', kind: 'notiz', x: 0, w: 6, y: 0 }] }] }]);
    expect(parseLayout(raw)[0]?.children?.[0]?.children).toBeUndefined();
  });
});

describe('withConfig', () => {
  it('replaces one Bereich’s config, inside a Gruppe too, without touching the input', () => {
    const next = withConfig(layout, 'k', { rollup: true });
    expect(next[2]?.children?.[1]?.config).toEqual({ rollup: true });
    expect(layout[2]?.children?.[1]?.config).toBeUndefined();
  });
});

describe('bereichTitle', () => {
  const types = [{ key: 'projekt', plural: 'Projekte' }] as never[];
  it('prefers the stored title', () => {
    expect(bereichTitle(b('n', 'notiz', 0, 0, { title: 'Hinweise' }), types)).toBe('Hinweise');
  });

  it('names a one-type Unterseiten Bereich after the type, „Alle …" with roll-up', () => {
    const u = b('u', 'unterseiten', 0, 0, { config: { typeFilter: ['projekt'] } });
    expect(bereichTitle(u, types)).toBe('Projekte');
    expect(bereichTitle({ ...u, config: { typeFilter: ['projekt'], rollup: true } }, types)).toBe('Alle Projekte');
  });
});
