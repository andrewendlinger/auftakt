import { useMemo, useState, type ComponentPropsWithoutRef } from 'react';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import { withSeasonPin } from '../lib/imageRef';
import { rehypePlugins, remarkPlugins } from '../lib/markdownPipeline';
import { getWindowSeason } from '../lib/season';
import { EXTERNAL_LINK_CLASS, ExternalLink } from './ui';

/**
 * Links open externally (OS browser / mail client), never in the app window. The hover text is the
 * destination, since a label rarely is one (WP-29d); a link's own Markdown title wins.
 */
function MdLink({ href, title, children }: ComponentPropsWithoutRef<'a'>) {
  // A Markdown link with no destination is still a node to render; ExternalLink takes a string.
  if (!href) return <span className={EXTERNAL_LINK_CLASS}>{children}</span>;
  return (
    <ExternalLink href={href} title={title ?? href}>
      {children}
    </ExternalLink>
  );
}

/**
 * Link styled as plain text — no <a>, so a preview can render inside an enclosing <a> (e.g. a
 * clickable card) without nesting anchors. Keeps the link colour/underline as a visual hint.
 */
function MdLinkText({ href, title, children }: ComponentPropsWithoutRef<'a'>) {
  return (
    <span title={title ?? href} className={EXTERNAL_LINK_CLASS}>
      {children}
    </span>
  );
}

/**
 * An image in the flowing text (WP-37). The window's season is added here, not in storage: an
 * `<img src>` request carries no `X-Auftakt-Season` header, so without `?season=` it resolves the
 * registry default — the wrong picture, or none, in a window pinned to another season. Stored
 * Markdown stays season-free (`lib/imageRef.ts`).
 *
 * No `loading="lazy"`: Chromium does not reliably load lazy images below the fold when printing, and
 * both print sheets render Markdown. The fallback explains a reference whose image did not travel
 * (a note pasted from another season).
 */
type MdImageProps = ComponentPropsWithoutRef<'img'> & ExtraProps;

function MdImage({ src, alt, node: _node, ...rest }: MdImageProps) {
  // Which src failed, not whether one did: React reuses this instance across notes, so a boolean
  // latched on one 404 covered the next note's good picture until reload (IMG-05).
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <span className="inline-block rounded-lg border border-dashed border-neutral-300 px-2 py-1 text-xs text-neutral-400">
        {alt ? `Bild nicht gefunden: ${alt}` : 'Bild nicht gefunden'}
      </span>
    );
  }
  return (
    // `rest` carries what the sanitizer let through (`width`, `height`, `align`, `id`), so an
    // imported `<img … width="240" align="right">` keeps its floated thumbnail size (IMG-08).
    <img
      {...rest}
      src={withSeasonPin(src, getWindowSeason())}
      alt={alt ?? ''}
      onError={() => setFailedSrc(src)}
    />
  );
}

/**
 * Render user text as GitHub-flavoured Markdown; single newlines become <br> (remark-breaks) and
 * bare URLs auto-link (remark-gfm). The plugins live in `lib/markdownPipeline.ts`, so the
 * round-trip gate measures this pipeline, not a copy.
 *
 * Raw HTML *is* parsed (`rehypeRaw`, for the `<u>` underline), so `rehypeSanitize` running after it
 * is what keeps notes safe: reorder `rehypePlugins` and an `<img src=x onerror=…>` from a note, a CSV
 * or a backup executes in the renderer. No code in the dialect (WP-49).
 */
export function Markdown({
  children,
  className = '',
  plainLinks = false,
  roomy = false,
}: {
  children: string | null | undefined;
  className?: string;
  /** Render links as non-interactive text — use when the Markdown sits inside an enclosing <a>. */
  plainLinks?: boolean;
  /**
   * Space paragraphs like a document, not a table cell: on large notes surfaces, not in clamped
   * previews. A surface that also edits this text must match `RichTextEditor`'s `compact`, or the
   * note reflows on blur.
   */
  roomy?: boolean;
}) {
  // Parsing GFM is not free; memoise on the text so a parent re-render (e.g. sorting
  // the task table) doesn't re-parse every unchanged note/comment cell.
  const rendered = useMemo(
    () =>
      children ? (
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={{ a: plainLinks ? MdLinkText : MdLink, img: MdImage }}
        >
          {children}
        </ReactMarkdown>
      ) : null,
    [children, plainLinks],
  );
  if (!children) return null;
  return <div className={`prose-md ${roomy ? 'prose-md--roomy ' : ''}${className}`}>{rendered}</div>;
}
