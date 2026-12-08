import { describe, expect, it } from 'vitest';
import type { Bereich } from '../api/types';
import {
  addToGroup,
  adoptionMessage,
  sameList,
  freeColumn,
  freshKey,
  holdingCounts,
  landGesture,
  moveIntoGroup,
  newBereich,
  patchBereich,
  removalOf,
  sameArrangement,
} from './arrange';
import { flow } from './gridLayout';

const b = (key: string, kind: Bereich['kind'], x: number, w: number, y: number, extra: Partial<Bereich> = {}): Bereich => ({
  key,
  kind,
  x,
  w,
  y,
  ...extra,
});

// Aufgaben (8) | Termine (4) on top, Kontakte below, a Gruppe holding Links + Notiz.
const layout: Bereich[] = [
  b('auf', 'aufgaben', 0, 8, 0),
  b('ter', 'termine', 8, 4, 1),
  b('kon', 'kontakte', 0, 6, 2),
  b('grp', 'gruppe', 6, 6, 3, { title: 'Technik', children: [b('lnk', 'links', 0, 4, 0), b('not', 'notiz', 0, 4, 1)] }),
];

describe('keys and new Bereiche', () => {
  it('never hands out a key the layout already uses', () => {
    const seq = [0, 0, 0.5];
    const key = freshKey('termine', new Set(['termine-0000']), () => seq.shift()!);
    expect(key).toMatch(/^termine-[0-9a-z]{4}$/);
    expect(key).not.toBe('termine-0000');
  });

  it('starts a Gruppe empty and titled, a Notiz titled, a view rolled up', () => {
    expect(newBereich('gruppe', 'g')).toMatchObject({ kind: 'gruppe', w: 6, title: 'Neue Gruppe', children: [] });
    expect(newBereich('notiz', 'n').title).toBe('Neue Notiz');
    expect(newBereich('statistik', 's').config).toEqual({ rollup: true });
    expect(newBereich('aufgaben', 'a').config).toBeUndefined();
  });

  it('adds a catalog Bereich where the skyline is lowest', () => {
    // The Gruppe on the right is short, so the right half's skyline ends higher than the left's.
    const short = (x: Bereich) => (x.key === 'grp' ? 50 : 300);
    expect(freeColumn(layout, 4, short)).toBe(6);
  });

  it('counts a capped Bereich at the height it shrank to, not at its cap', () => {
    // Kontakte capped at 900 but measuring 50: the left half is the low one.
    const capped = patchBereich(layout, 'kon', { h: 900 });
    const measured = (x: Bereich) => (x.key === 'kon' ? 50 : 300);
    expect(freeColumn(capped, 4, measured)).toBe(0);
  });
});

describe('Gruppe edits', () => {
  it('refuses a Gruppe inside a Gruppe and a full Gruppe', () => {
    expect(addToGroup(layout, 'grp', newBereich('gruppe', 'g2'))).toBeNull();
    const full = addToGroup(addToGroup(layout, 'grp', newBereich('kontakte', 'k2'))!, 'grp', newBereich('termine', 't2'))!;
    expect(addToGroup(full, 'grp', newBereich('links', 'l3'))).toBeNull();
  });

  it('moves a top-level Bereich into a Gruppe as a child without columns or height', () => {
    const tall = patchBereich(layout, 'kon', { h: 300 });
    const next = moveIntoGroup(tall, 'kon', 'grp', 1)!;
    expect(next.map((x) => x.key)).toEqual(['auf', 'ter', 'grp']);
    const grp = next.find((x) => x.key === 'grp')!;
    expect(grp.children!.map((c) => c.key)).toEqual(['lnk', 'kon', 'not']);
    expect(grp.children![1]).toEqual({ key: 'kon', kind: 'kontakte', x: 0, w: 4, y: 1 });
  });

  it('reorders inside the Gruppe, and answers null when nothing changes', () => {
    expect(moveIntoGroup(layout, 'not', 'grp', 0)!.find((x) => x.key === 'grp')!.children!.map((c) => c.key)).toEqual([
      'not',
      'lnk',
    ]);
    expect(moveIntoGroup(layout, 'lnk', 'grp', 0)).toBeNull();
  });

  it('patches a child in place and removes fields set to undefined', () => {
    const titled = patchBereich(layout, 'lnk', { title: 'Verträge' });
    expect(titled[3]!.children![0]!.title).toBe('Verträge');
    expect('title' in patchBereich(titled, 'lnk', { title: undefined })[3]!.children![0]!).toBe(false);
  });
});

