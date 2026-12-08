import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Never fewer rows than this, however short the box — below it the cap would hide the list. */
const MIN_ROWS = 3;

/**
 * How many rows a capped list shows: at most `max`, and inside a Bereich with a height cap (the
 * scroller marked `data-fit-scroll`) no more than fit, so the box ends on a whole row followed by
 * „alle N anzeigen" — never cut off mid-row. Measured after layout and before paint: each pass
 * drops one row while the scroller overflows. A new tile width or a new cap starts over from `max`.
 * `active: false` (the list is expanded, or not capped) shows everything.
 */
export function useFitCount<E extends HTMLElement>(
  max: number,
  active: boolean,
): { limit: number; ref: RefObject<E | null> } {
  const ref = useRef<E>(null);
  const [limit, setLimit] = useState(max);

  useLayoutEffect(() => {
    if (!active) return;
    const scroller = ref.current?.closest<HTMLElement>('[data-fit-scroll]');
    if (!scroller) return;
    if (limit > MIN_ROWS && scroller.scrollHeight > scroller.clientHeight + 1) setLimit((n) => n - 1);
  });

  useLayoutEffect(() => {
    setLimit(max);
    const list = ref.current;
    if (!active || !list) return;
    // Not the scroller's size: under a cap its height follows the rows dropped here, and its width
    // its own scrollbar — starting over on either would never settle.
    const tile = list.closest<HTMLElement>('[data-tile]') ?? list;
    let width = tile.offsetWidth;
    const resized = new ResizeObserver(() => {
      if (tile.offsetWidth === width) return;
      width = tile.offsetWidth;
      setLimit(max);
    });
    resized.observe(tile);
    // A cap set, raised or dropped (`Grid`'s `data-fixed`) may change no size at all.
    const recapped = new MutationObserver(() => setLimit(max));
    if (tile !== list) recapped.observe(tile, { attributes: true, attributeFilter: ['data-fixed'] });
    return () => {
      resized.disconnect();
      recapped.disconnect();
    };
  }, [max, active]);

  return { limit: active ? limit : Number.POSITIVE_INFINITY, ref };
}
