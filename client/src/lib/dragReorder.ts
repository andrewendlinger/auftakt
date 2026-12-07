import { useEffect, useRef, useState, type DragEvent, type PointerEvent } from 'react';
import { useErrorToast, useInvalidateAll } from '../hooks';
import { arrayMoveTo } from './arrays';
import { DRAG_ICON, writeDragPayload, type DragPayload } from './dragPayload';

/** Whatever identifies one draggable item — a section key, or a row id. */
type Key = string | number;

/**
 * A private payload type: with `text/plain`, a row released over any editable element (the search
 * field, an inline editor, the RichTextEditor) inserted its id, and blur-committing editors saved it
 * (CCL-15). Never read back (the hook tracks `dragKey`), but Firefox refuses an empty dataTransfer.
 */
const DRAG_MIME = 'application/x-auftakt-row';

export interface DragReorderOptions<K extends Key> {
  /** Commit a move: `from` was dropped onto `to`. May be async; the hook awaits and reports it. */
  onReorder: (from: K, to: K) => void | Promise<void>;
  /**
   * Reject a pairing before it becomes a drop target (the task table: siblings of equal rank only).
   * `false` hides the highlight and ignores the event.
   */
  canDrop?: (from: K, to: K) => boolean;
  /** Turn dragging off wholesale (e.g. only inside SectionArranger's "anordnen" mode). */
  enabled?: boolean;
  /**
   * `'always'` — every item is draggable while enabled, for cards that own their whole surface.
   * `'armed'` — only after `handleProps` fires on its grab handle; required wherever the item holds
   * text or inline inputs, since a permanently `draggable` ancestor swallows text selection and
   * click-to-edit.
   */
  mode?: 'always' | 'armed';
  /**
   * What the item carries beyond this list — set, the same ⠿ drag also moves it onto another
   * Bereich or a page in the sidebar (`components/page/dropTargets.ts`). Null: list-only.
   */
  payload?: (key: K) => DragPayload | null;
}

/**
 * Native HTML5 drag-to-reorder, no dnd library, shared by every reorderable surface. Positional
 * only: it reports which item was dropped on which; the caller decides what that means and
 * persists it.
 */
