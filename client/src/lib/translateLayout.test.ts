import { describe, expect, it } from 'vitest';
import {
  translateLayout,
  type OwnSection,
  type TranslateInput,
  type V1Entry,
} from '../../../server/src/legacy/translateLayout';

/**
 * The generation-1 → 2 layout translation lives in `server/src/legacy/`, imports only types from
 * the server, and is pinned here because it is pure: check:migrate drives it through whole files,
 * this suite through the merge rules one at a time. Each case is a rule of the old
 * `SectionArranger` merge and 2-column grid that a converted page has to reproduce, since a
 * customer's page must look the way it did.
 */

const run = (kind: TranslateInput['kind'], stored: V1Entry[], own: OwnSection[] = [], live: number[] = []) =>
  translateLayout({ kind, stored, own, liveSectionIds: new Set([...own.map((s) => s.id), ...live]), labels: new Map() });

const keys = (r: ReturnType<typeof translateLayout>) => r.bereiche.map((b) => b.key);
const place = (r: ReturnType<typeof translateLayout>) => r.bereiche.map((b) => `${b.key}@${b.x}/${b.w}`);

describe('translateLayout', () => {
  it('appends what a stored layout never named, in spec order, at its spec width', () => {
    const r = run('project', [{ key: 'aufgaben', width: 'full' }]);
    // project spec: termine, kontakte (half), links (half), stats (hidden), aufmerksamkeit (hidden).
    expect(place(r)).toEqual(['aufgaben@0/12', 'termine@0/12', 'kontakte@0/6', 'links@6/6']);
    expect(r.appendedBuiltins).toBe(3);
    expect(r.dropped.hidden).toBe(2);
  });

  it('keeps `hidden` only on a non-mandatory built-in', () => {
    const r = run('artist', [
      { key: 'aufgaben', width: 'full', hidden: true }, // mandatory: shown anyway
      { key: 'kontakte', width: 'full', hidden: true },
      { key: 'projekte', width: 'full' },
    ]);
    expect(keys(r).slice(0, 2)).toEqual(['aufgaben', 'projekte']);
    expect(keys(r)).not.toContain('kontakte');
  });

  it('lets the first entry for a key win', () => {
    const r = run('project', [
      { key: 'termine', width: 'half' },
      { key: 'termine', width: 'full', hidden: true },
    ]);
    expect(place(r)[0]).toBe('termine@0/6');
  });

  it('forces a fullWidth section to full, whatever was stored', () => {
    const r = run('project', [{ key: 'aufgaben', width: 'half' }]);
    expect(place(r)[0]).toBe('aufgaben@0/12');
  });

  it('packs like the old grid: a half after a half takes the right column, nothing back-fills', () => {
    const r = run('project', [
      { key: 'kontakte', width: 'half' },
      { key: 'links', width: 'half' },
      { key: 'termine', width: 'half' },
      { key: 'aufgaben', width: 'full' },
      { key: 'stats', width: 'half' },
    ]);
    expect(place(r)).toEqual(['kontakte@0/6', 'links@6/6', 'termine@0/6', 'aufgaben@0/12', 'stats@0/6']);
    expect(r.bereiche.map((b) => b.y)).toEqual([0, 1, 2, 3, 4]);
  });

  it("turns the page's own sections into Notiz and Links Bereiche under their new keys", () => {
    const own: OwnSection[] = [
      { id: 7, type: 'text', name: 'Technik', key: 'notiz1' },
      { id: 8, type: 'links', name: '  ', key: 'cs8' },
    ];
    const r = run('project', [{ key: 'cs7', width: 'half' }], own);
    expect(r.bereiche[0]).toMatchObject({ key: 'notiz1', kind: 'notiz', x: 0, w: 6, title: 'Technik' });
    // Unseen own sections are appended after the built-ins; a blank name gives no title.
    const list = r.bereiche.find((b) => b.key === 'cs8');
    expect(list).toMatchObject({ kind: 'links' });
    expect(list).not.toHaveProperty('title');
  });

  it("drops what the old page never rendered, and says which kind it was", () => {
    const r = run(
      'artist',
      [
        { key: 'cs6', width: 'half' }, // another page's live section
        { key: 'cs99', width: 'half' }, // a section that no longer exists
        { key: 'fakten', width: 'full' },
        { key: 'quatsch', width: 'full' },
      ],
      [],
      [6],
    );
    expect(keys(r).some((k) => ['cs6', 'cs99', 'fakten', 'quatsch'].includes(k))).toBe(false);
    expect(r.dropped).toMatchObject({ foreignCs: 1, deadCs: 1, fakten: 1, other: 1 });
  });

  it('carries the config a built-in needs and its default label as the title', () => {
    const r = run('dash', []);
    const artists = r.bereiche.find((b) => b.key === 'artists');
    expect(artists).toMatchObject({ kind: 'unterseiten', config: { rollup: true, typeFilter: ['kuenstler'] } });
    expect(typeof artists?.title).toBe('string');
  });
});
