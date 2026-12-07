/**
 * Native (HTML5) drag-and-drop for content and pages — the one kind of drag that can leave the
 * window. A task, a contact, a Termin, a link or a whole page (by the icon in its header) can be
 * dropped onto any page in the sidebar, a breadcrumb or a subpage card — in this window or in a
 * second window pinned to another season.
 *
 * The payload travels under a custom MIME type, which Chromium keeps across windows of the same
 * browser (and Electron across its own windows). During dragover only the *types* are readable,
 * not the data, so the source season, page and kind are also encoded as type names — enough to
 * say „hierher verschieben" or „nach Demofest 2027 übernehmen…" before the drop.
 *
 * A row can also be dropped onto another Bereich of the same kind — on its own page that moves it
 * from one list into the other („Vorbereitung" → „Vor Ort"), and the type names carry the Bereich
 * it sits in, so the list it came from can say „liegt schon hier" before the drop.
 *
 * The rearranging gestures (tiles on the grid, rows in the tree) stay hand-rolled pointer drags:
 * they need a pointer position while the thing is in flight, which native DnD does not give.
 */
import { useSyncExternalStore } from 'react';
import { isWithin, ITEM_OF_KIND, type Bereich, type ID, type ItemKind, type Page, type Season } from './model';
import { overlay } from './overlay';
import { moveItem, movePage } from './store';
import type { Target } from './transfer';

export const MIME = 'application/x-auftakt-proto';

export type DragKind = 'page' | ItemKind;

export interface DragPayload {
  kind: DragKind;
  seasonId: ID;
  id: ID;
  /** The page the item lives on — for a page drag, the page itself. */
  pageId: ID;
  label: string;
  icon: string;
  /** Rows only: the Bereich it sits in on its page, and whether it is a subtask (which cannot leave its task). */
  placed?: ID;
  sub?: boolean;
}

/** Fill the DataTransfer for a drag that starts here. */
export function beginDrag(e: React.DragEvent, p: DragPayload): void {
  const dt = e.dataTransfer;
  dt.effectAllowed = 'copyMove';
  dt.setData(MIME, JSON.stringify(p));
  dt.setData(`${MIME}-season-${p.seasonId}`, '1');
  dt.setData(`${MIME}-page-${p.pageId}`, '1');
  dt.setData(`${MIME}-kind-${p.kind}`, '1');
  if (p.placed) dt.setData(`${MIME}-in-${p.placed}`, '1');
  if (p.sub) dt.setData(`${MIME}-sub`, '1');
  dt.setData('text/plain', p.label);
  const ghost = document.createElement('div');
  ghost.textContent = `${p.icon}  ${p.label}`;
  Object.assign(ghost.style, {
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
  document.body.appendChild(ghost);
  dt.setDragImage(ghost, 16, 16);
  window.setTimeout(() => ghost.remove(), 0);
}

/** What a dragover can know: the types only. */
export function peek(dt: DataTransfer): { seasonId: ID; pageId: ID; kind: DragKind; placed: ID; sub: boolean } | null {
  const types = [...dt.types];
  if (!types.includes(MIME)) return null;
  const pick = (k: string) => types.find((t) => t.startsWith(`${MIME}-${k}-`))?.slice(`${MIME}-${k}-`.length) ?? '';
  return { seasonId: pick('season'), pageId: pick('page'), kind: pick('kind') as DragKind, placed: pick('in'), sub: types.includes(`${MIME}-sub`) };
}

export function readPayload(dt: DataTransfer): DragPayload | null {
  try {
    return JSON.parse(dt.getData(MIME)) as DragPayload;
  } catch {
    return null;
  }
}

export function payloadTarget(p: DragPayload): Target {
  return p.kind === 'page' ? { kind: 'page', seasonId: p.seasonId, id: p.id } : { kind: p.kind, seasonId: p.seasonId, id: p.id };
}

// ---------------------------------------------------------------- the row under the pointer

export interface DropHover {
  pageId: ID;
  /** Set when the target is a Bereich on the open page rather than a page. */
  bereichId?: ID;
  text: string;
  tone: 'move' | 'copy' | 'invalid' | 'ref';
}

let hover: DropHover | null = null;
const listeners = new Set<() => void>();

export function setDropHover(h: DropHover | null): void {
  if (hover?.pageId === h?.pageId && hover?.bereichId === h?.bereichId && hover?.text === h?.text && hover?.tone === h?.tone) return;
  hover = h;
  for (const l of listeners) l();
}

export function useDropHover(): DropHover | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => hover,
  );
}

window.addEventListener('dragend', () => setDropHover(null));
window.addEventListener('drop', () => setDropHover(null));