export function useDragReorder<K extends Key>({
  onReorder,
  canDrop,
  enabled = true,
  mode = 'always',
  payload,
}: DragReorderOptions<K>) {
  const report = useErrorToast();
  const [dragKey, setDragKey] = useState<K | null>(null);
  const [overKey, setOverKey] = useState<K | null>(null);
  const [armedKey, setArmedKey] = useState<K | null>(null);
  // Whether a native drag is actually running, as a ref: the window listener below has to read
  // the live value, not the one its render closed over.
  const dragging = useRef(false);

  const allowed = (from: K, to: K) => from !== to && (!canDrop || canDrop(from, to));

  const reset = () => {
    dragging.current = false;
    setDragKey(null);
    setOverKey(null);
    setArmedKey(null);
  };

  /**
   * Disarm from the window, not the handle: a grab released anywhere else (outside the window, a
   * sub-threshold slip, a right-click, a cancelled touch) fires no handle `pointerup` and no
   * `dragend`, which left the row `draggable` for good (CCL-19). Not while `dragging`: Chromium
   * fires `pointercancel` as a native drag begins, and `onDragEnd` owns that path.
   */
  useEffect(() => {
    if (armedKey === null) return;
    const disarm = () => {
      if (!dragging.current) setArmedKey(null);
    };
    window.addEventListener('pointerup', disarm);
    window.addEventListener('pointercancel', disarm);
    window.addEventListener('blur', disarm);
    return () => {
      window.removeEventListener('pointerup', disarm);
      window.removeEventListener('pointercancel', disarm);
      window.removeEventListener('blur', disarm);
    };
  }, [armedKey]);

  return {
    isDragging: (key: K) => dragKey === key,
    /** True only for an item that would actually accept the current drag. */
    isDropTarget: (key: K) => overKey === key && dragKey !== null && allowed(dragKey, key),

    /**
     * Spread onto the grab handle in `'armed'` mode: a primary-button pointer-down arms the item.
     * Secondary buttons are ignored — a right-click's release is a `contextmenu`, which never disarms.
     */
    handleProps: (key: K) =>
      mode === 'armed' && enabled
        ? {
            onPointerDown: (e: PointerEvent) => {
              if (e.button !== 0 || !e.isPrimary) return;
              setArmedKey(key);
            },
          }
        : {},

    /** Spread onto the draggable item itself. */
    itemProps: (key: K) => {
      if (!enabled) return {};
      return {
        draggable: mode === 'always' || armedKey === key,
        onDragStart: (e: DragEvent) => {
          // Same condition as `draggable`: a native drag started inside an unarmed row (a text
          // selection, an image) still bubbles here, and used to reorder the list on a sibling
          // drop, with no undo (CCL-01).
          if (mode === 'armed' && armedKey !== key) return;
          // Nested reorderers (a project card inside an arrangeable section) must not both
          // claim the same gesture.
          e.stopPropagation();
          dragging.current = true;
          setDragKey(key);
          const carried = payload?.(key);
          if (carried) writeDragPayload(e.dataTransfer, carried, DRAG_ICON[carried.what.kind]);
          else e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData(DRAG_MIME, String(key));
        },
        onDragOver: (e: DragEvent) => {
          // No dragKey means the drag started outside this list — leave it to someone else.
          if (dragKey === null || !allowed(dragKey, key)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'move';
          if (overKey !== key) setOverKey(key);
        },
        onDragLeave: (e: DragEvent) => {
          // Without this the highlight sticks when the pointer moves on to an item that
          // `canDrop` refuses, since those never run the `setOverKey` above. Ignore the
          // dragleave that bubbles from moving between an item's own descendants.
          const to = e.relatedTarget;
          if (to instanceof Node && e.currentTarget.contains(to)) return;
          if (overKey === key) setOverKey(null);
        },
        onDrop: (e: DragEvent) => {
          if (dragKey !== null && allowed(dragKey, key)) {
            e.preventDefault();
            e.stopPropagation();
            // Awaited and reported: unhandled, a refused reorder (a restarted server, a swapped
            // season, a purged row) looked exactly like a mis-drop (CCL-13).
            void Promise.resolve(onReorder(dragKey, key)).catch((err: unknown) =>
              report(err, 'Die neue Reihenfolge konnte nicht gespeichert werden.'),
            );
          }
          reset();
        },
        onDragEnd: (e: DragEvent) => {
          e.stopPropagation();
          reset();
        },
      };
    },
  };
}

/** The props bundle `useDragReorder`/`useListReorder` hand back, for components that take it. */
export type DragReorder<K extends string | number = number> = ReturnType<typeof useDragReorder<K>>;

/**
 * The whole-list case of `useDragReorder`: a drop lifts `from` out and re-inserts it where `to`
 * sits, and the ids go in display order to a batch `reorder` endpoint (one copy, not two: PGS-29).
 * `arrayMoveTo` returns the list unchanged on a `-1` index, and the identity check then skips the
 * request. Not for the task table, which reorders within one sibling group of a tree.
 *
 * `canDrop` here is the rendered-in-groups case (the link list's categories), still one flat
 * `sort_order` sequence: moving within the whole list leaves every other item's relative position
 * alone, so renumbering all ids rewrites only the drag. Renumbering one group alone would restart
 * at 0 and interleave it with the rest.
 */
export function useListReorder<T extends { id: number }>(
  items: T[],
  reorder: (ids: number[]) => Promise<unknown>,
  canDrop?: (from: number, to: number) => boolean,
  payload?: (id: number) => DragPayload | null,
) {
  const invalidate = useInvalidateAll();
  return useDragReorder<number>({
    mode: 'armed',
    canDrop,
    payload,
    onReorder: async (fromId, toId) => {
      const next = arrayMoveTo(
        items,
        items.findIndex((i) => i.id === fromId),
        items.findIndex((i) => i.id === toId),
      );
      if (next === items) return;
      await reorder(next.map((i) => i.id));
      await invalidate();
    },
  });
}
