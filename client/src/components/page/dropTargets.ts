import { useCallback, useSyncExternalStore, type DragEvent } from 'react';
import type { Bereich, ContentKind, ID, TreePage } from '../../api/types';
import { useCurrentSeasonId, useMoveItem, useMovePage, useSeasons, useSeasonTerm, useTransferPayload } from '../../hooks';
import { isContentKind } from '../../lib/bereiche';
import {
  DRAG_MIME,
  judgeBereichDrop,
  judgePageDrop,
  peekTypes,
  readPayload,
  toTransferPayload,
  type Across,
  type DragPayload,
  type Peek,
  type TreeFacts,
  type Verdict,
} from '../../lib/dragPayload';
import { errorMessage } from '../../lib/errors';
import { useToast } from '../Toast';
import { appendIndex, isNoMove, isWithin } from '../../lib/treeMoves';
import type { PageTree } from '../../lib/pageTree';

/**
 * The drop targets of a native move drag — an item row by its ⠿, a page by its header icon: any
 * page in the sidebar, a breadcrumb or a subpage card, and the content Bereiche of the open page.
 * What a drop does is judged by `lib/dragPayload.ts`; this is the DOM half and the one place the
 * moves are started from. A drag from another season's window is a transfer (`useTransferPayload`):
 * a move like any drop here, a copy with Alt held.
 *
 * The grid's own gesture (a Bereich dragged onto a page) is a pointer drag; it finds the page by
 * `data-drop-page` and paints the same hover through `setDropHover`.
 */

export interface DropHover extends Verdict {
  pageId: ID;
  /** Set when the target is a Bereich of the open page rather than a page. */
  bereichKey?: string;
}

let hover: DropHover | null = null;
const listeners = new Set<() => void>();

export function setDropHover(h: DropHover | null): void {
  if (hover?.pageId === h?.pageId && hover?.bereichKey === h?.bereichKey && hover?.text === h?.text && hover?.ok === h?.ok) return;
  hover = h;
  for (const l of listeners) l();
}

/** The target under a drag right now — sidebar rows, crumbs and Bereiche paint themselves from it. */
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

/** Set when a target in this window took a drop — so a drag source can tell its drop went elsewhere. */
let droppedHere = false;

/** Whether the drag that just ended landed in this window; reads and clears. */
export function tookDropHere(): boolean {
  const was = droppedHere;
  droppedHere = false;
  return was;
}

export function treeFacts(tree: PageTree): TreeFacts {
  return {
    isWithin: (a, b) => isWithin(tree, a, b),
    parentOf: (id) => tree.byId.get(id)?.parent_id ?? null,
    isNoAppend: (id, parentId) => isNoMove(tree, id, { parentId, index: appendIndex(tree, id, parentId) }),
  };
}

/** Chromium fires dragleave whenever the pointer crosses into a child — ask the geometry instead. */
function reallyLeft(e: DragEvent): boolean {
  const r = e.currentTarget.getBoundingClientRect();
  return !(e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom);
}

/** How this window names the season a drag came from, and whether the drop copies. */
function useAcross(): (copy: boolean) => Across {
  const { data } = useSeasons();
  return useCallback(
    (copy: boolean) => ({ from: (id: ID) => data?.seasons.find((x) => x.id === id)?.label ?? 'einer anderen Saison', copy }),
    [data],
  );
}

/** A drop from another season's window: the transfer, and a toast for what the runner's toast does not say. */
function useStartAcross() {
  const season = useCurrentSeasonId() ?? null;
  const transfer = useTransferPayload();
  const toast = useToast();
  const { singular, plural } = useSeasonTerm();
  const { data } = useSeasons();
  return useCallback(
    async (p: DragPayload, pageId: ID, key: string | undefined, copy: boolean) => {
      const carried = toTransferPayload(p);
      if (!carried || season === null) return;
      const name = (id: ID) => data?.seasons.find((x) => x.id === id)?.label ?? `der anderen ${singular}`;
      try {
        const out = await transfer(carried, { season, page_id: pageId, ...(key ? { key } : {}) }, copy ? 'copy' : 'move');
        if (out.sourceError)
          toast.show({
            message:
              `„${p.label}“ ist in ${name(season)} angekommen, ließ sich in ${name(carried.source.season)} aber nicht ` +
              `entfernen (${out.sourceError}). Es ist jetzt in beiden ${plural} — Rückgängig ist dafür nicht möglich.`,
          });
        else if (out.error && !out.results.length) toast.show({ message: errorMessage(out.error, `„${p.label}“ ließ sich nicht übertragen.`) });
      } catch (err) {
        toast.show({ message: errorMessage(err, `„${p.label}“ ließ sich nicht übertragen.`) });
      }
    },
    [season, transfer, toast, singular, plural, data],
  );
}

