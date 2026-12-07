import { describe, expect, it } from 'vitest';
import type { PageType, TreePage } from '../api/types';
import { buildTree } from './pageTree';
import { appendIndex, isNoMove, isWithin, moveRefusal, refRefusal, TREE_INDENT, treeDrop, type TreeRow } from './treeMoves';

const page = (id: number, parent_id: number | null, extra: Partial<TreePage> = {}): TreePage =>
  ({ id, parent_id, type_id: 1, sort_order: id, name: `S${id}`, color: null, icon: null, refs: [], ...extra }) as TreePage;

// 1 root → 2 (→ 4, 5), 3 (→ 6); 5 is also shown under 3.
const tree = buildTree(
  [page(1, null), page(2, 1), page(3, 1), page(4, 2), page(5, 2, { refs: [3] }), page(6, 3)],
  [{ id: 1, key: 'seite' } as PageType],
);

// The sidebar as rendered: 32 px rows, children before the references shown under a page.
const order: Array<Omit<TreeRow, 'top' | 'bottom' | 'expanded'>> = [
  { key: '1', kind: 'page', pageId: 1, depth: 0 },
  { key: '2', kind: 'page', pageId: 2, depth: 1 },
  { key: '4', kind: 'page', pageId: 4, depth: 2 },
  { key: '5', kind: 'page', pageId: 5, depth: 2 },
  { key: '3', kind: 'page', pageId: 3, depth: 1 },
  { key: '6', kind: 'page', pageId: 6, depth: 2 },
  { key: 'ref:3:5', kind: 'ref', pageId: 5, under: 3, depth: 2 },
];
const rows: TreeRow[] = order.map((r, i) => ({ ...r, expanded: true, top: i * 32, bottom: i * 32 + 32 }));
const rowAt = (key: string, rel: number) => {
  const r = rows.find((x) => x.key === key)!;
  return r.top + rel * 32;
};
const X = 100;
const grab = (id: number) => ({ id, startX: X, startDepth: rows.find((r) => r.kind === 'page' && r.pageId === id)!.depth });

describe('tree rules', () => {
  it('knows a page’s own subtree', () => {
    expect(isWithin(tree, 4, 2)).toBe(true);
    expect(isWithin(tree, 2, 2)).toBe(true);
    expect(isWithin(tree, 6, 2)).toBe(false);
  });

  it('refuses references the server refuses, in its words', () => {
    expect(refRefusal(tree, 1, 2)).toBe('Die Festivalseite steht schon über allem.');
    expect(refRefusal(tree, 2, 4)).toBe('Eine Seite kann nicht unter sich selbst erscheinen.');
    expect(refRefusal(tree, 4, 2)).toBe('Die Seite liegt schon hier.');
    expect(refRefusal(tree, 5, 3)).toBe('Die Seite wird hier schon gezeigt.');
    expect(refRefusal(tree, 4, 3)).toBeNull();
  });

  it('never moves the root or a page into its own subtree', () => {
    expect(moveRefusal(tree, 1, 2)).not.toBeNull();
    expect(moveRefusal(tree, 2, 4)).not.toBeNull();
    expect(moveRefusal(tree, 4, 3)).toBeNull();
  });
});

describe('treeDrop — the sidebar re-nest gesture', () => {
  it('drops between two rows at the depth the pointer’s sideways offset picks', () => {
    // Page 6 below page 4: straight down keeps depth 2 → after 4 under 2.
    expect(treeDrop(tree, rows, grab(6), { x: X, y: rowAt('4', 0.85), alt: false })).toMatchObject({
      mode: 'move',
      parentId: 2,
      index: 1,
      label: '→ in „S2“, nach „S4“',
    });
    // One indent to the right nests it into 4.
    expect(treeDrop(tree, rows, grab(6), { x: X + TREE_INDENT, y: rowAt('4', 0.85), alt: false })).toMatchObject({
      parentId: 4,
      index: 0,
    });
  });

  it('drops into the middle of a row as its last child', () => {
    expect(treeDrop(tree, rows, grab(4), { x: X, y: rowAt('3', 0.5), alt: false })).toMatchObject({
      mode: 'move',
      parentId: 3,
      index: 1,
      into: '3',
    });
  });

  it('drops onto the root row as the root’s last child, wherever on the row', () => {
    expect(treeDrop(tree, rows, grab(4), { x: X, y: rowAt('1', 0.1), alt: false })).toMatchObject({ parentId: 1, index: 2 });
  });

  it('in- and outdents in place over the page’s own old row', () => {
    // 5 sits between 4 (depth 2) and 3 (depth 1): left comes out to the root after 2, right nests into 4.
    expect(treeDrop(tree, rows, grab(5), { x: X - TREE_INDENT, y: rowAt('5', 0.5), alt: false })).toMatchObject({
      parentId: 1,
      index: 1,
    });
    expect(treeDrop(tree, rows, grab(5), { x: X + TREE_INDENT, y: rowAt('5', 0.5), alt: false })).toMatchObject({
      parentId: 4,
      index: 0,
    });
    const stay = treeDrop(tree, rows, grab(5), { x: X, y: rowAt('5', 0.5), alt: false });
    expect(stay && stay.mode === 'move' && isNoMove(tree, 5, stay)).toBe(true);
  });

  it('never nests deeper than one below the row above, nor below a reference row', () => {
    // Below the list's last row, a reference: it holds nothing, so depth stays at most 2.
    const end = treeDrop(tree, rows, grab(4), { x: X + 5 * TREE_INDENT, y: rows.at(-1)!.bottom + 10, alt: false });
    expect(end).toMatchObject({ parentId: 3, index: 1, label: '→ in „S3“, am Ende' });
    const out = treeDrop(tree, rows, grab(4), { x: X - TREE_INDENT, y: rows.at(-1)!.bottom + 10, alt: false });
    expect(out).toMatchObject({ parentId: 1, index: 2 });
  });

  it('with Alt adds a reference and says why one is refused', () => {
    expect(treeDrop(tree, rows, grab(4), { x: X, y: rowAt('3', 0.5), alt: true })).toEqual({
      mode: 'ref',
      underId: 3,
      rowKey: '3',
      reason: null,
    });
    expect(treeDrop(tree, rows, grab(4), { x: X, y: rowAt('2', 0.5), alt: true })).toMatchObject({ reason: 'Die Seite liegt schon hier.' });
    expect(treeDrop(tree, rows, grab(4), { x: X, y: rowAt('ref:3:5', 0.5), alt: true })).toMatchObject({
      reason: 'ein Verweis kann nichts enthalten',
    });
  });
});

describe('appendIndex', () => {
  it('is the end under a parent, counted without the page itself', () => {
    expect(appendIndex(tree, 6, 2)).toBe(2);
    expect(appendIndex(tree, 5, 2)).toBe(1);
    // 5 is already 2's last child: appending it there is no move; 4 would move to the end.
    expect(isNoMove(tree, 5, { parentId: 2, index: appendIndex(tree, 5, 2) })).toBe(true);
    expect(isNoMove(tree, 4, { parentId: 2, index: appendIndex(tree, 4, 2) })).toBe(false);
  });
});
