/**
 * Builds a disposable demo database with invented data.
 *
 * Why this exists alongside seed.ts: the CSV importer cannot express subtasks
 * (`parent_id` is absent from its INSERT), per-task colors, or `custom_values`, so a CSV
 * fixture set cannot exercise the features that most need eyeballing. This writes rows
 * directly instead, and covers every edge the UI has a branch for — see the sections below.
 *
 * Since WP-78 it also covers the *sizes* those edges appear at. Everything up to then was one row
 * per branch, which turned out to be three to eight times smaller than a real installation on
 * every axis the WP-70 audit measured; the block marked „WP-78 · field sizes" adds one artist with
 * two projects carrying those magnitudes, and touches nothing above it.
 *
 * Dates are relative to today, so due dates stay meaningful and the archive cutoff keeps
 * working however long from now this runs.
 */
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
// Safe as a static import despite the deferred ./db import below: shared/time has no
// side effects and reads no environment.
import { localDay, localStamp } from '../../shared/time';
import type { Bereich } from './lib/bereiche';
import { pinKeys } from './lib/pages';
import { openDb, transaction, type Database, type SqlValue } from './lib/sqlite';
import { defaultTemplate } from './schema';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Pin the data dir before the first getDb() call, which caches its connection. Hardcoding it
 * here rather than reading the npm script's environment is what makes this script incapable of
 * touching the real database in `.data/` — unlike `npm run seed`, which clears whatever is
 * active.
 *
 * Deliberately NOT overridable by an inherited AUFTAKT_DATA_DIR: main() starts with
 * `rmSync(DEMO_DIR, { recursive: true })`, so honouring an exported value would delete whatever
 * real data directory happened to be in the environment — every season file and seasons.json.
 *
 * Safe as a plain statement despite ESM hoisting: db.ts reads AUFTAKT_DATA_DIR inside
 * dataDir(), never at import time.
 *
 * `AUFTAKT_DEMO_SLOT=<port>` builds `.demo-<port>` beside it instead — the browser gate's built
 * mode, so runs on different ports never delete each other's data. Digits only, so the slot can
 * name nothing but a sibling of `.demo`.
 */
const SLOT = process.env.AUFTAKT_DEMO_SLOT;
if (SLOT !== undefined && !/^\d{2,5}$/.test(SLOT)) {
  console.error(`AUFTAKT_DEMO_SLOT muss eine Portnummer sein, nicht „${SLOT}“`);
  process.exit(1);
}
const DEMO_DIR = resolve(here, '../..', SLOT ? `.demo-${SLOT}` : '.demo');
process.env.AUFTAKT_DATA_DIR = DEMO_DIR;

/**
 * `AUFTAKT_DEMO_FRESH=1 npm run demo` builds the Übersicht the way a new season ships it: the root
 * follows the Festival template instead of carrying its own arrangement, and the season-level
 * rows that only that arrangement has a Bereich for (contact, text, link list) are left out.
 *
 * Any non-empty value except `0` counts, so `=true` does not silently build the normal demo.
 */
const FRESH = !!process.env.AUFTAKT_DEMO_FRESH && process.env.AUFTAKT_DEMO_FRESH !== '0';

const {
  getDb,
  setSetting,
  getSetting,
  setActiveSeasonLabel,
  setSeasonName,
  createSeason,
  seasonFiles,
  updateSeason,
  patchLanding,
  writeSettings,
  ARCHIVE_AFTER_DAYS,
  PURGE_AFTER_DAYS,
} = await import('./db');

/** Distinct from the real data's default so the season chip never reads "Festival 2026". */
const SEASON_LABEL = 'Demofest 2026';

/* ---------- relative dates ---------- */

const DAY_MS = 86_400_000;

/**
 * Date `n` days from today as `YYYY-MM-DD` (negative = past), on the **local** calendar.
 *
 * `toISOString()` would anchor it on the UTC day, and the client's `daysUntil()` anchors
 * "today" on the local one — so east of Greenwich, rebuilding the demo between local midnight
 * and the offset shifted every relative date back a day: the "due tomorrow" fixture showed as
 * due today and the „Überfällig" counts the demo exists to showcase were off by one (SDB-08).
 */
function days(n: number): string {
  return localDay(new Date(Date.now() + n * DAY_MS));
}

/** `YYYY-MM-DDTHH:MM` — the app's naive-local format for a timed event. */
function at(n: number, time: string): string {
  return `${days(n)}T${time}`;
}

/**
 * `YYYY-MM-DD HH:MM:SS` — SQLite's `datetime()` format, local like everything else
 * (shared/time.ts). Used for erledigt_am and deleted_at because both are compared against
 * `datetime('now', 'localtime', …)` as strings; an ISO string with its `T` separator would
 * sort inconsistently against those.
 */
function stamp(n: number): string {
  return localStamp(new Date(Date.now() + n * DAY_MS));
}

/** Comfortably past the archive cutoff, so `#/archiv` is never empty. */
const ARCHIVED = -(ARCHIVE_AFTER_DAYS + 15);

/**
 * Two days inside the purge window, for the Papierkorb entry about to go. The field's parked rows
 * (WP-78, audit F5) cannot exist in generation 2: a batch purges as a whole.
 */
const ABOUT_TO_PURGE = -(PURGE_AFTER_DAYS - 2);

/* ---------- the dataset ---------- */

// A ~one-page project description exercising every rich-text construct (WP-Q): headings,
// bold, legacy <u>, nested bullet+ordered lists (3-space indent, the unit the renderer nests),
// a link, a GFM table, a blockquote and emoji. Its purpose is to eyeball the WYSIWYG editor
// and its Markdown round-trip in `npm run demo`.
//
// Two runs are coloured (WP-62), because a colour is only worth looking at in a document: a bare
// `<span class="tc-…">` in a list item, and the whole stack the toolbar can write —
// `**<u><span …>…</span></u>**`, in exactly the nesting order the serializer produces. This is
// also the description the project print sheet renders, i.e. the one place to check what paper
// does with a font colour.
const RICH_DESCRIPTION = `# Eröffnungskonzert

Das **Eröffnungskonzert** eröffnet das Festival im großen Saal — der wichtigste Abend der ersten Woche 🎉.

## Ablauf

- 14:00 — Soundcheck
- 19:00 — Einlass
   1. VIP-Gäste zuerst
   2. dann Abendkasse
- 20:00 — <span class="tc-gruen">Beginn, bestätigt</span>

## Technik

Die Bühne braucht <u>zwingend</u> zwei Monitore — **<u><span class="tc-rot">Rückmeldung bis Freitag</span></u>**. Kontakt über [die Technik-Seite](https://festival.example.com/technik).

| Position | Person |
| --- | --- |
| Licht | Anna |
| Ton | Ben |

> Aufbau nur mit Helm 🎧`;

/**
 * A tiny hall plan (WP-37), so the „Bild im Text" branch has something to look at without anyone
 * having to insert one by hand. 260×173 JPEG, ~6 KB — the CSV importer cannot express an image any
 * more than it can express `parent_id`, which is why the demo fixtures are code.
 *
 * The reference stored in the prose is the *content* token, so it is computed here rather than
 * written out: change a byte of the image and the row and the Markdown move together.
 */
