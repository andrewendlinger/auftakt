import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/**
 * An anchored popover that cannot be clipped by its surroundings (RTE-13) — the task table's
 * wrapper is `overflow-x-auto`, so a plain `absolute` menu is cut off at its edge. One
 * implementation for every popover.
 *
 * Owns: measuring the anchor, flipping above when there is more room, clamping horizontally,
 * capping the height (the menu scrolls), following the anchor through reflows, closing on Escape,
 * page scroll or resize. Not: the trigger, the backdrop, the contents. Two-phase: `pos` is seeded
 * from the anchor rect before the menu mounts, then refined once it can be measured.
 */

export interface PopoverPos {
  left: number;
  top: number;
  minWidth: number;
  maxHeight?: number;
}

export interface AnchoredPopover<A extends HTMLElement, M extends HTMLElement> {
  open: boolean;
  /** Attach to the trigger — the rect the menu is positioned against. */
  anchorRef: React.RefObject<A | null>;
  /** Attach to the menu element itself, so it can be measured and scroll-tested. */
  menuRef: React.RefObject<M | null>;
  /** Non-null exactly when the menu should render. */
  pos: PopoverPos | null;
  openPopover: () => void;
  /** Close it. `onClose` runs first, so a caller can commit a draft on the way out. */
  closePopover: () => void;
  toggle: () => void;
}

/**
 * The layer every popover menu renders at — the one source. Above the toast, so a notification
 * cannot steal a menu's clicks (#175); the whole stack is in docs/ARCHITECTURE.md „Other client
 * conventions" and docs/DECISIONS.md „The popover layer sits above the toast, decided once".
 */
export const POPOVER_LAYER = 'z-[55]';

const MARGIN = 8;

export function useAnchoredPopover<A extends HTMLElement, M extends HTMLElement>(
  onClose?: () => void,
): AnchoredPopover<A, M> {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<PopoverPos | null>(null);
  const anchorRef = useRef<A>(null);
  const menuRef = useRef<M>(null);
  /**
   * Where the anchor sat at the last positioning, which `onScroll` decides against. A ref, since
   * nothing renders from it and a layout effect writing state would schedule a second pass.
   */
  const anchorAtRef = useRef<{ left: number; top: number } | null>(null);
  // Read from listeners registered once per open, so a changing callback never re-binds them.
  const onCloseRef = useRef(onClose);
  const openRef = useRef(open);
  onCloseRef.current = onClose;
  openRef.current = open;

  const openPopover = useCallback(() => {
    const r = anchorRef.current?.getBoundingClientRect();
    if (r) {
      anchorAtRef.current = { left: r.left, top: r.top };
      setPos({ left: r.left, top: r.bottom + 4, minWidth: r.width });
    }
    openRef.current = true;
    setOpen(true);
  }, []);

  /** Idempotent: `onClose` may commit a draft, so it must fire exactly once per open. */
  const closePopover = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    onCloseRef.current?.();
  }, []);

  /**
   * Place the menu against the anchor (see the header). Runs when the menu mounts and whenever a
   * reflow moves the anchor; a no-op while the menu is not mounted, and an unchanged `pos` is kept,
   * so a burst of observer callbacks does not churn renders.
   */
  const reposition = useCallback(() => {
    if (!openRef.current) return;
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!anchor || !menu) return;
    const r = anchor.getBoundingClientRect();
    anchorAtRef.current = { left: r.left, top: r.top };
    const spaceBelow = window.innerHeight - r.bottom - MARGIN;
    const spaceAbove = r.top - MARGIN;
    const flipUp = menu.scrollHeight > spaceBelow && spaceAbove > spaceBelow;
    const maxHeight = Math.max(80, Math.floor(flipUp ? spaceAbove : spaceBelow));
    const left = Math.max(MARGIN, Math.min(r.left, window.innerWidth - menu.offsetWidth - MARGIN));
    const top = flipUp
      ? Math.max(MARGIN, r.top - 4 - Math.min(menu.scrollHeight, maxHeight))
      : r.bottom + 4;
    setPos((prev) =>
      prev && prev.left === left && prev.top === top && prev.minWidth === r.width && prev.maxHeight === maxHeight
        ? prev
        : { left, top, minWidth: r.width, maxHeight },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    /**
     * A page scroll invalidates the anchor rect; a scroll inside the menu does not. Nor does a
     * scroll nobody performed (WP-83): when an inline editor closes, the table narrows and the
     * browser clamps the wrapper's `scrollLeft`, dispatching a `scroll` while the anchor stays put.
     * So close only when the anchor actually moved — docs/VERIFYING.md „Playwright traps" (WP-83).
     */
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      const now = anchorRef.current?.getBoundingClientRect();
      const was = anchorAtRef.current;
      // Under a whole pixel: the clamp snaps `scrollLeft` to whole pixels while the width it
      // compensates is fractional, so a stationary anchor can land up to (not quite) a pixel off.
      // No anchor at all means the trigger is gone: close.
      if (now && was && Math.abs(now.left - was.left) < 1 && Math.abs(now.top - was.top) < 1) return;
      closePopover();
    };
    /**
     * Escape on `window`, not a React `onKeyDown`: focus need not be inside the menu
     * (`ColorSwatchPicker` leaves it on the trigger). Capture phase, so it runs before `Modal`'s
     * bubble listener and stops it — closing a popover must not close the dialog. `Modal` also
     * checks `defaultPrevented`.
     */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closePopover();
      anchorRef.current?.focus();
    };
    /**
     * A reflow can move the anchor with no scroll at all (#176), leaving the menu detached. A
     * `ResizeObserver` fires on reflows and never on scrolls, so the menu follows the anchor while a
     * real scroll still closes it. What resizes is the `<table>`, not the wrapper, so watch the
     * anchor and every ancestor up to and including its nearest scrollable one.
     */
    const ro = new ResizeObserver(() => reposition());
    const anchorEl = anchorRef.current;
    if (anchorEl) {
      ro.observe(anchorEl);
      for (let el = anchorEl.parentElement; el; el = el.parentElement) {
        ro.observe(el);
        const s = getComputedStyle(el);
        if (/auto|scroll/.test(s.overflowX + s.overflowY)) break;
      }
    }
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', closePopover);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      ro.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closePopover);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, closePopover, reposition]);

  const toggle = useCallback(() => {
    if (openRef.current) closePopover();
    else openPopover();
  }, [closePopover, openPopover]);

  return { open, anchorRef, menuRef, pos, openPopover, closePopover, toggle };
}
