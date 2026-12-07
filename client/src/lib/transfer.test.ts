import { describe, expect, it } from 'vitest';
import type { CustomColumn, PageType, TreePage } from '../api/types';
import { buildTree } from './pageTree';
import {
  copyErrorText,
  countContent,
  createdNote,
  includeText,
  matchingParent,
  missingTypes,
  moveSummary,
  nextSeasonLabel,
  planTransfers,
  rehomedPicks,
  setupSummary,
} from './transfer';

const type = (id: number, key: string, name: string): PageType => ({ id, key, name, plural: `${name}s` }) as PageType;
const TYPES = [type(1, 'festival', 'Festival'), type(2, 'kuenstler', 'Künstler'), type(3, 'projekt', 'Projekt')];
const page = (id: number, parent_id: number | null, type_id: number, name = `S${id}`): TreePage =>
  ({ id, parent_id, type_id, sort_order: id, name, color: null, icon: null, refs: [] }) as unknown as TreePage;

// 1 root → 2 (K „Nordlicht") → 3 (P) → 4 (P); 5 (K) → 6 (P)
const SRC = buildTree([page(1, null, 1), page(2, 1, 2, 'Nordlicht'), page(3, 2, 3), page(4, 3, 3), page(5, 1, 2), page(6, 5, 3)], TYPES);

describe('planTransfers — the two-window drag hook', () => {
  const source = { season: 1, page_id: 2 };
  it('sends only the outermost of nested pages', () => {
    expect(planTransfers({ kind: 'page', ids: [3, 4, 6], source }, SRC)).toEqual([
      { kind: 'page', id: 3 },
      { kind: 'page', id: 6 },
    ]);
  });
  it('sends a Bereich by its page and key, and nothing without a key', () => {
    expect(planTransfers({ kind: 'bereich', ids: [], source: { ...source, bereich_key: 'kontakte' } })).toEqual([
      { kind: 'bereich', page_id: 2, key: 'kontakte' },
    ]);
    expect(planTransfers({ kind: 'bereich', ids: [], source })).toEqual([]);
  });
  it('sends every item once', () => {
    expect(planTransfers({ kind: 'contact', ids: [7, 8, 7], source })).toEqual([
      { kind: 'contact', id: 7 },
      { kind: 'contact', id: 8 },
    ]);
  });
});

describe('nextSeasonLabel', () => {
  it('counts the highest year up, in the shape of the first label with a year', () => {
    expect(nextSeasonLabel(['Demofest 2026', 'Demofest 2027', 'Demofest 2028 (in Planung)'])).toBe('Demofest 2029');
  });
  it('drops a trailing remark from the base', () => {
    expect(nextSeasonLabel(['Sommer 2025 (alt)'])).toBe('Sommer 2026');
  });
  it('falls back to next year without any year', () => {
    expect(nextSeasonLabel(['Festival'], 2026)).toBe('Saison 2027');
  });
});

describe('countContent', () => {
  const columns = [
    { id: 1, kind: 'builtin', key: 'status', options: JSON.stringify([{ value: 'offen', label: 'Offen' }, { value: 'fertig', label: 'Fertig', done: true }]) },
  ] as CustomColumn[];
  it('counts the picked pages only, open against the Status column’s done value', () => {
    const c = countContent(
      new Set([2, 3]),
      {
        texts: [{ page_id: 2, body: 'x' }, { page_id: 3, body: '  ' }, { page_id: 5, body: 'y' }],
        contacts: [{ page_id: 2 }, { page_id: 6 }],
        links: [{ page_id: 3 }, { page_id: 3 }],
        events: [{ page_id: 2 }],
        tasks: [
          { page_id: 2, status: 'offen' },
          { page_id: 3, status: 'fertig' },
          { page_id: 5, status: 'offen' },
        ],
      },
      columns,
    );
    expect(c).toEqual({ texts: 1, contacts: 1, links: 2, events: 1, openTasks: 1, doneTasks: 1, archivedTasks: 0 });
  });
  it('counts the archived tasks a move takes along', () => {
    const c = countContent(new Set([2]), { tasks: [{ page_id: 2, status: 'offen' }], archived: [{ page_id: 2 }, { page_id: 2 }, { page_id: 5 }] }, columns);
    expect(c.archivedTasks).toBe(2);
  });
});

