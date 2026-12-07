/** The row types a delete counts — the keys of `PageDependents.byType` and the Papierkorb counts. */
export type DeletedType = 'page' | 'task' | 'event' | 'contact' | 'link' | 'text' | 'column';

/** One row type's noun, singular and plural. */
export type TypeLabels = Record<DeletedType, { one: string; many: string }>;

/**
 * The German noun for each row type, and the sentence that counts a set of them.
 *
 * Shared by every surface that puts a number in front of a delete — the page delete's confirmation
 * (what a soft delete hides) and the Papierkorb's „Endgültig löschen" (what is destroyed). They
 * mean different things but say them in the same words, and a second copy of this table is how
 * the two would start disagreeing about „Dokument" vs „Link".
 */
export const TYPE_LABELS: TypeLabels = {
  page: { one: 'Unterseite', many: 'Unterseiten' },
  task: { one: 'Aufgabe', many: 'Aufgaben' },
  event: { one: 'Termin', many: 'Termine' },
  contact: { one: 'Kontakt', many: 'Kontakte' },
  link: { one: 'Dokument', many: 'Dokumente' },
  text: { one: 'Notiz', many: 'Notizen' },
  column: { one: 'Spalte', many: 'Spalten' },
};

/**
 * "3 Aufgaben, 1 Termin und 2 Dokumente" from the dependents map — German list punctuation, so
 * the last separator is „und" and never a comma. An empty map is the empty string, which every
 * caller renders by leaving the sentence out entirely rather than printing „und nichts".
 *
 * Zero counts are dropped rather than printed: the server omits a type it found none of, but a
 * `{link: 0}` from any future caller would otherwise become „0 Dokumente" in the middle of a
 * sentence that is supposed to read as a warning.
 */
export function cascadeText(
  dep: { byType: Partial<Record<DeletedType, number>> },
  labels: TypeLabels = TYPE_LABELS,
): string {
  const parts = (Object.entries(dep.byType) as Array<[DeletedType, number]>)
    .filter(([, n]) => n > 0)
    .map(([t, n]) => `${n} ${n === 1 ? labels[t].one : labels[t].many}`);
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} und ${parts[parts.length - 1]}`;
}
