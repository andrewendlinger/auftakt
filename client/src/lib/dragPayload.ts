import type { ContentKind, ID, TransferWhat } from '../api/types';
import type { TransferPayload } from './transfer';

/**
 * What a native (HTML5) drag carries — a page by its header icon, or an item row by its ⠿. Native
 * because it is the one kind of drag that can leave the window: the payload is generic (what to
 * transfer, in `api.transfer`'s own shape, plus where it came from), so a drop in another window
 * pinned to another season can hand it to a cross-season transfer (`toTransferPayload`). Pure but for
 * `writeDragPayload`, the one function that touches a DataTransfer.
 *
 * During `dragover` only the *types* of a DataTransfer are readable, never the data, so the facts
 * a drop target judges by also travel as type names. Browsers lowercase type names, so the Bereich
 * key — case-sensitive, from the server's `[A-Za-z0-9_-]` — is hex-encoded there.
 */

export const DRAG_MIME = 'application/x-auftakt-move';

export type ItemKind = 'task' | 'event' | 'contact' | 'link';

export const ITEM_OF_KIND: Record<ContentKind, ItemKind> = {
  aufgaben: 'task',
  termine: 'event',
  kontakte: 'contact',
  links: 'link',
};

export const KIND_OF_ITEM: Record<ItemKind, ContentKind> = {
  task: 'aufgaben',
  event: 'termine',
  contact: 'kontakte',
  link: 'links',
};

/** What a page drop needs to know about the tree (`lib/treeMoves.ts` answers it). */
export interface TreeFacts {
  isWithin: (id: ID, ancestor: ID) => boolean;
  parentOf: (id: ID) => ID | null;
  /** Whether appending `id` under `parentId` would leave it where it is (already the last child). */
  isNoAppend: (id: ID, parentId: ID) => boolean;
}

export interface DragPayload {
  v: 1;
  what: TransferWhat;
  /** The source window's season — a drop in a window on another season is a cross-season one. */
  season: ID | null;
  /** The page the thing lives on (a page: the page itself). */
  page_id: ID;
  /** Its list on that page: the Bereich it shows in, or a rolled-up row's stored key (NULL = primary). */
  bereich_key: string | null;
  /** A subtask — it may leave its page, but not its task's Bereich on that page. */
  sub?: boolean;
  /** What the drag image and the drop hints call it. */
  label: string;
}

/** What `dragover` can read: the payload's judging facts, decoded from the type names. */
export interface Peek {
  kind: TransferWhat['kind'];
  season: ID | null;
  page_id: ID;
  bereich_key: string | null;
  sub: boolean;
}

const hex = (s: string) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
const unhex = (h: string) => (h.match(/../g) ?? []).map((b) => String.fromCharCode(parseInt(b, 16))).join('');

/** The type names to set besides the payload itself (each with any value). */
export function payloadTypes(p: DragPayload): string[] {
  const out = [`${DRAG_MIME}-k-${p.what.kind}`, `${DRAG_MIME}-p-${p.page_id}`];
  if (p.season !== null) out.push(`${DRAG_MIME}-s-${p.season}`);
  if (p.bereich_key !== null) out.push(`${DRAG_MIME}-b-${hex(p.bereich_key)}`);
  if (p.sub) out.push(`${DRAG_MIME}-sub`);
  return out;
}

const KINDS = new Set<string>(['page', 'bereich', 'task', 'event', 'contact', 'link']);

/** Decode the type names a `dragover` sees; null for a drag that is not one of ours. */
export function peekTypes(types: readonly string[]): Peek | null {
  if (!types.includes(DRAG_MIME)) return null;
  const pick = (tag: string) => types.find((t) => t.startsWith(`${DRAG_MIME}-${tag}-`))?.slice(DRAG_MIME.length + tag.length + 2);
  const kind = pick('k');
  const page = Number(pick('p'));
  if (!kind || !KINDS.has(kind) || !Number.isSafeInteger(page)) return null;
  const season = pick('s');
  const key = pick('b');
  return {
    kind: kind as Peek['kind'],
    season: season === undefined ? null : Number(season),
    page_id: page,
    bereich_key: key === undefined ? null : unhex(key),
    sub: types.includes(`${DRAG_MIME}-sub`),
  };
}

/** The payload a `drop` reads back; null for anything malformed. */
export function readPayload(raw: string): DragPayload | null {
  try {
    const p = JSON.parse(raw) as DragPayload;
    return p && p.v === 1 && p.what && typeof p.page_id === 'number' ? p : null;
  } catch {
    return null;
  }
}

export interface Verdict {
  ok: boolean;
  /** The hint beside the target: what a drop does, or why it does nothing. */
  text: string;
  /** The drop copies (a drag from another season with Alt held). */
  copy?: boolean;
}

/** What a drop from another season's window needs: the source's name, and whether Alt is held. */
export interface Across {
  from: (season: ID) => string;
  copy: boolean;
}

const NO_ACROSS: Across = { from: () => 'einer anderen Saison', copy: false };