const SAALPLAN_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQA' +
  'AAABAAABBKADAAQAAAABAAAArQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmA' +
  'CZjs+EJ+/8AAEQgArQEEAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQE' +
  'AAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldY' +
  'WVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk' +
  '5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMR' +
  'BAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdo' +
  'aWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz' +
  '9PX29/j5+v/bAEMADw8PDw8PGg8PGiQaGhokMSQkJCQxPjExMTExPks+Pj4+Pj5LS0tLS0tLS1paWlpaWmlpaWlpdnZ2dnZ2dnZ2' +
  'dv/bAEMBEhMTHhweNBwcNHtURVR7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e//dAAQA' +
  'Ef/aAAwDAQACEQMRAD8A76o3lSPG7PPTAJ/lUlQv/r4/o39KAE+0R+jf98n/AAo+0R+jf98n/Cp6KAIPtEfo3/fJ/wAKPtEfo3/f' +
  'J/wqeigCD7RH6N/3yf8ACj7RH6N/3yf8KnooAg+0R+jf98n/AAo+0R+jf98n/Cp6KAIPtEfo3/fJ/wAKPtEfo3/fJ/wouZxbW8lw' +
  'wyI1LEDviub/AOErt/8Ang/5igDpPtEfo3/fJ/wo+0R+jf8AfJ/wrm/+Ert/+eD/AJij/hK7f/ng/wCYosB0n2iP0b/vk/4UfaI/' +
  'Rv8Avk/4Vzf/AAldv/zwf8xR/wAJXb/88H/MUWA6T7RH6N/3yf8ACj7RH6N/3yf8K5v/AISu3/54P+Yo/wCErt/+eD/mKLAdJ9oj' +
  '9G/75P8AhR9oj9G/75P+Fc3/AMJXb/8APB/zFH/CV2//ADwf8xRYDpPtEfo3/fJ/wo+0R+jf98n/AArm/wDhK7f/AJ4P+Yq/p2uR' +
  'ajcfZ0jZDtLZJHaiwGr9oj9G/wC+T/hR9oj9G/75P+FT0UAQfaI/Rv8Avk/4UfaI/Rv++T/hU9FAEH2iP0b/AL5P+FH2iP0b/vk/' +
  '4VPRQBB9oj9G/wC+T/hR9oj9G/75P+FT0UAQG5iHJ3D6qf8ACp6huf8AUP8ASpz1oASiiigD/9Dvqhf/AF8f0b+lTVC/+vj+jf0o' +
  'AmooooAKKKKACiiigAooooAoar/yDLj/AK5t/KvLK9T1X/kGXH/XNv5V5ZTQBRRRTAKKKKACiiigAooooAK6Lwx/yEz/ANc2/mK5' +
  '2ui8Mf8AITP/AFzb+YoA9AoooqQCiiigAooooAKKKKAIbn/UP9KnPWoLn/UP9KnPWgBKKKKAP//R76oX/wBfH9G/pU1Qv/r4/o39' +
  'KAJqKKKACiiigAooooAKKKKAKt9C9xZzQR43OhUZ9TXE/wDCM6l6p/31/wDWr0CigDz/AP4RnUvVP++v/rUf8IzqXqn/AH1/9avQ' +
  'KKdwPP8A/hGdS9U/76/+tR/wjOpeqf8AfX/1q9AoouB5/wD8IzqXqn/fX/1qP+EZ1L1T/vr/AOtXoFFFwPP/APhGdS9U/wC+v/rU' +
  'f8IzqXqn/fX/ANavQKKLgef/APCM6l6p/wB9f/WrW0bRrywvPPn27dhXg55OK6qii4BRRRSAKKKKACiiigAooooAhuf9Q/0qc9ag' +
  'uf8AUP8ASpz1oASiiigD/9Lvqhf/AF8f0b+lTVC/+vj+jf0oAmpNy+opa52axummdlXgsSOfeqjFPdibsdDkYznik3r6is2G2mSw' +
  'khYfM2cD8qzP7Pu/7v6iqUF3E5PsdMSB1NAZTwCKzL+3mmSIRjO0HP6VWs7O4iuVkkXAGc8+1JRVr3C7vY3CyjgkUAg9DWFd2VzL' +
  'cvIi5BPHPtVmytpooJUkGCw4/KhxVr3C7vsae9fUUuQBkmuZ/s+7/u/qK0ri2meyiiUfMuMj8Kbgu4KT7GpuU9xQWUcEiuft7G5S' +
  'dHZeAwJ5qe/tJ5rjfGuRgDrRyK9rhzO2xsgg9Dmk3r6iszTraaB3MoxkDFZx0+7z939RQoK9rhzPsdLkYznik3L6isw20x04QY+f' +
  'PT8c1nrYXYYEr0I70KC7g5PsdIWA6nFAZT0OaytRtpp5VaIZAGOvvTNPtZ4Zy8gwNpHWlyq17hd3sbG5fUUZGM54rnprG6aZ2VeC' +
  'xI596vQ20yWEkLD5mzgflTcV3BSfY0t6+opSQOprmf7Pu/7v6itO/t5pkiEYztBz+lDgr7hzPsaYZTwCKCyjgkVh2dncRXKySLgD' +
  'Pf2pLuyuZLl5EXIJ459qORXtcOZ22N0EHoaTevqKzLK2miglSQYLDj8qzf7Pu/7v6ihQV9w5n2OmyAMk0blPQisu4tpnsoolHzLj' +
  'I/CqdvY3KTo7LwGBPNCirbg5Psbdz/qH+lTnrUFz/qH+lTnrWZQlFFFAH//T76oX/wBfH9G/pU1Qv/r4/o39KAJq52a3vTM5UNgs' +
  'cc+9dFXNzfbPOfbvxuOPzrWmRM0IYrhbCSNgd5zj17VmfZb/APuv+daMHn/2fJu3b+cZ69qzMX3+3VxvqSzVv4riRIhCCSAc4/Cq' +
  '1nBdpcq0oYKM5yfap9Q8/ZF5W7ODnH4VWsvtX2lPM3bec56dKS+Eb3Fu4Lx7h2jDbSeMH2qzZRXCQSrKCGI4z9KqXn2v7S/l7tue' +
  'MfSrVj5/kTeZuzjjP0ofwgtzO+y3/wDdf860riK4ayiRAd4xnHXpWXi9/wButO58/wCwxbN2/jOOvSnK90JFS3t71Z0Zw20MM5NT' +
  '38N1JcboQxXA6Gq1v9r8+PfvxuGc1PqH2n7R+63bcDpRrzB0J9OiuI3czggEDGazjbX+fuv+daGm+fvfzt2MDGazSL3P8dCvdg9k' +
  'aZiuP7OEYB8zPTv1rPW2vgwJV8ZHer58/wDs0fe35/HrWcv23cM7+oojfUGaOoxXMkqmAMQBzj60zT4bqOctMGC7T1NLqX2jzV8n' +
  'djbzj603TvtP2g+buxtPWp+wP7RXmt70zOVDYLHHPvV6GK4WwkjYHec49e1Z832zzn278bjj86vQ+f8A2fJu3b+cZ69qcr2QLczv' +
  'st//AHX/ADrTv4riRIhCCSAc4/CsrF9/t1qah5+yLyt2cHOPwpu90JbMr2cF2lyrShgoznJ9qS7gvHuHaMMVJ4wfaksvtX2lPM3b' +
  'ec5+lJd/a/tL+Xu254x9KNeYOhbsorhIJVlBDEcZ+lZv2W//ALr/AJ1o2Pn+RN5m7OOM/SszF7/t0K92D2RqXEVw1lEiA7xjOOvS' +
  'qdvb3qzozhtoYZyat3Pn/YYtm7fxnHXpVK3+1/aI9+/G4ZzSV7Mb3N25/wBQ/wBKnPWoLn/UP9KnPWsDQSiiigD/1O+qF/8AXx/R' +
  'v6VNUL/6+P6N/SgCaucmubxZnCs2Axx+ddHWY+pwo7IUJKkj8q0h6EyGwyztYSSMTvGcHv2rM+1Xv95q3Eu0e2a4CnC54+lVf7Wg' +
  '/uGqV9dCX6i38s8aRGIkEg5x+FVrK4unuVWRmKnOc/StO5u0t1RnUnf0qKDUIp5REqkE96Svy7De+5Qu7i7S5dY2YKDxj6Vaspp3' +
  'gmaQkkDjP0qSbUYoZWiZSStSwXaTxvIqkBOtDvbYFvuYf2q9/vNWnczTrZROhO84yR16Un9rQ/3DVqW8SKBJypIfGB9abvpoJepk' +
  '29zdtOiuzYLDNT389zHcbYiwXA6VYi1KKSRYwhBY4qS4v47eXy2Uk4zRrfYOm5Bps08ruJiSABjNZxur3P3mrbtbyO6LBFI2jPNV' +
  'f7Vh/uGhXu9Ae24pmn/s0S5O/PXv1rOW6vSwBZuoraN4gtRdbTtPb8cVWGqwkgbDzRG+ugP1G6lNcRSqISQCOcfWmafPcyTlZSSN' +
  'p61duryO1cI6k5GeKS2vo7mTy0Ug4zS+zsPruZU1zeLM6qzYDHH51ehlnawkkYneM4PftTn1OFHZChypI/Kp0u0e2a4CnC54+lN3' +
  'tsC9TD+1Xv8AeatPUJZ40iMRIJBzj8KT+1oP7hq3c3aW6ozqTv6UO91oJbbmZZXF09yqyMxU5zn6Ul3cXaXLrGzBQeMfSr8GoRTy' +
  'iJVIJ70k2oxQytEyklaNb7B03I7Kad4JmkJJA4z9KzPtV7/eatyC7SeN5FUgJ1qr/a0P9w0K93oD9RbmadbKJ0J3nGSOvSqdvc3b' +
  'Tors2CwzWrLdpFAk5UkPjA+tQRalFJIsYQgscUK9thvfcu3P+of6VOetQXP+of6VOetYliUUUUAf/9Xvqhf/AF8f0b+lTVC/+vj+' +
  'jf0oAmrn5hp/mvvL7txz9c10Fc/NHYGVy8jA7jkY75rSmTIuwi1+wybC3l859azsab6vWjClsLGRUcmM5ye9Z3lad/z1b8quPUlm' +
  'jfC22R+eWx/Dj8Kr2gsvtC+SW3c4z9KsXyWzJH57lQOmO/Sq9pHZLcKYpGZucAj2pL4Qe4l0LH7Q/mlt2ecVZsxa+TL5Jbbj5s/S' +
  'q11HZG4cyyMGzyAKs2aWywyiFyyn7xPbih/CC3M7Gm+r1o3AtfscXmFtnG3HXpWd5Wnf89W/KtG4S2NnEsjkIMbT3PFOW6BFSAWH' +
  'nJ5ZfduGM+tTXws/P/flt2B0qGCOxEyFJGLbhgY71NfJaNPmZ2VsDgCj7QdCTTxa7n+zls4Gc1QI03PV60NPS2Vn8hyxwM5rPMWn' +
  'Z/1rflQt2D2NAi1/s8AlvKz+PWqCjTtwwXzkVfKW39nhS58vP3u/WqCxafuGJWzn0oj1Bl3UBa+av2gtnHGPrTbEWfn/ALgtu2nr' +
  '6U7UEtWlUzuVOOMD3ptilos+YHLNtPBHal9kfUrTDT/NfeX3bjn65q7CLX7DJsLeXzn17VSmjsDK5eRgdxyMd81dhS2FjIqOTHzk' +
  '9+1OWyEtzOxpvq9aN8LbZH55bH8OPwrO8rTv+erflWjfJbMkfnuVAzjHfpQ90C2ZXtBZfaF8ktu5xn6Ul0LH7Q/mlt2ecUtpHZLc' +
  'KYpGZucAj2pLqOyNw5lkYNnkAUfaDoWbMWvky+SW2/xZ+lZ2NN9XrRs0tlhlELllP3ie3FZ3lad/z1b8qFuwexo3AtfscXmFtnG3' +
  'HXpVSAWHnp5ZfduGM+tW7hLY2cSyOQgxtI6niqkEdiJ0KSMW3DAx3pLYHubFz/qH+lTnrUFz/qH+lTnrWJoJRRRQB//W76oX/wBf' +
  'H9G/pU1Qv/r4/o39KAJq5+a2tmlctOASxyMdOa6CsSXS5ZJGcOPmJP51pTdupMkWIYolsZI1kBU5y2OnSs77La/8/A/KtSKzeOze' +
  '2LDLZ5+tUf7Il/vrVxktdSWvIt30UUiRiSQJjpx16VXtLe3S4VkmDEZ4x7VbvLN7lY1VgNnrUFrp0kE6yswIGf5VKa5dxta7EV1b' +
  '273Ds8wUk8jHSrNnDEkMqpIHBHJx04qK502SadpVYAMasWtm9vFJGzAl+mPpTbXLuCWuxl/ZbX/n4H5Vo3EMTWcSNIFUYw2OvFVP' +
  '7Il/vrV6ezeW1jgDAFMc/QU3JXWokvIowW1ss6Ms4YhhgY61NfQQST7pJQhwOMU2HTJYpkkLAhSDUt5YSXM3mqwAwBzRzK+4W02F' +
  '0+GGJnMUgfIGeOlUDa2uf+PgflWlY2b2rMzMDuAHFUjpMufvrQpK71BrTYtmGL+zxF5g2Z+/j3qgtrahgROOvpWkbNzYi13DIPX8' +
  'c1SXSZQwO8cHNKMlrqDXkWNQhhllUyyhCB0x702xggjn3RyhztPGKlvbJ7qRXVgMDHNNs7B7abzGYEYxxSuuW1x212Kc1tbNK5ac' +
  'AljkY6c1dhiiWxkjWQFTnLY6dKry6XLJIzhx8xJ/OrcVm8dm9sWGWzz9abatuJLyMv7La/8APwPyrRvoopEjEkgTHTjr0qp/ZEv9' +
  '9avXlm9ysaqwGz1/Cm5K61BLTYqWlvbpcKyTBiM8Y9qS6t7d7h2eYKSeRjpUtrp0kE6yswIGen0pLjTZJp2lVgAxo5lzbhbTYls4' +
  'YkhlVJA4I5OOnFZ32W1/5+B+ValrZvBFJGzAl+mPpVH+yJf760KSu9Qa02LdxDE1nEjSBVGMNjrxVSC2tlnRlnDEMMDHWr09m8tr' +
  'HAGAKY5+gqrDpksUySFgQpBpJq24Na7Gpc/6h/pU561Bc/6h/pU561iaCUUUUAf/1++qF/8AXx/Rv6VNUL/6+P6N/SgCaucmurxZ' +
  'nVWbAYgfnXR1zs2oXSTOisMBiBwPWtKaImXYZp2sJJGJ3jOD37Vmfa73+81akN1M9hJOx+Zc4OPpWb/aV3/eH5CtIrfQls0b+aeN' +
  'IjESCQc4/Cq1lcXUlyqSMxU5zn6Vav7maBIjGcFhzx9Kr2d7cTXKxuwIOew9KlL3dht6jLu5ukuXWNmCg8Y+lWrKaeSCZpCSVHGf' +
  'pVa7vriK4eNGAAPHA9KtWV1NNBK8hyVHHHtTa93YE9TL+13v95q07madbKKRCQ5xk/hWd/aV3/eH5CtK4upo7KKZT8zYyce1OS1W' +
  'gkyjb3V206K7NgsM1Pf3FzHcbYmIXA6VFb39zJOiMwwzAHgVNf3k8Fx5cbADAPQUW97YL6EmmzTyu4mJIAGM1nG7vc/eatLTrqa4' +
  'dxKc4AxxWedSu8/eH5ChLV6A3otTQM0/9miXJ3569+tZy3d6WALN1FaRuphpwuM/Pnrj3xWeuo3RYAsOSOwpRW+gNl3Up7iKVRCS' +
  'ARzj60zT57mWcrKxI2nrUmo3U1vKqxHAIz096ZYXk885SQgjaT0FK3u7Dv7xVmurxZnVWbAYgfnV6GadrCSRid4zg9+1UptQukmd' +
  'FYYDEDgetXobmZ7CSdj8y5wcfSnJaLQE9TL+13v95q09QmnjSIxEgkHOPwrO/tK7/vD8hWlf3M0CRGM43A54+lNrVaCT0ZVsri6k' +
  'uVSRmKnOc/Sku7m6S5dY2YKDxj6U+zvbia5WN2BBz2HpTbu+uIrh40YAA8cD0ot72wX0LNlNPJBM0hJKjjP0rM+13v8AeatSyupp' +
  'oJXkOSo449qzf7Su/wC8PyFCWr0BvRamjczTrZRSISHOMn8Kp291dtOiuzYLDNXbi6mjsoplPzNjJx7VTt7+5knRGYYZgDwKSWmw' +
  '29Tauf8AUP8ASpz1qC5/1D/Spz1rA0EooooA/9Dvqhf/AF8f0b+lTVC/+vj+jf0oAmpuxDyVFOooATaoGABik2J/dH5U6igBCqnq' +
  'AaQIoOQAKdRQA0ohOSBShVHAAFLRQA3Yn90flSlVIwQMUtFADQiDkAUFVJyQDTqKAECqvQAUmxP7o/KnUUAJtXG3Ax6UmxP7o/Kn' +
  'UUAIVVuoBoCqOQAKWigBuxDyVFLtUDAAxS0UAN2J/dH5UpVT1ANLRQA0IoOQAKCiE5IFOooAQKo4AApNif3R+VOooAQqpGCBikCI' +
  'OQBTqKAIbn/UP9KnPWoLn/UP9KnPWgBKKKKAP//R76oJTtkjcgkDdnAz1x6VPRQBD9oT0f8A75P+FH2hPR/++T/hU1FAEP2hPR/+' +
  '+T/hR9oT0f8A75P+FTUUAQ/aE9H/AO+T/hR9oT0f/vk/4VNRQBD9oT0f/vk/4UfaE9H/AO+T/hU1FAEP2hPR/wDvk/4UfaE9H/75' +
  'P+FTUUAQ/aE9H/75P+FH2hPR/wDvk/4VNRQBD9oT0f8A75P+FH2hPR/++T/hU1FAEP2hPR/++T/hR9oT0f8A75P+FTUUAQ/aE9H/' +
  'AO+T/hR9oT0f/vk/4VNRQBD9oT0f/vk/4UfaE9H/AO+T/hU1FAEP2hPR/wDvk/4UfaE9H/75P+FTUUAQ/aE9H/75P+FH2hPR/wDv' +
  'k/4VNRQBD9oT0f8A75P+FH2hPR/++T/hU1FAEP2hPR/++T/hR9oT0f8A75P+FTUUAVJpQ8TIqtkjA+U/4VcPWkooAKKKKAP/2Q==';
const SAALPLAN_BYTES = Buffer.from(SAALPLAN_JPEG_B64, 'base64');
const SAALPLAN_TOKEN = createHash('sha256').update(SAALPLAN_BYTES).digest('hex').slice(0, 32);
const SAALPLAN_REF = `/api/images/${SAALPLAN_TOKEN}`;

// Appended to RICH_DESCRIPTION below — the shape migrateProjectsMergeNotes() leaves behind
// when a pre-merge project had both text fields filled. `?w=384` is what „Bild einfügen" writes
// today (the „Mittel" default), so this is the sized branch to eyeball; `?a=center` is the
// centered one. The float branch is the imported raw `align="right"` in the artist note below,
// and the linked image there stays unsized, i.e. „Original".
const RICH_PROJECT_NOTES = `**Bestätigt:** Termin, Saal und Honorar stehen. Rider liegt vor — Details im [Ordner](https://example.com/rider).

![Saalplan großer Saal](${SAALPLAN_REF}?w=384)

Fürs Programmheft, klein und zentriert:

![Saalplan zentriert](${SAALPLAN_REF}?w=192&a=center)`;

// The two image shapes only an *import* produces, side by side with the one the button writes —
// so the branches that used to disagree between reader and editor have something to look at.
// A raw `<img>` nested inside a block (here a quote) rendered outside any paragraph in the reader
// while the editor read it into one, and `width`/`align` used to be dropped on the way to the DOM,
// so the thumbnail jumped to full column width. Click into the note and out of it: nothing may
// move.
const RICH_ARTIST_NOTES = `Streichquartett, <u>Residenz</u> über das ganze Festival. Reisen gemeinsam an 🚐.

- Bevorzugt vegetarisches Catering
- Braucht Stimmzimmer ab Mittag

> Aus dem alten Notion-Export übernommen:
> <img src="${SAALPLAN_REF}" alt="Saalplan aus dem Export" width="120" align="right">

Und der Plan mit Link auf die Saalseite: [![Saalplan](${SAALPLAN_REF})](https://example.com/saal)`;

const RICH_EVENT_NOTES = `Doors 19:00, Beginn **19:30**. Zugabe ist abgesprochen 🎻.`;

// What WP-49 has to make readable again, in one note. The fence and the four-space paragraph are
// what the app itself used to store when a user indented a line — both rendered as a grey code
// box with the `<u>` printed literally. The backticks are the other half of the grey, and the
// last block is the indentation Tab writes now (U+00A0, spelled out so it stays visible in a
// diff). Nothing here may render as code, and nothing may go missing.
const LEGACY_CODE_NOTES = [
  'Ablauf am Abend — die Einrückungen kamen aus der alten Fassung:',
  '',
  // Blank line and sub-indentation inside the fence, because that is what an indented block
  // swallowed: as hard breaks the blank line came back as a paragraph break, and the indentation
  // has to survive as U+00A0 or the reader loses it (`lib/legacyCode.ts`).
  '```',
  'Soundcheck 14:00',
  '  Bühne frei ab 13:30',
  '',
  'Einlass 19:00',
  '```',
  '',
  '    Bühne dann <u>komplett</u> geräumt',
  '',
  'Dateiname war `set-final-v3`, bitte so übernehmen.',
  '',
  `${'\u00a0'.repeat(3)}Nachbereitung ab 23:00`,
].join('\n');

// The three shapes WP-57 is about, in one note: a blank line between two lists (which used to run
// them together into a single list of four), two consecutive blank lines, and a blank line after a
// list. Each one is a `&nbsp;` on a line of its own — the only spelling the editor and the reading
// view draw the same way — so this is also the fixture for eyeballing that they still do.
const BLANK_LINE_NOTES = [
  'Läuft durchgehend im Foyer.',
  '',
  '&nbsp;',
  '',
  '- Aufbau Dienstag',
  '- Klangprobe Mittwoch',
  '',
  '&nbsp;',
  '',
  '- Publikum ab Donnerstag',
  '- Abbau Sonntag',
  '',
  '&nbsp;',
  '',
  '&nbsp;',
  '',
  'Zwei Leerzeilen über diesem Absatz.',
].join('\n');

/* ---------- WP-78 · field sizes, from the WP-70 audit ---------- */

