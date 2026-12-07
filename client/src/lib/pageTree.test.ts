import { describe, expect, it } from 'vitest';
import type { PageType, TreePage } from '../api/types';
import { projectShade } from './colors';
import { buildTree, descendants, nearestLive, pageColor, pathTo } from './pageTree';

const page = (id: number, parent_id: number | null, extra: Partial<TreePage> = {}): TreePage =>
  ({ id, parent_id, type_id: 1, sort_order: id, name: `S${id}`, color: null, icon: null, refs: [], ...extra }) as TreePage;
const types = [{ id: 1, key: 'seite', color: '#123456' }] as PageType[];

// 1 root (coloured) → 2 (coloured) → 3 → 4; 5 under the root, uncoloured, also shown under 2.
const tree = buildTree(
  [
    page(1, null, { color: '#aa0000' }),
    page(4, 3),
    page(3, 2),
    page(2, 1, { color: '#00aa00' }),
    page(5, 1, { refs: [2] }),
  ],
  types,
);

describe('pageColor (SPEC §1)', () => {
  it('uses the page’s own colour', () => {
    expect(pageColor(tree, tree.byId.get(2)!)).toBe('#00aa00');
  });

  it('shades the nearest coloured ancestor, seeded by the page’s own id', () => {
    expect(pageColor(tree, tree.byId.get(4)!)).toBe(projectShade('#00aa00', null, 4));
    expect(pageColor(tree, tree.byId.get(5)!)).toBe(projectShade('#aa0000', null, 5));
  });

  it('falls back to the type’s colour when nothing above is coloured', () => {
    const bare = buildTree([page(1, null), page(2, 1)], types);
    expect(pageColor(bare, bare.byId.get(2)!)).toBe('#123456');
  });
});

describe('tree walks', () => {
  it('follows the home path root-first', () => {
    expect(pathTo(tree, 4).map((p) => p.id)).toEqual([1, 2, 3, 4]);
  });

  it('lists the home subtree only — a reference is not a descendant', () => {
    expect(descendants(tree, 2).map((p) => p.id)).toEqual([3, 4]);
    expect(tree.refsUnder.get(2)?.map((p) => p.id)).toEqual([5]);
  });

  it('finds the deepest ancestor still in a fresher tree', () => {
    const after = buildTree([page(1, null), page(2, 1)], types);
    expect(nearestLive(after, [1, 2, 3])).toBe(2);
    expect(nearestLive(buildTree([page(1, null)], types), [1, 2, 3])).toBe(1);
    expect(nearestLive(buildTree([], types), [1, 2])).toBeUndefined();
  });

  it('survives a cycle in a corrupt answer', () => {
    const loop = buildTree([page(1, null), page(2, 3), page(3, 2)], types);
    expect(pathTo(loop, 2).map((p) => p.id)).toEqual([3, 2]);
    expect(descendants(loop, 2).map((p) => p.id)).toEqual([3]);
  });
});
