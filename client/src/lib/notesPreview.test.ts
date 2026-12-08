import { describe, expect, it } from 'vitest';
import { notesPreview } from './notesPreview';

describe('notesPreview', () => {
  it('is empty for no notes', () => {
    expect(notesPreview(null)).toBe('');
    expect(notesPreview('')).toBe('');
    expect(notesPreview('&nbsp;\n\n   ')).toBe('');
  });

  it('keeps the text of marks, links and raw HTML, and drops images', () => {
    expect(notesPreview('Ein **fetter**, ein *schräger*, ein ~~gestrichener~~ und ein <u>unterstrichener</u> Satz.')).toBe(
      'Ein fetter, ein schräger, ein gestrichener und ein unterstrichener Satz.',
    );
    expect(notesPreview('Siehe [die Technik-Seite](https://x.example) und <span class="tc-rot">rot</span>.')).toBe(
      'Siehe die Technik-Seite und rot.',
    );
    expect(notesPreview('Plan: ![Saalplan](auftakt-image://a.png) <img src="b.png" alt="b"> fertig')).toBe('Plan: fertig');
    expect(notesPreview('[![Saalplan](auftakt-image://a.png)](https://x.example)')).toBe('');
  });

  it('gives list items, quotes, headings and single newlines lines of their own', () => {
    const md = '# Kopf\n\n- eins\n- **zwei**\n\n> zitiert\nweiter';
    expect(notesPreview(md, 10)).toBe('Kopf\neins\nzwei\nzitiert\nweiter');
  });

  it('stops after the asked number of lines', () => {
    expect(notesPreview('a\nb\nc\nd\ne')).toBe('a\nb\nc');
    expect(notesPreview('a\n\n\n\nb', 2)).toBe('a\nb');
  });

  it('decodes character references and escapes the way the reader shows them', () => {
    expect(notesPreview('A &amp; B&nbsp;&#8211; \\*kein Stern\\* &#x1F3BB;')).toBe('A & B – *kein Stern* 🎻');
    expect(notesPreview('&bogus; bleibt')).toBe('&bogus; bleibt');
  });

  it('leaves no tag behind, nested ones included', () => {
    for (const md of ['<scr<script>ipt>alert(1)</script> fertig', '<div><scr<script>ipt>x</scr</script>ipt></div>']) {
      expect(notesPreview(md, 10)).not.toMatch(/<\/?[a-z]/i);
    }
    expect(notesPreview('<scr<script>ipt>alert(1)</script> fertig')).toBe('alert(1) fertig');
    expect(notesPreview('Einlass < 19 Uhr, a > b, <3')).toBe('Einlass < 19 Uhr, a > b, <3');
  });

  it('reads a table cell like any text: marks, links and images', () => {
    const md = '| **Zeit** | [Ort](https://x.example) |\n|---|---|\n| 14:00 | ![Plan](auftakt-image://a.png) Saal &amp; Foyer |';
    expect(notesPreview(md)).toBe('Zeit · Ort\n14:00 · Saal & Foyer');
  });

  it('drops what a cut head leaves open, and marks the cut where it shows', () => {
    expect(notesPreview('Bühnenplan:\n\n![Foto](/api/images/0123', 3, true)).toBe('Bühnenplan:…');
    expect(notesPreview('Text ![Foto](/api/images/0123', 3, true)).toBe('Text…');
    expect(notesPreview('Siehe [die Technik-Seite](https://x.example/te', 3, true)).toBe('Siehe…');
    expect(notesPreview('Siehe [die Tech', 3, true)).toBe('Siehe…');
    expect(notesPreview('Wichtig: <span class="tc-', 3, true)).toBe('Wichtig:…');
    expect(notesPreview('A &am', 3, true)).toBe('A…');
    expect(notesPreview('Ein **fett', 3, true)).toBe('Ein fett…');
    expect(notesPreview('[a](https://x.example?a=1&b', 3, true)).toBe('');
  });

  it('marks a cut head only when its end is among the lines shown', () => {
    expect(notesPreview('a\nb\nc\nd\nSaalpl', 3, true)).toBe('a\nb\nc');
    expect(notesPreview('a\nSaalpl', 3, true)).toBe('a\nSaalpl…');
    expect(notesPreview('a\nb\nSaalpl', 3, true)).toBe('a\nb\nSaalpl…');
    expect(notesPreview('Siehe [die Technik-Seite](https://x.example)', 3, false)).toBe('Siehe die Technik-Seite');
  });

  it('keeps a legacy code fence as text, without its fence', () => {
    expect(notesPreview('Ablauf:\n\n```\nSoundcheck 14:00\n```')).toBe('Ablauf:\nSoundcheck 14:00');
  });
});