/**
 * What a real installation looks like, measured — and mirrored here.
 *
 * Every fixture above is one *branch*: the smallest dataset in which a UI state can be eyeballed
 * at all. The WP-70 audit (2026-08-26) read a customer's five weeks of daily use and found the
 * branches all covered and every **magnitude** three to eight times too small — 46 tasks on one
 * project against 11 here, stored layouts of 15–18 entries against 6, 36 contacts against 10, 30
 * links hanging off sections against 4. So nothing in this file had ever been looked at at the
 * size the customer works at: not the task table, not its grouping rail, not the sort, not the
 * print sheet, not the arranger's drag rail.
 *
 * Everything below is that size, and **nothing above it was touched**: the block is purely
 * additive, because `npm run check:browser` reads the rows above by id, by name and by count, and
 * a fixture that moves one of those numbers breaks the gate rather than the product. It hangs off
 * one new artist with two projects, so every page the gate drives stays exactly as it was.
 *
 *   „Festivalzentrum" (project 10) — the field-sized page. 45 tasks (field: 46 on one project),
 *     23 of them subtasks under 11 parents, one parent with **six** children (field: 6, the demo's
 *     maximum was 4); not one due date and not one colour on any of them (field: 2 due dates in
 *     208 tasks, both 18 months stale, and 0 colours); a comment on 36 of the 45 (field: 149 of
 *     184 — breadth, not length: the field's longest comment is *shorter* than the ones above);
 *     18 contacts, every one of them hanging off the project (field: all 36 of the season's are,
 *     and WP-47's parentless row has no instance anywhere in his data); ten widget sections
 *     carrying 26 links between
 *     them, none categorised and none with a note (field: 30 section-parented links, and
 *     `category`/`notes` empty on all 82); and a stored layout of **16 entries**.
 *   „Nachwuchsreihe" (project 11) — the lean, unsorted page. `status = NULL` (field: 8 of 10
 *     projects, and the 2 that carry one carry the untouched English default), and **every row at
 *     `sort_order = 0`** (field: two of three seasons, every table), so its lists fall back to the
 *     id tiebreak alone. That is the state in which a list that forgets the tiebreak looks random
 *     on real data and perfectly ordered on the demo.
 *
 * Plus two rows that belong to no page at all: the orphaned image and the parked tombstone below.
 *
 * Four of the audit's fourteen proposals are deliberately **not** here, and all four for one
 * reason — they need a *fourth season*, and the landing-page gate pins the demo at three: a
 * season with every ordinal at 0 beside one that is really sorted, a season one schema generation
 * behind (which this seeder could not honestly build in any case — it writes the current schema),
 * a season with no events at all beside its 44 links, and a season with the built-in „Fällig"
 * switched off. What each of them can say at *page* level is said above.
 */

/**
 * „This row keeps the ordinal the field would have given it: none."
 *
 * Every insert below stamps `sort_order` with the row's index in its array, which is why the demo
 * has always looked deliberately arranged. Two of the customer's three seasons have exactly *one*
 * distinct value across `artists`, `projects`, `contacts`, `events`, `links`, `custom_sections`
 * and (bar a single task) `tasks`: zero. Even the season he really works in has twelve groups of
 * live tasks sharing an ordinal, the largest fourteen deep. In the field, list order is very often
 * decided entirely by the id tiebreak — so project 11 keeps it that way, and a list that forgets
 * the tiebreak looks wrong there instead of looking right everywhere.
 */
const FIELD_FLAT = 0;

/**
 * An image nothing references, at field weight (audit F4).
 *
 * The real one is 67,830 bytes at 623×505, inserted on a Tuesday and taken back out of the note
 * the same day. It is **24 % of that season's database file** and rides along in all 30 restore
 * points — roughly 2 MB of the customer's backup folder is one picture he removed twelve days
 * before the audit. `routes/images.ts` states why: `images` is deliberately outside `DELETE_ORDER`
 * and has no list endpoint, so no code path anywhere deletes an image row. This fixture is what
 * that decision costs, in the database the demo actually builds, rather than in a paragraph.
 *
 * Generated rather than pasted in as base64, unlike the hall plan above: a 67 KB literal would be
 * a third of this file, and an orphan is by definition never drawn, so the only thing that matters
 * about it is its weight. It is a valid PNG all the same — a flat gradient plus one band of
 * deterministic noise, noise being what a photograph's byte count is made of — so the bytes hold
 * up if anyone ever fetches the token by hand. Same seed, same bytes, same content token on every
 * rebuild.
 */
const ORPHAN_WIDTH = 623;
const ORPHAN_HEIGHT = 505;

