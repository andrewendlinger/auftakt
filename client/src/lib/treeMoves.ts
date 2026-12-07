import type { ID } from '../api/types';
import { pathTo, type PageTree } from './pageTree';

/**
 * Where a page can go in the tree — the client half of the server's `movePage` and `refRefusal`
 * (server/src/lib/pages.ts), so the sidebar and the pickers can say „not there" before asking.
 * Pure; the server stays the judge.
 */

/** Is `id` the page `ancestor` itself or somewhere below it (home tree only)? Cycle-guarded. */
export function isWithin(tree: PageTree, id: ID, ancestor: ID): boolean {
  const seen = new Set<ID>();
  let cur = tree.byId.get(id);
  while (cur && !seen.has(cur.id)) {
    if (cur.id === ancestor) return true;
    seen.add(cur.id);
    cur = cur.parent_id === null ? undefined : tree.byId.get(cur.parent_id);
  }
  return false;
}

/** Why `pageId` cannot also be shown under `underId`, or null — the server's `refRefusal` wording. */
export function refRefusal(tree: PageTree, pageId: ID, underId: ID): string | null {
  const page = tree.byId.get(pageId);
  if (!page) return 'Die Seite gibt es nicht (mehr).';
  if (page.parent_id === null) return 'Die Festivalseite steht schon über allem.';
  if (isWithin(tree, underId, pageId)) return 'Eine Seite kann nicht unter sich selbst erscheinen.';
  if (page.parent_id === underId) return 'Die Seite liegt schon hier.';
  if (page.refs.includes(underId)) return 'Die Seite wird hier schon gezeigt.';
  return null;
}

/** Why `pageId` cannot move under `parentId`, or null. */
export function moveRefusal(tree: PageTree, pageId: ID, parentId: ID): string | null {
  const page = tree.byId.get(pageId);
  if (!page) return 'Die Seite gibt es nicht (mehr).';
  if (page.parent_id === null) return 'Die Festivalseite lässt sich nicht verschieben.';
  if (isWithin(tree, parentId, pageId)) return 'liegt darin';
  return null;
}

/* ---------- the sidebar's re-nest gesture ---------- */

/** One rendered tree row, measured in the list's own coordinates (scroll included). */
export interface TreeRow {
  key: string;
  kind: 'page' | 'ref';
  /** The page the row shows. */
  pageId: ID;
  /** A reference row: the page it is shown under. */
  under?: ID;
  depth: number;
  expanded: boolean;
  top: number;
  bottom: number;
}

export type TreeDrop =
  | {
      mode: 'move';
      parentId: ID;
      /** Index among the new parent's children, the dragged page not counted. */
      index: number;
      /** The insertion line (list coordinates) — absent when dropping *into* a row. */
      lineTop?: number;
      depth: number;
      /** Onto a row's middle: the page goes in as its last child. */
      into?: string;
      label: string;
    }
  | { mode: 'ref'; underId: ID; rowKey: string; reason: string | null };

/** Pixels per level of nesting — the sidebar's indent, which the pointer's x offset is read in. */
export const TREE_INDENT = 16;

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/**
 * Where a page dragged in the sidebar would land (the mockup's outliner rules, Finder/Notion):
 * the pointer's height picks the gap between two rows, its sideways offset since the grab picks
 * the depth — right nests, left comes out a level — within the depths that keep the tree
 * consistent (never deeper than one below the row above, never shallower than the row below).
 * The middle of a page row drops *into* it. With `alt`, the drop adds a reference instead.
 */
