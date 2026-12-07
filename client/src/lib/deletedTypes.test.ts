import { describe, expect, it } from 'vitest';
import { cascadeText } from './deletedTypes';

/**
 * `cascadeText` writes the only sentence standing between a click and a delete — in the archive
 * it describes rows that are about to be destroyed for good. A wrong number or a plural that
 * reads like a different quantity is not a typo there, so the cases below are the ones a user
 * actually meets: one row, two rows, and the three-way list where German wants „und" last.
 */
describe('cascadeText', () => {
  it('is empty when nothing depends on the row', () => {
    expect(cascadeText({ byType: {} })).toBe('');
  });

  it('uses the singular for exactly one', () => {
    expect(cascadeText({ byType: { event: 1 } })).toBe('1 Termin');
  });

  it('uses the plural above one', () => {
    expect(cascadeText({ byType: { event: 3 } })).toBe('3 Termine');
  });

  it('joins two with „und", not a comma', () => {
    expect(cascadeText({ byType: { task: 3, event: 1 } })).toBe('3 Aufgaben und 1 Termin');
  });

  it('separates the head with commas and only the last with „und"', () => {
    const text = cascadeText({ byType: { task: 3, event: 1, link: 2 } });
    expect(text).toBe('3 Aufgaben, 1 Termin und 2 Dokumente');
  });

  // The server omits a type it counted none of, but nothing in the wire format promises that,
  // and „0 Dokumente" inside a warning sentence reads as a bug in the warning.
  it('drops zero counts rather than printing them', () => {
    expect(cascadeText({ byType: { task: 1, link: 0 } })).toBe('1 Aufgabe');
  });

  // A page delete names its subpages and Notizen too — the two nouns v2 added.
  it('counts subpages and notes in the page-delete sentence', () => {
    expect(cascadeText({ byType: { page: 2, text: 1, task: 4 } })).toBe('2 Unterseiten, 1 Notiz und 4 Aufgaben');
  });
});
