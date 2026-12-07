/**
 * Dated announcements: which one is due today (WP-63) — the *only* place that knows what an
 * announcement's `date` means; the client has no date logic, which keeps the naive-local
 * convention (docs/ARCHITECTURE.md) in one place.
 *
 * Pure (no database, no file, no `node:sqlite`), so `client/src/lib/announcement.test.ts` drives it
 * under `check:unit` — the only automated run the calendar gets; check:api drives the route.
 */

import { localDay } from '../../../shared/time';

/**
 * One announcement, whatever triggered it. `id` is what „schon gesehen" is recorded against, so
 * changing it on a confirmed payload shows it again. `date`: `MM-DD` repeats yearly, `YYYY-MM-DD`
 * fires once. `version` marks the client's „Was ist neu" card and is **never set on a stored
 * announcement** (`parseOne` strips it) — an invariant the client relies on. `celebrate` belongs
 * to the announcement, not the trigger.
 */
export interface Announcement {
  id: string;
  title: string;
  /** Markdown, rendered through the client's existing `Markdown` component. */
  body: string;
  celebrate?: boolean;
  version?: string;
  /** `MM-DD` (yearly) or `YYYY-MM-DD` (once). */
  date?: string;
}

/**
 * How long after its day an announcement may still catch up („on the day, or the first start
 * after"). Without a bound, a yearly `MM-DD` — whose latest occurrence is always in the past —
 * would fire on the day it was installed instead of its own. Two weeks covers a weekend or a short
 * holiday and nothing more.
 */
export const CATCH_UP_DAYS = 14;

const YEARLY = /^(\d{2})-(\d{2})$/;
const ONCE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * What an announcement id may look like — an ASCII slug, nothing else. „schon gesehen" is a map
 * keyed by it, so it becomes a **property name from remote input**; not exploitable today, but
 * safe only by accident. Enforced in the parse, so an unusable id drops its entry rather than
 * produce an announcement that can never be dismissed.
 */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Is this a usable announcement id? The one definition — parse and write both ask it. */
export function isAnnouncementId(id: unknown): id is string {
  return typeof id === 'string' && ID.test(id);
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const isLeapYear = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/**
 * Does `MM-DD` exist in *some* year? February takes 29 — see `occurrenceIn`. A real calendar, not
 * a range check: `Date.UTC(y, 1, 31)` rolls `02-31` to 3 March, so a typo fired on a day the
 * payload never named. A typo must produce **no** announcement.
 */
function validMonthDay(month: string, day: string): boolean {
  const m = Number(month);
  const d = Number(day);
  return m >= 1 && m <= 12 && d >= 1 && d <= (DAYS_IN_MONTH[m - 1] ?? 0);
}

/** Does this exact day exist in this exact year? The leap-aware half of the check above. */
function existsIn(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= (month === 2 && !isLeapYear(year) ? 28 : DAYS_IN_MONTH[month - 1]!);
}

/**
 * `MM-DD` in `year`, as a day that really exists. **`02-29` in a common year falls forward to
 * 1 March**, by decision: „jährlich" must come round every year, as people treat a 29 February
 * anniversary. Spelled out rather than left to `Date.UTC`. Only `02-29` reaches the second branch.
 */
function occurrenceIn(year: number, monthDay: string): string {
  const month = Number(monthDay.slice(0, 2));
  const day = Number(monthDay.slice(3, 5));
  return existsIn(year, month, day) ? `${year}-${monthDay}` : `${year}-03-01`;
}

/**
 * Calendar days between two `YYYY-MM-DD` strings, `to` minus `from`. `Date.UTC` here is calendar
 * arithmetic on local days, so a DST boundary cannot make 14 days 13.96; it never builds a stamp.
 */
function daysBetween(from: string, to: string): number {
  const at = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((at(to) - at(from)) / 86_400_000);
}

/**
 * The most recent day this `date` fell on, at or before `today` — `null` when there is none or it
 * is malformed. **Always a day that exists**: nothing downstream re-checks it.
 */
export function lastOccurrence(date: unknown, today: string): string | null {
  if (typeof date !== 'string' || !ONCE.test(today)) return null;

  const once = ONCE.exec(date);
  if (once) {
    // A one-off day that does not exist (`2027-02-29`, `2027-06-31`) is a typo: nothing at all.
    if (!existsIn(Number(once[1]), Number(once[2]), Number(once[3]))) return null;
    return date <= today ? date : null;
  }

  const yearly = YEARLY.exec(date);
  if (!yearly || !validMonthDay(yearly[1]!, yearly[2]!)) return null;
  const year = Number(today.slice(0, 4));
  // String compare: fixed-width `YYYY-MM-DD` sorts chronologically. On the raw `MM-DD`, resolved
  // afterwards — only `02-29` differs, and it sorts where 29 February would.
  return `${year}-${date}` <= today ? occurrenceIn(year, date) : occurrenceIn(year - 1, date);
}

/**
 * One stored entry, or `null` when it is not shaped like an announcement. **It never carries
 * `version`, whatever the file says:** downstream that means release notes, and confirming would
 * write the version marker instead of stamping the id, so the card returned on every start.
 * Dropping it here makes „stored ⇒ dated" true by construction.
 */
function parseOne(raw: unknown): Announcement | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const title = typeof r.title === 'string' ? r.title.trim() : '';
  const body = typeof r.body === 'string' ? r.body : '';
  if (!isAnnouncementId(id) || !title || !body) return null;
  return {
    id,
    title,
    body,
    ...(r.celebrate === true ? { celebrate: true } : {}),
    ...(typeof r.date === 'string' && r.date ? { date: r.date } : {}),
  };
}

/**
 * The stored array, cleaned. `seasons.json` is hand-edited, so bad shapes are expected input:
 * anything unusable drops out silently and nothing throws. The first entry wins a duplicated id.
 */
export function parseAnnouncements(raw: unknown): Announcement[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Announcement[] = [];
  for (const entry of raw) {
    const parsed = parseOne(entry);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

/**
 * Is this announcement due? Its latest occurrence has happened, is inside the catch-up window, and
 * is newer than the day this id was last confirmed — which is what makes a yearly `MM-DD` repeat
 * next year but not again this year, even when confirmed late.
 */
export function isDue(a: Announcement, seen: Record<string, string>, today: string): boolean {
  const occurrence = lastOccurrence(a.date, today);
  if (occurrence === null) return false;
  if (daysBetween(occurrence, today) > CATCH_UP_DAYS) return false;
  const confirmed = seen[a.id];
  return typeof confirmed !== 'string' || confirmed < occurrence;
}

/** Every stored announcement due today, in stored order. `today` is injectable for the tests. */
export function dueAnnouncements(
  raw: unknown,
  seen: Record<string, string>,
  today: string = localDay(),
): Announcement[] {
  return parseAnnouncements(raw).filter((a) => isDue(a, seen, today));
}
