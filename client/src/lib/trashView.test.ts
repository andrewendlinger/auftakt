import { describe, expect, it } from 'vitest';
import type { BatchView, PageType } from '../api/types';
import { batchContents, batchMatches, batchTitle, movedTo, purgeLine, reasonLine } from './trashView';

const TYPES = [{ id: 2, key: 'kuenstler', name: 'Künstler' }] as PageType[];
const batch = (extra: Omit<Partial<BatchView>, 'root'> & { root?: Partial<BatchView['root']> }): BatchView =>
  ({
    id: 1,
    at: '2026-12-03 10:00:00',
    purge_at: '2027-01-02 10:00:00',
    reason: 'delete',
    note: null,
    counts: {},
    destroys: {},
    blocked_by: null,
    ...extra,
    root: { table: 'pages', id: 5, type: 'page', label: 'Nordlicht', page: { id: 1, name: 'Festival' }, page_type: 'kuenstler', ...extra.root },
  }) as BatchView;

describe('batchTitle', () => {
  it('names a page by its type', () => {
    expect(batchTitle(batch({}), TYPES)).toBe('Künstler „Nordlicht“');
    expect(batchTitle(batch({ root: { page_type: 'gone' } }), TYPES)).toBe('Seite „Nordlicht“');
  });
  it('names items, Bereiche, texts and columns', () => {
    expect(batchTitle(batch({ root: { table: 'tasks', type: 'task', label: 'Plakat' } }), TYPES)).toBe('Aufgabe „Plakat“');
    expect(batchTitle(batch({ root: { table: 'links', type: 'link', label: 'Rider' } }), TYPES)).toBe('Dokument „Rider“');
    expect(batchTitle(batch({ root: { table: 'bereich', type: 'bereich', label: 'Kontakte' } }), TYPES)).toBe('Bereich „Kontakte“');
    expect(batchTitle(batch({ root: { table: 'texts', type: 'text', label: 'Notiz' } }), TYPES)).toBe('Notiz');
    expect(batchTitle(batch({ root: { table: 'custom_columns', type: 'column', label: 'Budget' } }), TYPES)).toBe('Spalte „Budget“');
  });
});

describe('batchContents', () => {
  it('counts subpages and entries besides the top row', () => {
    expect(batchContents(batch({ counts: { page: 4, task: 30, contact: 6, link: 3, text: 1 } }))).toBe('mit 3 Unterseiten und 40 Einträgen');
    expect(batchContents(batch({ counts: { page: 1 } }))).toBe('');
  });
  it('calls a task’s companions subtasks', () => {
    expect(batchContents(batch({ root: { table: 'tasks', type: 'task' }, counts: { task: 3 } }))).toBe('mit 2 Unteraufgaben');
    expect(batchContents(batch({ root: { table: 'tasks', type: 'task' }, counts: { task: 1 } }))).toBe('');
  });
  it('counts a Bereich’s rows as entries', () => {
    expect(batchContents(batch({ root: { table: 'bereich', type: 'bereich' }, counts: { contact: 1 } }))).toBe('mit 1 Eintrag');
  });
});

describe('reason and countdown', () => {
  it('reads a moved-out note', () => {
    const b = batch({ reason: 'moved-out', note: { moved_to: { season: 2, label: 'Demofest 2027', page_id: 9 } } });
    expect(movedTo(b)?.page_id).toBe(9);
    expect(reasonLine(b)).toBe('Verschoben nach Demofest 2027 am 03.12.2026');
    expect(reasonLine(batch({}))).toBe('Gelöscht am 03.12.2026');
    expect(movedTo(batch({}))).toBeUndefined();
  });
  it('counts down to the purge, and promises nothing without a date', () => {
    const today = Date.UTC(2026, 11, 7);
    expect(purgeLine('2027-01-02 10:00:00', today)).toBe('wird in 26 Tagen endgültig entfernt');
    expect(purgeLine('2026-12-08 10:00:00', today)).toBe('wird in 1 Tag endgültig entfernt');
    expect(purgeLine('2026-12-01 10:00:00', today)).toBe('wird beim nächsten Start endgültig entfernt');
    expect(purgeLine(null, today)).toBe('wird nicht automatisch entfernt');
  });
  it('filters on title, page and reason', () => {
    const b = batch({ reason: 'moved-out', note: { moved_to: { season: 2, label: 'Demofest 2027', page_id: 9 } } });
    expect(batchMatches(b, TYPES, 'nordl')).toBe(true);
    expect(batchMatches(b, TYPES, 'festival')).toBe(true);
    expect(batchMatches(b, TYPES, '2027')).toBe(true);
    expect(batchMatches(b, TYPES, 'plakat')).toBe(false);
  });
});
