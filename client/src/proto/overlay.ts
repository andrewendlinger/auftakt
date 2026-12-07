/**
 * Which dialog or menu is open in this window. One at a time, opened from anywhere (a row's „⋯",
 * a right-click, a drop from another window) and rendered by `OverlayHost`.
 */
import { useSyncExternalStore } from 'react';
import type { ID } from './model';
import type { Target } from './transfer';

export interface MenuEntry {
  label: string;
  hint?: string;
  run: () => void;
  /** `data-menu` value, for the verification scripts. */
  tag: string;
  disabled?: boolean;
  separator?: boolean;
}

export type Overlay =
  /** „Verschieben nach…" within the season: a page, a Bereich or one item. */
  | { type: 'move-to'; target: Target }
  /** „Hier auch zeigen…": pick a page to show (also) under `pageId`. */
  | { type: 'show-here'; seasonId: ID; pageId: ID }
  /** „Auch zeigen unter…": pick where `pageId` should (also) appear. */
  | { type: 'also-under'; seasonId: ID; pageId: ID }
  /** „Kopieren / Verschieben nach Saison…" — also what a drop from another window opens. */
  | { type: 'transfer'; target: Target; mode: 'copy' | 'move'; dstSeasonId?: ID; dstPageId?: ID; viaDrop?: boolean }
  | { type: 'new-season' }
  /** Removing a Bereich that still holds entries: move them to another list of that kind, or delete them. */
  | { type: 'remove-bereich'; seasonId: ID; pageId: ID; bereichId: ID }
  | { type: 'menu'; anchor: DOMRect; title?: string; entries: MenuEntry[] };

let current: Overlay | null = null;
const listeners = new Set<() => void>();

export const overlay = {
  open(o: Overlay) {
    current = o;
    for (const l of listeners) l();
  },
  close() {
    current = null;
    for (const l of listeners) l();
  },
};

export function useOverlay(): Overlay | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}

/** A DOMRect for a menu opened at the pointer (right-click). */
export const pointAnchor = (e: { clientX: number; clientY: number }) => new DOMRect(e.clientX, e.clientY, 0, 0);