function judge(info: { seasonId: ID; pageId: ID; kind: DragKind }, season: Season, page: Page): DropHover {
  if (info.seasonId !== season.id) return { pageId: page.id, tone: 'copy', text: `nach ${season.label} übernehmen…` };
  if (info.kind === 'page') {
    if (page.id === info.pageId || isWithin(season, page.id, info.pageId)) return { pageId: page.id, tone: 'invalid', text: 'nicht in sich selbst' };
    return { pageId: page.id, tone: 'move', text: 'hierunter verschieben' };
  }
  if (page.id === info.pageId) return { pageId: page.id, tone: 'invalid', text: 'liegt schon hier' };
  return { pageId: page.id, tone: 'move', text: 'hierher verschieben' };
}

/** Props that make an element a drop target for content and pages dragged natively. */
export function pageDropProps(season: Season, page: Page) {
  const over = (e: React.DragEvent) => {
    const info = peek(e.dataTransfer);
    if (!info) return;
    const v = judge(info, season, page);
    if (v.tone !== 'invalid') {
      e.preventDefault();
      e.dataTransfer.dropEffect = v.tone === 'copy' ? 'copy' : 'move';
    }
    setDropHover(v);
  };
  return {
    'data-drop-page': page.id,
    onDragEnter: over,
    onDragOver: over,
    onDragLeave: (e: React.DragEvent) => {
      // Chromium reports no relatedTarget here, and fires a leave whenever the pointer crosses
      // into a child (the icon) — so ask the geometry whether it really left.
      const r = e.currentTarget.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
      if (!inside && hover?.pageId === page.id && !hover.bereichId) setDropHover(null);
    },
    onDrop: (e: React.DragEvent) => {
      const p = readPayload(e.dataTransfer);
      setDropHover(null);
      if (!p) return;
      e.preventDefault();
      e.stopPropagation();
      handleDrop(p, season, page);
    },
  };
}

// ---------------------------------------------------------------- a Bereich on the open page

function judgeBereich(info: NonNullable<ReturnType<typeof peek>>, season: Season, page: Page, b: Bereich): DropHover | null {
  const kind = ITEM_OF_KIND[b.kind];
  // Only rows of this Bereich's kind, from this season — anything else is not this list's business.
  if (!kind || info.kind !== kind || info.seasonId !== season.id) return null;
  const at = { pageId: page.id, bereichId: b.id };
  if (info.pageId === page.id) {
    if (info.placed === b.id) return { ...at, tone: 'invalid', text: 'liegt schon hier' };
    if (info.sub) return { ...at, tone: 'invalid', text: 'Unteraufgabe — bleibt bei ihrer Aufgabe' };
    return { ...at, tone: 'move', text: `hierher verschieben` };
  }
  // A row from a page below, shown here by „inkl. Unterseiten" — dropping it back would move it up a page by accident.
  if (b.config.rollup && isWithin(season, info.pageId, page.id)) return { ...at, tone: 'invalid', text: 'wird hier schon gezeigt' };
  return { ...at, tone: 'move', text: `hierher verschieben` };
}

/**
 * Props that make a content Bereich a drop target for rows of its kind: from the other list on
 * the same page (it changes lists), or from another page (it moves here, into this list).
 */
export function bereichDropProps(season: Season, page: Page, b: Bereich) {
  if (!ITEM_OF_KIND[b.kind]) return {};
  const over = (e: React.DragEvent) => {
    const info = peek(e.dataTransfer);
    const v = info && judgeBereich(info, season, page, b);
    if (!v) return;
    e.stopPropagation();
    if (v.tone !== 'invalid') {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    }
    setDropHover(v);
  };
  return {
    'data-drop-bereich': b.id,
    onDragEnter: over,
    onDragOver: over,
    onDragLeave: (e: React.DragEvent) => {
      const r = e.currentTarget.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
      if (!inside && hover?.bereichId === b.id) setDropHover(null);
    },
    onDrop: (e: React.DragEvent) => {
      const p = readPayload(e.dataTransfer);
      const info = peek(e.dataTransfer);
      const v = info && judgeBereich(info, season, page, b);
      setDropHover(null);
      if (!p || !v || v.tone === 'invalid' || p.kind === 'page') return;
      e.preventDefault();
      e.stopPropagation();
      moveItem(season.id, p.kind, p.id, page.id, b.id);
    },
  };
}

/** Same season: move right away (with undo). Another season: the transfer dialog, prefilled. */
export function handleDrop(p: DragPayload, season: Season, page: Page): void {
  if (p.seasonId !== season.id) {
    overlay.open({ type: 'transfer', target: payloadTarget(p), mode: 'copy', dstSeasonId: season.id, dstPageId: page.id, viaDrop: true });
    return;
  }
  if (p.kind === 'page') movePage(season.id, p.id, page.id);
  else moveItem(season.id, p.kind, p.id, page.id);
}