/** Start the move a payload asks for: under/onto `pageId`, or into the Bereich `key` there. */
function useStartMove(tree: PageTree) {
  const season = useCurrentSeasonId() ?? null;
  const movePage = useMovePage();
  const moveItem = useMoveItem();
  const across = useStartAcross();
  return useCallback(
    (p: DragPayload, pageId: ID, key: string | undefined, copy: boolean) => {
      const target = tree.byId.get(pageId);
      if (!target) return;
      if (p.season !== season) {
        void across(p, pageId, key, copy);
        return;
      }
      if (p.what.kind === 'page') {
        void movePage(p.page_id, { parent_id: pageId, index: appendIndex(tree, p.page_id, pageId) }, `„${p.label}“ liegt jetzt unter „${target.name}“`);
      } else if (p.what.kind !== 'bereich') {
        void moveItem(p.what, p.page_id, { page_id: pageId, key }, `„${p.label}“ verschoben nach „${target.name}“`);
      }
    },
    [tree, season, movePage, moveItem, across],
  );
}

/** Props that make an element showing `page` a drop target for rows and pages. */
export function usePageDrop(tree: PageTree): (page: TreePage) => Record<string, unknown> {
  const season = useCurrentSeasonId() ?? null;
  const start = useStartMove(tree);
  const across = useAcross();
  return useCallback(
    (page: TreePage) => {
      const judge = (peek: Peek, copy: boolean) => judgePageDrop(peek, { pageId: page.id, season }, treeFacts(tree), across(copy));
      const over = (e: DragEvent) => {
        const peek = peekTypes([...e.dataTransfer.types]);
        const v = peek && judge(peek, e.altKey);
        if (!v) return;
        if (v.ok) {
          e.preventDefault();
          e.dataTransfer.dropEffect = v.copy ? 'copy' : 'move';
        }
        setDropHover({ ...v, pageId: page.id });
      };
      return {
        'data-drop-page': page.id,
        onDragEnter: over,
        onDragOver: over,
        onDragLeave: (e: DragEvent) => {
          if (reallyLeft(e) && hover?.pageId === page.id && !hover.bereichKey) setDropHover(null);
        },
        onDrop: (e: DragEvent) => {
          const peek = peekTypes([...e.dataTransfer.types]);
          const p = readPayload(e.dataTransfer.getData(DRAG_MIME));
          setDropHover(null);
          if (!peek || !p || !judge(peek, e.altKey)?.ok) return;
          e.preventDefault();
          e.stopPropagation();
          droppedHere = true;
          start(p, page.id, undefined, e.altKey);
        },
      };
    },
    [tree, season, start, across],
  );
}

/**
 * Props that make a content Bereich of the open page a drop target for rows of its kind — from
 * the other list of that kind on this page (it changes lists) or from another page (it moves
 * here, into this list). `ring` and `hint` paint the hover.
 */
export function useBereichDrop(tree: PageTree, page: { id: ID }, b: Bereich): { props: Record<string, unknown>; hover: DropHover | null } {
  const season = useCurrentSeasonId() ?? null;
  const start = useStartMove(tree);
  const across = useAcross();
  const current = useDropHover();
  if (!isContentKind(b.kind)) return { props: {}, hover: null };
  const kind: ContentKind = b.kind;
  const judge = (peek: Peek, copy: boolean) =>
    judgeBereichDrop(
      peek,
      { pageId: page.id, key: b.key, kind, rollup: !!b.config?.rollup, season },
      (x, y) => isWithin(tree, x, y),
      across(copy),
    );
  const over = (e: DragEvent) => {
    const peek = peekTypes([...e.dataTransfer.types]);
    const v = peek && judge(peek, e.altKey);
    if (!v) return;
    e.stopPropagation();
    if (v.ok) {
      e.preventDefault();
      e.dataTransfer.dropEffect = v.copy ? 'copy' : 'move';
    }
    setDropHover({ ...v, pageId: page.id, bereichKey: b.key });
  };
  return {
    hover: current?.pageId === page.id && current.bereichKey === b.key ? current : null,
    props: {
      'data-drop-bereich': b.key,
      onDragEnter: over,
      onDragOver: over,
      onDragLeave: (e: DragEvent) => {
        if (reallyLeft(e) && hover?.bereichKey === b.key) setDropHover(null);
      },
      onDrop: (e: DragEvent) => {
        const peek = peekTypes([...e.dataTransfer.types]);
        const p = readPayload(e.dataTransfer.getData(DRAG_MIME));
        setDropHover(null);
        if (!peek || !p || !judge(peek, e.altKey)?.ok) return;
        e.preventDefault();
        e.stopPropagation();
        droppedHere = true;
        start(p, page.id, b.key, e.altKey);
      },
    },
  };
}
