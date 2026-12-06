import StarterKit from '@tiptap/starter-kit';
import { Underline } from '@tiptap/extension-underline';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Markdown, type MarkdownExtensionOptions } from '@tiptap/markdown';
import { Table, renderTableToMarkdown } from '@tiptap/extension-table';
import { TableRow } from '@tiptap/extension-table-row';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { BulletList, ListItem, OrderedList } from '@tiptap/extension-list';
import { Heading } from '@tiptap/extension-heading';
import { HardBreak } from '@tiptap/extension-hard-break';
import {
  Extension,
  Mark,
  Node,
  mergeAttributes,
  wrappingInputRule,
  type AnyExtension,
  type JSONContent,
  type MarkdownToken,
} from '@tiptap/core';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import { Lexer, Marked, type TokensList } from 'marked';
import { escapeBlockStarts } from './blockEscape';
import { fenceParagraphs } from './legacyCode';
import {
  canonicalImageSrc,
  composeImageSrc,
  encodeSrc,
  escapeTitle,
  imageMarkdown,
  isImageAlign,
  isImageRef,
  isImageWidth,
  splitImageSrc,
  type ImageAlign,
} from './imageRef';
import { textColorClass, textColorFromClass } from './textColor';

/**
 * Underline is serialized as raw `<u>…</u>`: `Markdown.tsx` whitelists `<u>` and has no `++…++`.
 * The `auftaktRawMark` tokenizer below reads it back. The vendor's own `<u>` tokenizer (since
 * @tiptap/extension-underline 3.33) would run before ours and skip `decodeCharRefs`, so it is
 * replaced by one that never matches — an `undefined` field would fall through to the parent's.
 */
const MdUnderline = Underline.extend({
  markdownTokenizer: { name: 'underline', level: 'inline', start: () => -1, tokenize: () => undefined },
  renderMarkdown(node, helpers) {
    return `<u>${helpers.renderChildren(node)}</u>`;
  },
});

/**
 * Schriftfarbe im Text (WP-62): serialized as raw `<span class="tc-rot">…</span>`, whose class
 * `sanitizeSchema` (`lib/markdownPipeline.ts`) admits and `index.css` paints; the spelling lives in
 * `lib/textColor.ts`. A class and never `style`, hence our own mark rather than text-style + color
 * — see docs/DECISIONS.md „Schriftfarbe ist eine geschlossene Palette als Klasse, kein `style`".
 *
 * `parseHTML` is the paste gate as much as the parser (see `MdImage`): a `span` whose class is not
 * a colour of ours is dropped. Any id the class shape accepts round-trips, not only the picker's
 * eight, so a note survives the palette being re-cut.
 */
const MdTextColor = Mark.create({
  name: 'textColor',

  addAttributes() {
    return {
      color: {
        default: null,
        // Structural, like `MdImage`'s `getAttrs` (see there).
        parseHTML: (el: { getAttribute(name: string): string | null }) =>
          textColorFromClass(el.getAttribute('class')),
        renderHTML: (attrs: { color?: string | null }) =>
          typeof attrs.color === 'string' ? { class: textColorClass(attrs.color) } : {},
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[class]',
        getAttrs: (el: { getAttribute(name: string): string | null }) =>
          textColorFromClass(el.getAttribute('class')) !== null && null,
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes), 0];
  },

  // A mark is handed a synthetic node carrying its `attrs`; `renderChildren` yields the marked run.
  renderMarkdown(node, helpers) {
    const color = typeof node.attrs?.color === 'string' ? node.attrs.color : null;
    const children = helpers.renderChildren(node);
    return color ? `<span class="${textColorClass(color)}">${children}</span>` : children;
  },
});

/**
 * Every `|` inside a table cell is written back escaped (WP-30): the extension writes cell text
 * verbatim, so `x | y` read back as two columns. GFM splits the row and unescapes `\|` before
 * inline parsing, so every pipe needs it whatever surrounds it; the read side was already right.
 * Wrapping `renderChildren` escapes before the column widths are measured, without forking the
 * extension's renderer.
 */
const MdTable = Table.extend({
  renderMarkdown(node, helpers) {
    return renderTableToMarkdown(node, {
      ...helpers,
      renderChildren: (nodes, separator) =>
        helpers.renderChildren(nodes, separator).replace(/(?<!\\)\|/g, '\\|'),
    });
  },
});

