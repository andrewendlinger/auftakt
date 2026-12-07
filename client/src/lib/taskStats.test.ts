import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { duePhrase } from './taskStats';

/**
 * Everything here pins the clock. `daysUntil` and `todayUtcMs` read the real one, so without a
 * fixed date these tests would pass today and fail on a date boundary for reasons unrelated to
 * the code. That is the same trap `docs/DECISIONS.md` records for the e2e suite against the demo
 * fixtures; it applies here too.
 */

const TODAY = '2026-08-06';

/** Local noon, so the pinned instant is the same calendar day in every timezone the CI runs in. */
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 7, 6, 12, 0, 0));
});
afterEach(() => vi.useRealTimers());

describe('duePhrase', () => {
  it('names the German cases around today', () => {
    expect(duePhrase('2026-08-05')).toBe('überfällig 1 Tag');
    expect(duePhrase('2026-08-04')).toBe('überfällig 2 Tage');
    expect(duePhrase(TODAY)).toBe('heute fällig');
    expect(duePhrase('2026-08-07')).toBe('fällig morgen');
    expect(duePhrase('2026-08-09')).toBe('fällig in 3 Tagen');
  });

  it('returns empty for a missing or unparseable date', () => {
    expect(duePhrase(null)).toBe('');
    expect(duePhrase(undefined)).toBe('');
    expect(duePhrase('irgendwann')).toBe('');
  });
});
