import type { ID, PageType, TreePage } from '../api/types';
import { projectShade } from './colors';

/**
 * The live page tree as an index — built once per `['pages']` answer, so every chip, crumb and
 * sidebar row reads it in O(1). Pure, so `check:unit` reaches the colour and path rules.
 */
export interface PageTree {
  root: TreePage | undefined;
  byId: Map<ID, TreePage>;
  /** Home children in sibling order (the server lists them so). */
  children: Map<ID, TreePage[]>;
  /** Pages shown *also* under a page („Erscheint auch hier"), by name. */
  refsUnder: Map<ID, TreePage[]>;
  types: Map<ID, PageType>;
}

export function buildTree(pages: readonly TreePage[], types: readonly PageType[]): PageTree {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const children = new Map<ID, TreePage[]>();
  const refsUnder = new Map<ID, TreePage[]>();
  let root: TreePage | undefined;
  for (const p of pages) {
    if (p.parent_id === null) root = p;
    else children.set(p.parent_id, [...(children.get(p.parent_id) ?? []), p]);
    for (const u of p.refs) refsUnder.set(u, [...(refsUnder.get(u) ?? []), p]);
  }
  for (const list of children.values()) list.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  for (const list of refsUnder.values()) list.sort((a, b) => a.name.localeCompare(b.name, 'de'));
  return { root, byId, children, refsUnder, types: new Map(types.map((t) => [t.id, t])) };
}

/** Root first, the page last — the home path breadcrumbs follow. Guarded against a cycle. */
export function pathTo(tree: PageTree, id: ID): TreePage[] {
  const out: TreePage[] = [];
  const seen = new Set<ID>();
  let cur = tree.byId.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift(cur);
    cur = cur.parent_id === null ? undefined : tree.byId.get(cur.parent_id);
  }
  return out;
}

/** The deepest of `ids` (root first) that `tree` still has — where a view of a vanished page goes. */
export function nearestLive(tree: PageTree, ids: readonly ID[]): ID | undefined {
  for (let i = ids.length - 1; i >= 0; i--) if (tree.byId.has(ids[i]!)) return ids[i];
  return undefined;
}

/** Every page in the home subtree below `id`, depth-first in sibling order. Guarded against a cycle. */
export function descendants(tree: PageTree, id: ID): TreePage[] {
  const out: TreePage[] = [];
  const seen = new Set<ID>([id]);
  const walk = (p: ID) => {
    for (const c of tree.children.get(p) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
      walk(c.id);
    }
  };
  walk(id);
  return out;
}

const FALLBACK = '#737373';

/**
 * A page's colour (SPEC §1): its own; else a shade of the nearest coloured ancestor's, seeded by
 * the page id — the project id under C5, so a converted project keeps its exact shade; else its
 * type's.
 */
export function pageColor(tree: PageTree, page: TreePage): string {
  if (page.color) return page.color;
  const seen = new Set<ID>([page.id]);
  let cur = page.parent_id === null ? undefined : tree.byId.get(page.parent_id);
  while (cur && !seen.has(cur.id)) {
    if (cur.color) return projectShade(cur.color, null, page.id);
    seen.add(cur.id);
    cur = cur.parent_id === null ? undefined : tree.byId.get(cur.parent_id);
  }
  return tree.types.get(page.type_id)?.color ?? FALLBACK;
}

/** A page's icon: its own, else its type's. */
export function pageIcon(tree: PageTree, page: TreePage): string {
  return page.icon || tree.types.get(page.type_id)?.icon || '📄';
}