/**
 * Auftakt-Text kennt keinen Code (WP-49), parser half — docs/DECISIONS.md under that heading.
 * Switching the extensions off alone would *delete* such text (`parseFallbackToken` returns `null`
 * for a childless token), so the tokenizers must stop producing `code`/`codespan`. Hence our own
 * marked instance: `markedOptions` configures the global singleton, which has no disable switch.
 * `undefined` means „no match" and falls through to `paragraph`/`inlineText`; `false` would hand
 * back to marked's own tokenizer. `fences` stays on — see `LegacyFence`.
 */
const markdownParser = new Marked({ gfm: true, breaks: true });
markdownParser.use({
  tokenizer: {
    code: () => undefined, // indented
    codespan: () => undefined, // `inline`
  },
});

/**
 * Inside `<u>` and `<span class="tc-…">` the text is Markdown, as it is to the reader (WP-62).
 * `MarkdownManager` reads raw inline HTML through `generateJSON`, i.e. as HTML, so a stored
 * `<span class="tc-rot">aaa **bbb** ccc</span>` — what colouring a whole paragraph writes, since a
 * mark that outlives the marks inside it is opened first — came back as literal asterisks and was
 * escaped to `\*\*bbb\*\*` on the next save. So this tokenizer carves both tags out itself and lexes
 * what is between them as inline Markdown; `MdRawMark` applies the mark.
 *
 * Not claimed: a `<span>` whose class is not our colour, a `<u>` with attributes, either tag nested
 * in itself. The close is the first *unescaped* tag, so a serialized `\</span>` does not end the run.
 * Character references are decoded first (`decodeCharRefs`), as the HTML parser this replaces did:
 * otherwise `<u>Fassung&nbsp;3</u>` reads as literal `&nbsp;` and saves as `&amp;nbsp;`, for good.
 */
const RAW_MARK_TOKEN = 'auftaktRawMark';
const RAW_MARK_OPEN = /^<(u|span)((?:\s[^<>]*)?)>/i;
const RAW_MARK_START = /<(?:u|span)[\s>]/i;
const CLASS_ATTR = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** `&nbsp;`, `&#160;`, `&auml;` — a whole reference, name or number. */
const CHAR_REF = /&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;

/**
 * The four `MarkdownManager` decodes itself after lexing (`decodeHtmlEntities`). Left encoded so
 * each is decoded exactly once, and `&amp;nbsp;` still means the literal text „&nbsp;".
 */
const MANAGER_DECODES = new Set(['amp', 'lt', 'gt', 'quot']);

/** ASCII punctuation, i.e. everything a backslash may legally escape in CommonMark. */
const ASCII_PUNCT = /^[!-/:-@[-`{-~]$/;

/** Named references are resolved by the platform's own table; the answers never change. */
const namedRefs = new Map<string, string | null>();

/**
 * Resolve one named reference with the platform's HTML parser: HTML5 has 2,231 of them and this
 * dependency tree carries no table, while the browser and jsdom (`check-markdown.ts`) do. A host
 * without `DOMParser`, or a reference the table does not know, leaves it unchanged.
 */
function decodeNamedRef(ref: string): string | null {
  const cached = namedRefs.get(ref);
  if (cached !== undefined) return cached;
  const Parser = (
    globalThis as {
      DOMParser?: new () => {
        parseFromString(src: string, type: string): { documentElement?: { textContent?: string | null } | null };
      };
    }
  ).DOMParser;
  let decoded: string | null = null;
  try {
    const text = Parser ? new Parser().parseFromString(ref, 'text/html').documentElement?.textContent : null;
    decoded = text && text !== ref && !text.includes('&') ? text : null;
  } catch {
    decoded = null;
  }
  namedRefs.set(ref, decoded);
  return decoded;
}

/**
 * Decode references in a raw-HTML mark's content as the HTML parser did: numbers by arithmetic,
 * names via `decodeNamedRef`, `MANAGER_DECODES` skipped. A decoded ASCII punctuation character is
 * backslash-escaped, so `&ast;` cannot become emphasis nobody wrote.
 */
function decodeCharRefs(src: string): string {
  if (!src.includes('&')) return src;
  return src.replace(CHAR_REF, (whole: string, body: string) => {
    if (MANAGER_DECODES.has(body.toLowerCase())) return whole;
    let char: string | null;
    if (body.startsWith('#')) {
      const code = /^#[xX]/.test(body) ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      char = code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
    } else {
      char = decodeNamedRef(whole);
    }
    if (char === null) return whole;
    return ASCII_PUNCT.test(char) ? `\\${char}` : char;
  });
}

/** The first closing tag that is not escaped, or `null`. */
function rawMarkClose(src: string, tag: string): { index: number; length: number } | null {
  const re = new RegExp(`</${tag}\\s*>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m.index === 0 || src[m.index - 1] !== '\\') return { index: m.index, length: m[0].length };
  }
  return null;
}

