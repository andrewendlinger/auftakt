import { describe, expect, it } from 'vitest';
import {
  DRAG_MIME,
  judgeBereichDrop,
  judgePageDrop,
  payloadTypes,
  peekTypes,
  readPayload,
  toTransferPayload,
  type Across,
  type DragPayload,
  type Peek,
  type TreeFacts,
} from './dragPayload';

const payload: DragPayload = {
  v: 1,
  what: { kind: 'task', id: 7 },
  season: 3,
  page_id: 12,
  bereich_key: 'Aufgaben-X9_z',
  label: 'Rider schicken',
};

// What a `dragover` sees: the MIME plus the facts, lowercased the way browsers store type names.
const seen = (p: DragPayload) => [DRAG_MIME, ...payloadTypes(p)].map((t) => t.toLowerCase());

describe('drag payload over type names', () => {
  it('survives the browser lowercasing type names, case-sensitive Bereich key included', () => {
    expect(peekTypes(seen(payload))).toEqual({ kind: 'task', season: 3, page_id: 12, bereich_key: 'Aufgaben-X9_z', sub: false });
  });

  it('carries a subtask flag and an unknown source Bereich', () => {
    expect(peekTypes(seen({ ...payload, bereich_key: null, sub: true }))).toMatchObject({ bereich_key: null, sub: true });
  });

  it('ignores drags that are not ours or are malformed', () => {
    expect(peekTypes(['text/plain', 'text/uri-list'])).toBeNull();
    expect(peekTypes([DRAG_MIME, `${DRAG_MIME}-k-sofa`, `${DRAG_MIME}-p-1`])).toBeNull();
    expect(readPayload('{')).toBeNull();
    expect(readPayload(JSON.stringify({ v: 2 }))).toBeNull();
    expect(readPayload(JSON.stringify(payload))).toEqual(payload);
  });
});

