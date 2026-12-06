/**
 * The event dialog's four date/time boxes ⇄ the three stored columns (WP-40). The mode is derived
 * from what is in the boxes — docs/DECISIONS.md „The event dialog derives its mode; the checkboxes
 * do not come back" — and lives here, not in `EventEditor`, so `check:unit` reaches it.
 *
 * The stored form must not change (`dates.ts`; every event reader reads it):
 *   start_at  NULL | "YYYY-MM-DD" | "YYYY-MM-DDTHH:mm"
 *   end_at    same
 *   all_day   1 for the date-only form, 0 for the timed one and for a row with no date at all
 *
 * No `Date` is constructed here, `nextDay` included: every value is a naive local string, and a
 * `Date` round-trip is how that convention breaks (`dates.ts`, `scripts/check-dates.mjs`).
 */

import type { EventLike } from './dates';

/** The four boxes, each `''` when empty. */
export interface EventFields {
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
}

const FIELD_KEYS = ['startDate', 'startTime', 'endDate', 'endTime'] as const;

/**
 * The three stored columns, narrowed to what this module writes. `extends EventLike` keeps
 * `EventEditor`'s summary honest: it renders the very payload it sends through `formatEventWhen`.
 */
export interface EventWhen extends EventLike {
  start_at: string | null;
  end_at: string | null;
  all_day: 0 | 1;
}