markdownParser.use({
  extensions: [
    {
      name: RAW_MARK_TOKEN,
      level: 'inline',
      // Marked cuts the text token here; declining below hands the tag back to its `tag` rule.
      start: (src: string) => {
        const at = src.search(RAW_MARK_START);
        return at < 0 ? undefined : at;
      },
      tokenizer(this: { lexer: { inlineTokens(src: string): unknown[] } }, src: string) {
        const open = RAW_MARK_OPEN.exec(src);
        if (!open) return undefined;
        const tag = open[1]!.toLowerCase();
        const attrs = open[2] ?? '';
        const cls = CLASS_ATTR.exec(attrs);
        const color = textColorFromClass(cls?.[1] ?? cls?.[2] ?? null);
        // A `<span>` is ours only when it carries one of our colours; a `<u>` only when it is bare.
        if (tag === 'span' ? color === null : attrs.trim() !== '') return undefined;
        const rest = src.slice(open[0].length);
        const close = rawMarkClose(rest, tag);
        if (!close) return undefined;
        const inner = rest.slice(0, close.index);
        if (new RegExp(`<${tag}[\\s>]`, 'i').test(inner)) return undefined;
        return {
          type: RAW_MARK_TOKEN,
          raw: src.slice(0, open[0].length + close.index + close.length),
          tag,
          color,
          // Lexed here, not in the handler, so an unhandled token still degrades to its content
          // (`parseFallbackToken` walks `tokens`).
          tokens: this.lexer.inlineTokens(decodeCharRefs(inner)),
        };
      },
    },
  ],
  // Our own token shape, not one of marked's: `tag`/`color` ride along on it.
} as unknown as Parameters<typeof markdownParser.use>[0]);

/** A run of blank lines at the end of a token's `raw` — the vendor's own shape, matched here. */
const TRAILING_BLANK_LINES = /\n[^\S\n]*(?:\n[^\S\n]*)+$/;

/**
 * The read half of WP-57: a run of blank lines is one block separator, as to the reader; only an
 * `&nbsp;` paragraph is an empty one. `MarkdownManager` would invent `separatorCount - 1` empty
 * paragraphs from the run, which the next save would store. See docs/DECISIONS.md „Eine Leerzeile
 * ist ein `&nbsp;`-Absatz …".
 *
 * The method is private, but the manager builds its lexer as `new markedInstance.Lexer(defaults)`,
 * so replacing `Lexer` on our instance reaches it. The manager reads blank lines only from `raw` (a
 * `space` token, and the newlines a list token swallows), so collapsing those is the whole change.
 * Only the top-level `lex()` is touched; `blockTokens`/`inlineTokens` stay marked's.
 */
class DialectLexer extends Lexer<string, string> {
  lex(src: string): TokensList {
    const tokens = super.lex(src);
    for (const token of tokens) {
      token.raw =
        token.type === 'space' ? '\n' : (token.raw ?? '').replace(TRAILING_BLANK_LINES, '\n');
    }
    return tokens;
  }
}
// The field is the generic `typeof _Lexer`, to which no concrete subclass is assignable; the
// manager only calls `new Lexer(defaults)`, `lex`, `blockTokens` and `inlineTokens`.
markdownParser.Lexer = DialectLexer as unknown as typeof markdownParser.Lexer;

