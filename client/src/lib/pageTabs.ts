import type { Bereich, BereichKind, PageType } from '../api/types';
import { bereichTitle, placementKey, readingOrder } from './bereiche';

/** The tab for what stands outside every Gruppe. */
export const OVERVIEW = '';

export interface PageTab {
  /** A top-level Gruppe's key, or `OVERVIEW`. */
  key: string;
  title: string;
}

/**
 * The tabs over a page's Bereiche: „Überblick" for what stands outside the Gruppen (when anything
 * does), then one per top-level Gruppe in reading order. Fewer than two would be no choice, so
 * then none, and the page shows as one grid.
 */
export function pageTabs(layout: readonly Bereich[], types: readonly PageType[]): PageTab[] {
  const ordered = readingOrder(layout);
  const groups = ordered.filter((b) => b.kind === 'gruppe');
  if (groups.length === 0) return [];
  const tabs: PageTab[] = [
    ...(ordered.some((b) => b.kind !== 'gruppe') ? [{ key: OVERVIEW, title: 'Überblick' }] : []),
    ...groups.map((g) => ({ key: g.key, title: bereichTitle(g, types) })),
  ];
  return tabs.length > 1 ? tabs : [];
}

/** A wanted tab if the page has it, else the first — a Gruppe removed meanwhile falls back. */
export function resolveTab(tabs: readonly PageTab[], wanted: string | undefined): string {
  return tabs.some((t) => t.key === wanted) ? wanted! : (tabs[0]?.key ?? OVERVIEW);
}

/**
 * What one tab shows: the Bereiche outside the Gruppen where they stand, or the one Gruppe across
 * the full width. Only for display — every write still goes through the whole layout.
 */
export function tabLayout(layout: readonly Bereich[], tab: string): Bereich[] {
  if (tab === OVERVIEW) return layout.filter((b) => b.kind !== 'gruppe');
  return layout.filter((b) => b.key === tab).map((b) => ({ ...b, x: 0, w: 12 }));
}

/** The tab an item of `kind` keyed `bereichKey` shows under, by the placement rule (C1). */
export function tabOf(layout: readonly Bereich[], kind: BereichKind, bereichKey: string | null): string | null {
  const key = placementKey(layout, kind, bereichKey);
  if (key === null) return null;
  for (const b of layout) {
    if (b.key === key) return b.kind === 'gruppe' ? b.key : OVERVIEW;
    if (b.children?.some((c) => c.key === key)) return b.key;
  }
  return null;
}
