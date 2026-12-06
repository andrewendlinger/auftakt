import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The customer's word for a season, read straight from `seasons.json` (WP-68), for the three
 * main-process dialogs that name it — one of them points at the „<Saison> & Daten“ tab.
 *
 * Not `seasonTerms()` from `server/src/db.ts`: importing it would drag the database layer into the
 * main bundle. The defaults mirror `seasonTerms()` and `useSeasonTerm()` (`client/src/hooks.ts`);
 * this is the third copy, and all three change together. Imports nothing from `electron` or
 * `server/`, so `client/src/lib/seasonTerms.test.ts` reaches it; main.ts passes the data dir.
 * See docs/DECISIONS.md „Der Hauptprozess liest den Saisonbegriff selbst …".
 */

export interface SeasonTerms {
  singular: string;
  plural: string;
}

/** What an installation that never renamed anything is called — and every failure below. */
const DEFAULTS: SeasonTerms = { singular: 'Saison', plural: 'Saisons' };

/** A term counts only as a non-empty string, trimmed exactly as `seasonTerms()` trims it. */
function term(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

/**
 * Never throws: a broken `seasons.json` may be exactly what the calling dialog is reporting.
 * Every failure falls back to the defaults, each term independently. Not cached, so a rename in
 * Einstellungen shows in the same session.
 *
 * Callers: the word's grammatical gender is unknown, so no article or inflected determiner may
 * precede it („einer einzelnen Festival“). Safe: „je <singular>“, „aller <plural>“,
 * „„<singular> & Daten““; phrase everything else around the word.
 */
export function readSeasonTerms(dataDir: string): SeasonTerms {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dataDir, 'seasons.json'), 'utf8'));
    const terms = (raw as { terms?: Record<string, unknown> } | null)?.terms;
    return {
      singular: term(terms?.season, DEFAULTS.singular),
      plural: term(terms?.seasonPlural, DEFAULTS.plural),
    };
  } catch {
    return { ...DEFAULTS };
  }
}