/**
 * A stored ``` fence becomes a paragraph: markers gone, text kept. The editor used to write fences
 * out of indented prose (WP-49), so they must neither show as backticks nor vanish. Must agree with
 * `remarkFenceToParagraph` on the render side; the `check-markdown.ts` corpus holds them together.
 *
 * Lines go onto `hardBreak` nodes, not one text node with `\n`: a raw newline serializes as a soft
 * break and reads back as a hard one, failing the gate's idempotence assertion. `fenceParagraphs`
 * owns the rest of the shape, because the reader has to reach the same one.
 */
const LegacyFence = Extension.create({
  name: 'legacyFence',
  markdownTokenName: 'code',
  parseMarkdown: (token, helpers) =>
    fenceParagraphs(token.text ?? '').map((lines) => {
      const content: JSONContent[] = [];
      lines.forEach((line, i) => {
        if (i) content.push(helpers.createNode('hardBreak', {}, []));
        if (line) content.push(helpers.createTextNode(line));
      });
      return helpers.createNode('paragraph', {}, content);
    }),
});

/**
 * The handler half of the raw-mark tokenizer (WP-62). The content is already inline-lexed, so the
 * colour or underline goes on top of any bold or link inside — the tree the reader builds too.
 */
const MdRawMark = Extension.create({
  name: 'rawMark',
  markdownTokenName: RAW_MARK_TOKEN,
  parseMarkdown: (token, helpers) => {
    const { tag, color } = token as unknown as { tag?: string; color?: string | null };
    const content = helpers.parseInline(token.tokens ?? []);
    return tag === 'span'
      ? helpers.applyMark('textColor', content, { color })
      : helpers.applyMark('underline', content);
  },
});

/**
 * Bilder im Text (WP-37). Without an `image` node the token fell through to its children — the alt
 * text — so `![Saalplan](/api/images/…)` came back as the word „Saalplan". The node round-trips
 * every source verbatim, even one the reader will not draw: the editor gives back what it was given.
 *
 * `inline: true` is load-bearing: `mdast-util-to-hast` puts an image inside its paragraph, and a
 * block node would split it and fail the round-trip gate on every case.
 *
 * `resolveSrc` adds the season pin at render time — identity by default, since the headless gate has
 * no season; `RichTextEditor.tsx` passes the real one, like `linkClass`. `parseHTML` strips the pin,
 * so it can never be stored.
 */
