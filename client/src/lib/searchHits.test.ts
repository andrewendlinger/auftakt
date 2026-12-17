import { describe, expect, it } from 'vitest';
import type { PageType, SearchResults, TreePage } from '../api/types';
import { buildTree } from './pageTree';
import { buildHits } from './searchHits';

const TYPES = [
  { id: 1, key: 'festival', name: 'Festival', plural: 'Festivals', icon: '🎪', sort_order: 0 },
  { id: 3, key: 'projekt', name: 'Projekt', plural: 'Projekte', icon: '📁', sort_order: 2 },
  { id: 2, key: 'kuenstler', name: 'Künstler', plural: 'Künstler', icon: '🎤', sort_order: 1 },
] as PageType[];
const page = (id: number, parent_id: number | null, type_id: number, name: string, code: string | null = null): TreePage =>
  ({ id, parent_id, type_id, sort_order: id, name, code, color: null, icon: null, refs: [] }) as unknown as TreePage;
const tree = buildTree([page(1, null, 1, 'Fest'), page(2, 1, 2, 'Nordlicht'), page(3, 2, 3, 'Tour', 'NL1')], TYPES);

const empty: SearchResults = { pages: [], tasks: [], events: [], contacts: [], links: [], texts: [] };

describe('buildHits', () => {
  it('groups pages per type in type order, then the item kinds', () => {
    const hits = buildHits(
      {
        ...empty,
        pages: [
          { id: 3, type_id: 3, parent_id: 2, name: 'Tour', code: 'NL1' },
          { id: 2, type_id: 2, parent_id: 1, name: 'Nordlicht', code: null },
        ],
        tasks: [{ id: 7, page_id: 3, bereich_key: 'technik', title: 'Plakat', status: 'new' }],
        events: [{ id: 8, page_id: 2, bereich_key: null, title: 'Probe', type: 'probe', start_at: null, all_day: 0 }],
        texts: [{ id: 9, page_id: 3, bereich_key: 'cs4', title: 'Ablauf' }],
      },
      tree,
      (v) => (v === 'probe' ? 'Probe' : v),
    );
    expect(hits.map((h) => h.group)).toEqual(['Künstler', 'Projekte', 'Aufgaben', 'Termine', 'Notizen']);
    expect(hits[0]).toMatchObject({ label: 'Nordlicht', sub: undefined, pageId: 2, icon: '🎤' });
    expect(hits[0]!.show).toBeUndefined();
    expect(hits[1]).toMatchObject({ label: 'NL1 · Tour', sub: 'in Nordlicht' });
    expect(hits[2]).toMatchObject({ label: 'Plakat', sub: 'NL1 · Tour', pageId: 3, show: { kind: 'aufgaben', key: 'technik' } });
    expect(hits[3]).toMatchObject({ sub: 'Probe · Datum offen · Nordlicht', show: { kind: 'termine', key: null } });
    expect(hits[4]).toMatchObject({ label: 'Ablauf', sub: 'NL1 · Tour', pageId: 3, show: { kind: 'notiz', key: 'cs4' } });
  });
  it('drops a hit whose page is not in the tree', () => {
    expect(buildHits({ ...empty, contacts: [{ id: 1, page_id: 99, bereich_key: null, name: 'X', role: null, email: null }] }, tree, (v) => v)).toEqual([]);
  });
});
