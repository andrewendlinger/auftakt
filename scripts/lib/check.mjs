/**
 * The assertion counter every gate keeps: `check(name, ok, detail)` prints one line per assertion
 * and counts failures, and the gate's exit code is read off the count at the end. The counters are
 * an object, not two numbers, because they are read after the last `check()` mutated them — a
 * destructured `failures` would be a snapshot of zero.
 */

/**
 * The two marker shapes the gates print, kept byte-for-byte from before this module: right-aligned
 * in a four-character field („`  FAIL name`") or padded („` FAIL  name`").
 */
export const MARKERS = {
  /** `check-backup`, `check-browser`, `check-boot`. */
  padded: { ok: '  ok  ', fail: ' FAIL ' },
  /** `check-api`, `check-dates`, `check-package`. */
  narrow: { ok: '  ok  ', fail: '  FAIL' },
};

/**
 * @param {{ ok: string, fail: string }} [markers] which of `MARKERS` to print with
 * @returns {{
 *   check: (name: string, ok: unknown, detail?: string) => boolean,
 *   count: { failures: number, checks: number },
 *   pin: (expected: number) => void,
 * }}
 */
export function createCheck(markers = MARKERS.padded) {
  const count = { failures: 0, checks: 0 };
  /**
   * One assertion. Returns its own verdict, so a case can branch on it without asserting twice —
   * `if (!check('the fixture is there', …)) return;`.
   */
  function check(name, ok, detail = '') {
    count.checks++;
    console.log(`${ok ? markers.ok : markers.fail} ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) count.failures++;
    return Boolean(ok);
  }
  /**
   * Assert, after the last case, that exactly `expected` checks ran — the totals are quoted in
   * prose, which cannot be typechecked. Call it only on a green, complete run: a red one may have
   * skipped assertions (`if (!check(…)) return`). Not a `check()`, so it does not count itself.
   */
  function pin(expected) {
    if (count.checks === expected) return;
    count.failures++;
    console.log(
      `${markers.fail} Prüfungszahl: ${count.checks} statt ${expected} — Assertions kamen dazu` +
        ` oder entfielen; die Konstante im Runner mitziehen (und die Prosa, die sie zitiert)`,
    );
  }
  return { check, count, pin };
}