const MdImage = Node.create<{ resolveSrc: (src: string) => string }>({
  name: 'image',
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,
  markdownTokenName: 'image',

  addOptions() {
    return { resolveSrc: (src: string) => src };
  },

  addAttributes() {
    return {
      src: {
        default: '',
        // Pasted editor HTML carries `?season=3`; stored, it would be wrong in every other season.
        parseHTML: (el) => canonicalImageSrc(el.getAttribute('src') ?? ''),
      },
      alt: { default: '' },
      title: { default: null },
      width: {
        default: null,
        // An explicit `width` attribute first, then a `?w=` in a hand-written raw src, which
        // `canonicalImageSrc` strips from `src`. Unparseable is null, i.e. natural size.
        parseHTML: (el: { getAttribute(name: string): string | null }) => {
          const attr = Number(el.getAttribute('width'));
          if (isImageWidth(attr)) return attr;
          return splitImageSrc(el.getAttribute('src') ?? '').width;
        },
        renderHTML: (attrs: { width?: number | null }) =>
          isImageWidth(attrs.width) ? { width: attrs.width } : {},
      },
      align: {
        default: null,
        // Same two-step read as `width`, with `?a=`. Anything but left/right/center (imports carry
        // the vertical `top`/`middle`) is null, i.e. text flow.
        parseHTML: (el: { getAttribute(name: string): string | null }) => {
          const attr = el.getAttribute('align');
          if (isImageAlign(attr)) return attr;
          return splitImageSrc(el.getAttribute('src') ?? '').align;
        },
        renderHTML: (attrs: { align?: string | null }) =>
          isImageAlign(attrs.align) ? { align: attrs.align } : {},
      },
    };
  },

  /**
   * The paste gate, not only the parser (IMG-01): ProseMirror runs these rules over clipboard HTML,
   * so an unqualified `img[src]` would admit any copied `<img>` — `data:` base64 into a text column,
   * `https://` or `file:///` references no backup carries — past the upload path, the only way an
   * image may enter („Paste and drag-and-drop are deliberately not wired", docs/DECISIONS.md „Bilder
   * liegen in der Datenbank …"). Only our own references match, a pinned one too since
   * `canonicalImageSrc` runs first; `false` drops the tag. `parseMarkdown` stays wide open, so a
   * stored `https://` or `data:` image still round-trips.
   */
  parseHTML() {
    return [
      {
        tag: 'img[src]',
        // Structural rather than `HTMLElement`, which ProseMirror accepts by contravariance. It was
        // required while `tsconfig.scripts.json` (reaching this module via `check-markdown.ts`) had
        // no DOM lib; since WP-R6 it has one, so either spelling typechecks.
        getAttrs: (el: { getAttribute(name: string): string | null }) =>
          isImageRef(canonicalImageSrc(el.getAttribute('src') ?? '')) && null,
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    const src = typeof HTMLAttributes.src === 'string' ? HTMLAttributes.src : '';
    return ['img', mergeAttributes(HTMLAttributes, { src: this.options.resolveSrc(src) })];
  },

  /**
   * Clicking an image selects it by its DOM element, not by coordinates: next to a float,
   * Chromium's caret-from-point resolves a click on one image to the line beside it, leaving the
   * size bar on the wrong picture. `false` everywhere else keeps ProseMirror's handling, drag too.
   */
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // Structural, like `getAttrs` above.
            mousedown: (view, event: { target?: unknown }) => {
              const el = event.target as {
                nodeName?: string;
                classList?: { contains(name: string): boolean };
              } | null;
              if (!el || el.nodeName !== 'IMG' || el.classList?.contains('ProseMirror-separator')) {
                return false;
              }
              const posAtDOM = (
                view as unknown as { posAtDOM(node: unknown, offset: number): number }
              ).posAtDOM.bind(view);
              let pos: number;
              try {
                pos = posAtDOM(el, 0);
              } catch {
                return false;
              }
              if (pos < 0 || view.state.doc.nodeAt(pos)?.type.name !== editor.schema.nodes.image?.name) {
                return false;
              }
              view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
              return true;
            },
          },
        },
      }),
    ];
  },

  // `?w=384&a=right` is lifted off here and composed back below — exact inverses — and the
  // reader's `rehypeImgQuery` does the same lift.
  parseMarkdown: (token, helpers) => {
    const { src, width, align } = splitImageSrc(token.href ?? '');
    return helpers.createNode(
      'image',
      { src, alt: token.text ?? '', title: token.title ?? null, width, align },
      [],
    );
  },

  renderMarkdown: (node) =>
    wrapImageMarks(
      imageMarkdown(
        composeImageSrc(
          node.attrs?.src ?? '',
          node.attrs?.width,
          node.attrs?.align as ImageAlign | null,
        ),
        node.attrs?.alt ?? '',
        node.attrs?.title,
      ),
      node.marks,
    ),
});

const EMPTY_PARAGRAPH_MARKDOWN = '&nbsp;';

const isEmptyParagraph = (node: JSONContent) =>
  node.type === 'paragraph' && !(Array.isArray(node.content) ? node.content : []).length;

/**
 * A paragraph holding only an image stays a paragraph (WP-37). The extension unwraps a lone image
 * token — right for TipTap's block image, wrong for our inline one: the image lands directly in
 * `doc` (`block+`), and the first transaction reaching the document's end throws „Called
 * contentMatchAt on a node with invalid content", so the note never opens again. Every other
 * paragraph goes to the extension's own handler.
 *
 * Every empty top-level paragraph is written as `&nbsp;` (WP-57). The extension marks only the
 * second of a run, so the first evaporated into the paragraph break, and „Liste, Leerzeile, Liste"
 * was stored as one list. The marker ends a list in both parsers and reads back as an empty
 * paragraph; a note of nothing but markers still serializes to `""`. See docs/DECISIONS.md „Eine
 * Leerzeile ist ein `&nbsp;`-Absatz …".
 *
 * And every line of a paragraph is defused (WP-85): the serializer escapes inline syntax only, so a
 * paragraph beginning `+ Punkt A` read back as a list. The rule is on `lib/blockEscape.ts`.
 */
