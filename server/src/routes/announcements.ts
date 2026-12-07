import { Router } from 'express';
import { localDay } from '../../../shared/time';
import {
  getAnnouncementState,
  setAnnouncementSeen,
  setAnnouncementVersionSeen,
  storedAnnouncements,
} from '../db';
import { dueAnnouncements, parseAnnouncements } from '../lib/announcements';

/**
 * The announcement feed (WP-63): a thin read/write pair over `seasons.json`, like
 * `routes/landing.ts`. **There is no create** — dated announcements are hand-installed and the
 * only write is „seen", which keeps the mechanism inert without a payload. „Was ist neu" text is
 * `CHANGELOG.md`, bundled into the client; the server keeps only the `version` marker, which must
 * survive a season switch and a restore. Mounted under `/api`, so the 410 recovery and season echo
 * apply as for every client call.
 */
export const announcementsRouter = Router();

export interface AnnouncementFeed {
  /** Last app version whose „Was ist neu" was confirmed; `null` on a first start ever. */
  version: string | null;
  /** Dated announcements due today, already matched server-side. */
  dated: ReturnType<typeof dueAnnouncements>;
}

announcementsRouter.get('/', (_req, res) => {
  const state = getAnnouncementState();
  const feed: AnnouncementFeed = {
    version: state.version,
    // `localDay()` only: the client never computes a day (docs/ARCHITECTURE.md, naive local time).
    dated: dueAnnouncements(storedAnnouncements(), state.seen, localDay()),
  };
  res.json(feed);
});

/**
 * „I have seen this." A POST, because it records an event: the *day* is stamped here from
 * `localDay()`, never trusted from the client, or yesterday could make a yearly announcement
 * repeat. `version` (changelog card) and `id` (dated card) are independent; a body with neither is a no-op,
 * not an error.
 *
 * **The id is matched against what is stored, and the stored spelling is written** — the marker
 * is keyed by id, so a body's id must not become a caller-chosen property name. An unknown id is
 * a 404.
 */
announcementsRouter.post('/seen', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if ('version' in body) {
    if (typeof body.version !== 'string' || !body.version.trim()) {
      return res.status(400).json({ error: 'version must be a non-empty string' });
    }
    setAnnouncementVersionSeen(body.version.trim());
  }
  if ('id' in body) {
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return res.status(400).json({ error: 'id must be a non-empty string' });
    }
    const wanted = body.id.trim();
    const known = parseAnnouncements(storedAnnouncements()).find((a) => a.id === wanted);
    if (!known) return res.status(404).json({ error: 'no such announcement' });
    setAnnouncementSeen(known.id, localDay());
  }
  const state = getAnnouncementState();
  const feed: AnnouncementFeed = {
    version: state.version,
    dated: dueAnnouncements(storedAnnouncements(), state.seen, localDay()),
  };
  res.json(feed);
});
