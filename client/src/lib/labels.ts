import type { LabelOverride } from '../api/types';

/**
 * The renameable headings that are not Bereiche — today the landing page's two sections. A
 * Bereich's heading is its own `title` in the layout; the v1 section labels were turned into
 * those (and into type names) by the core-v2 conversion.
 *
 * The values here are the *defaults*; user overrides live in the `labels` setting (a
 * `LabelOverride[]`, resolved by `useLabel()`). A stored override whose id is absent here is
 * dropped on read, so retiring an id needs no migration.
 */
export const LABEL_DEFAULTS = {
  // Overrides live in per-season settings while the landing's layout and content are
  // cross-season (seasons.json) — an accepted asymmetry.
  'landing.notizen': 'Notizen',
  'landing.dokumente': 'Dokumente',
} as const;

export type LabelKey = keyof typeof LABEL_DEFAULTS;

export function isLabelKey(k: string): k is LabelKey {
  return k in LABEL_DEFAULTS;
}

/**
 * Stored override rows resolved to text. Pure, and here rather than in `hooks.ts`, so `check:unit`
 * can reach it without pulling React into the test run.
 */
export function resolveLabels(rows: LabelOverride[]): Map<LabelKey, string> {
  const out = new Map<LabelKey, string>();
  for (const { key, label } of rows) {
    if (isLabelKey(key)) out.set(key, label);
  }
  return out;
}

/** The text an id renders: the user's override if there is one, else the shipped default. */
export function labelText(overrides: Map<LabelKey, string>, key: LabelKey): string {
  return overrides.get(key) ?? LABEL_DEFAULTS[key];
}