const MdParagraph = Paragraph.extend({
  parseMarkdown(token, helpers) {
    const tokens = token.tokens ?? [];
    if (tokens.length === 1 && tokens[0]?.type === 'image') {
      return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
    }
    // The extension's own handler, which owns the `&nbsp;` empty-paragraph rule the legacy fences
    // need (WP-49). `.call(this…)` because since @tiptap/core 3.31.4 the hooks are typed as bound.
    return Paragraph.config.parseMarkdown!.call(this, token, helpers);
  },
  renderMarkdown(node, helpers, ctx) {
    // Top level only: in a table cell, list item or blockquote an empty paragraph is no
    // „Leerzeile", and in a cell the marker would show, then be escaped to `&amp;nbsp;` on save.
    if (node && ctx.parentType === 'doc' && isEmptyParagraph(node)) return EMPTY_PARAGRAPH_MARKDOWN;
    // `ctx` carries the neighbouring nodes the extension's indentation logic reads.
    const md = Paragraph.config.renderMarkdown!.call(this, node, helpers, ctx);
    // …then every line is defused (WP-85). Only here does a paragraph's text still start at column 0
    // — list and blockquote prefixes come afterwards — so this covers items and quotes too.
    //
    // `'table'`, not `'tableCell'`: `renderTableToMarkdown` hands a cell's paragraphs straight to the
    // table's `renderChildren`. A cell needs no escape — no block can begin inside a GFM row — and a
    // backslash would only widen the column and reach the .xlsx export.
    return ctx.parentType === 'table' ? md : escapeBlockStarts(md);
  },
});

/**
 * Trailing empty paragraphs are the editor's, not the note's (WP-57): `TrailingNode` appends one
 * after a final list, heading or table, and storing it would grow every such note by a blank line on
 * its first save. The whole run is dropped — one per save would shrink a note on every open. An
 * all-empty document trims to `""`, as `MarkdownManager.serialize` already stored it.
 */
const MdDocument = Document.extend({
  renderMarkdown: (node, helpers) => {
    const content = Array.isArray(node.content) ? node.content : [];
    let end = content.length;
    while (end > 0 && isEmptyParagraph(content[end - 1]!)) end--;
    return helpers.renderChildren(content.slice(0, end), '\n\n');
  },
});

/**
 * `+ ` am Zeilenanfang ist ein Pluszeichen (WP-85), typing half: the vendor's
 * `bulletListInputRegex` (`/^\s*([-+*])\s$/`) also lists on `+ ` and `* `; only `-` survives here.
 * Nothing in the app writes the other two, and an input rule fires only at a text block's start, so
 * `+ Punkt` would list at the paragraph's start but not after Shift+Enter. See docs/DECISIONS.md
 * „Ein Zeilenanfang ist kein Befehl".
 *
 * Here, not in `RichTextEditor.tsx`, because `bulletList: false` is a schema change the headless
 * round-trip check must see too. `keepMarks`/`keepAttributes` stay at their default, `false`.
 */
const MdBulletList = BulletList.extend({
  addInputRules() {
    return [wrappingInputRule({ find: /^\s*(-)\s$/, type: this.type })];
  },
});

/**
 * Eine getippte Zahl startet nur bei „1." eine Liste: the vendor's `/^(\d+)\.\s$/` turns
 * „2026. Ein starkes Jahr" into a list starting at 2026. Typing only — `escapeBlockStarts` already
 * stores `2026\. `. With `start` always 1 the vendor's `getAttributes`/`joinPredicate` are not
 * needed. A schema replacement like `MdBulletList`. See docs/DECISIONS.md under that heading.
 */
const MdOrderedList = OrderedList.extend({
  addInputRules() {
    return [wrappingInputRule({ find: /^(1)\.\s$/, type: this.type })];
  },
});

/**
 * Ein leerer Unterpunkt bleibt leer: since @tiptap/extension-list 3.32 the serializer writes an
 * empty nested item as `- &nbsp;` (a bare nested `-` is a setext underline). Ordered items and loose
 * bullets reach the paragraph handler, which reads the marker as an empty paragraph; a *tight*
 * bullet item gets marked's block `text` token, which the vendor read as the literal „&nbsp;" and the
 * next save escaped to `&amp;nbsp;`, for good. See docs/DECISIONS.md „Eine Leerzeile ist ein
 * `&nbsp;`-Absatz …" (addendum).
 *
 * So that one token is handed on as a `paragraph`. The test is on `raw`, before any decoding, so a
 * typed „&nbsp;" (stored escaped) stays text. A schema replacement like `MdBulletList`; its place
 * before `MdTable`, as inside StarterKit, keeps the item's and the table's Tab handlers in order.
 */