function orphanPng(): Buffer {
  const stride = ORPHAN_WIDTH * 3 + 1;
  const raw = Buffer.alloc(stride * ORPHAN_HEIGHT);
  // A plain LCG rather than crypto: the fixture has to be byte-identical on every rebuild, or the
  // content token moves and `ON CONFLICT(token) DO NOTHING` stops being idempotent.
  let seed = 0x51ed270b;
  const noise = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) >>> 16) & 0xff;
  // Thirty rows of noise put the deflated file within a percent of the field's 67,830 bytes; the
  // rest is a gradient, which costs almost nothing. Tuned, not derived — see the log line in main().
  const bandTop = 210;
  const bandHeight = 30;
  for (let y = 0; y < ORPHAN_HEIGHT; y++) {
    let p = y * stride;
    raw[p++] = 0; // PNG filter type „None" for the whole row
    const noisy = y >= bandTop && y < bandTop + bandHeight;
    for (let x = 0; x < ORPHAN_WIDTH; x++) {
      if (noisy) {
        raw[p++] = noise();
        raw[p++] = noise();
        raw[p++] = noise();
      } else {
        raw[p++] = 240 - (((y * 60) / ORPHAN_HEIGHT) | 0);
        raw[p++] = 235 - (((x * 40) / ORPHAN_WIDTH) | 0);
        raw[p++] = 220;
      }
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ORPHAN_WIDTH, 0);
  ihdr.writeUInt32BE(ORPHAN_HEIGHT, 4);
  ihdr[8] = 8; // 8 bits per channel
  ihdr[9] = 2; // truecolour, no alpha
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const ORPHAN_BYTES = orphanPng();
const ORPHAN_TOKEN = createHash('sha256').update(ORPHAN_BYTES).digest('hex').slice(0, 32);

const ARTISTS = [
  { id: 1, name: 'Nordlicht Quartett', color: '#3b82f6', notes: RICH_ARTIST_NOTES },
  { id: 2, name: 'Ana Belém Trio', color: '#ec4899', notes: 'Anreise aus Lissabon — Visa früh klären.' },
  { id: 3, name: 'Kollektiv Halbton', color: '#10b981', notes: null },
  { id: 4, name: 'Jonas Wehrmann', color: '#f59e0b', notes: 'Solopianist, spielt auch den Meisterkurs.' },
  // WP-78 · the field-sized artist. Two projects like everybody else here, so „jeder Künstler hat
  // genau zwei lebende Projekte" (docs/VERIFYING.md) still holds — the size is in what hangs off
  // them, not in how many there are.
  { id: 5, name: 'Ensemble Weitwinkel', color: '#0ea5e9', notes: 'Sechs Musikerinnen, Residenz über das ganze Festival.' },
];

const PROJECTS = [
  { id: 1, artist_id: 1, code: 'NQ1', name: 'Eröffnungskonzert', status: 'In Progress', description: `${RICH_DESCRIPTION}\n\n${RICH_PROJECT_NOTES}` },
  // The only project with an explicit colour — deliberately off its artist's blue, so the
  // "explicitly set" and "inherits a shade" states of the colour field are both eyeballable.
  { id: 2, artist_id: 1, code: 'NQ2', name: 'Schulworkshop', status: 'Not Started', description: 'Vormittagsformat für zwei Schulklassen.', color: '#8b5cf6' },
  { id: 3, artist_id: 2, code: 'AB1', name: 'Hauptkonzert', status: 'In Progress', description: null },
  { id: 4, artist_id: 2, code: 'AB2', name: 'Radio-Session', status: 'In Progress', description: 'Mitschnitt für den Kultursender.' },
  { id: 5, artist_id: 3, code: 'KH1', name: 'Klanginstallation', status: 'In Progress', description: BLANK_LINE_NOTES },
  { id: 6, artist_id: 3, code: 'KH2', name: 'Late-Night-Set', status: 'Not Started', description: LEGACY_CODE_NOTES },
  { id: 7, artist_id: 4, code: 'JW1', name: 'Solo-Rezital', status: 'Done', description: 'Programm steht, Werbung läuft.' },
  { id: 8, artist_id: 4, code: 'JW2', name: 'Meisterkurs', status: 'In Progress', description: 'Drei Tage, zwölf Teilnehmende.' },
  // Soft-deleted (in the trash) — its live child task 52 makes the cascade count demonstrable.
  { id: 9, artist_id: 4, code: 'JW3', name: 'Gestrichenes Nebenkonzert', status: 'Not Started', description: null, deleted_at: stamp(-4) },
  // WP-78 · the field-sized page — 45 tasks, 18 contacts, ten widgets, two Aufgaben Bereiche.
  { id: 10, artist_id: 5, code: 'EW1', name: 'Festivalzentrum', status: 'In Progress', description: 'Zentrale Spielstätte: Saal, Werkstatt und Büro in einem Haus.' },
  // WP-78 · the lean one, and the only project without a status — 8 of the customer's 10 have
  // none, so „jedes Projekt trägt eine Statuspille" was a demo artefact. Everything that hangs off
  // it sits at `sort_order: 0` (see FIELD_FLAT).
  { id: 11, artist_id: 5, code: 'EW2', name: 'Nachwuchsreihe', status: null, description: null },
];

const CONTACTS = [
  // Two with notes (one rich, one plain), the rest without — the inline contact text
  // field needs both the filled and the hover-only-placeholder branch on screen.
  //
  // Project 1 carries three and artist 1 two, so both contact surfaces can actually be dragged
  // (WP-35). Every other parent keeps exactly one — artist 3 in particular, whose „1 Kontakt" is
  // one of the four numbers docs/VERIFYING.md pins for the WP-34 delete dialog. Note what that
  // contact is *not*: it hangs off the artist directly, so it says nothing about the count
  // walking through projects — the 14 tasks are what prove that. Moving it onto project 5 or 6
  // would leave the total unchanged and still break the documented fixture.
  { id: 1, artist_id: null, project_id: 1, role: 'Management', name: 'Merle Dahlke', email: 'merle.dahlke@example.org', phone: '+49 151 0000001', notes: 'Erreichbar **vormittags**, sonst per [Mail](mailto:merle.dahlke@example.org).' },
  { id: 2, artist_id: 1, project_id: null, role: 'Tourmanagement', name: 'Piet Aalders', email: 'piet@example.org', phone: null, notes: 'Regelt auch die Backline.' },
  { id: 3, artist_id: null, project_id: 3, role: 'Booking', name: 'Rosa Enríquez', email: 'rosa@example.org', phone: '+351 900 000 000' },
  { id: 4, artist_id: 3, project_id: null, role: 'Label', name: 'Halbton Records', email: 'kontakt@example.org', phone: null },
  { id: 5, artist_id: null, project_id: 7, role: 'Agentur', name: 'Ines Kubowski', email: 'ines@example.org', phone: '+49 151 0000002' },
  // Soft-deleted contact — a leaf in the trash (nothing references it).
  { id: 6, artist_id: 1, project_id: null, role: 'Fahrer', name: 'Ehemaliger Fahrer', email: null, phone: null, deleted_at: stamp(-5) },
  // The rows that make a contact list reorderable. One of them is coloured: the drop highlight is
  // a ring, and a coloured row draws its own left border, so the two have to be seen together.
  { id: 7, artist_id: null, project_id: 1, role: 'Technik', name: 'Tobias Reinke', email: 'tobias.reinke@example.org', phone: '+49 151 0000003', color: '#f59e0b' },
  { id: 8, artist_id: null, project_id: 1, role: 'Abendspielleitung', name: 'Wanda Groß', email: null, phone: '+49 151 0000004', notes: 'Nur am Konzerttag erreichbar.' },
  { id: 9, artist_id: 1, project_id: null, role: 'Backline', name: 'Sven Ostermann', email: 'sven@example.org', phone: null },
  // Season-level contact (no parent at all, WP-47) — fills the Übersicht's „Saison-Kontakte"
  // section, and its GlobalSearch hit must land on /dashboard, not an artist or project page.
  { id: 10, artist_id: null, project_id: null, role: 'Festivalbüro', name: 'Greta Simoneit', email: 'buero@example.org', phone: '+49 151 0000005' },

  // WP-78 · a contact list at field size, and in the field's *shape*. The customer has 36 contacts
  // in one season against the ten above, and every single one of them hangs off a **project** —
  // never off the season (WP-47's parentless row has no instance in his data at all) and, in the
  // season he works in, never off an artist either. These 26 take the demo to 36 and sit on the
  // two new projects; the ten above keep every shape they were seeded for.
  //
  // Deliberately plain: no notes and no colour on any of them, so the „+ hinzufügen"-placeholder
  // branch is what an eighteen-row list is mostly made of, the way it is on his pages.
  { id: 11, artist_id: null, project_id: 10, role: 'Produktionsleitung', name: 'Nele Ostrowski', email: 'nele@example.org', phone: '+49 151 0000010' },
  { id: 12, artist_id: null, project_id: 10, role: 'Technische Leitung', name: 'Falk Brenneke', email: 'falk@example.org', phone: '+49 151 0000011' },
  { id: 13, artist_id: null, project_id: 10, role: 'Bühnenmeisterei', name: 'Ilka Sandmann', email: 'ilka@example.org', phone: null },
  { id: 14, artist_id: null, project_id: 10, role: 'Beleuchtung', name: 'Timo Kerschbaum', email: 'timo@example.org', phone: null },
  { id: 15, artist_id: null, project_id: 10, role: 'Tontechnik', name: 'Yasmin Öztürk', email: 'yasmin@example.org', phone: '+49 151 0000012' },
  { id: 16, artist_id: null, project_id: 10, role: 'Haustechnik', name: 'Roland Pietsch', email: null, phone: '+49 151 0000013' },
  { id: 17, artist_id: null, project_id: 10, role: 'Catering', name: 'Marlene Fuhrmann', email: 'marlene@example.org', phone: null },
  { id: 18, artist_id: null, project_id: 10, role: 'Ausschank', name: 'Bendix Kohlmann', email: 'bendix@example.org', phone: null },
  { id: 19, artist_id: null, project_id: 10, role: 'Unterkunft', name: 'Silke Anhalt', email: 'silke@example.org', phone: '+49 151 0000014' },
  { id: 20, artist_id: null, project_id: 10, role: 'Fahrdienst', name: 'Nurhan Aslan', email: null, phone: '+49 151 0000015' },
  { id: 21, artist_id: null, project_id: 10, role: 'Ticketing', name: 'Corinna Lembke', email: 'corinna@example.org', phone: null },
  { id: 22, artist_id: null, project_id: 10, role: 'Abendkasse', name: 'Hauke Reiners', email: 'hauke@example.org', phone: null },
  { id: 23, artist_id: null, project_id: 10, role: 'Öffentlichkeitsarbeit', name: 'Amelie Storbeck', email: 'amelie@example.org', phone: '+49 151 0000016' },
  { id: 24, artist_id: null, project_id: 10, role: 'Grafik', name: 'Jost Winnemuth', email: 'jost@example.org', phone: null },
  { id: 25, artist_id: null, project_id: 10, role: 'Fotografie', name: 'Runa Deitmer', email: 'runa@example.org', phone: null },
  { id: 26, artist_id: null, project_id: 10, role: 'Ordnungsdienst', name: 'Kai-Uwe Brelow', email: null, phone: '+49 151 0000017' },
  { id: 27, artist_id: null, project_id: 10, role: 'Sanitätsdienst', name: 'Theresa Gollnow', email: 'theresa@example.org', phone: '+49 151 0000018' },
  { id: 28, artist_id: null, project_id: 10, role: 'Reinigung', name: 'Miroslav Hajek', email: null, phone: '+49 151 0000019' },
  // …and the eight on the unsorted page, every one of them at ordinal zero.
  { id: 29, artist_id: null, project_id: 11, role: 'Projektleitung', name: 'Britta Sanwald', email: 'britta@example.org', phone: '+49 151 0000020', sort_order: FIELD_FLAT },
  { id: 30, artist_id: null, project_id: 11, role: 'Jury', name: 'Dorit Halbach', email: 'dorit@example.org', phone: null, sort_order: FIELD_FLAT },
  { id: 31, artist_id: null, project_id: 11, role: 'Mentoring', name: 'Vince Kaltenbach', email: 'vince@example.org', phone: null, sort_order: FIELD_FLAT },
  { id: 32, artist_id: null, project_id: 11, role: 'Anmeldung', name: 'Femke Roosen', email: 'femke@example.org', phone: null, sort_order: FIELD_FLAT },
  { id: 33, artist_id: null, project_id: 11, role: 'Werkstattleitung', name: 'Arno Pilzweger', email: null, phone: '+49 151 0000021', sort_order: FIELD_FLAT },
  { id: 34, artist_id: null, project_id: 11, role: 'Förderstelle', name: 'Katrin Uhlemann', email: 'katrin@example.org', phone: null, sort_order: FIELD_FLAT },
  { id: 35, artist_id: null, project_id: 11, role: 'Dokumentation', name: 'Sara Lindqvist', email: 'sara@example.org', phone: null, sort_order: FIELD_FLAT },
  { id: 36, artist_id: null, project_id: 11, role: 'Räume', name: 'Bernd Ottweiler', email: null, phone: '+49 151 0000022', sort_order: FIELD_FLAT },
];

/** Mix of all-day (date-only start) and timed rows — the UI renders them differently. */
const EVENTS = [
  { id: 1, artist_id: null, project_id: 1, type: 'Auftritt', title: 'Eröffnungskonzert', start_at: at(14, '19:30'), end_at: at(14, '21:15'), all_day: 0, location: 'Großer Saal', notes: RICH_EVENT_NOTES },
  { id: 2, artist_id: null, project_id: 1, type: 'Deadline', title: 'Programmtext-Abgabe', start_at: days(4), end_at: null, all_day: 1, location: null },
  { id: 3, artist_id: null, project_id: 3, type: 'Auftritt', title: 'Hauptkonzert Ana Belém Trio', start_at: at(16, '20:00'), end_at: at(16, '22:00'), all_day: 0, location: 'Kammermusiksaal' },
  { id: 4, artist_id: 2, project_id: null, type: 'Anreise', title: 'Anreise aus Lissabon', start_at: days(15), end_at: null, all_day: 1, location: 'Flughafen' },
  { id: 5, artist_id: null, project_id: 5, type: 'Termin', title: 'Aufbau Klanginstallation', start_at: days(10), end_at: days(12), all_day: 1, location: 'Foyer' },
  { id: 6, artist_id: null, project_id: 7, type: 'Auftritt', title: 'Solo-Rezital', start_at: at(-9, '19:00'), end_at: at(-9, '20:30'), all_day: 0, location: 'Großer Saal' },
  { id: 7, artist_id: null, project_id: 8, type: 'Termin', title: 'Meisterkurs Tag 1', start_at: days(21), end_at: null, all_day: 1, location: 'Probenraum 2' },
  // start_at NULL = "Datum offen" (TBD) — renders as its own block above the dated events.
  { id: 8, artist_id: null, project_id: 7, type: 'Termin', title: 'Nachholtermin Solo-Rezital', start_at: null, end_at: null, all_day: 0, location: null },
  // Crosses midnight: the shape the event dialog *derives* (23:00–01:00 with no end date typed)
  // and the one `withStartDate` has to keep overnight when the event is moved (WP-40).
  { id: 10, artist_id: null, project_id: 1, type: 'Auftritt', title: 'Aftershow-Set', start_at: at(14, '23:00'), end_at: at(15, '01:00'), all_day: 0, location: 'Club' },
  // Soft-deleted event — a leaf in the trash.
  { id: 9, artist_id: null, project_id: 3, type: 'Termin', title: 'Abgesagter Soundcheck', start_at: days(9), end_at: null, all_day: 1, location: null, deleted_at: stamp(-8) },
  // Season-level event (no parent at all, WP-47) — fills „Saison-Termine" on the Übersicht and
  // joins the „Nächste Termine" roll-up as the row whose link stays on /dashboard (WP-48). Dated
  // inside the default 14-day window so both appearances are on the first screen; the season
  // copy passes `events: true`, so it also exercises the parentless copy arm into Demofest 2027.
  { id: 11, artist_id: null, project_id: null, type: 'Termin', title: 'Team-Sitzung Saisonplanung', start_at: days(6), end_at: null, all_day: 1, location: 'Festivalbüro' },
];

interface DemoTask {
  id: number;
  artist_id?: number | null;
  project_id?: number | null;
  parent_id?: number | null;
  title: string;
  status?: string;
  priority?: string;
  due_date?: string | null;
  comment?: string | null;
  color?: string | null;
  erledigt_am?: string | null;
  deleted_at?: string | null;
  /** Only the WP-78 rows set this; everything else keeps its index in the array (see `ordinal`). */
  sort_order?: number;
}

/**
 * Task fixtures, grouped by the UI state each block is here to produce. Ids are explicit so
 * `parent_id` references stay stable across edits.
 */
const TASKS: DemoTask[] = [
  // Subtask tree: a plain parent with a coloured child and a recently-done child.
  { id: 1, project_id: 1, title: 'Instrumente – Anmietung und Transport', status: 'active', priority: 'hoch', due_date: days(12) },
  { id: 2, project_id: 1, parent_id: 1, title: 'Anmietung Schlagzeug klären', status: 'active' },
  { id: 3, project_id: 1, parent_id: 1, title: 'Transporter buchen', status: 'active', color: '#f59e0b' },
  { id: 4, project_id: 1, parent_id: 1, title: 'Rückgabe nach dem Konzert planen', status: 'done', erledigt_am: stamp(-3) },
  { id: 5, project_id: 1, title: 'Bühnenplan an Technik schicken', status: 'active', priority: 'hoch', due_date: days(5), comment: 'Siehe Rider, Abschnitt **3.2** — Monitorwege.' },
  { id: 6, project_id: 1, title: 'Backline-Liste final abgleichen', status: 'new', priority: 'niedrig' },

  // Coloured parent: the group rail picks up the parent's colour.
  { id: 7, project_id: 3, title: 'Hotelzimmer buchen', status: 'active', priority: 'hoch', due_date: days(9), color: '#3b82f6' },
  { id: 8, project_id: 3, parent_id: 7, title: 'Doppelzimmer bestätigen', status: 'active' },
  { id: 9, project_id: 3, parent_id: 7, title: 'Anreise mit Management abstimmen', status: 'new' },
  { id: 10, project_id: 3, title: 'Setlist final freigeben', status: 'active', due_date: days(15) },

  // Orphan (F1): the parent is trashed alone and past PURGE_AFTER_DAYS, the child stays live and
  // renders flat. purgeExpired() parks the parent because the child still references it (SDL-01),
  // so its batch never expires; only „Endgültig löschen" takes both.
  { id: 11, project_id: 5, title: 'Gelöschter Elterntask', status: 'active' },
  { id: 12, project_id: 5, parent_id: 11, title: 'Verwaiste Unteraufgabe', status: 'active' },

  { id: 13, project_id: 5, title: 'Sensorik im Foyer testen', status: 'active', priority: 'hoch', due_date: days(3) },
  // The comment cell's share of the WP-49 fixture: an old note whose indentation the app stored
  // as a fence, in the one place a note is rendered inside a table cell.
  { id: 14, project_id: 6, title: 'Lichtkonzept abstimmen', status: 'new', priority: 'niedrig', comment: 'Alte Notiz:\n\n```\nGobos prüfen\n```' },
  { id: 15, project_id: 6, title: 'Übergabe an DJ-Set klären', status: 'active' },

  // Artist-level todos (no project) — these render the "Allgemein" chip.
  { id: 16, artist_id: 1, title: 'Pressefotos anfordern', status: 'active', due_date: days(20) },
  { id: 17, artist_id: 2, title: 'Vertrag gegenzeichnen', status: 'active', priority: 'hoch', due_date: days(2) },
  { id: 18, artist_id: 2, parent_id: 17, title: 'Scan an Buchhaltung', status: 'new' },
  { id: 19, artist_id: 4, title: 'Reisekostenformular schicken', status: 'new', priority: 'niedrig' },

  // Season-wide todos: neither artist nor project — the violet "Festival" chip.
  { id: 20, title: 'Programmheft in den Druck geben', status: 'active', priority: 'hoch', due_date: days(7) },
  { id: 21, title: 'Akkreditierungen an Presse versenden', status: 'active', due_date: days(11) },
  { id: 22, parent_id: 20, title: 'Korrekturlauf Programmheft', status: 'active' },
  { id: 23, title: 'Helfer-Briefing terminieren', status: 'new', priority: 'niedrig' },

  // Archived: done longer ago than ARCHIVE_AFTER_DAYS, so they leave the live views.
  { id: 24, project_id: 1, title: 'Probenraum gebucht', status: 'done', erledigt_am: stamp(ARCHIVED) },
  // The one archived row with a comment: „Archiv" renders that column too, and WP-58 mutes and
  // strikes it there as well, so without a filled cell the page cannot be eyeballed. The Zitat
  // is the part that needs a fixture: `.prose-md blockquote` paints its own colour and outranked
  // the row's grey until the done comment handed it back.
  { id: 25, project_id: 3, title: 'Technikrider geprüft', status: 'done', erledigt_am: stamp(ARCHIVED - 7), comment: 'Abnahme mit der **Haustechnik** — Anmerkungen eingearbeitet.\n\n> Nachtrag: zweiter Monitorweg fehlt noch.' },
  { id: 26, artist_id: 3, title: 'Vorvertrag unterschrieben', status: 'done', erledigt_am: stamp(ARCHIVED - 3) },
  { id: 27, title: 'Save-the-Date verschickt', status: 'done', erledigt_am: stamp(ARCHIVED - 16) },

  // Recently done: struck through but still in the live list.
  { id: 28, project_id: 7, title: 'Flügel stimmen lassen', status: 'done', erledigt_am: stamp(-1) },
  // The done row that fills *every* kind of cell — pill (Status, Priorität, „Bereich"), date
  // (Fällig, „Abgabe"), checkbox („Bestätigt"), Markdown comment, timestamps. WP-58 mutes and
  // strikes each of them through a different mechanism, and no other done fixture has more than
  // a title to look at. Its past due date is deliberate and counts nowhere: `isOverdue` requires
  // an *open* task. The comment carries the three things that set a colour of their own: a Zitat
  // and a coloured run (WP-62), both of which must take the row's grey, and a link, which
  // deliberately keeps its sky palette. Kept under 140 characters so the cell does not clamp and
  // all of them stay visible.
  { id: 29, project_id: 7, title: 'Programmtext eingereicht', status: 'done', priority: 'hoch', due_date: days(-5), comment: 'Fassung 3 an den [Verlag](https://example.org/verlag) — <span class="tc-rot">final</span>.\n\n> Bildunterschriften noch kürzen.', erledigt_am: stamp(-6) },

  // The open row directly under it, with the *same* colour class in its comment: „grey wins on a
  // done row" is a comparison, and without a live red run on the same page there is nothing to
  // compare it against — the rule could be broken by simply never painting the colour at all.
  { id: 30, project_id: 7, title: 'Saalbestuhlung klären', status: 'active', due_date: days(18), comment: 'Reihe 1 bleibt frei — <span class="tc-rot">Absprache mit dem Haus</span>.' },
  { id: 31, project_id: 8, title: 'Teilnehmerliste finalisieren', status: 'active', priority: 'hoch', due_date: days(4) },
  { id: 32, project_id: 8, title: 'Räume für Meisterkurs buchen', status: 'active', due_date: days(8) },
  { id: 33, project_id: 8, parent_id: 32, title: 'Zweitraum als Fallback anfragen', status: 'new', priority: 'niedrig' },
  { id: 34, project_id: 2, title: 'Schulen kontaktieren', status: 'active', due_date: days(25) },
  { id: 35, project_id: 2, title: 'Material für Workshop drucken', status: 'new', priority: 'niedrig' },
  { id: 36, project_id: 4, title: 'Studiotermin bestätigen', status: 'active', priority: 'hoch', due_date: days(6) },
  { id: 37, project_id: 4, parent_id: 36, title: 'Techniker anfragen', status: 'active' },
  { id: 38, project_id: 4, parent_id: 36, title: 'Backup-Termin halten', status: 'new', priority: 'niedrig', color: '#a855f7' },
  { id: 39, project_id: 6, title: 'Getränke für die Crew organisieren', status: 'new', priority: 'niedrig' },
  { id: 40, project_id: 2, title: 'Feedbackbogen entwerfen', status: 'new', priority: 'niedrig' },

  // Manual drag order: one block of same-rank siblings (identical status, priority and a null
  // due date), so every automatic rule ties and only sort_order separates them — the only
  // arrangement in which a row is draggable. The parent below repeats it one level down, and
  // task 45 is the odd rank that must refuse every drop in the block.
  //
  // Odd by *status*, not by priority: since WP-32 a hidden column no longer orders the table and
  // Priorität ships hidden, so a „hoch" among „mittel" is no rank difference at all — under the
  // default `[status]` the whole block would tie and the fixture would have stopped testing
  // anything. Status is the one rule that is on by default and visible.
  { id: 41, project_id: 5, title: 'Requisiten sichten', status: 'new', priority: 'mittel' },
  { id: 42, project_id: 5, title: 'Kostüme aussortieren', status: 'new', priority: 'mittel' },
  { id: 43, project_id: 5, title: 'Werkstatt aufräumen', status: 'new', priority: 'mittel' },
  { id: 44, project_id: 5, title: 'Bestandsliste ergänzen', status: 'new', priority: 'mittel' },
  { id: 45, project_id: 5, title: 'Versicherung prüfen (andere Rangstufe)', status: 'active', priority: 'hoch' },
  { id: 46, project_id: 5, parent_id: 41, title: 'Fundus Halle A', status: 'new', priority: 'mittel' },
  { id: 47, project_id: 5, parent_id: 41, title: 'Fundus Halle B', status: 'new', priority: 'mittel' },
  { id: 48, project_id: 5, parent_id: 41, title: 'Fundus Aussenlager', status: 'new', priority: 'mittel' },

  // Overdue and due-tomorrow, on artist 1 (project NQ1 + one general todo): without these every
  // demo due date is in the future, so the „Überfällig" metric and the „Braucht Aufmerksamkeit"
  // list would have nothing to show.
  { id: 49, project_id: 1, title: 'Werbematerial finalisieren', status: 'active', priority: 'hoch', due_date: days(-4) },
  { id: 50, project_id: 1, title: 'Pressemitteilung freigeben', status: 'active', due_date: days(1) },
  { id: 51, artist_id: 1, title: 'Rider an Veranstalter schicken', status: 'active', priority: 'hoch', due_date: days(-1) },

  // Live task under a soft-deleted project (id 9): the startup purge leaves both alone, and
  // the live task lists drop it because its owning project is in the trash (SDL-01, SDL-03).
  { id: 52, project_id: 9, title: 'Aufgabe im gestrichenen Projekt', status: 'active' },

  // Archived child under a live parent (task 1): absent from the live table, but the move
  // dialog collects the tree via scope 'all' — its „mitverschoben" count must include it.
  { id: 53, project_id: 1, parent_id: 1, title: 'Angebot Backline eingeholt', status: 'done', erledigt_am: stamp(ARCHIVED) },

  // ---------- WP-78 · the field-sized project (ids 100–144) ----------
  //
  // 45 tasks on one page, because the customer has 46 on his busiest project and the demo's
  // busiest had 11. Everything the table does — the grouping rail, a header-click sort, the ⠿, the
  // print sheet, the „mitverschoben" count of a move — behaves differently at four times the
  // length, and none of it had ever been seen that way.
  //
  // Three things are *absent* on purpose, and each is a measurement rather than an omission:
  //
  //  * **no due date on a single row.** 2 of the customer's 208 tasks carry one, both stale by
  //    eighteen months and both done, and the built-in „Fällig" column is switched off in all
  //    three of his seasons. The rows above are the opposite extreme; this page is his.
  //  * **no colour on a single row.** 0 in 208. The coloured child and coloured parent above stay
  //    where they are — they are what the group rail is eyeballed on — but they are the exception
  //    in the field, not the rule.
  //  * **no archived row.** All fifteen done rows here finished inside the last three weeks, so
  //    the five archived fixtures above stay the whole of `#/archiv`.
  //
  // What is *present* in field proportion is the comment: 36 of the 45 carry one, against 149 of
  // 184 in the field. Short ones — the customer's longest is 477 characters, which is below the
  // demo's rich-text fixtures already, so what was missing was never the length but the breadth.
  { id: 100, project_id: 10, title: 'Bühnenaufbau planen', status: 'active', comment: 'Aufbau ab Mittwoch früh, Haustechnik ist eingeplant.' },
  // Six children — the field's widest parent, where the demo's widest had four. The counter pill,
  // the connectors and the fold are all worth a second look at this width.
  { id: 101, project_id: 10, parent_id: 100, title: 'Traversen und Rigging bestellen', status: 'done', erledigt_am: stamp(-16), comment: 'Bestätigung liegt im Ordner Technik.' },
  { id: 102, project_id: 10, parent_id: 100, title: 'Bodenplatten anliefern lassen', status: 'done', erledigt_am: stamp(-12), comment: 'Anlieferung Dienstag, Ladezone ist reserviert.' },
  { id: 103, project_id: 10, parent_id: 100, title: 'Stromverteilung mit dem Haus klären', status: 'active', comment: 'Zweiter Kreis für die Werkstatt fehlt noch.' },
  { id: 104, project_id: 10, parent_id: 100, title: 'Abnahme des Bühnenbilds terminieren', status: 'new', comment: 'Frühestens Donnerstagnachmittag.' },
  { id: 105, project_id: 10, parent_id: 100, title: 'Abbau-Team einteilen', status: 'new' },
  { id: 106, project_id: 10, parent_id: 100, title: 'Lagerfläche für die Cases reservieren', status: 'new' },

  { id: 107, project_id: 10, title: 'Technikbestellung abschließen', status: 'active', comment: 'Sammelbestellung geht Freitag raus.' },
  { id: 108, project_id: 10, parent_id: 107, title: 'Lichtpult festlegen', status: 'active', comment: 'Zwei Angebote, das zweite ohne Techniker.' },
  { id: 109, project_id: 10, parent_id: 107, title: 'Mikrofonliste durchgehen', status: 'done', erledigt_am: stamp(-9), comment: 'Mit der Tontechnik abgeglichen.' },
  { id: 110, project_id: 10, parent_id: 107, title: 'Ersatzgerät für den Sonntag', status: 'new' },

  { id: 111, project_id: 10, title: 'Catering ausschreiben', status: 'active', comment: 'Drei Häuser angefragt, eins hat abgesagt.' },
  { id: 112, project_id: 10, parent_id: 111, title: 'Vegetarische Variante anfragen', status: 'done', erledigt_am: stamp(-7), comment: 'Ist im Angebot enthalten.' },
  { id: 113, project_id: 10, parent_id: 111, title: 'Getränkemenge hochrechnen', status: 'new', comment: 'Vorjahreszahlen liegen im Büro.' },

  { id: 114, project_id: 10, title: 'Unterkünfte buchen', status: 'active', comment: 'Zwölf Zimmer, Anreise gestaffelt.' },
  { id: 115, project_id: 10, parent_id: 114, title: 'Doppelzimmer für das Ensemble', status: 'done', erledigt_am: stamp(-14), comment: 'Reservierung bestätigt.' },
  { id: 116, project_id: 10, parent_id: 114, title: 'Späte Anreise am Freitag melden', status: 'new', comment: 'Rezeption ist ab 22:00 nicht besetzt.' },

  { id: 117, project_id: 10, title: 'Shuttle-Plan erstellen', status: 'new', comment: 'Zwei Fahrzeuge, drei Zeitfenster.' },
  { id: 118, project_id: 10, parent_id: 117, title: 'Fahrzeiten mit dem Bahnhof abgleichen', status: 'new', comment: 'Umsteigezeit am Nachmittag ist knapp.' },
  { id: 119, project_id: 10, parent_id: 117, title: 'Fahrerinnen anfragen', status: 'new' },

  { id: 120, project_id: 10, title: 'Programmheft vorbereiten', status: 'active', comment: 'Umfang steht, Druckerei ist vorgemerkt.' },
  { id: 121, project_id: 10, parent_id: 120, title: 'Texte redigieren', status: 'done', erledigt_am: stamp(-5), comment: 'Zweite Korrekturrunde ist eingearbeitet.' },
  { id: 122, project_id: 10, parent_id: 120, title: 'Anzeigenspiegel schließen', status: 'active', comment: 'Eine halbe Seite ist noch frei.' },

  // -18 d is the oldest completion in the new block ON PURPOSE, and also a boundary: the archive
  // cutoff is 30 d, and the browser gate pins exactly 6 archived rows (case AH). A freshly built
  // .demo keeps these out of the Archiv with 12 days of margin — a stale .demo left sitting for
  // ~12+ days grows a seventh archived row and reds that pin. The gate rebuilds .demo every run,
  // so this only bites hand-kept demo directories.
  { id: 123, project_id: 10, title: 'Ticketvorverkauf starten', status: 'done', erledigt_am: stamp(-18), comment: 'Läuft seit drei Wochen über das Haus.' },
  { id: 124, project_id: 10, parent_id: 123, title: 'Preisstufen im System anlegen', status: 'done', erledigt_am: stamp(-18), comment: 'Ermäßigung ist hinterlegt.' },
  { id: 125, project_id: 10, parent_id: 123, title: 'Kontingent für die Abendkasse zurücklegen', status: 'done', erledigt_am: stamp(-17), comment: 'Zwanzig Plätze je Abend.' },

  { id: 126, project_id: 10, title: 'Sicherheitskonzept einreichen', status: 'active', comment: 'Ordnungsamt will es vier Wochen vorher.' },
  { id: 127, project_id: 10, parent_id: 126, title: 'Fluchtwegplan aktualisieren', status: 'active', comment: 'Der zweite Ausgang ist neu.' },

  { id: 128, project_id: 10, title: 'Helferschichten planen', status: 'new', comment: 'Etwa dreißig Schichten über vier Tage.' },
  { id: 129, project_id: 10, parent_id: 128, title: 'Schichtplan im Büro aushängen', status: 'new' },

  { id: 130, project_id: 10, title: 'Abrechnung vorbereiten', status: 'new', comment: 'Verwendungsnachweis ist bis Jahresende fällig.' },
  { id: 131, project_id: 10, parent_id: 130, title: 'Belegordner anlegen', status: 'new' },

  { id: 132, project_id: 10, title: 'Nachbereitung terminieren', status: 'new', comment: 'Am besten in der Woche danach.' },
  { id: 133, project_id: 10, parent_id: 132, title: 'Feedbackrunde ansetzen', status: 'new' },

  // Eleven rows without children, so the table is not only trees.
  { id: 134, project_id: 10, title: 'Schlüsselübergabe organisieren', status: 'done', erledigt_am: stamp(-15), comment: 'Vier Sätze, Liste liegt im Büro.' },
  { id: 135, project_id: 10, title: 'Reinigungsfirma beauftragen', status: 'done', erledigt_am: stamp(-11), comment: 'Täglich nach Vorstellungsende.' },
  { id: 136, project_id: 10, title: 'Garderoben ausstatten', status: 'active', comment: 'Spiegel und Kleiderstangen fehlen noch.' },
  { id: 137, project_id: 10, title: 'Instrumententransport versichern', status: 'active', comment: 'Deckungssumme ist angefragt.' },
  { id: 138, project_id: 10, title: 'Beschilderung im Haus erneuern', status: 'new' },
  { id: 139, project_id: 10, title: 'WLAN für die Technik freischalten', status: 'done', erledigt_am: stamp(-8), comment: 'Zugangsdaten hängen im Technikraum.' },
  { id: 140, project_id: 10, title: 'Fotogenehmigung einholen', status: 'done', erledigt_am: stamp(-6), comment: 'Gilt für Proben und Vorstellungen.' },
  { id: 141, project_id: 10, title: 'Barrierefreiheit prüfen', status: 'active', comment: 'Rampe am Nebeneingang ist zu steil.' },
  { id: 142, project_id: 10, title: 'Lärmschutzauflagen bestätigen', status: 'done', erledigt_am: stamp(-4), comment: 'Ab 22:00 gilt der Innenraum.' },
  { id: 143, project_id: 10, title: 'Nachbarschaft informieren', status: 'done', erledigt_am: stamp(-2), comment: 'Handzettel sind verteilt.' },
  { id: 144, project_id: 10, title: 'Inventarliste aktualisieren', status: 'new' },

  // ---------- WP-78 · the unsorted page (ids 150–155) ----------
  //
  // Six rows, every one of them at ordinal zero, so the table's order is the id tiebreak and
  // nothing else — see FIELD_FLAT. No due dates and no comments either: this is the shape of the
  // customer's second season, which carries eleven tasks and forty-four links.
  { id: 150, project_id: 11, title: 'Bewerbungsfrist festlegen', status: 'active', sort_order: FIELD_FLAT },
  { id: 151, project_id: 11, title: 'Jury zusammenstellen', status: 'new', sort_order: FIELD_FLAT },
  { id: 152, project_id: 11, title: 'Übungsräume verteilen', status: 'new', sort_order: FIELD_FLAT },
  { id: 153, project_id: 11, title: 'Auftrittsformat beschreiben', status: 'new', sort_order: FIELD_FLAT },
  { id: 154, project_id: 11, title: 'Förderzusage abwarten', status: 'active', sort_order: FIELD_FLAT },
  { id: 155, project_id: 11, title: 'Mentoring-Paare bilden', status: 'new', sort_order: FIELD_FLAT },
];

/**
 * Custom widget sections (WP-S): one text and one links widget per surface — dashboard
 * (both parents NULL), artist 1 and project 1 — plus a soft-deleted one whose live link
 * exercises the trash cascade count and the purge guard that skips it.
 *
 * Ids 6–18 are WP-78's, and they are about *quantity* rather than about a branch: ten widgets on
 * one project page, which is what the customer's pages look like. See the block below.
 */
const CUSTOM_SECTIONS = [
  { id: 1, artist_id: null, project_id: null, name: 'Saison-Motto', type: 'text', value: 'Diese Saison steht unter dem Motto **„Klang & Raum“** 🎶.' },
  { id: 2, artist_id: null, project_id: null, name: 'Wichtige Dokumente', type: 'links', value: null },
  { id: 3, artist_id: 1, project_id: null, name: 'Reiseplanung', type: 'text', value: 'Anreise gemeinsam im Nightliner — Details im [Tourplan](https://example.org/tourplan).\n\n- Abfahrt 08:00\n- Ankunft ca. 14:30' },
  { id: 4, artist_id: null, project_id: 1, name: 'Werbematerial', type: 'links', value: null },
  // Soft-deleted widget — its live link 11 makes the "Bereich" trash row's cascade count visible.
  { id: 5, artist_id: null, project_id: 1, name: 'Alte Sammlung', type: 'links', value: null, deleted_at: stamp(-6) },

  // WP-78 · the ten widgets of the field-sized page (audit: 18 custom sections in one season
  // against five here, and stored layouts of 15–16 entries „most of them cs<id>"). Four of them
  // are `links` widgets and carry 26 documents between them — one of the customer's seasons hangs
  // 30 of its 44 links off sections, and across the installation 41 % of everything he files goes
  // into a widget he made himself, where the demo had four. Order and widths: PROJECT_10_LAYOUT.
  { id: 6, artist_id: null, project_id: 10, name: 'Technik', type: 'links', value: null },
  { id: 7, artist_id: null, project_id: 10, name: 'Catering', type: 'text', value: 'Mittagsverpflegung für 40 Personen, warm ab 12:00. Allergien liegen im Büro.' },
  { id: 8, artist_id: null, project_id: 10, name: 'Unterkunft', type: 'text', value: 'Zwölf Zimmer im Haus am Wall, Anreise gestaffelt ab Donnerstag.' },
  { id: 9, artist_id: null, project_id: 10, name: 'Anreise & Transport', type: 'links', value: null },
  { id: 10, artist_id: null, project_id: 10, name: 'Presse & Werbung', type: 'links', value: null },
  { id: 11, artist_id: null, project_id: 10, name: 'Ticketing', type: 'text', value: 'Vorverkauf über das Haus, Abendkasse ab 19:00 mit eigenem Kontingent.' },
  { id: 12, artist_id: null, project_id: 10, name: 'Aufbau & Abbau', type: 'text', value: 'Aufbau Mittwoch ab 08:00, Abbau direkt nach der letzten Vorstellung.' },
  { id: 13, artist_id: null, project_id: 10, name: 'Sicherheit', type: 'text', value: 'Fluchtwege freihalten, Ordnungsdienst ab 18:00 im Haus.' },
  { id: 14, artist_id: null, project_id: 10, name: 'Abrechnung', type: 'links', value: null },
  { id: 15, artist_id: null, project_id: 10, name: 'Nachbereitung', type: 'text', value: 'Feedbackrunde zwei Wochen nach Schluss, Bericht bis Monatsende.' },
  // …and the two on the unsorted page, both at ordinal zero.
  { id: 16, artist_id: null, project_id: 11, name: 'Ideensammlung', type: 'text', value: 'Werkstattformat, offene Bühne, Patenschaften mit dem Ensemble.', sort_order: FIELD_FLAT },
  { id: 17, artist_id: null, project_id: 11, name: 'Material', type: 'links', value: null, sort_order: FIELD_FLAT },
  // A removed link list two days before the purge takes it with its link 46 (see ABOUT_TO_PURGE).
  { id: 18, artist_id: null, project_id: 11, name: 'Frühere Sammlung', type: 'links', value: null, deleted_at: stamp(ABOUT_TO_PURGE), sort_order: FIELD_FLAT },
];

/** Colored link categories (WP-P) — the "Dokumente & Links" lists group by these. */
const LINK_CATEGORIES = [
  { value: 'vertrag', label: 'Vertrag', color: '#fee2e2' },
  { value: 'technik', label: 'Technik', color: '#dbeafe' },
  { value: 'presse', label: 'Presse', color: '#dcfce7' },
];

/**
 * One row per link parent type, so all four branches of the links CHECK are covered.
 * Project 1 spans two categories plus an uncategorized link, so the grouped rendering
 * (incl. "Ohne Kategorie" last) is eyeballable on one page. Its "Technik" group holds two
 * rows on purpose — one group with a single row can't show the drag-reorder (WP-26) — and
 * `notes` is set on some rows and left null on others, which are two different renderings:
 * the description, or the hover-only „+ hinzufügen" placeholder.
 *
 * Artist 1 repeats that spread on the artist page's own „Dokumente & Links" (WP-36), and it has
 * to be artist 1: it carries no `layout` of its own, so it is the one that shows the section in
 * its default position. Artist 2 stores a layout and therefore gets the section appended last —
 * both states matter, and its single uncategorized link covers the ungrouped rendering.
 */
const LINKS = [
  { id: 1, artist_id: null, project_id: 1, event_id: null, task_id: null, label: 'Technikrider (PDF)', url: 'https://example.org/rider.pdf', category: 'technik', notes: 'Stand März — gilt nur für die Quartettbesetzung.' },
  { id: 2, artist_id: 2, project_id: null, event_id: null, task_id: null, label: 'Künstlerwebsite', url: 'https://example.org/ana-belem' },
  { id: 3, artist_id: null, project_id: null, event_id: 1, task_id: null, label: 'Saalplan', url: 'https://example.org/saalplan' },
  { id: 4, artist_id: null, project_id: null, event_id: null, task_id: 20, label: 'Druckerei-Angebot', url: 'https://example.org/angebot' },
  // Soft-deleted document — a leaf in the trash.
  { id: 5, artist_id: null, project_id: 2, event_id: null, task_id: null, label: 'Veraltetes Angebot', url: 'https://example.org/alt-angebot', deleted_at: stamp(-1) },
  { id: 6, artist_id: null, project_id: 1, event_id: null, task_id: null, label: 'Vertrag (unterschrieben)', url: 'https://example.org/vertrag.pdf', category: 'vertrag' },
  { id: 7, artist_id: null, project_id: 1, event_id: null, task_id: null, label: 'Bühnenplan', url: 'https://example.org/buehnenplan', category: 'technik' },
  { id: 8, artist_id: null, project_id: 1, event_id: null, task_id: null, label: 'Sonstiges Dokument', url: null, notes: 'Noch **unsortiert** — Kategorie fehlt.' },
  // Links inside custom widgets (section_id as the fifth exclusive parent, WP-S).
  { id: 9, section_id: 2, label: 'Festival-Handbuch', url: 'https://example.org/handbuch.pdf', category: 'presse', notes: 'Für alle Beteiligten, bitte vor dem ersten Tag lesen.' },
  { id: 10, section_id: 2, label: 'Lageplan Gelände', url: 'https://example.org/lageplan' },
  { id: 11, section_id: 4, label: 'Plakatmotiv (Druckdaten)', url: 'https://example.org/plakat.pdf', category: 'presse' },
  // Live link under the soft-deleted widget 5 — invisible in the app, counted in its trash row.
  { id: 12, section_id: 5, label: 'Verwaistes Dokument', url: 'https://example.org/verwaist' },
  // Artist 1's documents (WP-36) — two „Vertrag" rows so the within-category drag has somewhere
  // to go, one „Presse" row, and one without a category so „Ohne Kategorie" renders last.
  { id: 13, artist_id: 1, label: 'Rahmenvertrag 2026', url: 'https://example.org/rahmenvertrag.pdf', category: 'vertrag', notes: 'Gilt für alle Projekte dieser Saison.' },
  { id: 14, artist_id: 1, label: 'Honorarvereinbarung', url: 'https://example.org/honorar.pdf', category: 'vertrag' },
  { id: 15, artist_id: 1, label: 'Pressefotos (Download)', url: 'https://example.org/pressefotos', category: 'presse' },
  { id: 16, artist_id: 1, label: 'Kurzbiografie', url: null, notes: 'Liegt nur **auf Papier** vor — noch einscannen.' },
  // Season-level link (all five parent FKs NULL, WP-47) — fills the Übersicht's
  // „Dokumente & Links" section; as a parentless link it rides the `settings` copy group.
  { id: 17, label: 'Förderantrag 2026 (bewilligt)', url: 'https://example.org/foerderantrag.pdf', category: 'vertrag' },

  // WP-78 · 26 documents inside the field-sized page's four `links` widgets, plus two on the
  // unsorted page and one under the parked widget. Every one of them **uncategorised and without a
  // note**, which is not laziness: `links.category` is NULL on all 82 of the customer's links and
  // `links.notes` is empty on every single row, in all three seasons. Two whole features unused —
  // so the demo now shows both states, the curated one on project 1 and artist 1 above and the
  // field's plain one here, where „Ohne Kategorie" is the whole list and the drag never leaves it.
  { id: 18, section_id: 6, label: 'Lichtplan Halle', url: 'https://example.org/lichtplan.pdf' },
  { id: 19, section_id: 6, label: 'Tonanlage Datenblatt', url: 'https://example.org/tonanlage.pdf' },
  { id: 20, section_id: 6, label: 'Rigging-Statik', url: 'https://example.org/statik.pdf' },
  { id: 21, section_id: 6, label: 'Stromlaufplan', url: 'https://example.org/strom.pdf' },
  { id: 22, section_id: 6, label: 'Geräteliste Verleih', url: 'https://example.org/geraeteliste' },
  { id: 23, section_id: 6, label: 'Funkfrequenzen (Anmeldung)', url: 'https://example.org/frequenzen' },
  { id: 24, section_id: 6, label: 'Prüfprotokoll Traversen', url: 'https://example.org/pruefprotokoll.pdf' },
  { id: 25, section_id: 9, label: 'Anfahrtsskizze', url: 'https://example.org/anfahrt.pdf' },
  { id: 26, section_id: 9, label: 'Parkkarten (Bestellung)', url: 'https://example.org/parkkarten' },
  { id: 27, section_id: 9, label: 'Shuttle-Fahrplan', url: 'https://example.org/shuttle' },
  { id: 28, section_id: 9, label: 'Bahnverbindungen', url: 'https://example.org/bahn' },
  { id: 29, section_id: 9, label: 'Transportversicherung', url: 'https://example.org/versicherung.pdf' },
  { id: 30, section_id: 9, label: 'Ladezonen-Genehmigung', url: 'https://example.org/ladezone.pdf' },
  { id: 31, section_id: 10, label: 'Pressemappe', url: 'https://example.org/pressemappe.pdf' },
  { id: 32, section_id: 10, label: 'Bildmaterial (Download)', url: 'https://example.org/bildmaterial' },
  { id: 33, section_id: 10, label: 'Plakatentwurf', url: 'https://example.org/plakatentwurf.pdf' },
  { id: 34, section_id: 10, label: 'Anzeigenpreise', url: 'https://example.org/anzeigenpreise' },
  { id: 35, section_id: 10, label: 'Verteilerliste', url: 'https://example.org/verteiler' },
  { id: 36, section_id: 10, label: 'Social-Media-Plan', url: 'https://example.org/socialmedia' },
  { id: 37, section_id: 10, label: 'Radiospot (Rohschnitt)', url: 'https://example.org/radiospot' },
  { id: 38, section_id: 14, label: 'Kostenaufstellung', url: 'https://example.org/kosten.xlsx' },
  { id: 39, section_id: 14, label: 'Honorarübersicht', url: 'https://example.org/honorare.xlsx' },
  { id: 40, section_id: 14, label: 'Reisekostenformular (Vorlage)', url: 'https://example.org/reisekosten.pdf' },
  { id: 41, section_id: 14, label: 'GEMA-Meldung', url: 'https://example.org/gema' },
  { id: 42, section_id: 14, label: 'Zuwendungsbescheid', url: 'https://example.org/bescheid.pdf' },
  { id: 43, section_id: 14, label: 'Verwendungsnachweis', url: 'https://example.org/nachweis.pdf' },
  { id: 44, section_id: 17, label: 'Ausschreibungstext', url: 'https://example.org/ausschreibung', sort_order: FIELD_FLAT },
  { id: 45, section_id: 17, label: 'Bewerbungsbogen', url: 'https://example.org/bewerbung.pdf', sort_order: FIELD_FLAT },
  // In widget 18's batch, so it goes with it.
  { id: 46, section_id: 18, label: 'Ältere Ausschreibung', url: 'https://example.org/ausschreibung-alt', sort_order: FIELD_FLAT },
];

/**
 * Custom task columns — the only way to exercise the data-driven task table. All season-wide:
 * generation 2 has no per-page columns, so the former artist-scoped „Freigabe" is simply a fourth
 * column whose values happen to sit on artist 1's tasks.
 */
const CUSTOM_COLUMNS: Array<{ name: string; type: string; icon: string; options: string | null }> = [
  {
    name: 'Bereich',
    type: 'select',
    icon: '🏷',
    options: JSON.stringify([
      { value: 'technik', label: 'Technik', color: '#dbeafe' },
      { value: 'logistik', label: 'Logistik', color: '#fef3c7' },
      { value: 'kommunikation', label: 'Kommunikation', color: '#dcfce7' },
    ]),
  },
  { name: 'Bestätigt', type: 'checkbox', icon: '✓', options: null },
  // The `date` branch of `CustomCell`, with its own keyboard rules (a half-typed date commits
  // nothing, WP-43).
  { name: 'Abgabe', type: 'date', icon: '📆', options: null },
  {
    name: 'Freigabe',
    type: 'select',
    icon: '📝',
    options: JSON.stringify([
      { value: 'ausstehend', label: 'ausstehend', color: '#fef3c7' },
      { value: 'erteilt', label: 'erteilt', color: '#dcfce7' },
    ]),
  },
];


/**
 * taskId → value per custom column, keyed by the column *name* in CUSTOM_COLUMNS. Left sparse
 * on purpose so empty cells show too — an omitted key is an empty cell. Keyed rather than
 * positional because a fixed [Bereich, Bestätigt] tuple silently wrote the select value into
 * the checkbox column and vice versa as soon as CUSTOM_COLUMNS was reordered (SDB-12).
 */
const CUSTOM_VALUES: Record<
  number,
  Partial<Record<'Bereich' | 'Bestätigt' | 'Abgabe' | 'Freigabe', string | boolean>>
> = {
  1: { Bereich: 'logistik', Bestätigt: false, Abgabe: days(6) },
  3: { Bereich: 'logistik', Bestätigt: true },
  5: { Bereich: 'technik', Bestätigt: true, Abgabe: days(2) },
  7: { Bereich: 'logistik', Bestätigt: false },
  10: { Bereich: 'kommunikation' },
  13: { Bereich: 'technik', Bestätigt: false },
  20: { Bereich: 'kommunikation', Bestätigt: true },
  21: { Bereich: 'kommunikation', Bestätigt: false },
  // The done row of project 7 — see its fixture note above; these fill its custom cells.
  29: { Bereich: 'kommunikation', Bestätigt: true, Abgabe: days(-6) },
  31: { Bestätigt: true },
  36: { Bereich: 'technik', Bestätigt: false },
  // Artist 1's own tasks, the only rows where the artist-scoped „Freigabe" column is visible.
  16: { Freigabe: 'ausstehend' },
  51: { Bereich: 'kommunikation', Freigabe: 'erteilt' },

  // WP-78 · the field-sized page, and the field's *pattern* of use: **one** column filled on
  // roughly two rows in three, the other three empty everywhere. The customer has two custom
  // columns across three whole seasons — against four in one demo season — but the one that exists
  // is used hard: 114 of his 184 tasks carry a value for it. So this is 27 of 45 on a single
  // column, which is what a select column looks like when it is really in use: dense enough to
  // group and sort by, patchy enough that „—" is still a common cell.
  100: { Bereich: 'technik' },
  101: { Bereich: 'technik' },
  102: { Bereich: 'technik' },
  103: { Bereich: 'technik' },
  107: { Bereich: 'technik' },
  108: { Bereich: 'technik' },
  109: { Bereich: 'technik' },
  111: { Bereich: 'logistik' },
  112: { Bereich: 'logistik' },
  114: { Bereich: 'logistik' },
  115: { Bereich: 'logistik' },
  117: { Bereich: 'logistik' },
  118: { Bereich: 'logistik' },
  120: { Bereich: 'kommunikation' },
  121: { Bereich: 'kommunikation' },
  122: { Bereich: 'kommunikation' },
  123: { Bereich: 'kommunikation' },
  127: { Bereich: 'technik' },
  128: { Bereich: 'kommunikation' },
  132: { Bereich: 'kommunikation' },
  134: { Bereich: 'logistik' },
  136: { Bereich: 'technik' },
  137: { Bereich: 'logistik' },
  139: { Bereich: 'technik' },
  140: { Bereich: 'kommunikation' },
  143: { Bereich: 'kommunikation' },
  144: { Bereich: 'logistik' },
};

/* ---------- the page tree (generation 2) ---------- */

/**
 * Page ids follow the conversion's rule (SPEC §3, C5) so a converted season and the demo look
 * alike: a project keeps its id as its page id, the root and the Künstler come after the
 * projects. `origin` is what legacy `#/artist/:id` / `#/project/:id` URLs resolve by.
 */
const ROOT_ID = 20;
const artistPage = (id: number): number => ROOT_ID + id; // artists 1–5 → pages 21–25

/** v2-only pages: the nested chain, its Künstler, and two pages of a user-made type. */
const AKADEMIE = 12; // Projekt directly under the root
const LENA = 26; // Künstler under the Akademie
const ABSCHLUSS = 13; // Projekt under Lena — Festival › Projekt › Künstler › Projekt
const GROSSER_SAAL = 27;
const KAMMERMUSIKSAAL = 28;

/** The user-made type, with a Gruppe in its template (round-2 mockup's Spielstätte). */
const SPIELSTAETTE = {
  key: 'spielstaette',
  name: 'Spielstätte',
  plural: 'Spielstätten',
  icon: '🏛️',
  color: '#b45309',
  template: [
    { key: 'anfahrt', kind: 'notiz', x: 0, w: 6, y: 0, title: 'Anfahrt & Zugang' },
    { key: 'kontakte', kind: 'kontakte', x: 6, w: 6, y: 1 },
    {
      key: 'technik',
      kind: 'gruppe',
      x: 0,
      w: 12,
      y: 2,
      title: 'Technik',
      children: [
        { key: 'buehne', kind: 'notiz', x: 0, w: 12, y: 0, title: 'Bühne & Strom' },
        { key: 'plaene', kind: 'links', x: 0, w: 12, y: 1, title: 'Pläne' },
      ],
    },
    { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 12, y: 3 },
  ] satisfies Bereich[],
};

/** A layout: the type's template plus Bereiche below it, each placed explicitly. */
function extend(base: readonly Bereich[], extra: Array<Omit<Bereich, 'y'>>): Bereich[] {
  const y0 = base.reduce((m, b) => Math.max(m, b.y), -1) + 1;
  return [...base, ...extra.map((b, i) => ({ ...b, y: y0 + i }))];
}

/**
 * The Übersicht's own arrangement: the Festival template plus the season's own Bereiche — its
 * contact list, its text and its link list, and the two Unterseiten lists for what hangs directly
 * off the root besides Künstler. Under AUFTAKT_DEMO_FRESH the root follows the template instead,
 * and the season-level rows that need these Bereiche are left out (no content without a Bereich).
 */
const ROOT_LAYOUT = extend(defaultTemplate('festival'), [
  { key: 'kontakte', kind: 'kontakte', x: 8, w: 4, title: 'Saison-Kontakte' },
  { key: 'cs1', kind: 'notiz', x: 0, w: 8, title: 'Saison-Motto' },
  { key: 'cs2', kind: 'links', x: 8, w: 4, title: 'Wichtige Dokumente' },
  { key: 'projekte', kind: 'unterseiten', x: 0, w: 6, title: 'Festival-Projekte', config: { typeFilter: ['projekt'] } },
  { key: 'spielstaetten', kind: 'unterseiten', x: 6, w: 6, title: 'Spielstätten', config: { typeFilter: [SPIELSTAETTE.key] } },
]);

/** Own layouts — every other page follows its type's template (layout NULL). */
const OWN_LAYOUTS: Record<number, Bereich[]> = {
  // Artist 1: a text of its own beside the template.
  [artistPage(1)]: extend(defaultTemplate('kuenstler'), [{ key: 'cs3', kind: 'notiz', x: 0, w: 12, title: 'Reiseplanung' }]),
  // Artist 2: its arrival is an artist-level event, which the Künstler template has no list for.
  [artistPage(2)]: extend(defaultTemplate('kuenstler'), [
    { key: 'termine', kind: 'termine', x: 0, w: 8, title: 'Wichtige Termine', config: { rollup: true } },
  ]),
  // Project 1: an extra link list.
  1: extend(defaultTemplate('projekt'), [{ key: 'cs4', kind: 'links', x: 0, w: 6, title: 'Werbematerial' }]),
  // Project 3: arranged by hand — tasks first, the two lists side by side.
  3: [
    { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 12, y: 0 },
    { key: 'termine', kind: 'termine', x: 0, w: 6, y: 1 },
    { key: 'kontakte', kind: 'kontakte', x: 6, w: 6, y: 2 },
    { key: 'links', kind: 'links', x: 0, w: 6, y: 3, title: 'Dokumente' },
    { key: 'statistik', kind: 'statistik', x: 6, w: 6, y: 4 },
  ],
  // Project 10, the field-sized page: two Aufgaben Bereiche, four link lists, six texts — three of
  // them in a Gruppe.
  10: [
    { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 8, y: 0 },
    { key: 'kontakte', kind: 'kontakte', x: 8, w: 4, y: 1 },
    { key: 'aufgaben2', kind: 'aufgaben', x: 0, w: 8, y: 2, title: 'Technik & Aufbau' },
    { key: 'termine', kind: 'termine', x: 8, w: 4, y: 3 },
    { key: 'cs6', kind: 'links', x: 8, w: 4, y: 4, title: 'Technik' },
    {
      key: 'orga',
      kind: 'gruppe',
      x: 0,
      w: 8,
      y: 5,
      title: 'Organisation',
      children: [
        { key: 'cs7', kind: 'notiz', x: 0, w: 12, y: 0, title: 'Catering' },
        { key: 'cs8', kind: 'notiz', x: 0, w: 12, y: 1, title: 'Unterkunft' },
        { key: 'cs11', kind: 'notiz', x: 0, w: 12, y: 2, title: 'Ticketing' },
      ],
    },
    { key: 'cs9', kind: 'links', x: 8, w: 4, y: 6, title: 'Anreise & Transport' },
    { key: 'cs10', kind: 'links', x: 0, w: 6, y: 7, title: 'Presse & Werbung' },
    { key: 'cs14', kind: 'links', x: 6, w: 6, y: 8, title: 'Abrechnung' },
    { key: 'cs12', kind: 'notiz', x: 0, w: 4, y: 9, title: 'Aufbau & Abbau' },
    { key: 'cs13', kind: 'notiz', x: 4, w: 4, y: 10, title: 'Sicherheit' },
    { key: 'cs15', kind: 'notiz', x: 8, w: 4, y: 11, title: 'Nachbereitung' },
    { key: 'statistik', kind: 'statistik', x: 0, w: 12, y: 12 },
  ],
  // Project 11, the lean one: its text and its link list below the template.
  11: extend(defaultTemplate('projekt'), [
    { key: 'cs16', kind: 'notiz', x: 0, w: 8, title: 'Ideensammlung' },
    { key: 'cs17', kind: 'links', x: 8, w: 4, title: 'Material' },
  ]),
  // The Akademie lists its teachers — Künstler below a Projekt — and rolls up every Termin below
  // it (F6), which takes in Jonas Wehrmann's subtree through the reference, once.
  [AKADEMIE]: extend(defaultTemplate('projekt'), [
    { key: 'dozierende', kind: 'unterseiten', x: 0, w: 12, title: 'Dozierende', config: { typeFilter: ['kuenstler'] } },
    { key: 'alle-termine', kind: 'termine', x: 0, w: 12, title: 'Alle Termine der Akademie', config: { rollup: true } },
  ]),
};

/** Tasks shown in Festivalzentrum's second Aufgaben Bereich (subtasks follow their parent). */
const TECHNIK_TASKS = new Set([100, 107]);

/** The v2-only rows: the nested chain, the venues, and what hangs off them. */
const V2_PAGES = [
  { id: AKADEMIE, type: 'projekt', parent: ROOT_ID, name: 'Kammermusik-Akademie', code: 'KA1', status: 'In Progress', notes: 'Eine Woche Unterricht, zwölf Teilnehmende, Abschlusskonzert am Sonntag.' },
  { id: LENA, type: 'kuenstler', parent: AKADEMIE, name: 'Lena Sommerfeld', color: '#7c3aed', notes: 'Bratsche, leitet die Akademie.' },
  { id: ABSCHLUSS, type: 'projekt', parent: LENA, name: 'Abschlusskonzert Akademie', code: 'KA2', status: 'Not Started' },
  { id: GROSSER_SAAL, type: SPIELSTAETTE.key, parent: ROOT_ID, name: 'Großer Saal', notes: '850 Plätze, Orgel, Bühne 14 × 9 m.' },
  { id: KAMMERMUSIKSAAL, type: SPIELSTAETTE.key, parent: ROOT_ID, name: 'Kammermusiksaal' },
];
// `project_id` names the page here — the fixtures' owner field, reused for pages of any type.
const V2_TASKS: DemoTask[] = [
  { id: 160, project_id: AKADEMIE, title: 'Dozierende einladen', status: 'active', due_date: days(8) },
  { id: 161, project_id: AKADEMIE, title: 'Unterkünfte für Teilnehmende', status: 'new' },
  { id: 162, project_id: LENA, title: 'Unterrichtsplan schicken', status: 'active', due_date: days(3) },
  { id: 163, project_id: ABSCHLUSS, title: 'Programmfolge festlegen', status: 'new' },
  { id: 164, project_id: GROSSER_SAAL, title: 'Flügel stimmen lassen', status: 'active', due_date: days(13) },
  // F5: the one archived row four levels down, so the Archiv's page chip has a path to show.
  { id: 58, project_id: ABSCHLUSS, title: 'Saal für die Generalprobe reserviert', status: 'done', erledigt_am: stamp(ARCHIVED - 2) },
];
const V2_EVENTS = [
  { id: 20, page: AKADEMIE, type: 'Termin', title: 'Akademie-Eröffnung', start_at: days(18), end_at: null, all_day: 1, location: 'Kammermusiksaal' },
  { id: 21, page: ABSCHLUSS, type: 'Auftritt', title: 'Abschlusskonzert', start_at: at(24, '18:00'), end_at: at(24, '19:30'), all_day: 0, location: 'Kammermusiksaal' },
];
const V2_CONTACTS = [{ id: 40, page: GROSSER_SAAL, role: 'Haustechnik', name: 'Ulrike Brandes', email: 'haustechnik@example.org', phone: '+49 151 0000030' }];
const V2_LINKS = [{ id: 50, page: GROSSER_SAAL, label: 'Bestuhlungsplan', url: 'https://example.org/bestuhlung.pdf' }];
const V2_TEXTS = [
  { id: 30, page: GROSSER_SAAL, key: 'anfahrt', body: 'Zufahrt über den Hof, **Ladezone** hinter dem Bühneneingang.' },
  { id: 31, page: GROSSER_SAAL, key: 'buehne', body: 'Drehstrom 63 A bühnenrechts, zwei Hubpodien.' },
];

/*
 * Papierkorb states only a past action leaves behind (the browser gate's F1–F4, docs/VERIFYING.md
 * „Fixture facts"). Inserted live, then trashed in `seedFestival` — one batch per user action.
 */
/** F4: a Künstler with one Projekt and what hangs off both, trashed as one batch. */
const DUO = 29;
const GARTENKONZERT = 14;
const TRASHED_PAGES = [
  { id: DUO, type: 'kuenstler', parent: ROOT_ID, name: 'Duo Morgenrot', color: '#e11d48' },
  { id: GARTENKONZERT, type: 'projekt', parent: DUO, name: 'Gartenkonzert', code: 'DM1', status: 'Not Started' },
];
const TRASHED_TASKS: DemoTask[] = [
  // The tree batch (F1's counterpart): a parent and its subtask, trashed together inside the window.
  { id: 54, project_id: 6, title: 'Afterparty-Bar planen', status: 'active' },
  { id: 55, project_id: 6, parent_id: 54, title: 'Barpersonal anfragen', status: 'new' },
  { id: 56, project_id: GARTENKONZERT, title: 'Bühne im Schlossgarten abnehmen', status: 'active' },
  { id: 57, project_id: GARTENKONZERT, title: 'Regenvariante klären', status: 'new' },
];
const TRASHED_CONTACTS = [
  // F2: moved to Demofest 2027 — `seedNextSeason` puts its copy on project 1's page there.
  { id: 41, page: 1, role: 'Lichtdesign', name: 'Jarno Vahle', email: 'jarno@example.org', phone: null },
  { id: 42, page: DUO, role: 'Management', name: 'Mira Lindholm', email: 'mira@example.org', phone: '+49 151 0000040' },
];
const TRASHED_EVENTS = [{ id: 22, page: GARTENKONZERT, type: 'Auftritt', title: 'Gartenkonzert', start_at: at(20, '17:00'), end_at: null, all_day: 0, location: 'Schlossgarten' }];
// F3: trashed a day before page 9's own batch, so its restore waits for the page.
const TRASHED_LINKS = [{ id: 61, page: 9, label: 'Absage an die Agentur', url: 'https://example.org/absage.pdf' }];

/* ---------- insert ---------- */

/**
 * The ordinal a row goes in with: its own, where a fixture states one, otherwise its position in
 * the array — which is what makes „the demo looks arranged" true. The override exists for WP-78's
 * `FIELD_FLAT` rows only.
 */
const ordinal = (row: { sort_order?: number }, i: number): number => row.sort_order ?? i;

type Row = Record<string, SqlValue>;

function insert(db: Database, table: string, row: Row): number {
  const cols = Object.keys(row);
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`;
  return Number(db.prepare(sql).run(row).lastInsertRowid);
}

/** One user action's trash: the batch row, and every row it took along. */
function trash(
  db: Database,
  at: string,
  root: { table: string; id: number; note?: unknown; reason?: 'delete' | 'moved-out' },
  rows: Array<[string, number]>,
): void {
  const batch = insert(db, 'trash_batches', {
    at,
    root_table: root.table,
    root_id: root.id,
    reason: root.reason ?? 'delete',
    note: root.note === undefined ? null : JSON.stringify(root.note),
  });
  for (const [table, id] of rows) {
    db.prepare(`UPDATE ${table} SET deleted_at = ?, del_batch = ? WHERE id = ?`).run(at, batch, id);
  }
}

/** Every row stored under the Bereich it shows in, as the app writes it — the fixtures key only the rows outside the primary. */
function pinAll(db: Database): void {
  for (const { id } of db.prepare('SELECT id FROM pages').all() as Array<{ id: number }>) pinKeys(db, id);
}

/** Where a v1-shaped fixture row lives in the tree. */
function pageOf(row: { artist_id?: number | null; project_id?: number | null }): number {
  if (row.project_id != null) return row.project_id;
  if (row.artist_id != null) return artistPage(row.artist_id);
  return ROOT_ID;
}

function seedFestival(db: Database): void {
  const typeId = (key: string): number =>
    (db.prepare('SELECT id FROM page_types WHERE key = ?').get(key) as { id: number }).id;

  // The demo hall plan and the orphan beside it (WP-78). `ON CONFLICT DO NOTHING` mirrors the
  // real upload path.
  const insImage = db.prepare(
    `INSERT INTO images (token, mime, bytes, byte_size, width, height, name)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO NOTHING`,
  );
  insImage.run(SAALPLAN_TOKEN, 'image/jpeg', SAALPLAN_BYTES, SAALPLAN_BYTES.length, 260, 173, 'saalplan.jpg');
  insImage.run(ORPHAN_TOKEN, 'image/png', ORPHAN_BYTES, ORPHAN_BYTES.length, ORPHAN_WIDTH, ORPHAN_HEIGHT, 'buehnenfoto.png');

  // The root initDb created moves to its place in the id order (nothing references it yet).
  db.prepare('UPDATE pages SET id = ?, layout = ? WHERE parent_id IS NULL').run(ROOT_ID, FRESH ? null : JSON.stringify(ROOT_LAYOUT));
  insert(db, 'page_types', {
    key: SPIELSTAETTE.key,
    name: SPIELSTAETTE.name,
    plural: SPIELSTAETTE.plural,
    icon: SPIELSTAETTE.icon,
    color: SPIELSTAETTE.color,
    template: JSON.stringify(SPIELSTAETTE.template),
    builtin: 0,
    sort_order: 3,
  });

  const layout = (id: number): string | null => (OWN_LAYOUTS[id] ? JSON.stringify(OWN_LAYOUTS[id]) : null);
  ARTISTS.forEach((a, i) =>
    insert(db, 'pages', {
      id: artistPage(a.id),
      type_id: typeId('kuenstler'),
      parent_id: ROOT_ID,
      sort_order: i,
      name: a.name,
      color: a.color,
      notes: a.notes,
      layout: layout(artistPage(a.id)),
      origin: `artist:${a.id}`,
    }),
  );
  const siblings = new Map<number, number>();
  for (const p of PROJECTS) {
    const parent = artistPage(p.artist_id);
    const n = siblings.get(parent) ?? 0;
    siblings.set(parent, n + 1);
    insert(db, 'pages', {
      id: p.id,
      type_id: typeId('projekt'),
      parent_id: parent,
      sort_order: n,
      name: p.name,
      code: p.code,
      status: p.status,
      color: p.color ?? null,
      notes: p.description,
      layout: layout(p.id),
      origin: `project:${p.id}`,
    });
  }
  V2_PAGES.forEach((p, i) =>
    insert(db, 'pages', {
      id: p.id,
      type_id: typeId(p.type),
      parent_id: p.parent,
      sort_order: p.parent === ROOT_ID ? ARTISTS.length + i : 0,
      name: p.name,
      code: p.code ?? null,
      status: p.status ?? null,
      color: p.color ?? null,
      notes: p.notes ?? null,
      layout: layout(p.id),
    }),
  );
  // „Erscheint auch hier": Jonas Wehrmann teaches at the Akademie as well.
  insert(db, 'page_refs', { page_id: artistPage(4), under_id: AKADEMIE });

  // The season-level rows that need the root's own Bereiche — skipped when the root follows the
  // template (FRESH), where those Bereiche do not exist.
  const needsRootLayout = (page: number, table: 'contacts' | 'texts' | 'links', sectionId?: number | null): boolean =>
    FRESH && page === ROOT_ID && (table === 'contacts' || table === 'texts' || sectionId != null);

  CONTACTS.forEach((c, i) => {
    if (needsRootLayout(pageOf(c), 'contacts')) return;
    insert(db, 'contacts', {
      id: c.id,
      page_id: pageOf(c),
      role: c.role,
      name: c.name,
      email: c.email,
      phone: c.phone,
      notes: c.notes ?? null,
      color: c.color ?? null,
      sort_order: ordinal(c, i),
    });
  });
  V2_CONTACTS.forEach((c, i) => insert(db, 'contacts', { id: c.id, page_id: c.page, role: c.role, name: c.name, email: c.email, phone: c.phone, sort_order: i }));
  EVENTS.forEach((e, i) =>
    insert(db, 'events', {
      id: e.id,
      page_id: pageOf(e),
      type: e.type,
      title: e.title,
      start_at: e.start_at,
      end_at: e.end_at,
      all_day: e.all_day,
      location: e.location,
      notes: e.notes ?? null,
      sort_order: i,
    }),
  );
  V2_EVENTS.forEach((e, i) => insert(db, 'events', { id: e.id, page_id: e.page, type: e.type, title: e.title, start_at: e.start_at, end_at: e.end_at, all_day: e.all_day, location: e.location, sort_order: i }));

  // Custom columns first: their ids are the keys inside tasks.custom_values.
  const colIds = new Map<string, number>();
  CUSTOM_COLUMNS.forEach((c, i) =>
    colIds.set(c.name, insert(db, 'custom_columns', { name: c.name, type: c.type, icon: c.icon, options: c.options, sort_order: 100 + i })),
  );
  // Fällig ships hidden (WP-32); showing it is a fixture choice so the date cell is eyeballable.
  db.prepare(`UPDATE custom_columns SET enabled = 1 WHERE kind = 'builtin' AND key = 'due'`).run();

  const byId = new Map([...TASKS, ...V2_TASKS].map((t) => [t.id, t]));
  const rootTask = (t: DemoTask): DemoTask => (t.parent_id != null ? (byId.get(t.parent_id) ?? t) : t);
  [...TASKS, ...V2_TASKS].forEach((t, i) => {
    const cv: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(CUSTOM_VALUES[t.id] ?? {})) {
      const colId = colIds.get(column);
      if (colId === undefined) throw new Error(`CUSTOM_VALUES references unknown column "${column}"`);
      cv[String(colId)] = value;
    }
    // A subtask lives on its parent's page and in its parent's Bereich (SPEC §1).
    const top = rootTask(t);
    insert(db, 'tasks', {
      id: t.id,
      page_id: pageOf(top),
      bereich_key: TECHNIK_TASKS.has(top.id) ? 'aufgaben2' : null,
      parent_id: t.parent_id ?? null,
      title: t.title,
      status: t.status ?? 'active',
      priority: t.priority ?? 'mittel',
      due_date: t.due_date ?? null,
      comment: t.comment ?? null,
      color: t.color ?? null,
      custom_values: JSON.stringify(cv),
      erledigt_am: t.erledigt_am ?? null,
      sort_order: ordinal(t, i),
    });
  });

  // Text sections → texts, keyed by the Bereich that shows them; link-list sections are Links
  // Bereiche in the layouts above, and their links are keyed to them.
  const sectionPage = new Map(CUSTOM_SECTIONS.map((s) => [s.id, pageOf(s)]));
  CUSTOM_SECTIONS.forEach((s) => {
    if (s.type !== 'text' || needsRootLayout(pageOf(s), 'texts')) return;
    insert(db, 'texts', { id: s.id, page_id: pageOf(s), bereich_key: `cs${s.id}`, body: s.value });
  });
  V2_TEXTS.forEach((x) => insert(db, 'texts', { id: x.id, page_id: x.page, bereich_key: x.key, body: x.body }));

  const taskById = new Map(TASKS.map((t) => [t.id, t]));
  const eventById = new Map(EVENTS.map((e) => [e.id, e]));
  LINKS.forEach((l, i) => {
    const sectionId = 'section_id' in l ? (l.section_id ?? null) : null;
    // Attachments are gone in generation 2 (SPEC §6): a link on a task or an event moves to that
    // row's page, the way the conversion moves it.
    const host =
      'task_id' in l && l.task_id != null
        ? pageOf(rootTask(taskById.get(l.task_id)!))
        : 'event_id' in l && l.event_id != null
          ? pageOf(eventById.get(l.event_id)!)
          : sectionId != null
            ? sectionPage.get(sectionId)!
            : pageOf(l as { artist_id?: number | null; project_id?: number | null });
    if (needsRootLayout(host, 'links', sectionId)) return;
    insert(db, 'links', {
      id: l.id,
      page_id: host,
      bereich_key: sectionId != null ? `cs${sectionId}` : null,
      label: l.label,
      url: l.url,
      category: l.category ?? null,
      notes: l.notes ?? null,
      sort_order: ordinal(l, i),
    });
  });
  V2_LINKS.forEach((l, i) => insert(db, 'links', { id: l.id, page_id: l.page, label: l.label, url: l.url, sort_order: i }));

  TRASHED_PAGES.forEach((p, i) =>
    insert(db, 'pages', {
      id: p.id,
      type_id: typeId(p.type),
      parent_id: p.parent,
      sort_order: p.parent === ROOT_ID ? ARTISTS.length + V2_PAGES.length + i : 0,
      name: p.name,
      code: p.code ?? null,
      status: p.status ?? null,
      color: p.color ?? null,
    }),
  );
  TRASHED_TASKS.forEach((t, i) =>
    insert(db, 'tasks', { id: t.id, page_id: t.project_id!, parent_id: t.parent_id ?? null, title: t.title, status: t.status ?? 'active', sort_order: 200 + i }),
  );
  TRASHED_CONTACTS.forEach((c, i) =>
    insert(db, 'contacts', { id: c.id, page_id: c.page, role: c.role, name: c.name, email: c.email, phone: c.phone, sort_order: 100 + i }),
  );
  TRASHED_EVENTS.forEach((e, i) =>
    insert(db, 'events', { id: e.id, page_id: e.page, type: e.type, title: e.title, start_at: e.start_at, end_at: e.end_at, all_day: e.all_day, location: e.location, sort_order: 100 + i }),
  );
  TRASHED_LINKS.forEach((l, i) => insert(db, 'links', { id: l.id, page_id: l.page, label: l.label, url: l.url, sort_order: 100 + i }));

  pinAll(db);

  // The Papierkorb: one batch per user action, each carrying everything it took along.
  trash(db, stamp(-5), { table: 'contacts', id: 6 }, [['contacts', 6]]);
  trash(db, stamp(-8), { table: 'events', id: 9 }, [['events', 9]]);
  trash(db, stamp(-1), { table: 'links', id: 5 }, [['links', 5]]);
  // F1: the parent alone, past the purge window — the live orphan 12 parks it for good.
  trash(db, stamp(-(PURGE_AFTER_DAYS + 3)), { table: 'tasks', id: 11 }, [['tasks', 11]]);
  // A deleted task takes its subtask with it — the child comes back with the parent.
  trash(db, stamp(-2), { table: 'tasks', id: 54 }, [['tasks', 54], ['tasks', 55]]);
  // F3 before its page: the link went on its own, a day before the project took the rest.
  trash(db, stamp(-5), { table: 'links', id: 61 }, [['links', 61]]);
  // A deleted project and the task that was still open on it.
  trash(db, stamp(-4), { table: 'pages', id: 9 }, [['pages', 9], ['tasks', 52]]);
  // F4: a Künstler deleted with its Projekt and everything on both.
  trash(db, stamp(-7), { table: 'pages', id: DUO }, [
    ['pages', DUO],
    ['pages', GARTENKONZERT],
    ['tasks', 56],
    ['tasks', 57],
    ['contacts', 42],
    ['events', 22],
  ]);
  // A removed link list: the Bereich lives on in the batch note, its link in the batch.
  trash(db, stamp(-6), { table: 'bereich', id: 1, note: { bereich: { key: 'cs5', kind: 'links', title: 'Alte Sammlung' } } }, [['links', 12]]);
  // Two days before the purge takes it — the countdown's last branch.
  trash(
    db,
    stamp(ABOUT_TO_PURGE),
    { table: 'bereich', id: 11, note: { bereich: { key: 'cs18', kind: 'links', title: 'Frühere Sammlung' } } },
    [['links', 46]],
  );
}

/**
 * The next season, built directly (the row-by-row season copy is retired with generation 1):
 * the same Künstler and Projekte without their tasks, on their templates, plus the events of
 * projects and season. Returns the page F2's moved contact arrived on.
 */
function seedNextSeason(file: string): number {
  const db = openDb(file);
  try {
    return transaction(db, () => {
      const root = (db.prepare('SELECT id FROM pages WHERE parent_id IS NULL').get() as { id: number }).id;
      const typeId = (key: string): number =>
        (db.prepare('SELECT id FROM page_types WHERE key = ?').get(key) as { id: number }).id;
      const pages = new Map<number, number>();
      ARTISTS.forEach((a, i) =>
        pages.set(
          artistPage(a.id),
          insert(db, 'pages', { type_id: typeId('kuenstler'), parent_id: root, sort_order: i, name: a.name, color: a.color, notes: a.notes }),
        ),
      );
      for (const p of PROJECTS) {
        if (p.deleted_at) continue;
        pages.set(
          p.id,
          insert(db, 'pages', { type_id: typeId('projekt'), parent_id: pages.get(artistPage(p.artist_id))!, name: p.name, code: p.code, status: p.status }),
        );
      }
      EVENTS.forEach((e, i) => {
        // An artist-level event needs the own layout its page has this season; the copy carries
        // pages along their templates, which give a Künstler no Termine.
        if (e.deleted_at || e.artist_id != null) return;
        const page = e.project_id != null ? pages.get(e.project_id) : root;
        insert(db, 'events', { page_id: page ?? root, type: e.type, title: e.title, start_at: e.start_at, end_at: e.end_at, all_day: e.all_day, location: e.location, sort_order: i });
      });
      const moved = TRASHED_CONTACTS[0]!;
      const arrived = pages.get(moved.page)!;
      insert(db, 'contacts', { page_id: arrived, role: moved.role, name: moved.name, email: moved.email, phone: moved.phone, sort_order: 0 });
      pinAll(db);
      writeSettings(db, [['link_categories', JSON.stringify(LINK_CATEGORIES)]]);
      return arrived;
    })();
  } finally {
    db.close();
  }
}

function main(): void {
  // Clean slate: getDb() rebuilds schema, defaults and seasons.json from nothing.
  rmSync(DEMO_DIR, { recursive: true, force: true });
  const db = getDb();
  transaction(db, () => seedFestival(db))();

  // The season switcher reads the registry label, the app the root page's name; both follow.
  setSeasonName(db, SEASON_LABEL);
  setActiveSeasonLabel(SEASON_LABEL);
  setSetting(db, 'link_categories', JSON.stringify(LINK_CATEGORIES));

  // Every landing card branch: a populated inactive season (no tasks → 0 offene Aufgaben) and an
  // empty one. Season 1 stays active.
  const next = createSeason('Demofest 2027');
  const nextFile = seasonFiles().find((s) => s.file === next.file)!.path;
  const arrived = seedNextSeason(nextFile);
  createSeason('Demofest 2028 (in Planung)');
  // F2: the source half of a cross-season move, its note naming where the contact went.
  const moved = TRASHED_CONTACTS[0]!;
  transaction(db, () =>
    trash(
      db,
      stamp(-3),
      { table: 'contacts', id: moved.id, reason: 'moved-out', note: { moved_to: { season: next.id, label: next.label, page_id: arrived } } },
      [['contacts', moved.id]],
    ),
  )();

  // Landing-card overrides on 2027 only, so both the override and the auto text render.
  updateSeason(next.id, { subtitle: 'Planung startet im Herbst', period: 'Juni – Juli 2027' });
  patchLanding({
    notes:
      'Saisonübergreifend: Förderanträge jeweils bis **März** einreichen 📌. Details im [Förderportal](https://example.org/foerderung).',
    documents: [
      { label: 'Fördervertrag Stadt (PDF)', url: 'https://example.org/foerdervertrag.pdf' },
      { label: 'Vorlage Künstlervertrag', url: 'https://example.org/vertragsvorlage.docx' },
      { label: 'Altes Sponsoring-Konzept', url: null },
    ],
    sections: [
      { name: 'Ideen für 2027', type: 'text', value: 'Open-Air-Bühne prüfen · zweite Förderschiene recherchieren' },
      {
        name: 'Verträge 2027',
        type: 'links',
        value: null,
        // Two rows, so the section's own reorder path can be dragged (WP-50).
        documents: [
          { label: 'Bühnenbau-Angebot', url: 'https://example.org/angebot.pdf' },
          { label: 'Technik-Angebot', url: 'https://example.org/technik.pdf' },
        ],
      },
    ],
  });

  console.log(`Demo-Datenbank neu gebaut in ${DEMO_DIR}`);
  console.log('\nRow counts:');
  for (const t of ['pages', 'page_types', 'page_refs', 'texts', 'contacts', 'events', 'tasks', 'links', 'custom_columns', 'trash_batches', 'images']) {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    console.log(`  ${t.padEnd(15)} ${n}`);
  }
  console.log(`\n  Saison          ${getSetting(db, 'saison')}`);
  console.log(`  Verwaistes Bild ${ORPHAN_BYTES.length.toLocaleString('de-DE')} Bytes, von nichts referenziert`);
  if (FRESH) console.log('  Erstlauf-Modus  Übersicht folgt der Festival-Vorlage (AUFTAKT_DEMO_FRESH)');
}

main();
