import { Lexer, type Token } from 'marked';

/**
 * The first lines of a page's notes as plain text — for its Unterseiten card, which clamps them.
 * Markup goes, its text stays: links keep their label, images and raw HTML tags vanish, list items
 * and quoted lines are lines of their own. Lexed with the reader's options (GFM, single newlines as
 * breaks), so a line here is a line on the page.
 */
export function notesPreview(md: string | null | undefined, lines = 3): string {
  if (!md) return '';
  const out: string[] = [];
  const push = (text: string) => {
    for (const raw of text.split('\n')) {
      const line = decode(raw).replace(/\s+/g, ' ').trim();
      if (line && out.length < lines) out.push(line);
    }
  };
  const walk = (tokens: readonly Token[]) => {
    for (const t of tokens) {
      if (out.length >= lines) return;
      if (t.type === 'list') for (const item of t.items) walk(item.tokens);
      else if (t.type === 'blockquote') walk(t.tokens ?? []);
      else if (t.type === 'table') {
        push(t.header.map((c: { text: string }) => c.text).join(' · '));
        for (const row of t.rows) push(row.map((c: { text: string }) => c.text).join(' · '));
      } else if (t.type === 'code') push(t.text);
      else if (t.type === 'html') push(stripTags(t.text));
      else if ('tokens' in t && t.tokens) push(inline(t.tokens));
    }
  };
  walk(new Lexer({ gfm: true, breaks: true }).lex(md));
  return out.join('\n');
}

function inline(tokens: readonly Token[]): string {
  let s = '';
  for (const t of tokens) {
    if (t.type === 'image') continue;
    if (t.type === 'br') s += '\n';
    else if (t.type === 'html') s += stripTags(t.text);
    else if ('tokens' in t && t.tokens) s += inline(t.tokens);
    else if ('text' in t && typeof t.text === 'string') s += t.text;
  }
  return s;
}

const stripTags = (html: string) => html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Character references survive the lexer as written; the reader would show the character. */
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ref: string) => {
    if (ref[0] !== '#') return ENTITIES[ref.toLowerCase()] ?? m;
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}