const isEmptyItemMarker = (token: MarkdownToken | undefined): boolean => {
  const inline = token?.type === 'text' ? token.tokens : undefined;
  return (
    inline?.length === 1 &&
    inline[0]?.type === 'text' &&
    inline[0].raw === EMPTY_PARAGRAPH_MARKDOWN
  );
};

const MdListItem = ListItem.extend({
  parseMarkdown(token, helpers) {
    const [first, ...rest] = token.tokens ?? [];
    const item = isEmptyItemMarker(first)
      ? { ...token, tokens: [{ ...first, type: 'paragraph' }, ...rest] }
      : token;
    return ListItem.config.parseMarkdown!.call(this, item, helpers);
  },
});

/**
 * Eine Überschrift ist immer *eine* Zeile, write half: a heading can hold a `hardBreak` (pasted
 * `<h1>eins<br>zwei</h1>`, a restored note), which the vendor writes as `# eins  \nzwei` — read back
 * as a heading plus a paragraph. Its only possible newline is a hard break, so each collapses to a
 * space and a trailing one is trimmed. A schema replacement like `MdBulletList`; the typing half is
 * `MdHardBreak`. See docs/DECISIONS.md under that heading.
 */
const MdHeading = Heading.extend({
  renderMarkdown(node, helpers, ctx) {
    return Heading.config
      .renderMarkdown!.call(this, node, helpers, ctx)
      .replace(/[^\S\n]*\n[^\S\n]*/g, ' ')
      .replace(/[^\S\n]+$/, '');
  },
});

/**
 * Shift+Enter in einer Überschrift tut, was Enter tut — the typing half of `MdHeading`. In a
 * heading the soft-break keys run ProseMirror's Enter chain, which leaves the `defining` heading for
 * a paragraph below; elsewhere they stay the vendor's `setHardBreak`. `Mod-Enter` is claimed first
 * by `RichTextEditor.tsx`'s submit, but kept identical anyway. Only the shortcuts are touched; the
 * node and its `br` serializer, which `LegacyFence` relies on, stay the vendor's.
 */
const MdHardBreak = HardBreak.extend({
  addKeyboardShortcuts() {
    const enterInHeadings = () => {
      const { editor } = this;
      if (editor.state.selection.$head.parent.type.name !== 'heading') {
        return editor.commands.setHardBreak();
      }
      return (
        editor.commands.newlineInCode() ||
        editor.commands.createParagraphNear() ||
        editor.commands.liftEmptyBlock() ||
        editor.commands.splitBlock()
      );
    };
    return { ...this.parent?.(), 'Shift-Enter': enterInHeadings, 'Mod-Enter': enterInHeadings };
  },
});

/**
 * A link around an image survives, read half (IMG-04): `applyMarkToContent` marks text nodes only,
 * so `[![Saalplan](…)](https://…)` came back as a bare image and the next save dropped the link.
 * Standing in for the built-in `link` handler is the only place both tokens are visible. `priority`
 * beats the Link mark's 1000: TipTap registers by descending priority and the first handler wins.
 */
const MdLinkedImage = Extension.create({
  name: 'linkedImage',
  priority: 1001,
  markdownTokenName: 'link',
  parseMarkdown: (token, helpers) => {
    const attrs = { href: token.href ?? '', title: token.title ?? null };
    const content = helpers.parseInline(token.tokens ?? []).map((node) =>
      node.type === 'image'
        ? { ...node, marks: [...(node.marks ?? []), { type: 'link', attrs }] }
        : node,
    );
    return helpers.applyMark('link', content, attrs);
  },
});

/**
 * Marks around an image, written by hand (IMG-04, write half): the serializer opens marks only
 * while walking text nodes, so a mark starting on the image itself was never written. The link goes
 * outermost, the shape both parsers read back. Between two text nodes with the same mark the
 * serializer's own close/reopen still runs — three adjacent links, rendering identically.
 *
 * No `underline`/`textColor`: nothing can author them on an atom, and a raw tag around an image
 * would read back marking nothing (`applyMarkToContent` marks text only).
 */