/** `"YYYY-MM-DD"` / `"YYYY-MM-DDTHH:mm"` → `[date, time]`; anything falsy → two empty strings. */
function split(stored: string | null | undefined): [string, string] {
  if (!stored) return ['', ''];
  return [stored.slice(0, 10), stored.slice(11, 16)];
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const pad = (n: number): string => String(n).padStart(2, '0');

/** `"YYYY-MM-DD"` + one calendar day, by integer arithmetic — never through a `Date`. */
function nextDay(date: string): string {
  let y = Number(date.slice(0, 4));
  let mo = Number(date.slice(5, 7));
  let d = Number(date.slice(8, 10)) + 1;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const last = mo === 2 && leap ? 29 : (DAYS_IN_MONTH[mo - 1] ?? 31);
  if (d > last) {
    d = 1;
    mo += 1;
  }
  if (mo > 12) {
    mo = 1;
    y += 1;
  }
  return `${y}-${pad(mo)}-${pad(d)}`;
}

/**
 * Stored form → the four boxes. The stored length is the authority, not `all_day`: a 10-character
 * `start_at` leaves the time box empty. A row whose `all_day` disagrees (direct API writes only) is
 * read by its length and repaired on the next save.
 */
export function fieldsFromEvent(ev: EventLike | null | undefined): EventFields {
  const [startDate, startTime] = split(ev?.start_at);
  const [endDate, endTime] = split(ev?.end_at);
  return { startDate, startTime, endDate, endTime };
}

/** True once any of the four boxes differs from the ones it is compared against. */
export function fieldsTouched(f: EventFields, baseline: EventFields): boolean {
  return FIELD_KEYS.some((k) => f[k] !== baseline[k]);
}

/**
 * The stored columns of a row whose boxes were never touched, written back verbatim — or null when
 * the boxes decide (every new or edited event). CSV imports hold shapes the boxes cannot express
 * (seconds, a start and an end disagreeing about a clock time): deriving over them would rewrite
 * untouched data, and refusing them (`eventTimeProblem`) would lock the user out of title and notes.
 * A non-null answer is both the payload and „skip the checks". The baseline comes from the same row
 * as the values, for the reason `EventEditor`'s `initial` exists (TTU-17).
 */
export function untouchedWhen(
  ev: EventLike | null | undefined,
  f: EventFields,
): EventWhen | null {
  if (!ev || fieldsTouched(f, fieldsFromEvent(ev))) return null;
  return { start_at: ev.start_at, end_at: ev.end_at ?? null, all_day: ev.all_day ? 1 : 0 };
}

/**
 * The boxes with „Beginn — Datum" set to `startDate`, moving along an end date the dialog derived —
 * one on the start's own day, or rolled over midnight. Left behind, a 23:00–01:00 event moved a day
 * forward would end before it starts. A range dated by hand on both ends is the user's and stays put.
 */
export function withStartDate(f: EventFields, startDate: string): EventFields {
  if (!startDate || !f.startDate || !f.endDate) return { ...f, startDate };
  if (f.endDate === f.startDate) return { ...f, startDate, endDate: startDate };
  if (f.endDate === nextDay(f.startDate)) return { ...f, startDate, endDate: nextDay(startDate) };
  return { ...f, startDate };
}

/**
 * The four boxes → the stored form, by these rules in order:
 *
 *   no start date          → „Datum offen": everything NULL (`eventTimeProblem` refuses other
 *                            boxes with something in them, rather than this dropping it).
 *   no start time          → all-day, `start_at` ten characters.
 *   start time             → timed, `start_at` sixteen characters.
 *   end time, no end date  → the end inherits the start's date — the *next* day when the end time
 *                            is earlier than the start's, since 23:00–01:00 is one evening.
 *   no end at all          → `end_at` NULL („timed, open end").
 *
 * Each end takes the shape of its own boxes: NULL, ten or sixteen characters. A mixed pair is
 * well-formed but means „19:30–00:00" to `formatEventWhen`, so `eventTimeProblem` refuses to let one
 * be typed. `all_day` is derived from the start alone, as everywhere in the app.
 */
export function whenFromFields(f: EventFields): EventWhen {
  // Nothing reads `all_day` without a date; 0 is what `demo.ts` and the CSV importer write, so a
  // save does not fork such rows.
  if (!f.startDate) return { start_at: null, end_at: null, all_day: 0 };

  const start_at = f.startTime ? `${f.startDate}T${f.startTime}` : f.startDate;

  const inherited = f.endTime && f.endTime < f.startTime ? nextDay(f.startDate) : f.startDate;
  const endDate = f.endDate || (f.endTime ? inherited : '');
  const end_at = !endDate ? null : f.endTime ? `${endDate}T${f.endTime}` : endDate;

  return { start_at, end_at, all_day: f.startTime ? 0 : 1 };
}

/**
 * The blocking reason not to save, or null — like `missingTitle`, shown through the footer hint and
 * a disabled „Speichern" (RTE-10). Each refusal is input that would otherwise be thrown away on save
 * while the boxes still show it:
 *
 *  - **Anything without a start date** — „Datum offen" stores NULL and nothing else.
 *  - **One clock time without the other** — `end_at` is NULL or sixteen characters, so an end date
 *    without a time would have to invent one or drop the date.
 *  - **An end before its start** — every reader would render it faithfully. An end time merely
 *    earlier on the clock rolls over midnight instead (`whenFromFields`); equal is a valid marker.
 *
 * Only ask about touched boxes: ask `untouchedWhen` first and skip this when it answers.
 */
export function eventTimeProblem(f: EventFields): string | null {
  if (!f.startDate) {
    // Both name the way out: „Datum offen" is the *empty* boxes now, not a checkbox (WP-40).
    if (f.endDate || f.endTime) {
      return 'Ein Ende ohne Beginn kann nicht gespeichert werden — Beginn setzen oder „Datum offen" wählen.';
    }
    if (f.startTime) {
      return 'Eine Uhrzeit ohne Datum kann nicht gespeichert werden — Datum setzen oder „Datum offen" wählen.';
    }
    return null; // „Datum offen" — nothing is stored, so nothing can clash.
  }

  const hasEnd = !!(f.endDate || f.endTime);
  if (hasEnd && !f.startTime !== !f.endTime) {
    return 'Beginn und Ende brauchen beide eine Uhrzeit — oder beide keine.';
  }

  const { start_at, end_at } = whenFromFields(f);
  // Both are the same shape here, and that shape sorts chronologically as plain text.
  if (start_at && end_at && end_at < start_at) return 'Das Ende liegt vor dem Beginn.';

  return null;
}
