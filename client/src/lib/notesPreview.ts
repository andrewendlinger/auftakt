import { Lexer, type Token, type Tokens } from 'marked';

/**
 * The first lines of a page's notes as plain text — for its Unterseiten card, which clamps them.
 * Markup goes, its text stays: links keep their label, images and raw HTML tags vanish, list items
 * and quoted lines are lines of their own. Lexed with the reader's options (GFM, single newlines as
 * breaks), so a line here is a line on the page.
 *
 * `cut`: `md` is a head of longer notes, so it may end inside a construct and mid-word. What is
 * left open at the end is dropped, and if the head's last line is among those shown it gets a „…".
 */
export function notesPreview(md: string | null | undefined, lines = 3, cut = false): string {
  if (!md) return '';
  const out: string[] = [];
  // One line past those shown, when cut: whether it exists says if the last shown line is the head's end.
  const want = cut ? lines + 1 : lines;
  const push = (text: string) => {
    for (const raw of text.split('\n')) {
      const line = decode(stripTags(raw)).replace(/\s+/g, ' ').trim();
      if (line && out.length < want) out.push(line);
    }
  };
  const cells = (row: readonly Tokens.TableCell[]) => row.map((c) => inline(c.tokens)).join(' · ');
  const walk = (tokens: readonly Token[]) => {
    for (const t of tokens) {
      if (out.length >= want) return;
      if (t.type === 'list') for (const item of t.items) walk(item.tokens);
      else if (t.type === 'blockquote') walk(t.tokens ?? []);
      else if (t.type === 'table') {
        push(cells(t.header));
        for (const row of t.rows) push(cells(row));
      } else if (t.type === 'code') push(t.text);
      else if (t.type === 'html') push(htmlText(t.text));
      else if ('tokens' in t && t.tokens) push(inline(t.tokens));
    }
  };
  walk(new Lexer({ gfm: true, breaks: true }).lex(cut ? dropOpenEnd(md) : md));
  if (cut && out.length > 0 && out.length <= lines) out[out.length - 1] += '…';
  return out.slice(0, lines).join('\n');
}

/**
 * A head cut inside a construct would show its markup — `![Foto](/api/images/01`, `<span class="tc-`.
 * So whatever the last line leaves open goes, repeatedly: dropping one can leave another open.
 */
function dropOpenEnd(md: string): string {
  for (;;) {
    const start = md.lastIndexOf('\n') + 1;
    const line = md.slice(start);
    let next = md;
    const tail = /<\/?[a-z][^>]*$|&#?[a-z0-9]*$|\\$/i.exec(line);
    const link = openLink(line);
    const mark = ['**', '~~', '__'].find((m) => line.split(m).length % 2 === 0);
    if (tail) next = md.slice(0, start + tail.index);
    else if (link >= 0) next = md.slice(0, start + (line[link - 1] === '!' ? link - 1 : link));
    // An emphasis left open loses only its marker; its text is text.
    else if (mark) next = md.slice(0, start + line.lastIndexOf(mark)) + line.slice(line.lastIndexOf(mark) + mark.length);
    if (next === md) return md;
    md = next;
  }
}

/** Where a link or image the line leaves open (label or URL) starts its `[`, or -1. */
function openLink(line: string): number {
  const open: number[] = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') i++;
    else if (c === '[') open.push(i);
    else if (c === ']' && open.length > 0) {
      const at = open.pop()!;
      if (line[i + 1] !== '(') continue;
      const close = line.indexOf(')', i + 2);
      if (close < 0) return open[0] ?? at;
      i = close;
    }
  }
  return open[0] ?? -1;
}

function inline(tokens: readonly Token[]): string {
  let s = '';
  for (const t of tokens) {
    if (t.type === 'image') continue;
    if (t.type === 'br') s += '\n';
    else if (t.type === 'html') s += htmlText(t.text);
    else if ('tokens' in t && t.tokens) s += inline(t.tokens);
    else if ('text' in t && typeof t.text === 'string') s += t.text;
  }
  return s;
}

const htmlText = (html: string) => stripTags(html.replace(/<br\s*\/?>/gi, '\n'));

/**
 * Tag-like runs out, until none is left: one pass over `<scr<script>ipt>` leaves a `<script>`. Also
 * run on whole lines, since dropping an inline tag token joins the text tokens around it into one.
 */
function stripTags(text: string): string {
  let s = text;
  let was: string;
  do {
    was = s;
    s = s.replace(/<\/?[a-z!?][^>]*>/gi, '');
  } while (s !== was);
  return s;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Character references survive the lexer as written; the reader would show the character. */
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ref: string) => {
    if (ref[0] !== '#') return ENTITIES[ref.toLowerCase()] ?? m;
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}
