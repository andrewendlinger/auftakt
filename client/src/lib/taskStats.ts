/**
 * Task insight metrics: which ones a Statistik Bereich shows, and the due phrase of an attention
 * row. The numbers themselves are the server's (`/api/dashboard`, `server/src/lib/overview.ts`) —
 * the client never recounts them, so a card and a tile cannot disagree.
 */
import { daysUntil } from './dates';

export type TaskMetric = 'offen' | 'ueberfaellig' | 'baldfaellig' | 'fortschritt';

/** Registry backing both the Settings checkboxes and every render site. */
export const ALL_METRICS: { key: TaskMetric; label: string }[] = [
  { key: 'offen', label: 'Offen' },
  { key: 'ueberfaellig', label: 'Überfällig' },
  { key: 'baldfaellig', label: 'Bald fällig' },
  { key: 'fortschritt', label: 'Fortschritt' },
];

export const DEFAULT_METRICS: TaskMetric[] = ['offen', 'ueberfaellig', 'fortschritt'];
export const DEFAULT_ATTENTION_DAYS = 7;

/** German due phrase for a task row: „überfällig 2 Tage" / „heute fällig" / „fällig morgen" / „fällig in 3 Tagen". */
export function duePhrase(iso: string | null | undefined): string {
  const d = daysUntil(iso);
  if (d == null) return '';
  if (d < 0) return `überfällig ${-d} ${-d === 1 ? 'Tag' : 'Tage'}`;
  if (d === 0) return 'heute fällig';
  if (d === 1) return 'fällig morgen';
  return `fällig in ${d} Tagen`;
}