describe('drop verdicts', () => {
  const peek = (p: Partial<Peek> = {}): Peek => ({ kind: 'task', season: 3, page_id: 12, bereich_key: 'a1', sub: false, ...p });
  // 12 lies under 21 (its last child, after 13); 30 is elsewhere.
  const within = (id: number, ancestor: number) => id === ancestor || (id === 12 && ancestor === 21);
  const facts: TreeFacts = {
    isWithin: within,
    parentOf: (id) => (id === 12 || id === 13 ? 21 : null),
    isNoAppend: (id, parentId) => id === 12 && parentId === 21,
  };

  it('moves an item onto another page, not onto its own', () => {
    expect(judgePageDrop(peek(), { pageId: 30, season: 3 }, facts)).toEqual({ ok: true, text: 'hierher verschieben' });
    expect(judgePageDrop(peek(), { pageId: 12, season: 3 }, facts)?.ok).toBe(false);
  });

  it('offers a page onto its own parent only where it changes the order', () => {
    expect(judgePageDrop(peek({ kind: 'page', page_id: 12 }), { pageId: 21, season: 3 }, facts)).toEqual({ ok: false, text: 'liegt schon hier' });
    expect(judgePageDrop(peek({ kind: 'page', page_id: 13 }), { pageId: 21, season: 3 }, facts)).toEqual({ ok: true, text: 'ans Ende verschieben' });
  });

  it('refuses a page into its own subtree', () => {
    expect(judgePageDrop(peek({ kind: 'page', page_id: 21 }), { pageId: 12, season: 3 }, facts)?.ok).toBe(false);
    expect(judgePageDrop(peek({ kind: 'page', page_id: 21 }), { pageId: 30, season: 3 }, facts)?.ok).toBe(true);
  });

  it('leaves a Bereich drag of this season to the grid', () => {
    expect(judgePageDrop(peek({ kind: 'bereich' }), { pageId: 30, season: 3 }, facts)).toBeNull();
  });

  it('takes anything from another season as a transfer — a move, with Alt a copy', () => {
    const across = (copy: boolean): Across => ({ from: (id) => `Festival ${2020 + id}`, copy });
    const move = { ok: true, text: 'aus Festival 2024 verschieben · mit Alt kopieren' };
    const copy = { ok: true, copy: true, text: 'aus Festival 2024 kopieren' };
    expect(judgePageDrop(peek({ season: 4 }), { pageId: 30, season: 3 }, facts, across(false))).toEqual(move);
    expect(judgePageDrop(peek({ season: 4 }), { pageId: 30, season: 3 }, facts, across(true))).toEqual(copy);
    // No tree facts across: the source page is not in this tree, and onto its own id is someone else.
    expect(judgePageDrop(peek({ kind: 'page', season: 4, page_id: 30 }), { pageId: 30, season: 3 }, facts, across(false))).toEqual(move);
    expect(judgePageDrop(peek({ kind: 'bereich', season: 4 }), { pageId: 30, season: 3 }, facts, across(true))).toEqual(copy);
    const target = { pageId: 12, key: 'a2', kind: 'aufgaben' as const, rollup: false, season: 3 };
    expect(judgeBereichDrop(peek({ season: 4, bereich_key: 'a2' }), target, within, across(false))).toEqual(move);
    expect(judgeBereichDrop(peek({ season: 4, sub: true }), target, within, across(false))?.ok).toBe(true);
    expect(judgeBereichDrop(peek({ season: 4, kind: 'event' }), target, within, across(false))).toBeNull();
    // A window with no season known on either side cannot name the source.
    expect(judgePageDrop(peek({ season: null }), { pageId: 30, season: 3 }, facts, across(false))?.ok).toBe(false);
  });

  it('turns a payload into the transfer the drop runs', () => {
    expect(toTransferPayload(payload)).toEqual({
      kind: 'task',
      ids: [7],
      source: { season: 3, page_id: 12, bereich_key: 'Aufgaben-X9_z' },
      label: 'Rider schicken',
    });
    const page: DragPayload = { v: 1, what: { kind: 'page', id: 12 }, season: 3, page_id: 12, bereich_key: null, label: 'Band' };
    expect(toTransferPayload(page)).toMatchObject({ kind: 'page', ids: [12], source: { season: 3, page_id: 12 } });
    const bereich: DragPayload = { v: 1, what: { kind: 'bereich', page_id: 12, key: 'k2' }, season: 3, page_id: 12, bereich_key: 'k2', label: 'Vor Ort' };
    expect(toTransferPayload(bereich)).toEqual({ kind: 'bereich', ids: [], source: { season: 3, page_id: 12, bereich_key: 'k2' }, label: 'Vor Ort' });
    expect(toTransferPayload({ ...payload, season: null })).toBeNull();
  });

  it('takes rows of its own kind from another Bereich or page, not from its own list', () => {
    const target = { pageId: 12, key: 'a2', kind: 'aufgaben' as const, rollup: false, season: 3 };
    expect(judgeBereichDrop(peek(), target, within)).toEqual({ ok: true, text: 'hierher verschieben' });
    expect(judgeBereichDrop(peek({ bereich_key: 'a2' }), target, within)).toBeNull();
    expect(judgeBereichDrop(peek({ kind: 'event' }), target, within)).toBeNull();
    expect(judgeBereichDrop(peek({ page_id: 30 }), target, within)?.ok).toBe(true);
  });

  it('keeps a subtask with its task on the page, and a rolled-up row where it lives', () => {
    const target = { pageId: 12, key: 'a2', kind: 'aufgaben' as const, rollup: false, season: 3 };
    expect(judgeBereichDrop(peek({ sub: true }), target, within)?.ok).toBe(false);
    const rolled = { ...target, pageId: 21, rollup: true };
    expect(judgeBereichDrop(peek(), rolled, within)).toEqual({ ok: false, text: 'wird hier schon gezeigt' });
  });
});
