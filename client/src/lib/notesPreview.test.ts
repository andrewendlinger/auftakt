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

  it('keeps a legacy code fence as text, without its fence', () => {
    expect(notesPreview('Ablauf:\n\n```\nSoundcheck 14:00\n```')).toBe('Ablauf:\nSoundcheck 14:00');
  });
});