export function treeDrop(
  tree: PageTree,
  rows: readonly TreeRow[],
  drag: { id: ID; startX: number; startDepth: number },
  at: { x: number; y: number; alt: boolean },
): TreeDrop | null {
  const name = (id: ID) => tree.byId.get(id)?.name ?? '';
  if (at.alt) {
    const row = rows.find((r) => at.y >= r.top && at.y < r.bottom);
    if (!row) return null;
    if (row.kind === 'ref') return { mode: 'ref', underId: row.pageId, rowKey: row.key, reason: 'ein Verweis kann nichts enthalten' };
    return { mode: 'ref', underId: row.pageId, rowKey: row.key, reason: refRefusal(tree, drag.id, row.pageId) };
  }

  // The dragged page and everything shown below it are out of the list while it is in the air.
  const inDragged = (r: TreeRow) => isWithin(tree, r.kind === 'page' ? r.pageId : r.under!, drag.id);
  const flat = rows.filter((r) => !inDragged(r));
  const siblings = (parentId: ID) => (tree.children.get(parentId) ?? []).filter((p) => p.id !== drag.id).map((p) => p.id);

  const gap = (above: TreeRow | undefined, below: TreeRow | undefined): TreeDrop | null => {
    if (!above) return null;
    const minDepth = Math.max(1, below ? below.depth : 1);
    const maxDepth = Math.max(minDepth, above.kind === 'page' ? above.depth + 1 : above.depth);
    const depth = clamp(drag.startDepth + Math.round((at.x - drag.startX) / TREE_INDENT), minDepth, maxDepth);
    // The pages from the root down to the row above; a reference row ends in itself, not its page.
    const chain: Array<ID | null> =
      above.kind === 'page' ? pathTo(tree, above.pageId).map((p) => p.id) : [...pathTo(tree, above.under!).map((p) => p.id), null];
    const parentId = chain[depth - 1];
    if (parentId == null) return null;
    const sib = siblings(parentId);
    let index: number;
    let after: ID | null = null;
    if (depth - 1 === above.depth) index = 0;
    else {
      const anchor = chain[depth];
      if (anchor != null) {
        index = sib.indexOf(anchor) + 1;
        after = anchor;
      } else index = sib.length;
    }
    const where = index === 0 ? 'ganz oben' : after !== null ? `nach „${name(after)}“` : 'am Ende';
    return {
      mode: 'move',
      parentId,
      index,
      lineTop: below ? below.top : above.bottom,
      depth,
      label: `→ in „${name(parentId)}“, ${where}`,
    };
  };

  for (const row of rows) {
    if (at.y < row.top || at.y >= row.bottom) continue;
    if (inDragged(row)) {
      // Over its own old place: the gap it left — sideways movement in- and outdents in place.
      const before = flat.filter((m) => m.bottom <= row.top + 1).pop();
      const after = flat.find((m) => m.top >= row.bottom - 1);
      return gap(before, after);
    }
    const rel = (at.y - row.top) / Math.max(1, row.bottom - row.top);
    const page = tree.byId.get(row.pageId);
    if (row.kind === 'page' && page && (page.parent_id === null || (rel >= 0.3 && rel <= 0.7))) {
      return {
        mode: 'move',
        parentId: row.pageId,
        index: siblings(row.pageId).length,
        depth: row.depth + 1,
        into: row.key,
        label: `→ in „${page.name}“`,
      };
    }
    const fi = flat.findIndex((m) => m.key === row.key);
    return rel < 0.5 ? gap(flat[fi - 1], flat[fi]) : gap(flat[fi], flat[fi + 1]);
  }
  const last = flat[flat.length - 1];
  if (last && at.y >= last.bottom && at.y < last.bottom + 160) return gap(last, undefined);
  return null;
}

/** Whether a move drop would leave the page exactly where it is (no request needed). */
export function isNoMove(tree: PageTree, id: ID, drop: { parentId: ID; index: number }): boolean {
  const page = tree.byId.get(id);
  if (!page || page.parent_id !== drop.parentId) return false;
  const sib = (tree.children.get(drop.parentId) ?? []).map((p) => p.id);
  return sib.indexOf(id) === drop.index;
}

/** The index a page takes appended under `parentId` — the end, counted without itself. */
export function appendIndex(tree: PageTree, id: ID, parentId: ID): number {
  return (tree.children.get(parentId) ?? []).filter((p) => p.id !== id).length;
}
