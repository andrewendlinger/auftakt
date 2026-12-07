import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Never fewer rows than this, however short the box — below it the cap would hide the list. */
const MIN_ROWS = 3;

/**
 * How many rows a capped list shows: at most `max`, and inside a fixed-height Bereich (the
 * scroller marked `data-fit-scroll`) no more than fit, so the box ends on a whole row followed by
 * „alle N anzeigen" — never cut off mid-row. Measured after layout and before paint: each pass
 * drops one row while the scroller overflows; a resize of the scroller (a
 * wider box wraps less) starts over from `max`.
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
    if (!active) return;
    const scroller = ref.current?.closest<HTMLElement>('[data-fit-scroll]');
    if (!scroller) return;
    const size = () => `${scroller.clientWidth}x${scroller.clientHeight}`;
    let last = size();
    const obs = new ResizeObserver(() => {
      if (size() === last) return;
      last = size();
      setLimit(max);
    });
    obs.observe(scroller);
    return () => obs.disconnect();
  }, [max, active]);

  return { limit: active ? limit : Number.POSITIVE_INFINITY, ref };
}
