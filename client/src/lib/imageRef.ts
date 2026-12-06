/**
 * How an image in the flowing text is spelled, on both sides of the round-trip (WP-37). Stored
 * root-relative and season-free — `![Saalplan](/api/images/9f2a41c7b8e05d3a6c1f4b90e7d28a35)` — so
 * the default sanitizer already accepts it (no colon before the first `/`; `img` is a GitHub default
 * tag) and a season copy rewrites nothing (`copySeasonData`, `server/src/db.ts`).
 *
 * The season pin is added when the `<img>` is drawn and stripped when one is read back, never
 * stored: an `<img src>` request carries no `X-Auftakt-Season` header. Presentation travels the other
 * way — stored as `?w=384`, `?a=right` or `?w=384&a=right` (that order), lifted into attributes
 * before drawing (`splitImageSrc`), written back on save (`composeImageSrc`). A stored reference
 * carries only `w`/`a`, a rendered `src` only `season`, so `canonicalImageSrc` can cut at the first `?`.
 *
 * Pure — no DOM, no `sessionStorage`, no imports — so the headless gate can load `richtext.ts` and
 * `check:unit` reaches it; callers pass `getWindowSeason()` in.
 */

/** The one path images are served from. Anything else is somebody else's URL — leave it alone. */
const IMAGE_PATH = '/api/images/';

/** `sha256(bytes)` truncated to 32 hex chars — the server's token shape, mirrored for validation. */
const TOKEN_RE = /^[0-9a-f]{32}$/;

/** True for a URL this app serves, i.e. one the season pin applies to. */
export function isImageRef(src: string): boolean {
  return src.startsWith(IMAGE_PATH);
}

/** The stored URL for a token. The server returns this too; the client never builds it for storage. */
export function imageRefUrl(token: string): string {
  return `${IMAGE_PATH}${token}`;
}

/** The token in a reference, or null — including for a pinned URL, so it reads either form. */
export function imageRefToken(src: string): string | null {
  if (!isImageRef(src)) return null;
  const token = src.slice(IMAGE_PATH.length).split('?')[0] ?? '';
  return TOKEN_RE.test(token) ? token : null;
}

/**
 * Add the window's season to an image URL, for display only. A URL not ours (`http(s)`, `data:`)
 * passes through, and so does `null`: an unpinned window's other requests resolve the registry
 * default too.
 */
export function withSeasonPin(src: string, seasonId: number | null): string {
  if (seasonId === null || !isImageRef(src)) return src;
  return `${canonicalImageSrc(src)}?season=${seasonId}`;
}

/**
 * Strip a season pin — the inverse of `withSeasonPin`, and what makes adding one safe: ProseMirror
 * reads a pasted `<img>` back through `parseHTML`, and a stored `?season=3` would be wrong in every
 * other season.
 */
export function canonicalImageSrc(src: string): string {
  if (!isImageRef(src)) return src;
  const cut = src.indexOf('?');
  return cut === -1 ? src : src.slice(0, cut);
}

/** A display width the `?w=` spelling accepts: a positive integer of at most four digits. */
export function isImageWidth(width: unknown): width is number {
  return typeof width === 'number' && Number.isInteger(width) && width > 0 && width <= 9999;
}

/**
 * An alignment the `?a=` spelling accepts: `left`/`right` float as the legacy `align` attribute
 * always did (imported notes carry it), `center` is a centred block. CSS: `.prose-md img[align=…]`.
 */
export type ImageAlign = 'left' | 'right' | 'center';

export function isImageAlign(align: unknown): align is ImageAlign {
  return align === 'left' || align === 'right' || align === 'center';
}

/**
 * Lift stored presentation off a reference: `…?w=384&a=right` → `{ src: '…', width: 384,
 * align: 'right' }`. All-or-nothing: only our path with a query that is exactly `w=<int>`,
 * `a=<left|right|center>` or `w=…&a=…` in that order. Anything else passes through verbatim, so the
 * gate's render-equality and idempotence hold by construction. `composeImageSrc` is the exact
 * inverse, keeping `MdImage` (richtext.ts) and `rehypeImgQuery` (markdownPipeline.ts) in step.
 */
export function splitImageSrc(src: string): {
  src: string;
  width: number | null;
  align: ImageAlign | null;
} {
  if (isImageRef(src)) {
    const cut = src.indexOf('?');
    if (cut !== -1) {
      const match = /^(?:w=([1-9]\d{0,3})(?:&a=(left|right|center))?|a=(left|right|center))$/.exec(
        src.slice(cut + 1),
      );
      if (match) {
        return {
          src: src.slice(0, cut),
          width: match[1] ? Number(match[1]) : null,
          align: (match[2] ?? match[3] ?? null) as ImageAlign | null,
        };
      }
    }
  }
  return { src, width: null, align: null };
}

/**
 * Write presentation back onto a reference — `splitImageSrc`'s inverse. Appends only what the split
 * would lift back off: our path, accepted values, canonical order, no query present. A reference
 * that kept an unrecognized query is returned unchanged; a width set on it is dropped on save rather
 * than corrupting the URL.
 */
export function composeImageSrc(
  src: string,
  width: number | null | undefined,
  align?: ImageAlign | null,
): string {
  const w = isImageWidth(width) ? `w=${width}` : '';
  const a = isImageAlign(align) ? `a=${align}` : '';
  if ((!w && !a) || !isImageRef(src) || src.includes('?')) return src;
  return `${src}?${w && a ? `${w}&${a}` : w || a}`;
}

/**
 * Escape the alt text so `![…]` closes where the author meant — file names, the alt fallback, carry
 * brackets („Saalplan [Entwurf].jpg"). Brackets only, not the backslash: micromark unescapes `\\` in
 * an alt and marked does not, so escaping it grew one backslash per save (IMG-06). A bare one before
 * a non-punctuation character is a fixed point on both sides; `a\[b` → `a\\[b` parses differently in
 * each but yields `a\[b` in both. Only a doubled backslash parts them, which no picked file name has.
 */
export function escapeAlt(alt: string): string {
  return alt.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/** Escape a Markdown title, which is delimited by the double quotes this has to keep inside. */
export function escapeTitle(title: string): string {
  return title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Parens nest inside a bare Markdown destination only while they balance. */
function parensBalanced(src: string): boolean {
  let depth = 0;
  for (const ch of src) {
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Serialize a destination, angle-bracketing it only when the bare form would not parse back (an
 * imported URL with a space; our own tokens never need it). Bare where possible, so a hand-written
 * note keeps looking hand-written.
 */
export function encodeSrc(src: string): string {
  if (!/[\s<>]/.test(src) && parensBalanced(src)) return src;
  return `<${src.replace(/([<>\\])/g, '\\$1')}>`;
}

/** `![alt](src "title")`, escaped in all three positions. The editor's serializer half. */
export function imageMarkdown(src: string, alt = '', title?: string | null): string {
  const suffix = title ? ` "${escapeTitle(title)}"` : '';
  return `![${escapeAlt(alt)}](${encodeSrc(src)}${suffix})`;
}