/** A drag from another season's window is a transfer — a move, with Alt a copy. */
function acrossVerdict(peek: Peek, target: { season: ID | null }, across: Across): Verdict {
  if (peek.season === null || target.season === null) return { ok: false, text: 'aus einem anderen Fenster — nicht möglich' };
  const from = across.from(peek.season);
  return across.copy ? { ok: true, copy: true, text: `aus ${from} kopieren` } : { ok: true, text: `aus ${from} verschieben · mit Alt kopieren` };
}

/** The transfer a drop from another season's window asks for; null when its season is unknown. */
export function toTransferPayload(p: DragPayload): TransferPayload | null {
  if (p.season === null) return null;
  if (p.what.kind === 'bereich') {
    return { kind: 'bereich', ids: [], source: { season: p.season, page_id: p.what.page_id, bereich_key: p.what.key }, label: p.label };
  }
  return { kind: p.what.kind, ids: [p.what.id], source: { season: p.season, page_id: p.page_id, bereich_key: p.bereich_key }, label: p.label };
}

/**
 * A drop onto a page (a sidebar row, a breadcrumb, a subpage card): a page goes under it, an item
 * onto it, anything from another season is transferred here. Null for a Bereich of this season,
 * which is the grid's own gesture.
 */
export function judgePageDrop(
  peek: Peek,
  target: { pageId: ID; season: ID | null },
  tree: TreeFacts,
  across: Across = NO_ACROSS,
): Verdict | null {
  if (peek.season !== target.season) return acrossVerdict(peek, target, across);
  if (peek.kind === 'bereich') return null;
  if (peek.kind === 'page') {
    if (tree.isWithin(target.pageId, peek.page_id)) return { ok: false, text: 'nicht in sich selbst' };
    if (tree.parentOf(peek.page_id) === target.pageId)
      return tree.isNoAppend(peek.page_id, target.pageId)
        ? { ok: false, text: 'liegt schon hier' }
        : { ok: true, text: 'ans Ende verschieben' };
    return { ok: true, text: 'hierunter verschieben' };
  }
  if (target.pageId === peek.page_id) return { ok: false, text: 'liegt schon hier' };
  return { ok: true, text: 'hierher verschieben' };
}

/**
 * A row dropped onto a content Bereich of the open page: from another Bereich of that page it
 * changes lists, from another page it moves here, into this list. Null when the row is not this
 * Bereich's business — another kind, or its own list (where the ⠿ reorders).
 */
export function judgeBereichDrop(
  peek: Peek,
  target: { pageId: ID; key: string; kind: ContentKind; rollup: boolean; season: ID | null },
  isWithin: (id: ID, ancestor: ID) => boolean,
  across: Across = NO_ACROSS,
): Verdict | null {
  if (peek.kind !== ITEM_OF_KIND[target.kind]) return null;
  if (peek.season !== target.season) return acrossVerdict(peek, target, across);
  if (peek.page_id === target.pageId) {
    if (peek.bereich_key === target.key) return null;
    if (peek.sub) return { ok: false, text: 'Unteraufgabe — bleibt bei ihrer Aufgabe' };
    return { ok: true, text: 'hierher verschieben' };
  }
  // A row from a page below, shown here by „inkl. Unterseiten": dropping it would move it up a page by accident.
  if (target.rollup && isWithin(peek.page_id, target.pageId)) return { ok: false, text: 'wird hier schon gezeigt' };
  return { ok: true, text: 'hierher verschieben' };
}

/**
 * Fill the DataTransfer of a drag that starts here: the payload, its facts, a small chip as image.
 * Copy is allowed for a drop in another season's window (Alt); every target here asks for move.
 */
export function writeDragPayload(dt: DataTransfer, p: DragPayload, icon: string): void {
  dt.effectAllowed = 'copyMove';
  dt.setData(DRAG_MIME, JSON.stringify(p));
  for (const t of payloadTypes(p)) dt.setData(t, '1');
  // The row itself as the drag image is a table row torn out of its table; a chip reads better.
  const chip = document.createElement('div');
  chip.textContent = icon ? `${icon}  ${p.label}` : p.label;
  Object.assign(chip.style, {
    position: 'fixed',
    top: '-1000px',
    left: '-1000px',
    padding: '6px 11px',
    background: '#fff',
    color: '#262626',
    borderRadius: '10px',
    font: '500 13px ui-sans-serif, system-ui, sans-serif',
    boxShadow: '0 10px 30px -8px rgba(0,0,0,.35), 0 0 0 1px rgba(0,0,0,.08)',
    whiteSpace: 'nowrap',
    maxWidth: '320px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  });
  document.body.appendChild(chip);
  dt.setDragImage(chip, 16, 16);
  window.setTimeout(() => chip.remove(), 0);
}

/** The glyph the drag chip leads with: a page's own emoji is passed in; items carry none. */
export const DRAG_ICON: Record<TransferWhat['kind'], string> = {
  page: '📄',
  bereich: '',
  task: '',
  event: '',
  contact: '',
  link: '',
};
