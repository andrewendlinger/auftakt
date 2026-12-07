import type { ID, SearchResults } from '../api/types';
import { formatDate } from './dates';
import type { PageTree } from './pageTree';

/** One row of the search panel: what it says, under which heading, and the page it opens. */
export interface Hit {
  key: string;
  group: string;
  /** The group heading's icon — a page type's. */
  icon?: string;
  label: string;
  sub?: string;
  pageId: ID;
  /** The Bereich to scroll to on arrival — a Notiz hit's. */
  bereich?: string;
}

/**
 * The flat hit list in render order: one group per page type (in the types' order, headed by its
 * plural), then Aufgaben, Termine, Kontakte, Links & Dokumente and Notizen. A hit whose page is not
 * in the tree is dropped — it cannot be opened from here.
 */
export function buildHits(r: SearchResults, tree: PageTree, eventType: (value: string) => string): Hit[] {
  const hits: Hit[] = [];
  const name = (id: ID) => tree.byId.get(id)?.name;
  const where = (id: ID) => {
    const p = tree.byId.get(id);
    return p ? (p.code ? `${p.code} · ${p.name}` : p.name) : undefined;
  };

  const types = [...tree.types.values()].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  for (const t of types) {
    for (const p of r.pages.filter((x) => x.type_id === t.id && tree.byId.has(x.id))) {
      const parent = p.parent_id !== null ? name(p.parent_id) : undefined;
      hits.push({
        key: `p${p.id}`,
        group: t.plural,
        icon: t.icon ?? undefined,
        label: p.code ? `${p.code} · ${p.name}` : p.name,
        sub: parent && p.parent_id !== tree.root?.id ? `in ${parent}` : undefined,
        pageId: p.id,
      });
    }
  }
  const item = (key: string, group: string, label: string, pageId: ID, extra?: string, bereich?: string) => {
    if (!tree.byId.has(pageId)) return;
    const sub = [extra, where(pageId)].filter(Boolean).join(' · ');
    hits.push({ key, group, label, sub: sub || undefined, pageId, bereich });
  };
  for (const t of r.tasks) item(`t${t.id}`, 'Aufgaben', t.title, t.page_id);
  for (const e of r.events) {
    item(`e${e.id}`, 'Termine', e.title, e.page_id, `${eventType(e.type)} · ${e.start_at ? formatDate(e.start_at) : 'Datum offen'}`);
  }
  for (const c of r.contacts) item(`c${c.id}`, 'Kontakte', c.name, c.page_id, c.role ?? undefined);
  for (const l of r.links) item(`l${l.id}`, 'Links & Dokumente', l.label, l.page_id);
  for (const x of r.texts) item(`x${x.id}`, 'Notizen', x.title, x.page_id, undefined, x.bereich_key);
  return hits;
}
