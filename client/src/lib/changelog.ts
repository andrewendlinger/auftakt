import type { Announcement } from '../api/types';
/**
 * `isNewer` is imported across the tier on purpose: `electron/updateCheck.ts` is the Electron-free
 * half of the update check, and the rule (docs/ARCHITECTURE.md) is that React never imports
 * Electron *APIs* — a compare of our own `X.Y.Z` tags is not one. One answer to „newer" keeps the
 * update card and this from disagreeing about `1.10.0` vs `1.9.0`. `fetchLatestRelease` beside it
 * is tree-shaken out.
 */
import { isNewer } from '../../../electron/updateCheck';
/**
 * The changelog, inlined at build time (WP-63). `?raw`, not a copy step or a runtime `fetch`, so the
 * app carries exactly the file it was built from (docs/DECISIONS.md „Der Changelog wird geschrieben,
 * nicht generiert"), with no path to skip and no request to fail. It must never enter
 * `electron-builder.yml`'s `files:` — a repo-root entry packs the whole repository, which
 * `npm run check:package` guards — and inlined it arrives inside `client/dist/**` anyway.
 *
 * The dev server serves it although it sits above `server.fs.allow`, because it is reached as an
 * import in the module graph, not a bare `/@fs/` request. Do not widen `fs.allow`: that would open
 * `.data/`, `files/` and `.demo/` to the dev server.
 */
import CHANGELOG_MD from '../../../CHANGELOG.md?raw';

/**
 * „Was ist neu" — `CHANGELOG.md` as the announcement on the first start after an update (WP-63):
 * Windows updates silently, so otherwise nothing says what changed. Dated announcements are the
 * server's half (`server/src/lib/announcements.ts`); this one is the client's, because the text and
 * the version are both in the bundle.
 */

/** The running build's version. Replaced at build time — see `vite.config.ts`. */
export const APP_VERSION: string = __APP_VERSION__;

export interface ChangelogEntry {
  /** The bare `X.Y.Z` the heading opens with. */
  version: string;
  /** The heading without its `## `, e.g. `0.10.0 — 16. August 2026`. */
  heading: string;
  /** Everything under the heading, blank lines trimmed off both ends. Markdown. */
  body: string;
}

/**
 * The anchor, and a contract: `## X.Y.Z` is a bare version number so this split is possible (same
 * DECISIONS.md entry). A `## ` heading that is not a version is left alone.
 */
const ENTRY_HEADING = /^## (\d+\.\d+\.\d+)/;

/** Blank lines off both ends, and nothing else — the body is Markdown and stays verbatim. */
function trimBlank(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end).join('\n');
}

/**
 * Split the changelog into its version entries, in file order (newest first, by the file's own
 * convention). The prose above the first `## X.Y.Z` — the file's intro — belongs to no entry and
 * is dropped.
 */
export function parseChangelog(md: string): ChangelogEntry[] {
  const out: ChangelogEntry[] = [];
  let version: string | null = null;
  let heading = '';
  let body: string[] = [];
  const flush = () => {
    if (version !== null) out.push({ version, heading, body: trimBlank(body) });
  };
  for (const line of md.split('\n')) {
    const match = ENTRY_HEADING.exec(line);
    if (match) {
      flush();
      version = match[1]!;
      heading = line.replace(/^##\s*/, '').trimEnd();
      body = [];
    } else if (version !== null) {
      body.push(line);
    }
  }
  flush();
  return out;
}

/**
 * The entries a user coming from `seenVersion` has not read yet, capped at `current` — an install
 * can go backwards (an older build over a newer one). Filtered by comparison rather than sliced,
 * so out-of-order or skipped entries still come out right.
 */
export function changelogSince(
  entries: ChangelogEntry[],
  seenVersion: string,
  current: string,
): ChangelogEntry[] {
  return entries.filter((e) => isNewer(e.version, seenVersion) && !isNewer(e.version, current));
}

/**
 * The „Was ist neu" announcement, or `null`: on a first start (`seenVersion === null` — which also
 * keeps the feature inert on the fresh database `check:browser` runs against, where an overlay
 * would swallow every click), when not actually newer, when no entry is in range, or when the body
 * comes out empty. The id carries the version, so confirming 0.11.0 does not confirm 0.12.0.
 */
export function changelogAnnouncement(
  current: string,
  seenVersion: string | null,
  md: string = CHANGELOG_MD,
): Announcement | null {
  if (seenVersion === null || !isNewer(current, seenVersion)) return null;
  const entries = changelogSince(parseChangelog(md), seenVersion, current);
  if (entries.length === 0) return null;
  // One entry needs no heading — the card's title already names the version. Several do, or the
  // bullets of three releases run together as one undifferentiated list.
  const body =
    entries.length === 1
      ? entries[0]!.body
      : entries.map((e) => `### ${e.heading}\n\n${e.body}`).join('\n\n');
  if (!body.trim()) return null;
  return { id: `version:${current}`, version: current, title: `Auftakt ${current}`, body };
}
