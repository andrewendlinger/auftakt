import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { Root } from 'mdast';
import type { Root as HastRoot } from 'hast';
import type { PluggableList, Processor } from 'unified';
// Type-only, for its side effect: `micromarkExtensions` is remark-parse's addition to unified's
// `Data`, and without this the processor's data bag does not admit the field this file writes.
import type {} from 'remark-parse';
import { fenceParagraphs } from './legacyCode';
import { splitImageSrc } from './imageRef';
import { TEXT_COLOR_CLASS } from './textColor';

/**
 * The reader's half of the Markdown dialect: `Markdown.tsx` renders with it and
 * `client/scripts/check-markdown.ts` asserts against it, so the gate measures the renderer the app
 * ships. The plugins are shared; how they are driven is not (react-markdown ends in React, the
 * script in `rehype-stringify`). The editor twin is `richtext.ts`: change both, and the corpus
 * proves they still agree.
 *
 * A run of blank lines is a separator and nothing more; only an `&nbsp;` line makes an empty
 * paragraph (WP-57). `richtext.ts` was aligned with this half, so anything that gives a bare blank
 * line meaning here must move `MdParagraph` and `DialectLexer` with it.
 */

/**
 * Raw HTML is parsed (`rehypeRaw`) because underline round-trips as a literal `<u>`, whitelisted on
 * top of the GitHub defaults; `code`/`pre` are taken out (WP-49), or raw HTML would be the one way
 * left to the grey box. Unknown tags are unwrapped, so their text survives; only `strip`ped tags
 * (`script`) lose it.
 *
 * The one added attribute is the font colour (WP-62): a `span` `className` matching
 * `TEXT_COLOR_CLASS` (a RegExp in the value allowlist); a non-matching class is dropped, the text
 * kept. `style` is never freed — see docs/DECISIONS.md „Schriftfarbe ist eine geschlossene Palette
 * als Klasse, kein `style`"; `check-markdown.ts` asserts no case renders one.
 */
export const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []).filter((t) => t !== 'code' && t !== 'pre'), 'u'],
  attributes: {
    ...defaultSchema.attributes,
    span: [['className', TEXT_COLOR_CLASS]],
  },
};

/**
 * Auftakt-Text kennt keinen Code (WP-49), reader half. micromark has no option, so this is a syntax
 * extension carrying only a `disable` list of the constructs' own names: `codeIndented` (four typed
 * leading spaces) and `codeText` (`` `inline` ``). `codeFenced` stays — see `remarkFenceToParagraph`.
 */
function remarkNoCodeSyntax(this: Processor) {
  const data = this.data();
  const extensions = data.micromarkExtensions ?? (data.micromarkExtensions = []);
  extensions.push({ disable: { null: ['codeIndented', 'codeText'] } });
}

/** Structural view of the mdast nodes this file rewrites — `children` on anything that has it. */
type MdNode = { type: string; value?: string; children?: MdNode[] };

/** A block of code text as prose: `fenceParagraphs`' shape in mdast nodes. */
function proseNodes(value: string): MdNode[] {
  return fenceParagraphs(value).map((lines) => {
    const children: MdNode[] = [];
    lines.forEach((line, i) => {
      if (i) children.push({ type: 'break' });
      if (line) children.push({ type: 'text', value: line });
    });
    return { type: 'paragraph', children };
  });
}

function stripFences(node: MdNode) {
  if (!node.children) return;
  // flatMap, not map: a fence holding a blank line becomes two paragraphs, exactly as the
  // editor reads it — see `fenceParagraphs`.
  node.children = node.children.flatMap((child) => {
    if (child.type === 'code') return proseNodes(child.value ?? '');
    stripFences(child);
    return [child];
  });
}

/**
 * A stored ``` fence renders as prose: markers gone, text kept. The app wrote such fences itself
 * (WP-49), and disabling `codeFenced` would show them as backticks. In step with `LegacyFence` in
 * `richtext.ts`; the text is not re-parsed, so a `*` in it stays a `*`, as in the editor.
 */
function remarkFenceToParagraph() {
  return (tree: Root) => stripFences(tree as unknown as MdNode);
}

export const remarkPlugins: PluggableList = [
  remarkGfm,
  remarkBreaks,
  remarkNoCodeSyntax,
  remarkFenceToParagraph,
];

