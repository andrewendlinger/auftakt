/**
 * Default filenames for the two save dialogs: „Datenbank exportieren…" and a print sheet's
 * „Als PDF speichern" (WP-71). Imports nothing from `electron`, so
 * `client/src/lib/exportName.test.ts` reaches it from `check:unit`.
 *
 * Labels and titles are user free text and get slugged: „Festival 25/26" would otherwise put a
 * path separator into `defaultPath` and open the dialog in a directory.
 */

/** Keeps the name readable; the stamp still has to fit. */
const MAX_LABEL_CHARS = 40;

/**
 * Everything outside Unicode letters and digits becomes a separator — an allowlist, because a
 * label can hold anything, pasted newlines included. Umlauts survive („Öffnung").
 */
const SAFE_RUN = /[^\p{L}\p{N}]+/gu;

/** A label reduced to a filename fragment, or '' when nothing usable is left. */
export function labelSlug(label: string): string {
  return label
    .normalize('NFC')
    .replace(SAFE_RUN, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_LABEL_CHARS)
    .replace(/-+$/, '');
}

/**
 * `auftakt-<label>-<stamp>.db`, or `auftakt-<stamp>.db` when no usable label is left. The label
 * says which season the export holds (PR50-03). `stamp` is `fileStamp()` from `shared/time`,
 * local wall-clock on purpose (ELP-09: UTC named it after the previous day east of Greenwich).
 */
export function exportFileName(label: string, stamp: string): string {
  const slug = labelSlug(label);
  return slug ? `auftakt-${slug}-${stamp}.db` : `auftakt-${stamp}.db`;
}

/**
 * `Ein-Pager-<Titel>-<Tag>.pdf` (WP-71). `title` is a project or artist name sent by the
 * renderer — untrusted free text („Trio 25/26"). Stamped by day, not millisecond: the same page
 * saved twice in a day is the same sheet. A German prefix, because the file is handed to people
 * who never see Auftakt.
 */
export function sheetFileName(title: string, day: string): string {
  const slug = labelSlug(title);
  return slug ? `Ein-Pager-${slug}-${day}.pdf` : `Ein-Pager-${day}.pdf`;
}
