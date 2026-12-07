import type { BatchView, MovedOutNote, PageType } from '../api/types';
import { daysUntil, dayCountDative, formatDate } from './dates';
import { TYPE_LABELS, type DeletedType } from './deletedTypes';
import { plural } from './transfer';

/*
 * How the Papierkorb words one batch — what it holds, why it is there, when it goes. Pure, so
 * `check:unit` reaches it; the numbers are the server's (`counts`, `purge_at`), never recounted.
 */

/** „Künstler „Nordlicht"", „Aufgabe „Plakat"", „Bereich „Kontakte"" — the batch's top row. */
export function batchTitle(b: BatchView, types: readonly PageType[]): string {
  const label = b.root.label;
  switch (b.root.table) {
    case 'pages': {
      const type = types.find((t) => t.key === b.root.page_type);
      return `${type?.name ?? 'Seite'} „${label}“`;
    }
    case 'bereich':
      return `Bereich „${label}“`;
    case 'texts':
      return label === 'Notiz' ? 'Notiz' : `Notiz „${label}“`;
    case 'custom_columns':
      return `Spalte „${label}“`;
    default: {
      const t = TYPE_LABELS[b.root.type as DeletedType];
      return t ? `${t.one} „${label}“` : `„${label}“`;
    }
  }
}

const ITEM_TYPES: DeletedType[] = ['task', 'event', 'contact', 'link', 'text'];

/**
 * „mit 3 Unterseiten und 40 Einträgen" — what comes along besides the top row itself. Empty when
 * the batch is that one row.
 */
export function batchContents(b: BatchView): string {
  const counts = { ...b.counts } as Partial<Record<DeletedType, number>>;
  const self = b.root.type as DeletedType;
  if (b.root.table !== 'bereich' && counts[self]) counts[self] = counts[self]! - 1;
  const pages = counts.page ?? 0;
  const entries = ITEM_TYPES.reduce((n, t) => n + (counts[t] ?? 0), 0);
  // A task batch is a task with its subtasks: say so rather than „1 Eintrag".
  if (b.root.table === 'tasks' && pages === 0 && entries === (counts.task ?? 0)) {
    return entries ? `mit ${plural(entries, 'Unteraufgabe', 'Unteraufgaben')}` : '';
  }
  const parts = [pages ? plural(pages, 'Unterseite', 'Unterseiten') : null, entries ? plural(entries, 'Eintrag', 'Einträgen') : null].filter(
    (p): p is string => p !== null,
  );
  return parts.length ? `mit ${parts.join(' und ')}` : '';
}

/** Where a `moved-out` batch went — its note names the target season. */
export function movedTo(b: BatchView): MovedOutNote['moved_to'] | undefined {
  if (b.reason !== 'moved-out' || !b.note || typeof b.note !== 'object') return undefined;
  const to = (b.note as MovedOutNote).moved_to;
  return to && typeof to.label === 'string' ? to : undefined;
}

/** „Verschoben nach Festival 2027 am 03.12.2026" or „Gelöscht am 03.12.2026". */
export function reasonLine(b: BatchView): string {
  const to = movedTo(b);
  const day = formatDate(b.at);
  if (b.reason === 'moved-out') return `Verschoben nach ${to?.label ?? 'einer anderen Saison'} am ${day}`;
  return `Gelöscht am ${day}`;
}

/**
 * The purge countdown. `null` is a batch the sweep never takes — one carried over from before the
 * page tree, or one a live row still hangs off — so no date is promised for it.
 */
export function purgeLine(purgeAt: string | null, fromUtcMs?: number): string {
  if (purgeAt === null) return 'wird nicht automatisch entfernt';
  const d = daysUntil(purgeAt, fromUtcMs);
  if (d === null) return '';
  if (d <= 0) return 'wird beim nächsten Start endgültig entfernt';
  return `wird in ${dayCountDative(d)} endgültig entfernt`;
}

/** The Papierkorb's filter: title, the page it was on, the reason. */
export function batchMatches(b: BatchView, types: readonly PageType[], needle: string): boolean {
  if (!needle) return true;
  const hay = [batchTitle(b, types), b.root.page?.name ?? '', reasonLine(b)].join(' ').toLowerCase();
  return hay.includes(needle);
}