/** Structural view of the hast nodes below — enough to find a `<pre>` and replace it. */
type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const textOf = (node: HastNode): string =>
  node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join('');

/** The same prose shape `proseNodes` builds, in hast. */
function proseElements(value: string): HastNode[] {
  return fenceParagraphs(value).map((lines) => {
    const children: HastNode[] = [];
    lines.forEach((line, i) => {
      if (i) {
        children.push({ type: 'element', tagName: 'br', properties: {}, children: [] });
        // `mdast-util-to-hast` puts a newline after every hard break; matching it keeps this
        // path's HTML identical to the fence path's, which is what the gate compares.
        children.push({ type: 'text', value: '\n' });
      }
      if (line) children.push({ type: 'text', value: line });
    });
    return { type: 'element', tagName: 'p', properties: {}, children };
  });
}

function unwrapPre(node: HastNode) {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'element' && child.tagName === 'pre') return proseElements(textOf(child));
    unwrapPre(child);
    return [child];
  });
}

/**
 * A raw `<pre>` (from an import or a backup) reads as prose too (WP-49): the sanitizer alone would
 * unwrap it into bare text outside any paragraph, while the editor reads a paragraph with hard
 * breaks. Same segmentation as the fence path.
 */
function rehypePreToProse() {
  return (tree: HastRoot) => unwrapPre(tree as unknown as HastNode);
}

/**
 * Tags that already hold inline content, so an `<img>` inside one needs no paragraph of its own.
 * Anything else — the root, a `<div>`, a `<blockquote>`, a list item — is a block container, and
 * the editor can only put an inline node inside a paragraph there.
 */
const INLINE_HOSTS = new Set([
  'p',
  'a',
  'em',
  'strong',
  'u',
  'del',
  's',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'td',
  'th',
  'figcaption',
]);

/**
 * A raw `<img>` outside a text container is read as a paragraph (WP-37): `rehypeRaw` leaves it where
 * it stood, while the editor can only put its inline image inside a paragraph, so the two would
 * render different HTML. Recursive, because imported markup nests (`<div><img …></div>`) and a
 * root-only pass left such notes re-spacing themselves on click (IMG-07). About shape, not safety —
 * hence here and not in the sanitize schema.
 */
function wrapLooseImages(node: HastNode) {
  if (!node.children) return;
  const host = node.type === 'element' ? (node.tagName ?? '') : '';
  const insideText = INLINE_HOSTS.has(host);
  node.children = node.children.map((child) => {
    if (!insideText && child.type === 'element' && child.tagName === 'img') {
      return { type: 'element', tagName: 'p', properties: {}, children: [child] };
    }
    wrapLooseImages(child);
    return child;
  });
}

function rehypeImgToParagraph() {
  return (tree: HastRoot) => wrapLooseImages(tree as unknown as HastNode);
}

/**
 * The stored `?w=384&a=right` on our references becomes the `width`/`align` the browser honours
 * (WP-37); `splitImageSrc` is the one definition this and `MdImage` both call. In the shared
 * pipeline, not the component, so the gate (ending in `rehype-stringify`) sees a raw
 * `<img width="120" align="right">` and its round-trip `![…](…?w=120&a=right)` render identically —
 * `width` before `align`, since insertion order is attribute order there. An explicit attribute
 * wins over the query, as in the editor; unrecognized queries stay on the src.
 */
function liftImageQueries(node: HastNode) {
  if (!node.children) return;
  for (const child of node.children) {
    if (child.type === 'element' && child.tagName === 'img') {
      const props = (child.properties ??= {});
      const { src, width, align } = splitImageSrc(String(props.src ?? ''));
      if (width !== null || align !== null) {
        props.src = src;
        if (width !== null && (props.width === undefined || props.width === null)) props.width = width;
        if (align !== null && (props.align === undefined || props.align === null)) props.align = align;
      }
    }
    liftImageQueries(child);
  }
}

function rehypeImgQuery() {
  return (tree: HastRoot) => liftImageQueries(tree as unknown as HastNode);
}

/** Order is load-bearing: raw HTML is parsed first, reshaped, and only then sanitized. */
export const rehypePlugins: PluggableList = [
  rehypeRaw,
  rehypePreToProse,
  rehypeImgToParagraph,
  rehypeImgQuery,
  [rehypeSanitize, sanitizeSchema],
];