function wrapImageMarks(md: string, marks: JSONContent['marks']): string {
  if (!marks?.length) return md;
  let out = md;
  for (const name of ['strike', 'italic', 'bold'] as const) {
    if (marks.some((m) => m.type === name)) {
      const fence = name === 'strike' ? '~~' : name === 'bold' ? '**' : '*';
      out = `${fence}${out}${fence}`;
    }
  }
  const link = marks.find((m) => m.type === 'link');
  if (link) {
    const href = typeof link.attrs?.href === 'string' ? link.attrs.href : '';
    const title = typeof link.attrs?.title === 'string' ? link.attrs.title : '';
    out = `[${out}](${encodeSrc(href)}${title ? ` "${escapeTitle(title)}"` : ''})`;
  }
  return out;
}

/**
 * The extension set that governs Markdown ⇄ editor round-trips, shared by `RichTextEditor.tsx` and
 * the round-trip check (`client/scripts/check-markdown.ts`) so both serialize identically; no
 * React/DOM-only UI extensions here.
 *
 * The dialect is pinned to `Markdown.tsx`'s renderer:
 * - `gfm + breaks` mirror `remark-gfm` + `remark-breaks`.
 * - **3-space** list indentation: 2 does not nest under an ordered parent there (WP-J).
 * - **No code** (WP-49) — `markdownParser` above and `Markdown.tsx`'s micromark twin. With the code
 *   mark gone the serializer backtick-escapes every text node, so a typed backtick can never come
 *   back as a code span. `horizontalRule` stays so existing content round-trips.
 * - **Two marks are raw HTML**, having no Markdown syntax: `<u>` (WP-Q) and `<span class="tc-…">`
 *   (WP-62); the colour class is the only attribute the sanitize schema adds to GitHub's defaults.
 *
 * `linkClass` (WP-29) is a parameter because the headless check has no stylesheet. Anything injected
 * must be absent from the stored text — the link mark serializes only `href` and `title`.
 */
export function markdownExtensions(
  opts: { linkClass?: string; resolveSrc?: (src: string) => string } = {},
): AnyExtension[] {
  return [
    StarterKit.configure({
      underline: false, // replaced by MdUnderline so it serializes to <u>
      document: false, // replaced by MdDocument so the trailing empty paragraph isn't stored
      paragraph: false, // replaced by MdParagraph so a lone image keeps its paragraph
      bulletList: false, // replaced by MdBulletList so a typed `+ ` stays a plus (WP-85)
      orderedList: false, // replaced by MdOrderedList so a typed number other than 1 stays text
      listItem: false, // replaced by MdListItem so an empty nested bullet item reads back empty
      heading: false, // replaced by MdHeading so a hard break in a title collapses, not splits
      hardBreak: false, // replaced by MdHardBreak so Shift+Enter in a title acts like Enter
      code: false, // WP-49 — see markdownParser; the tokenizers go with them
      codeBlock: false,
      link: {
        openOnClick: false,
        autolink: true,
        // Replaces the default object wholesale, so `target`/`rel` must be restated or
        // editor-copied HTML loses them.
        HTMLAttributes: {
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
          class: opts.linkClass ?? null,
        },
      },
    }),
    MdUnderline,
    // After the marks above: the serializer opens marks by registration rank, so the colour span
    // goes inside `**` and `<u>` unless it outlives them — which `MdRawMark` handles.
    MdTextColor,
    // The read half of both raw-HTML marks — see the tokenizer above.
    MdRawMark,
    LegacyFence,
    MdDocument,
    MdParagraph,
    MdBulletList,
    MdOrderedList,
    MdListItem,
    MdHeading,
    MdHardBreak,
    MdLinkedImage,
    MdImage.configure({ resolveSrc: opts.resolveSrc ?? ((src: string) => src) }),
    MdTable.configure({ resizable: false }),
    TableRow,
    TableCell,
    TableHeader,
    Markdown.configure({
      indentation: { style: 'space', size: 3 },
      // The instance carries `gfm`/`breaks` itself; `markedOptions` would set them twice. Typed as
      // the marked module, but the manager reads only `Lexer`, `defaults` and `setOptions`.
      marked: markdownParser as unknown as MarkdownExtensionOptions['marked'],
    }),
  ];
}