describe('landGesture', () => {
  const placed = flow(layout.map((x, i) => ({ id: x.key, x: x.x, w: x.w, key: i, h: 100 })));

  it('writes nothing when the boxes land where they started', () => {
    expect(landGesture(layout, { placed })).toBeNull();
  });

  it('takes columns and reading order from where the boxes landed', () => {
    // Termine and Aufgaben trade places in the top band.
    const swapped = placed.map((p) => (p.id === 'auf' ? { ...p, x: 4 } : p.id === 'ter' ? { ...p, x: 0 } : p));
    const next = landGesture(layout, { placed: swapped })!;
    expect(next.map((x) => [x.key, x.x, x.y])).toEqual([
      ['ter', 0, 0],
      ['auf', 4, 1],
      ['kon', 0, 2],
      ['grp', 6, 3],
    ]);
  });

  it('sets and clears a fixed height on resize', () => {
    const fixed = landGesture(layout, { placed, resized: { key: 'ter', w: 4, h: 240 } })!;
    expect(fixed.find((x) => x.key === 'ter')!.h).toBe(240);
    const free = landGesture(fixed, { placed, resized: { key: 'ter', w: 4, h: null } })!;
    expect('h' in free.find((x) => x.key === 'ter')!).toBe(false);
  });

  it('lifts a Gruppe child onto the grid, never narrower than its kind allows', () => {
    const next = landGesture(layout, { placed: [...placed, { id: 'lnk', x: 0, w: 2, h: 100, key: 9, top: 9999 }], lifted: 'lnk' })!;
    expect(next.find((x) => x.key === 'grp')!.children!.map((c) => c.key)).toEqual(['not']);
    expect(next.at(-1)).toMatchObject({ key: 'lnk', kind: 'links', x: 0, w: 3, y: 4 });
  });

  it('compares by what the user sees, not by raw order keys', () => {
    const sparse = layout.map((x, i) => ({ ...x, y: i * 10 }));
    expect(sameArrangement(layout, sparse)).toBe(true);
    expect(sameArrangement(layout, patchBereich(layout, 'kon', { config: { rollup: true } }))).toBe(false);
  });
});

describe('removing a Bereich (SPEC §1)', () => {
  const two = [...layout, b('auf2', 'aufgaben', 0, 8, 4, { title: 'Zweite' })];

  it('counts entries by placement: unknown keys land in the primary, blank notes do not count', () => {
    const counts = holdingCounts(
      layout,
      { aufgaben: [{ bereich_key: null }, { bereich_key: 'gone' }, { bereich_key: 'auf' }], links: [{ bereich_key: 'lnk' }] },
      [
        { bereich_key: 'not', body: '  ' },
        { bereich_key: 'old', body: 'text of a removed Notiz' },
      ],
    );
    expect(Object.fromEntries(counts)).toEqual({ auf: 3, lnk: 1 });
  });

  it('offers a move only when a same-kind Bereich stays', () => {
    const counts = new Map([['auf', 2]]);
    expect(removalOf(layout, 'auf', counts)).toMatchObject({ canMove: false, held: [{ count: 2, alternatives: [] }] });
    const r = removalOf(two, 'auf', counts)!;
    expect(r.canMove).toBe(true);
    expect(r.held[0]!.alternatives.map((x) => x.key)).toEqual(['auf2']);
  });

  it('asks nothing for an empty Bereich', () => {
    expect(removalOf(layout, 'ter', new Map())).toEqual({ held: [], canMove: false });
  });

  it('never moves a Notiz with text — a Gruppe holding one can only go with its entries', () => {
    const counts = new Map([
      ['lnk', 1],
      ['not', 1],
    ]);
    const withLinks = [...layout, b('lnk2', 'links', 0, 4, 5)];
    const r = removalOf(withLinks, 'grp', counts)!;
    expect(r.held.map((h) => h.part.key)).toEqual(['lnk', 'not']);
    expect(r.canMove).toBe(false);
  });
});

describe('adoptionMessage', () => {
  const base = 'Vorlage für alle Projekte übernommen';
  it('says nothing more when the server only swapped the template', () => {
    expect(adoptionMessage(base, { frozen: [], collapsed: [5] }, 5)).toBe(base);
  });
  it('names frozen followers and pages that follow again, not the adopting page', () => {
    expect(adoptionMessage(base, { frozen: [2, 3], collapsed: [5, 9] }, 5)).toBe(
      `${base} — 2 Seiten behalten ihr Layout, weil sonst Einträge verschwänden, eine Seite folgt ihr wieder`,
    );
    expect(adoptionMessage(base, { frozen: [2], collapsed: [] }, 5)).toBe(
      `${base} — eine Seite behält ihr Layout, weil sonst Einträge verschwänden`,
    );
  });
});

describe('sameList', () => {
  const layout = [
    { key: 'a1', kind: 'aufgaben', x: 0, w: 8, y: 0 },
    { key: 'a2', kind: 'aufgaben', x: 0, w: 8, y: 1 },
  ] as Bereich[];
  it('reads NULL and unknown keys as the primary', () => {
    expect(sameList(layout, 'aufgaben', null, 'a1')).toBe(true);
    expect(sameList(layout, 'aufgaben', 'gone', 'a1')).toBe(true);
    expect(sameList(layout, 'aufgaben', null, 'a2')).toBe(false);
    expect(sameList(layout, 'aufgaben', 'a2', 'a2')).toBe(true);
  });
  it('never calls two keys the same on a page with no list of the kind', () => {
    expect(sameList([], 'aufgaben', null, 'a1')).toBe(false);
  });
});