describe('setupSummary', () => {
  it('names each list the setup copy carries by its settings name', () => {
    expect(
      setupSummary('2026', { types: 4, taskStatuses: 3, pageStatuses: 2, eventTypes: 5, linkCategories: 1, columns: 0 }),
    ).toBe('Einrichtung aus 2026: 4 Typen mit Vorlagen, 3 Aufgaben- und 2 Seiten-Status, 5 Termin-Typen, 1 Dokument-Kategorie, 0 eigene Aufgaben-Spalten');
  });
});

describe('moveSummary', () => {
  const c = { texts: 0, contacts: 1, links: 0, events: 3, openTasks: 4, doneTasks: 1, archivedTasks: 2 };
  it('counts every task a move takes, naming the archived ones', () => {
    expect(moveSummary(3, c, '2027 › Fest', '2026')).toBe(
      '3 Seiten ziehen mit allem nach 2027 › Fest um: 7 Aufgaben (davon 2 archiviert), 3 Termine, 1 Kontakt, 0 Dokumente. In 2026 bleibt nichts davon.',
    );
    expect(moveSummary(1, { ...c, archivedTasks: 0 }, 'X', 'Y')).toContain('5 Aufgaben, 3 Termine');
  });
});

describe('missingTypes — SeasonMatcher’s key-then-name rule', () => {
  const src = [...TYPES, type(9, 'abc', 'Spielstätte'), type(10, 'xyz', 'Sponsor')];
  const dst = [type(21, 'festival', 'Festival'), type(22, 'kuenstler', 'Band'), type(23, 'other', 'sponsor')];
  it('matches by key even when renamed, then by name ignoring case, and lists the rest', () => {
    expect(missingTypes(src, dst, [2, 9, 10, 3, 9]).map((t) => t.id)).toEqual([9, 3]);
  });
});

describe('matchingParent', () => {
  const dst = buildTree([page(11, null, 1), page(12, 11, 2, 'Nordlicht'), page(13, 11, 2, 'Andere')], TYPES);
  it('finds the target page named like the source parent, of its type', () => {
    expect(matchingParent(SRC, 3, dst)).toBe(12);
  });
  it('falls back to the target root', () => {
    expect(matchingParent(SRC, 6, dst)).toBe(11);
    expect(matchingParent(SRC, 2, dst)).toBe(11);
  });
  it('does not match a twin of another type', () => {
    const other = buildTree([page(11, null, 1), page(12, 11, 3, 'Nordlicht')], TYPES);
    expect(matchingParent(SRC, 3, other)).toBe(11);
  });
});

describe('rehomedPicks — „→ direkt unter dem Festival"', () => {
  it('flags a picked page whose picked-nothing ancestors leave it under the new root', () => {
    expect([...rehomedPicks(SRC, new Set([2, 4, 6]))]).toEqual([6]);
    expect([...rehomedPicks(SRC, new Set([4]))]).toEqual([4]);
  });
  it('leaves direct children of the root alone', () => {
    expect([...rehomedPicks(SRC, new Set([2, 5]))]).toEqual([]);
  });
});

describe('wording', () => {
  const counts = { texts: 2, contacts: 1, links: 3, events: 4, openTasks: 0, doneTasks: 2, archivedTasks: 0 };
  it('lists what a copy takes, skipping what is off or empty', () => {
    expect(includeText({ texts: true, contacts: true, links: true, openTasks: true }, counts)).toBe('2 Texte, 1 Kontakt und 3 Dokumente');
    expect(includeText({ texts: false, contacts: false, links: true, openTasks: false }, counts)).toBe('3 Dokumente');
    expect(includeText({ texts: false, contacts: false, links: false, openTasks: true }, counts)).toBe('');
  });
  it('names what was created in the target', () => {
    expect(createdNote(['Spielstätte'], [])).toBe('dort neu angelegt: Typ „Spielstätte“');
    expect(createdNote(['A', 'B'], ['Budget'])).toBe('dort neu angelegt: Typen „A“, „B“ und Spalte „Budget“');
    expect(createdNote([], [])).toBe('');
  });
  it('says per failed step what the new season holds', () => {
    expect(copyErrorText('2027', 'setup', 'kaputt')).toContain('Grundeinrichtung');
    expect(copyErrorText('2027', 'pages', 'kaputt')).toContain('mit der Einrichtung angelegt');
    expect(copyErrorText('2027', null, 'kaputt')).toContain('kaputt');
  });
});
