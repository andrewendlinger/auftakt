import { createContext, useContext, type PointerEvent } from 'react';
import type { ID } from '../../api/types';
import type { ItemKind } from '../../lib/dragPayload';

/**
 * What arranging hands down to the Bereiche: the page's edit mode (from `PageView` or the type
 * editor) and the grid's gesture state (from `Grid`). Absent outside arranging — every consumer
 * treats a missing context as „not editing".
 */
export interface EditCtxValue {
  editing: boolean;
  /** The Bereich whose title is open for typing. */
  renaming: string | null;
  setRenaming: (key: string | null) => void;
  rename: (key: string, title: string) => void;
  /** The Bereich's settings, anchored at its „⋯". */
  settings: (key: string, anchor: DOMRect) => void;
  addToGroup: (groupKey: string) => void;
  removeChild: (groupKey: string, childKey: string) => void;
}

export const EditCtx = createContext<EditCtxValue | null>(null);

export function useEditCtx(): EditCtxValue | null {
  return useContext(EditCtx);
}

export interface GridCtxValue {
  /** A Gruppe child lifted out by the current gesture — its Gruppe leaves it out meanwhile. */
  hiddenChild: string | null;
  /** The Gruppe the dragged Bereich hovers, and the slot it would take. */
  groupDrop: { groupKey: string; index: number; full: boolean } | null;
  beginChild: (e: PointerEvent, groupKey: string, childKey: string) => void;
}

export const GridCtx = createContext<GridCtxValue | null>(null);

export function useGridCtx(): GridCtxValue | null {
  return useContext(GridCtx);
}

/** An item row asking to be moved by the picker („Verschieben nach …") — the keyboard and menu path. */
export interface ItemMoveRequest {
  what: { kind: ItemKind; id: ID };
  page_id: ID;
  /** The row's list on its page; for a rolled-up row its stored key (NULL = primary, `placementKey`). */
  bereich_key: string | null;
  label: string;
  sub?: boolean;
}

/** Provided by the page view; a list outside it (no picker to open) shows no „Verschieben". */
export const ItemMoveCtx = createContext<((r: ItemMoveRequest) => void) | null>(null);

export function useItemMove(): ((r: ItemMoveRequest) => void) | null {
  return useContext(ItemMoveCtx);
}
