# Architecture

How Auftakt is put together, and the invariants that are easy to break by accident. Decisions
already taken — and deliberately not revisited — are in [DECISIONS.md](DECISIONS.md).

## Three tiers, one hard REST boundary

**React never imports Electron APIs.** The only exception is the narrow `window.auftakt` preload
bridge (`client/src/lib/external.ts`), which degrades to plain browser behaviour when the bridge
is absent — that is what lets the whole app run in a browser during development.

One entry on that bridge is not called by React at all: `bootSettled` is called by the boot
overlay's inline script in `client/index.html`, which lives outside the bundle because it has to
paint before any of it exists. It reports that the boot screen is gone, and the main process holds
its startup backup and update check until it hears so — those run synchronously on the main
process's own event loop, so left where they were they stalled the very frames the gesture needed.
See `docs/DECISIONS.md` for why the gesture is sequenced the way it is.

- `server/` — Express 5 + `node:sqlite` (Node's built-in SQLite), ESM, run via `tsx`. Owns all
  business logic.
- `client/` — React 19 + Vite + Tailwind v4 + TanStack Query. Dev server proxies
  `/api` → `:4317`; in the packaged app the same Express process serves `client/dist`, so the
  client's relative `/api` calls work unchanged.
- `electron/` — window, menu, backups, file dialogs. In production it sets
  `AUFTAKT_DATA_DIR`/`AUFTAKT_PORT`/`AUFTAKT_CLIENT_DIST` and then `import()`s the bundled server
  in-process; in dev (`electron:dev`) it just loads the Vite URL.
- `shared/` — the one thing server and Electron genuinely share: `time.ts`, the timestamp format.
  Dependency-free by design, so esbuild inlines it into both bundles. It is not a fourth tier and
  nothing else belongs in it; the REST boundary is still the boundary.

## Dates and timestamps: naive local, one format

**Everything stored is naive local time** — no UTC anywhere, no `Z` suffix, no offsets. The one
deliberate exception is the app log: `app-log.jsonl`'s `at` field is ISO-8601 UTC, because a log
is read off a machine whose timezone the reader cannot ask about („Log lines are UTC; everything
else on disk is naive-local", `docs/DECISIONS.md`, 2026-08-26). Everything below is about what
the *product* stores:

| shape | used for |
|---|---|
| `YYYY-MM-DD` | all-day dates the user types (`due_date`, all-day `start_at`) |
| `YYYY-MM-DDTHH:mm` | timed events the user types |
| `YYYY-MM-DD HH:MM:SS` | machine stamps (`created_at`, `updated_at`, `deleted_at`, `erledigt_am`, `seasons.json` `createdAt`) |

The point of the single convention is that a machine stamp and a hand-typed date are the same kind
of string, so `client/src/lib/dates.ts` needs exactly one parser and any consumer may slice the
first ten characters to get the calendar day.

Two rules keep it true, and both are easy to break by accident:

- **Never build a stamp from `toISOString()`** — it is UTC, so between local midnight and the
  offset it names the *previous* day, and everything downstream (archive, backup filenames, demo
  fixtures) reports that wrong day. Use `localStamp()`,
  `localDay()` or `fileStamp()` from `shared/time.ts`.
- **Every SQL `now` takes the `'localtime'` modifier**, before any offset:
  `datetime('now', 'localtime', '-30 days')`, `date('now', 'localtime', ?)`. A bare `date('now')`
  compares a UTC day against local columns and is off by one at both window edges.

`npm run check:dates` is the guard. It re-runs the whole API under `TZ=Pacific/Kiritimati` and
`TZ=Pacific/Midway` — 25 hours apart, so at least one always sits on a different calendar day than
UTC — and asserts the convention in both. `npm run typecheck` cannot see any of it.

Generation-1 files that predate the convention declared `DEFAULT (datetime('now'))`; the conversion
rebuilds every such table. Insert paths still stamp explicitly (`crudRouter`, `copyRow`) — **a new
one should too**, so a stamp never depends on how its table is declared.

## Seasons: one SQLite file per season, scoped per request

`server/src/db.ts` is the single source of truth for data location. A `seasons.json` registry in
the data dir lists seasons and the **default** one (`activeId` — what new windows and headerless
callers resolve; `activateSeason()` is a registry write only). Each window pins its own season
(`client/src/lib/season.ts`, sessionStorage) and sends it with every request as
`X-Auftakt-Season` — **every** request, downloads included, since the header is also what carries
the 410 recovery (PR50-04). The middleware still accepts `?season=` as an equivalent leg, but its
only caller is the main process's own HTTP (`seasonPath()` in `electron/main.ts`), which has no
window pin to read. The `/api` middleware (`server/src/index.ts`) validates the id, answers **410** for a
season that no longer exists (distinct from row-level 404s; `no-store`, and every `/api` response
carries `Vary: X-Auftakt-Season` — a heuristically-cached 410 replayed after recovery was an
infinite reload loop), echoes the resolved id — an unpinned window adopts the first echo — and
opens an `AsyncLocalStorage` context (`server/src/seasonContext.ts`) that `getDb()` resolves
against a per-season connection pool.

The rule that keeps this invisible: **handlers never pass season ids around.** `getDb()` is
season-aware through the request context; anything running outside a request — the boot warm,
seed/demo, the check scripts' in-process calls — deliberately gets the
default. Never capture `getDb()`'s return across requests (the boot warm in `index.ts` is the
sole deliberate exception). The check scripts' `activateSeason(id)` → `getDb()` pattern is a
compatibility constraint: headerless resolution re-reads the registry per call, so do not cache
the default id. Data dir is `<repo>/.data` in dev and Electron `userData` when packaged.

**The one deliberate exception is the cross-season path**: a transfer (`to.season`) and „Neue Saison"
name a second season in the body. The request context stays the source; the other file is opened by
`seasonDb(season)` the way a window pinning it would — pooled, initialised, converted if need be.

### Schema generations and the conversion to generation 2

`initDb(db, isFresh, opts)` is **the single initialisation path** (`getDb()`, `createSeason()`, and
through `getDb()` `seasonDb()`): `assertSchemaSupported`; the conversion, if the file still holds
generation 1 or 0 (`needsV2Conversion` — by shape, not by stamp alone, so a hand-lowered stamp never
converts twice); `SCHEMA_V2` and the idempotent ensure-steps (settings, built-in columns, built-in
types, the root page); pruning day-old `undo_journal` rows; the `user_version` stamp. `isFresh` is
decided *before* the open, since `openDb()` creates the file.

**The conversion runs on a season's first open, never for every season at boot** (WP-70, C6).
`upgradeToV2` (`legacy/convertV2.ts`) first writes `<file>.pre-core-v2.bak` (`snapshotDb`, verified,
never pruned — importing it is the way back to an older build), then runs the frozen generation-1
chain (`runV1Chain`, `legacy/v1.ts`) and the conversion as **one** transaction, stamp included,
ending in `PRAGMA foreign_key_check`. Whatever throws leaves the file exactly as found, and the next
open tries again; the report it logs carries counts only. Artists and projects become pages under a
root named after the season, project ids kept as page ids (C5, `pages.origin` records provenance);
items get `page_id` and the `bereich_key` of the Bereich they show in once the cut-over has settled
the layouts — a link-list link its section's `cs<id>` — so only a trashed row on a page without its
kind stays NULL, and its restore keys it; text sections become `texts`; every soft-deleted row becomes a batch, a live row under a
trashed owner joining the owner's, and a batch generation 1 would never have purged gets
`expires = 0`. Layouts are translated faithfully (`legacy/translateLayout.ts`), then **the cut-over**
(`legacy/cutover.ts`) moves every page onto its type's new template, keeping below it only what the
template has no Bereich for; an item kind the season never had a row of is left out of its templates
(`withoutKinds`), unless the season has no item rows at all — decided, see `docs/DECISIONS.md` „The core is a page tree".

**Never edit `legacy/v1.ts`** — it would change what an old file converts to; `npm run
check:migrate` guards the conversion with fixture seasons built by the frozen v1 code, never real
data. A later schema change goes into `SCHEMA_V2` plus an idempotent step in `initDb` — one that
detects itself, or a settings marker only where the data cannot tell (`migrateStampsToLocal`).

**`SCHEMA_VERSION` is a plain counter, and its refusal is one-sided** (WP-R5, #8): bumped only when an
older build would misread the stored shape, stamped after the whole chain, and a file stamped
*above* this build is refused — `>`, never `>=` or `!==`, since an older file is what the chain is
for. Two doors test it: `initDb`, and `validateImportCandidate` before an import touches anything —
which for a generation-1 candidate also rehearses the conversion on a throwaway copy. The refusal is
per season: `getDb()` closes the handle and throws, the boot warm in `index.ts` catches, and
`seasonStats` — the one reader that opens other seasons raw, in either generation — degrades that
card to `null`. **`GET /api/backup/status` belongs to that list**: main reads it headerless and
treats a failure as „no folder configured", so a 500 would silently skip every season's startup
backup — `hasData()` answers `true` for a season it cannot open, and `ensureBackupDir` reports a
non-OK response. Backups never run the chain (`VACUUM INTO`), so a refused season is still backed up.

## Backups and import — never copy a live DB with the filesystem

**`copyFileSync` on an open SQLite file is a data-loss bug, not a shortcut.** Under WAL, committed
rows sit in the `-wal` until a checkpoint, so a plain copy of the `.db` can (and did) produce a
file with **zero tables**. Every snapshot goes through `snapshotDb()` (`server/src/db.ts`), which
uses `VACUUM INTO` to write a consistent image of db + WAL.

For the same reason these operations live **server-side** (`server/src/routes/backup.ts`) — it owns
the connections and is the only side that can checkpoint. Electron supplies paths from dialogs and
nothing else; `electron/backup.ts` is just an HTTP call.

Validation covers the candidate's **schema version** as well as its tables (WP-R5): a file a newer
build has already migrated is refused before anything is replaced, and `POST /backup/import/check`
answers with `schema: { file, app }` so the Electron confirmation can name both generations — an
accepted older file *is* migrated on its first open, which does not run backwards. A generation-1
file converts then, with its own `.pre-core-v2.bak`; the validation has already rehearsed that.

`importIntoCurrentSeason()` is order-sensitive and the order is the fix: validate the candidate →
snapshot the current DB → `closeSeason()` → copy → unlink `-wal`/`-shm`. Closing before the copy
is what removes the sidecars; a stale WAL left beside a freshly copied file is replayed on the
next launch, which either silently discards the import or corrupts it into `database disk image
is malformed` at startup, before the window exists. It targets the request's season; the Electron
menu path resolves the focused window's pin, the Einstellungen buttons pass theirs through IPC.
`deleteSeason()` closes the pooled handle before unlinking for the same family of reason — an
open file cannot be unlinked on Windows.

Backups cover **every season plus `seasons.json`**, written as one dated restore-point folder per
run and pruned to 30. The backup folder is split into `backups/` and `pre-import/` (WP-41), each
its own pool of 30; folders an older version left at the top level are moved down on the next run,
best-effort and self-detecting, while flat `auftakt-<stamp>.db` files from before the folders are
left alone. A German `README.txt` at the root and a `MANIFEST.txt` per restore point explain the
folder — CRLF and a UTF-8 BOM, because it is read in Notepad out of Google Drive. The README is
written for the platform it runs on and names that machine's data directory outright (WP-68); the
other platform's two differences are a closing section, and both files use the word the user chose
for a season. The three main-process backup dialogs use it too, through `electron/seasonTerms.ts`
— a `node:fs` read of `seasons.json`, because importing `db.ts` would drag the whole database layer
into the Electron bundle; it is the third copy of the `Saison`/`Saisons` defaults after `seasonTerms()` and
`useSeasonTerm()`, and all three have to move together.

**The configured folder must already exist; everything below it is `mkdir -p`.** A run into a
folder that is gone — renamed, deleted, on an ejected drive — is refused with a German message
rather than recreated (WP-65): `mkdir -p` used to bring it back empty and the backup then
succeeded into it, so nothing threw and the Electron dialog never fired while the user's older
restore points sat under the old name. Only `backups/`, `pre-import/` and the dated folders are
ours to create; the check is `backupDirUnavailable()` in `db.ts`, called by `runBackup` — i.e. on
every caller of the run — and it reaches the user because `runStartupBackup` turns any non-OK
response into a throw.

**The import's pre-import copy obeys the same rule with the opposite reaction.** It writes into
`<backupDir>/pre-import/` through the same `mkdir -p`, so it would resurrect the folder the
backup had just refused — and the import is exactly what a user reaches for after that warning.
`importIntoCurrentSeason` therefore treats a missing folder as *none configured* and puts the
safety copy beside the database (`<season>.db.pre-import-<stamp>.bak`, pruned in the data dir
like every other folder-less pre-import copy). Refusing the import would take the rescue away at
the moment it is wanted; the Electron confirmation names the path this function returns, so it
stays true about where the copy actually went.

**A pre-import folder is a restore point and carries what one carries**: the single `.db` the
import replaces, plus a copy of `seasons.json` and its own `MANIFEST.txt` naming that one file
and its label (`writePreImportDocs` in `db.ts`, found by the WP-68 review). One database, not
one per season — an import replaces exactly one — but otherwise the same contents, so the
README's restore steps work out of either pool. Only for the backup folder: the folder-less
fallback above is a bare `.bak` file with nowhere to put documents, and the README describes the
backup folder, not the data directory.

**Inside** a restore point everything stays flat and keeps the `file` names from `seasons.json`:
restoring is a hand copy over the data directory, so the season *label* goes into the manifest and
never into a file name. Two things are therefore fixed: the dated folder names must keep matching
`^<prefix>-<stamp>$` (an unmatched folder is never pruned) and nothing may precede the stamp.

Guarded by `npm run check:backup`; the Electron half has a manual checklist
in [BACKUP-TESTING.md](BACKUP-TESTING.md) to run on macOS **and** Windows before a release.

## The page tree

A season is one tree of typed pages (`pages`, `page_types`, `lib/pages.ts`), fetched whole by
`GET /api/pages` — without `notes` (WP-33: long text stays out of lists). The why, and the
C-numbers below, are in `docs/DECISIONS.md` („The core is a page tree").

- **One root** — the unique index on `pages(parent_id IS NULL)`: type `festival`, named after the
  season (`setSeasonName` writes both), never deleted or moved.
- **One home, any number of references.** `parent_id` decides the breadcrumb, what a delete takes and
  where a copy lands. `page_refs` („Erscheint auch hier") shows a page also under another; its rows
  are never soft-deleted (hidden while either end is trashed, `ON DELETE CASCADE` on a hard delete).
  `refRefusal` is the rule; references may loop, so every walk over them keeps a visited set.
- **Moves** — `POST /pages/:id/move {parent_id, index}` (`movePage`): never the root, never below
  itself; siblings renumbered without stamping `updated_at` (TTU-06); references the new place would
  refuse dropped. It answers `before`, and posting that back is the undo.
- **Types** — `page_types.key` is stable across seasons (C8): `festival`, `kuenstler`, `projekt` built
  in (renamable, undeletable), a random key for a user type, deletable while no page, live or
  trashed, uses it. `code`, `status`, `icon`, `image` are allowed on every type, the root included;
  `code` (the Kürzel) is trimmed on write, and a blank one is stored NULL.

## Bereiche and layouts

A page shows its content in **Bereiche** on a 12-column grid. One JSON shape (`Bereich`,
`lib/bereiche.ts`, pure) serves `pages.layout` and `page_types.template`, validated on every write
by `validateLayout`: keys unique including Gruppe children, widths at least the kind's minimum
(`KIND_META`), `y` an order key of the masonry flow rather than a row, and Unterseiten type filters
holding type *keys*, so a template copies across seasons unchanged. Reading order is `y`, then `x`,
a Gruppe's children right after it (`flatBereiche`).

**`pages.layout` NULL means „follows the template"** (C2); the effective layout is `layoutOf(page)`.
`storedLayout` stores NULL for a write canonically equal to the template (`sameLayout`), so „Zurück
zur Vorlage" and an edit that happens to restore it read the same.

**Placement** (`placementKey`, C1): an item shows in the Bereich whose key is its `bereich_key`; NULL
or a key the layout lacks puts it in the **primary** Bereich of its kind, the first in reading order,
so a removed or renamed key falls back instead of hiding. That fallback is a read-time safety net
only: **every write stores the key** (`pinKeys`) — a create or PATCH without one, an item landing by
transfer, a row carried onto another season's template, a follower's item whose Bereich a template
write dropped — because the primary is whatever reads first, and moving a list must never move its
content. Text is the exception (C3): a `notiz` Bereich shows the one live `texts` row with its key,
created only into a Notiz the layout has; the heading lives in the layout, the body in `texts`.

**Tabs are display only** (`lib/pageTabs.ts`). A page whose layout has Gruppen shows one tab per
top-level Gruppe and „Überblick" for the rest (`pageTabs`); `PageView` hands the grid only the
picked tab's Bereiche (`tabLayout`) and arranging shows the whole layout again. The grid, and
every Bereich's own writes, still read and write the whole layout, so a tab can never drop what it
does not show. A search hit names its item's kind and `bereich_key` in the navigation state
(`PageNavState.show`), and `tabOf` opens the tab the placement rule puts it in.

**No write may hide content.** Every guard serves that rule:

| write | guard |
|---|---|
| a page's layout | `hiddenBy` → 409: live items (archived tasks included) losing their last Bereich of a kind, a non-blank text its Notiz, or — on the root, whose children nothing else reaches — a child type no Unterseiten Bereich lists |
| a template (`PATCH /types/:id`, `POST /types/:id/adopt`) | `freezeFollowers`: a following page the new template would hurt is first frozen to an own layout equal to what it showed; on the rest, items keyed to a dropped Bereich are re-keyed to the primary (`repinFollowers`), in the same undo token |
| removing a Bereich with entries | `DELETE /pages/:id/bereiche/:key {entries: move\|delete, to?}`: `move` re-keys its rows (tasks with subtasks) to `to` or the primary, refused for the last of a kind and a Notiz with text; `delete` trashes them as one batch whose note carries the Bereich |
| rows arriving or coming back (create, transfer, restore, undo) | `ensureBereich` / `ensureVisible` append the missing Bereich |

`appendBereich` adds an arriving Bereich at the end as one of its own — never merged — renaming its
key where `takenKeys` says it is used, rows' keys included: an arrival under a key trashed rows still
name would pull them in. `POST /types/:id/adopt {page_id}` makes a page's layout the template; pages
whose own layout now equals it follow again.

## Items: tasks, events, contacts, links

Every item has one owner, `page_id`, and a nullable `bereich_key`. `page_id` is create-only — moving
to another page is a transfer — while `bereich_key` is writable: moving between Bereiche of one page
is a PATCH. A create on a page with no Bereich of its kind adds one (`showOnCreate`). Lists take
`?page_id=` and `&below=1` (`requestScope`): no `page_id` is the season, a missing or trashed page
covers nothing rather than failing open. `deleted_at IS NULL` is the whole liveness test (C4); a page
set binds as one JSON parameter (`ON_PAGES`), never one per id (DBW-02).

**Tasks are two levels at most** (`placeUnder`): a subtask's parent is a top-level task, and a subtask
carries its parent's `page_id` and `bereich_key`. A task's `bereich_key` PATCH rewrites its subtasks
(any state); a subtask's is a 400. A created task gets `leadingSortOrder` — one below the page's
lowest, trashed and archived included — so it leads every list there and no restore comes back tied
with it (WP-32). `erledigt_am` is derived in the `transform`; a body may send it only as the agreeing
pair the undo stack restores (SDL-02). „Done" is the Status option with `done: true`
(`doneStatusValue`), and a stamp is a completion date only while its task is done: moving the flag
stamps the tasks it reaches unless they carry one and clears none, so its way back finds the real
dates — which is why every reader asks the status before the stamp. `POST /usage/reassign` into the
done status is the one deliberate exception: it keeps a stamp the tasks already carry, so removing
the old done option and moving its tasks onto the new one keeps their real completion dates. Done
tasks leave the default list after `ARCHIVE_AFTER_DAYS` (30), and any `scope` but exactly `archive`
or `all` hides the archive (SDL-04).

`DELETE /tasks/:id/tree` and `POST …/tree/restore` take a task with its live subtasks (archived too,
TTU-05) as one batch via `liveSubtreeIds`; the client's `descendantsOf` mirrors that walk for the
dialogs' counts — **keep the two in step**, and do not grow these into a general batch API.

### Task rows (client)

_Describes the v1 client; rewritten with the core-v2 client (M4)._

**The tree becomes rows in `client/src/lib/taskRows.ts`.** `buildTaskRows` flattens the sorted
top-level list plus the per-parent child lists depth-first into `TaskRow`s carrying `depth`,
`canExpand` and `isExpanded`; `groupRows` then chunks that by depth so a task and its subtasks
render as one `<tbody>`. Both lists arrive already sorted — ordering is `taskSort.ts`'s job and
the flatten must never reorder. Expansion is stored inverted, as a set of *collapsed* ids, so an
unknown parent is open and nothing has to seed it. This replaced `@tanstack/react-table`; see
`DECISIONS.md` for why, and note that the recursion is unbounded and cycle-guarded on purpose
even though the API caps the tree at two levels (TTU-37).

## CRUD factory

Most endpoints are `crudRouter({ table, writable, … })` (`lib/crud.ts`). **`writable` is the
allowlist** — anything else in a body is dropped without a word.

| option | contract |
|---|---|
| `createOnly` (+ message) | set on create; a PATCH naming it is a 400 — `page_id` on items and texts, `bereich_key` on texts, `type_id`/`parent_id` on pages |
| `transform` | derived fields and validation, inside the write's transaction |
| `afterWrite` | same transaction; its return value is merged into the response |
| `jsonColumns` · `filters` · `order` · `customList` | JSON round-trip; the list — every item list is custom, since a roll-up takes a page set |

Keyed off the allowlist, so a new table gets them by construction: `/reorder` mounts when
`sort_order` is writable (no `updated_at` stamp, TTU-06; 409 for an id that is no live row), and
`color` is hex-checked when writable. Writes stamp `datetime('now','localtime')`; an object in a
non-JSON column or an unsafe integer is a 400. On every table in `BATCHED_TABLES`, DELETE opens a
batch and answers `{id, deleted, batch}` — `{deleted: false}` on a no-op, which `nothingDeleted()`
reads — and `POST /:id/restore` restores the row's whole batch.

Each `writable`/`required` pair is mirrored by a `…Create`/`…Update` type in
`client/src/api/types.ts`; **adding a column means editing both** — an unlisted column is a silent
200 (CCL-24). **Every `…Update` widens its row type**, so raw row values stay a legal patch for the
`useUndoablePatch` inverse.

## Papierkorb: batches, restore, purge

**A soft delete stamps everything it takes with one batch** (C4): `openBatch` writes the
`trash_batches` row, `trashRows` stamps `deleted_at` and `del_batch`. A page delete takes its live
subtree and every live row on it; rows already trashed keep their batch. Hence the invariant every
read relies on: **a row with `deleted_at IS NULL` has a live page and live ancestors.**

- **Restore** (`restoreBatch`; `/trash/:batch/restore` or any row's `/:id/restore`) is per batch,
  refused (409, naming the page) while its top rows hang off a trashed page (`blockingPage`). A batch
  whose note carries a Bereich puts it back — into its Gruppe if that still exists, under a new key
  if the old one is taken — and returning rows get a Bereich if their page lacks one.
- **The list** (`listBatches`): one entry per batch, with `counts` (what a restore brings back),
  `destroys` (what „Endgültig löschen" removes) and `blocked_by`. `GET /pages/:id/dependents` counts
  what a page delete would hide (WP-34) — 404 for a gone page, never `{total: 0}`.
- **„Endgültig löschen"** (`purgeBatch`) removes the batch and everything still referencing it,
  children first; `CHILD_EDGES`/`DELETE_ORDER` (`lib/cascade.ts`) are the one FK graph.
- **The sweep** (`purgeExpired`) drops batches past `PURGE_AFTER_DAYS` (30) at startup for the default
  season and on each season's first request-context open — not for in-process opens (seed, demo,
  the gates), nor on the first open after an import, whose trash is usually what it was *for*. Only
  rows whose own `deleted_at` expired and that nothing references (`NOT EXISTS` from `CHILD_EDGES`,
  SDL-01), never an `expires = 0` batch; those list `purge_at: null` rather than a date the sweep
  would not keep. Set-based only: `id IN (?,?,…)` hits SQLite's variable ceiling (DBW-02).

### Where delete affordances live

_Describes the v1 client; rewritten with the core-v2 client (M4)._

There is a pattern here, and it is worth matching rather than re-deciding per surface:

- **row deletes** — the hover-revealed `PencilIcon`/`TrashIcon` pair (Kontakte, Termine, Dokumente
  & Links) and the task table's always-visible `TrashIcon`. Every symbol that *is* a button's face
  comes from `client/src/components/icons.tsx`; see `docs/DECISIONS.md`, WP-38
- **section deletes** — only inside „✎ Bereiche bearbeiten" (`SectionArranger`'s strip)
- **config deletes** — only inside their manager (⚙ Spalten, the option editors in Einstellungen)
- **record deletes** (artist, project) — inside „✎ Bearbeiten", behind a second confirm, never on
  the page header. See `docs/DECISIONS.md`, WP-34. The page they delete is the page you are on, so
  the redirect out **replaces** the history entry: a push leaves the deleted row one Zurück away,
  and the refetch there 404s into the `LoadError` panel (PGS-05).
- **seasons** — Einstellungen only, and the one delete with no undo at all.

## Undo: one row by its inverse, many rows by a journal

One row is undone by posting its old values back (`useUndoablePatch`) or by `/restore`. A change
that rewrites many rows — a transfer, a Bereich removal, a template edit or adopt with the pages it
froze — answers a `token` whose inverse sits in `undo_journal` for a day (`lib/journal.ts`;
`Journal.touch` records each written column before and after). `POST /transfer/:token/undo`
(`undoJournal`) applies it in one transaction, refused (409) once a recorded column moved — an edit
elsewhere on the row is no conflict, the undo never writes it — or a created row was edited or is
referenced since, a target page is trashed, or the result would hide content or break the task
rules (`settleTasks`).

**Across two files** both journal under one token, each side's `peer` op naming the other season; an
undo from either window applies both, the source committing first — a failure between the two
commits leaves the content in both seasons, never in neither.

## Roll-ups and tree order

A roll-up („inkl. Unterseiten", `?below=1`) spans the page, its live home subtree and every live page
also shown under a page in scope, with its subtree, deduplicated by id. `treeIndex(db)` is the one
walk, built once per request; `scope(id)` lists in **reading order** — a page under its home parent
when that parent is in scope, else at its first reference — so a referenced page appears once,
where its reader expects it. `rollupScope` and `requestScope` wrap it. Roll-ups read by
page set, never by Bereich key: keys are a page-local arrangement.

## Read side: overview and search

- **`GET /api/dashboard?page_id=&below=1`** (`lib/overview.ts`) — Statistik, Aufmerksamkeit and
  „Nächste Termine" over a page (default the root) or its roll-up, plus `cards` for its subpages.
  Counts include archived tasks (CCL-04); events compare `'localtime'` (SDL-10), without `notes`. A
  card carries only the first 600 characters of its page's `notes` (`notes_head`), for its preview,
  and `notes_cut` when there is more — the head may then end inside a construct.
- **`GET /api/search?q=`** — pages (capped per type, so one busy type cannot crowd out the rest), the
  four item kinds and Notizen; every hit carries `page_id`. LIKE with `ESCAPE` (SRV-12).

## Across seasons: „Neue Saison" and transfers

Both go through **`SeasonMatcher`** (`lib/seasonMatch.ts`), one matcher (C8): types and columns by
`key`, then name — never by name onto a type whose key another source type carries — options by
value, then label; what the target lacks it gets (a type with its template, a column, an option).
Ids are fresh; Bereich keys travel unless taken. Images a carried text names are copied by content
token (`ON CONFLICT DO NOTHING`); their URLs carry no season, so no text is rewritten, and they sit
outside every cascade, so nothing purges them.

**„Neue Saison"** (`POST /api/seasons {label, period?, setup_from?, pages_from?}`, `copySeasonData`)
takes the setup of `setup_from` (`copySetup`: types, columns, `SETUP_SETTINGS`), then the picked
pages under the new root, each under its nearest picked ancestor, with what `include` says — Termine
never, they are dated. Both are checked before the season exists; a failure after that answers 201
with `copyError`/`copyStep`, since deleting a just-made season would be worse than saying so.

**Transfers** (`POST /api/transfer {what, to: {season?, page_id, key?, index?}, mode, include?}`)
move or copy a page with its subtree, a Bereich with its rows, or an item — within the season or,
with `to.season`, into another (`transferAcross`). An item lands in `to.key`, else the primary, stored
by key; a Bereich arrives as its own; a carried page's rows are re-keyed where the target's template
names its Bereiche otherwise. **A copy gets fresh tasks** (first open status, no due date, no `erledigt_am`);
**a move keeps everything.** Across files **the target commits first**, then a move trashes the
source as one `moved-out` batch („Verschoben nach …", 30 days in the Papierkorb) — the worst case is
the content in both seasons, never in neither; a source failing late answers `token: null` with
`sourceError`.

## Task columns

Every column is a season-wide `custom_columns` row. Built-ins bind to `tasks` fields by `key`
(`ensureBuiltinColumns` inserts missing ones); customs keep values in `tasks.custom_values` by
column id and carry a random `key` for season copies. **`enabled` is the one visibility.** Status and
Titel are undeletable: the Status column's `done` option drives graying, sinking, stats and archive.
`GET /api/usage` counts every row holding an option value, trashed and archived included, and
`POST /usage/reassign` rewrites them, so retiring an option never strands one (TTU-34, RTE-06).

`custom_values` PATCH is **shape-dependent**: an object merges the named keys, a string replaces the
blob — the undo arm (`useUndoablePatch` sends the pre-edit JSON), so a new writer sending an object
asks for a merge. `TASK_ORDER` (`lib/queries.ts`) is done-last, `sort_order`, `id` and nothing else:
with no sort rule the client keeps what came back, so any key added here is a rule no user can see
or switch off (WP-32). Readers spanning several lists pass `order=due` (`TASK_ORDER_DUE`).

### Column ids and sort rules (client)

_Describes the v1 client; rewritten with the core-v2 client (M4)._

Column ids in `client/src/lib/taskSort.ts` are `key` for built-ins and `custom:<id>` for
customs — one `colId`/`customColId` pair owns both halves. The delimiter is load-bearing: the
previous `c<id>` form shared a namespace with the built-in `comment` key, which then decoded as
custom column `Number('omment')` = NaN and made that sort level compare every task equal (TTU-31).

Sort order is likewise configurable: the `task_sort` setting holds a rule hierarchy that users edit
in Settings; clicking a header is a temporary override, and an override whose column is hidden while
the table stays mounted stops being one — for the ordering and for dragging alike. `TASK_ORDER`
(`server/src/lib/queries.ts`) is `ORDER BY (t.status = ?) ASC, t.sort_order ASC, t.id ASC`, and
`rankRules` (TaskTable) measures drops against it with an empty rank list; **the two are kept in
step by comment only.** The server ranks by nothing else on purpose: the client short-circuits on an
empty rule list and keeps whatever came back, so any key the server adds is a rule no user can see
in Settings or switch off. A reader that is *not* the task table — the Archiv — passes `order=due`
(`orderParam`, `TASK_ORDER_DUE`), because a per-list ordinal is meaningless to a reader that spans
several lists.

**A rule whose column is hidden or gone does not order the table.** `activeSortRules`
(`client/src/lib/taskSort.ts`) is the one filter, used by `TaskTable` and by `TaskSortEditor`'s
label so behaviour and the „(ausgeblendet …)" suffix cannot drift. `manual` is exempt — it is
`sort_order`, not a column. The stored rule is filtered, never rewritten, so showing the column
wakes it up again; that is what makes `DEFAULT_TASK_SORT`'s change from `[status, priority, due]` to
`[status]` need **no migration** — an older season stores the long list and behaves identically,
because Priorität and Fällig ship hidden (WP-32). Since WP-59 „hidden" is per page, so the same
season-wide rule orders one project's table and not the next one's; `TaskSortEditor` resolves
against the season default and says so („sortiert nur auf Seiten, die sie zeigen").

**Grouping is one more season-wide scalar.** `task_group` („Gruppieren nach") holds a `colId` or
`''`, and `groupColumn` (`client/src/lib/taskGroups.ts`) resolves it against the page's visible
status, priority and select columns. Like a sort rule, it is inert where the column is hidden and
is never rewritten. `sectionTasks` splits the already sorted list, so the rules still order inside
a heading: the open tasks by category (every category, empty ones too), then „Ohne Angabe", then
the done ones under „Erledigt", which is folded and which an ungrouped table has too. A subtask
stays under its parent's heading, whatever its own value. The grouping column is not rendered as a
column, so a drop under another heading (on a row or on the heading) is how a task changes
category: `groupPatch`, no reorder. A subtask, which no heading speaks for, shows its own value as
a pill beside its title (`TitleBlock`). „Einrichtung übernehmen" carries the setting and maps a custom
id to the copy's (`SeasonMatcher.groupId`). The Kommentar column is not rendered as a column
either: `TitleBlock` puts the circle (done ↔ the default status), the title and the comment under
it into the Aufgabe cell; a season whose Status has no done option (legacy) gets no circle. See docs/DECISIONS.md „The task list reads like the sketch".

### Section layout (client)

_Describes the v1 client; rewritten with the core-v2 client (M4)._

Page section order is edited by `SectionArranger` and **stored per entity**: `artists.layout` and
`projects.layout` hold that page's own array as JSON text, and `NULL` means „never arranged"
(WP-25). `dashboard_layout` stays a plain setting: there is only one dashboard.

Around that column sit **two independent settings arrays per page type** (WP-31), and the
difference between them is the thing to get right:

| store | key | who writes it | who reads it |
|---|---|---|---|
| the **standard** | `artist_layout` / `project_layout` | „Als Standard für neue Seiten speichern" | every page whose column is `NULL` |
| the **saved** layout | `artist_layout_saved` / `project_layout_saved` | „Layout speichern" | only „Gespeichertes Layout anwenden", on demand |

Both are widget-free by construction: a save filters out `cs<id>`, because a widget key names a
`custom_sections` row that exists on exactly one page and would be dead weight on every other.
Only the entity's own column may hold one. All four actions live in one `LayoutMenu` in the arrange
toolbar, whose heading names the scope through `useLabel` — **appended, never fused**
(`Layout · ${label}`), since „Künstler" is renameable and „Künstlerseiten-Layout" would become
„Ensemblesseiten-Layout".

Which store a page uses is the page's business, and all of them expose the same `LayoutStore`
shape (`value` / `current()` / `refresh()` / `write()`), so `useRemoveCustomSection` prunes a
`cs<id>` without knowing where the array lives: `useEntityLayout` for artists and projects, `useSettingsArray` for
the dashboard, `useLanding` (behind a small adapter in `LandingPage`) for the landing. Since WP-45
`SectionArranger` takes that store itself — the `store` prop, or `layoutKey` for the settings
arm — because the removal undo needs `current()`, not just a write. Settings whose values are
JSON arrays must still be listed in `ARRAY_KEYS` in `server/src/routes/settings.ts` to round-trip
parsed; the entity column is **not** parsed on read, because the CRUD factory has no read
transform — use `parseEntityLayout`.

Removing a built-in section (WP-45, issue #57) writes a **tombstone** — the entry stays, flagged
`hidden: true` — so its position and width survive for the „+ Bereich" picker, and a key *absent*
from a stored layout still means „this build added a section the layout has never seen" and is
appended visible (how a new section reaches existing pages, #59). Removal is **the one undoable
layout write**: its undo arms are built on `store.current()` (`lib/layoutEntries.ts` holds the
pure helpers). Everything else — reorder, width, the whole `LayoutMenu` — stays off the undo
stack. „+ Bereich" renders outside edit mode, because the picker is the only way back to a
removed section.

Two things that removal undo has to get right, both of them invisible when it gets them wrong.
On a page that was still **following the standard**, the removal is also what gives it a layout of
its own: the tombstone can only be persisted with the array around it. Writing that array back
would restore the picture and not the state — the page would look untouched while quietly holding
a frozen copy of the standard — so the revert calls `resetToDefault()` instead and the page keeps
inheriting. Only while nothing else was arranged in between: `sameLayout` compares the store
against what the removal wrote, and an arrangement of the user's own outranks the reset. And both
arms `await store.refresh?.()` before reading, because `current()`/`owned()` read a query cache
that react-query empties `gcTime` (five minutes) after the page unmounts — a miss is
indistinguishable from a store with nothing in it, and an undo pressed from the keyboard three
screens later is exactly the case that hits it. The same `refresh()` guards the *widget* removal
`useRemoveCustomSection`, whose arms write what they read — so a cold cache there is not a refused
undo but a wrong array persisted: the whole `dashboard_layout` replaced by the one entry being
restored.

**`refresh()` is a real request** (`refetchNow`, hooks.ts), not `ensureQueryData` — that returns
whatever is cached whenever an entry exists, which is silent about what another *window* wrote,
and every implementation of `refresh()` reads and then writes back (WP-53). It can therefore
reject, and that is the wanted end: the throw lands before any write, so a failed refresh leaves
the store untouched rather than persisting a stale array over the truth.

The landing goes further, because there the blob itself is the store and `usePatchSections` writes
back a whole array: `useLanding().update(fn)` re-reads before applying `fn` and retries if the
generation moved under it, so a late reader cannot read a cold cache as „no sections" and write
that back (SHL-01/02/03 stop being a discipline), and a document delete cannot take the other
window's Bereich with it.

Since WP-46 a page declares its built-ins as **one `SectionSpec[]`** (`lib/sectionSpecs.ts`,
re-exported through `components/SectionCatalog.tsx`): spec order is the default section order for
fresh layouts, and `arrangerConfig(specs)` derives the arranger's parallel props
(`sections`/`labelKeys`/`mandatoryKeys`/`defaultHidden`/`fullWidthKeys`/`defaultWidths`) from it.
A removable spec must name its picker group — the type forbids „removable but ungroupable", so a
key can no longer silently drop out of the „+ Bereich" picker (the PGS-28 class). `defaultWidths`
lets a key arrive half-width when first appended to a stored layout; the project page's
`kontakte`/`links` pair is its user (WP-48) — two adjacent half specs reproduce the welded
section's side-by-side look on fresh pages, and every append path including the removal-redo's
`ensureEntry` writes the spec width.

Two things that look like tidiness and are not. A layout write must **publish to its query cache
before awaiting**, because most arrange mutations fire as `void write(…)` (SHL-10) — the removal
undo arms rely on the same publish through `current()`; and pruning a widget entry stays at the
delete site, where the id is known — with the extra rule that a page still following the standard
must not be written to at all, or the standard freezes onto it as an arrangement the user never
made.

## Announcements: two triggers, one card, inert by default

One shape (`Announcement` — `id`, `title`, Markdown `body`, optional `celebrate`/`version`/`date`),
two ways it fires, one renderer (`client/src/components/AnnouncementOverlay.tsx`, WP-63).

**„Was ist neu" is the client's half.** `CHANGELOG.md` is inlined into the bundle with a `?raw`
import and the running version is a build-time `define` from the **root** `package.json`
(`client/vite.config.ts` → `__APP_VERSION__`); `lib/changelog.ts` splits the file on
`^## (\d+\.\d+\.\d+)` — which is why `docs/DECISIONS.md` requires a bare version number there —
and compares with `isNewer` from `electron/updateCheck.ts`, the same answer the update card gives.
Neither the file nor the version may come from `electron-builder.yml`'s `files:` or from the
preload bridge: a repo-root entry in `files:` packs the whole repository (`check:package`), and a
bridge call does not exist in browser dev, which is where the UI is developed and where
`check:browser` drives it.

**Dated announcements are the server's half.** They come from an `announcements` array in the
registry, are hand-installed, and nothing writes them — there is no create route and no UI.
`server/src/lib/announcements.ts` is the only place that knows what a `date` means (`MM-DD`
yearly, `YYYY-MM-DD` once; due on its latest occurrence at or before `localDay()`, within
`CATCH_UP_DAYS`, and only while the stored seen-day is older than that occurrence) and it is pure,
so `client/src/lib/announcement.test.ts` reaches it from the client Vitest suite. The client has
**no date logic at all**: it asks `GET /api/announcements` and renders the answer.

Two more things the parse makes true rather than asking everyone downstream to remember. A stored
announcement **never carries `version`** — that field marks the card built from `CHANGELOG.md`, and
every client branch reads it as „release notes", including which marker gets written on confirm; an
entry with both fired on its date, confirmed as a *version*, and so came back every start while
corrupting the version marker. And a `date` naming a day its month does not have (`02-31`, `04-31`)
is **rejected, not normalised**: `Date.UTC` rolls it forward, so a typo used to fire three days late
and look like a working announcement. A yearly `02-29` is deliberately kept and falls forward to
1 March in a common year — a yearly date has to come round every year.

An `id` is an **ASCII slug** (`isAnnouncementId`) and an entry carrying anything else drops out of
the parse, because the id becomes a *property name* in the seen map. `POST /seen` looks the id up
in the stored array and writes the spelling it found there — never the one from the body — and the
write checks the shape again; an id no announcement carries is a 404 and stores nothing.

**The marker is in the registry, never in `settings`.** `announcementsSeen` sits beside
`backupDir`/`backupPrompted` in `seasons.json` for the reason WP-39 established: a value in the
season-scoped `settings` table is silently forgotten on the next season switch, and it would not
travel with a backup. `POST /api/announcements/seen` stamps the day itself from `localDay()` — a
client that could name the day could name yesterday and make a yearly announcement repeat on every
start — exactly as `tasks.erledigt_am` is stamped server-side.

**Inert is the default and it is load-bearing.** No key, no card; a first start ever initialises
the version marker silently and shows nothing. The overlay is a `z-[60]` layer mounted in
`main.tsx` inside `<ErrorBoundary>` as a sibling of `<Routes>`, so an unexpected one would
swallow every click in `check:browser` — which is why that gate asserts the silence before and
after it installs a payload of its own, and why there is deliberately **no fixture in
`server/src/demo.ts`**. It is not a `Modal` (no title bar, a canvas behind it, above the toasts at
`z-50`) but keeps `Modal`'s contract through `registerModalLayer`/`tabbables`/`topModalDepth` in
`components/fields.tsx`, so „a dialog is open" has one definition and Tab cannot walk out the back.
It registers at **`ANNOUNCEMENT_DEPTH` (1000), above every `Modal`**, because depth is how that
file decides who owns Escape and Tab and it has to agree with the z-order: the feed is a round
trip, so the card can arrive over an already-open dialog, and a layer registered underneath meant
one Escape closed both. Confirming goes through `useInvalidateAll` — the marker is registry-wide,
so a second window showing the same card has to lose it too (`lib/broadcast.ts`).

## Client contracts

_Describes the v1 client; rewritten with the core-v2 client (M4)._

Which module owns which invariant. Reach for these rather than rebuilding the behaviour.

| module | owns |
|---|---|
| `useAllTasks()` (hooks.ts) | the one `['tasks','scope-all']` query — live **and** archived. Anything that must not stop at the archive edge takes this: the subtask tree (a subtree op derived from a `scope:'live'` list strands a child past `ARCHIVE_AFTER_DAYS`) and „Fortschritt" (`done`/`total`/`pct` were wrong on the live list; „offen" was not). A new *editable* table stays on the page's live list. |
| `useGlobalColumns()` (hooks.ts) | the single `['customColumns','global']` reader. `useDoneValue()` sits on it, and so does `TaskSortEditor` — a `task_sort` rule is a season-wide setting, so only global columns can carry one. |
| `useScopedColumns(owner, enabled)` (hooks.ts) | one entity page's column set: the globals plus that page's own, already merged. Both entity pages take it rather than writing the query out, because three things have to agree at once — the scope sent, the parent id sent with it (a scoped list without one is a 400) and the globals leading the merged list. **Unfiltered** — the manager has to list a hidden column to offer it back, so visibility is applied where the table is drawn, never here. |
| `useEntityColumns(kind, row)` (hooks.ts) | that page's *visibility* half (WP-59): the parsed `task_columns` map, `setVisible(col, visible)` and `reset()`. Publishes into the `[kind, id]` cache before awaiting and latches the last intent in a ref, because the natural gesture is toggling three columns in a row and every write persists the whole map — a second toggle computed from the pre-first-toggle value undoes it (SHL-10), and so does a refetch from write *n* landing while *n+1* is out. |
| `useSettingsArray(key, parse)` (hooks.ts) | immediate-save array settings. Publishes into the `['settings']` cache **before** awaiting, so a second edit inside the round trip composes. `current()` reads the array as it is *now* — use it in any closure that runs later (an undo six seconds on). `parse` must be module-level (it is a memo dep) and must read defensively; a throw there blanks the page. **Two writes, and the choice is the cross-window story** (WP-R5): `update(fn)` is `useLanding`'s contract on this table — re-reads, applies `fn`, sends the generation it read, retries the *intent* on a 409 — while `write(next)` posts a snapshot unconditionally and stays last-writer-wins. Take `update` wherever the change is a function of the stored array; `write` only where the next array is assembled somewhere this hook cannot re-run (a controlled editor's `onChange`), which is why the arranger and `TaskSortEditor` are still on it. |
| `useLanding()` (hooks.ts) | the same contract for every `seasons.json` write, plus the one that has no Papierkorb behind it. **`update(fn)` takes a function and is the only way to write**: it re-reads the blob, applies `fn`, and sends the generation it read; the server refuses a superseded one (409) and the whole thing re-runs against what is actually stored, so a concurrent write is merged rather than destroyed and an exhausted budget is *reported* rather than lost (`lib/conflict.ts`). An array argument would defeat that — a retry can only re-apply an intent. `fn` returning `null` writes nothing (a refused drag). Two further differences from `useSettingsArray`: it **throws** rather than guarding (callers already own a catch → German toast), and the pre-await publish is skipped when the patch adds an id-less row — that publish is now cosmetic, since every write reads for itself. |
| `refetchNow(qc, key, fn)` (hooks.ts) | the one honest refresh. `ensureQueryData` hands back the cache whenever an entry exists, which says nothing about what another window wrote; this passes `staleTime: 0` and always asks. Reach for it wherever a store is read and then written back — all three `LayoutStore.refresh` implementations do. |
| `useRetention()` (hooks.ts) | „wie lange bleibt das". **No German string may state a retention threshold again.** Both constants ride on the settings response. |
| `useGuardedAction()` / `useErrorToast()` (hooks.ts) | the failure arm for any write. `guard(fallback, () => api.x(…))` returns `true` when the call resolved, so a caller can gate its success toast or dialog close on it. Wording policy lives in `client/src/lib/errors.ts`: the German sentence leads, an `ApiError`'s server text follows in parentheses; anything else goes to `console.error`. |
| `pushWithToast(entry, message)` (UndoProvider) | pairing a stack entry with its toast. Never call `push` *and* wire a toast `onAction` — doing both is TTU-13, where the toast ran `revert` behind the stack's back. `DERIVED_INVERSE_KEYS` (hooks.ts) maps a resource to the columns the server derives. |
| `useUndoableDelete()` (hooks.ts) | soft-delete + undo stack + toast, returning whether the row is actually gone. A delete endpoint that does not answer `{deleted:false}` on a no-op silently opts out of the „war bereits gelöscht" check — teach it in `nothingDeleted()`. **Deleting a row that has a page of its own passes `gone: [kind, id]`** — its keys go stale but are never refetched. Without it the blanket invalidate asks for the deleted row while its page is still mounted (the redirect is a router transition and does not commit first), the server answers 404, and the user gets an error toast next to the „gelöscht" one. |
| `lib/season.ts` | the window's season boundary: the sessionStorage pin, the response-echo adoption, the 410 recovery (`seasonGone()` → landing + relayed toast) and `switchSeason()` — **the only legal way to change seasons from the client.** Calling `api.activateSeason` directly moves the default without switching anything. `switchSeason()` yields when its own activate comes back 410: the recovery has already navigated, and a second navigation over it left the relay flag latched and the window unable to recover from any later 410 (PR50-01). `sessionStorage['auftakt-season']` has exactly one other reader, and it is in another process: `windowSeason()` in `electron/main.ts` peeks it via `executeJavaScript` to route the Datei menu's export/import. `electron/tsconfig.json` includes only `electron/*.ts`, so no typecheck spans the two spellings — **grep is the whole coupling**, and renaming the key means renaming both (PR50-10). |
| `lib/imageRef.ts` | how an image in flowing text is spelled (WP-37). The stored form is root-relative and **season-free** (`/api/images/<sha256-token>`), which is why the untouched `defaultSchema` already renders it and why a season copy rewrites nothing. `withSeasonPin`/`canonicalImageSrc` are exact inverses and the reason that holds: an `<img>` request carries no header, so the window's pin is appended when the tag is drawn and stripped when one is read back — leak it into storage and the note is wrong in every *other* season. Pure (no DOM, no `sessionStorage`, no imports) so `lib/richtext.ts` stays loadable by the headless gate and `check:unit` reaches the escaping rules. |
| `lib/textColor.ts` | how a font colour is spelled in stored text (WP-62). The mark serializes to `<span class="tc-rot">…</span>` and the sanitize schema admits that one class shape on a `span` — an enum, never a `style`, because the same text arrives from CSV imports, Notion exports and restored backups. Ids and labels here, hex values **only** in `index.css` (the picker paints its swatches with the rule it applies, so no colour is written twice); `textColor.test.ts` fails if the two drift or if a tone drops below 4.5:1 on white. Pure and DOM-free for the same reason `lib/imageRef.ts` is: both halves of the dialect import it, and one of them is loaded by the headless gate. |
| `lib/blockEscape.ts` | which line starts have to be defused before a paragraph is stored (WP-85). The serializer escapes *inline* syntax only, so a paragraph whose text merely began `+ Punkt A` was written verbatim and read back as a bullet list. `escapeBlockStarts` runs on the serialized paragraph, one backslash per line at most, and is called from exactly one place — `MdParagraph.renderMarkdown` in `lib/richtext.ts`, which is the only point where a paragraph's finished text still starts at column 0. Its docstring is the list of constructs that deliberately have **no** rule, each with the reason it cannot reach a line start. Pure and DOM-free for the same reason `lib/imageRef.ts` and `lib/textColor.ts` are: the headless gate loads the dialect, and `check:unit` reaches the rule table without a jsdom editor. |
| `lib/broadcast.ts` | cross-window signalling. **One channel object per window, for posting AND listening — the singleton IS the self-suppression**: BroadcastChannel skips delivery only to the posting object, so a second `new BroadcastChannel('auftakt')` makes a window hear its own writes and loop every invalidate. Messages are versioned pure signals, never data. `useInvalidateAll` posts; the sole listener lives in `main.tsx`, where it shares one coalesced blanket invalidate with the `backup-config-changed` bridge event (see „Windows (plural)"). |
| `lib/sectionSpecs.ts` (via `SectionCatalog.tsx`) | the section catalog: `SectionSpec[]` → `arrangerConfig` derives the arranger props, `pickerBuiltins` the „+ Bereich" rows. Spec order **is** the fresh-layout default order; a removable spec must carry its picker group (type-enforced). The derivation is pure and lives in `lib/` so `check:unit` reaches it without React; `SectionCatalog.tsx` re-exports it and holds the shared section bodies (`StatsSection`, `AttentionSection` — both computed sections say so in a hint line under the renameable heading). |
| `SectionPickerModal` | the one „Bereich hinzufügen" presentation (type rows, restore rows, name field, Enter-to-create). Persistence stays with the wrappers — `AddSectionModal` creates `custom_sections` rows, `AddLandingSectionButton` registry sections (SHL-29's split). |
| `useAnchoredPopover()` (`lib/popover.ts`) | any new popover: anchor rect, flip-above, clamp, height cap, close on scroll/resize, Escape — but a layout reflow that moves the anchor with no scroll behind it **repositions** the menu rather than closing it (a `ResizeObserver` on the anchor and its scroll ancestors, #176). Escape is a **capture-phase window listener, not a React `onKeyDown`** — a popover opened by a click has no focus inside its menu. Its menu renders at **`POPOVER_LAYER` (`z-[55]`)**, above the toast — see „Other client conventions". |
| `useRovingFocus()` / `rovingItem()` (`lib/rovingFocus.ts`) | any group of equivalent buttons drawn as one control — pills, emoji presets, picker rows, colour swatches. One tab stop (the *selected* item, or the first), arrows move focus, picking stays with the button. Put the container on the group and nothing else: a text field inside it would lose its ←/→. `Modal`'s `tabbables()` drops the rest by the `tabIndex >= 0` filter it already had. A ▲▼ pair is the same reading with ↑/↓ *performing* the move (`ReorderArrows`). |
| `InlineInput` + `useCommitOnUnmount` (hooks.ts) | click-to-edit that commits on blur. React delegates focus events at the root, so a detached node never reaches `onBlur`. `useCommitOnUnmount`'s `active` argument is load-bearing: a constant `true` makes StrictMode's mount-time cleanup fire the commit while the editor is still open. Pick an `EmptyPolicy` (`ignore`/`clear`/`raw`) explicitly. **Every** inline editor in the task table goes through it, dates included (`type="date"`), which is what makes „a half-typed picker commits nothing" one rule rather than five: `validity.badInput`, not the empty string, is what says the draft is incomplete (WP-43). |
| `normalizeUrl` (`lib/url.ts`) | URL shaping at the **storage and render** boundaries, never inside `openExternal` — `normalizeUrl('/foo')` yields `https:///foo`, which the allowlist would then accept. `openExternal`'s protocol allowlist stays the one place that decides what may open. |
| `ExternalLink` / `EXTERNAL_LINK_CLASS` (ui.tsx) | the anchor contract; `linkify`, `MdLink` and `MdLinkText` all render through it. |
| `Spinner` / `ProgressBar` (ui.tsx) | the two „etwas läuft" primitives, split by whether the end is known. `ProgressBar` clamps `pct` itself (both callers compute it — a „Fortschritt" over 0 tasks, an electron-updater `percent` that overshoots on the last chunk) and takes `null` as a third state: running, total unknown, drawn as an *empty* pulsing track. A filled bar with no number beside it reads as „fertig". It was a private copy inside `TaskStatChips` until the update download wanted a third one (WP-60). |
| `parentJoins(alias)` / `parentLive(alias)` (`server/src/lib/queries.ts`) | the soft-deleted-parent filter shared by `listTasks`, `listEvents` and global search. Any new query over a table hanging off a project/artist wants both, or it returns rows no list view shows. A single-FK child takes `crudRouter`'s `parent` option instead; a count that is *not* a row list (`seasonStats`) spells the same `EXISTS` out by hand. |
| `Settings` vs `WritableSettings` (`api/types.ts`) | the read-only seam. A server constant spliced into the response and *not* added to `WritableSettings` is unwritable by construction — that is how `archive_after_days`/`purge_after_days` reach the client. |

### Other client conventions

_Describes the v1 client; rewritten with the core-v2 client (M4)._

- One `api` object (`client/src/api/client.ts`) wraps all fetches; components never call `fetch`
  directly. `client/src/api/types.ts` mirrors the server row shapes.
- Writes call `useInvalidateAll()` — the dataset is small and local, so blanket invalidation is
  intentional, not an oversight. It also broadcasts the invalidate to every other window; a write
  path that bypasses the hook opts out of cross-window freshness, which is the second reason to
  stay on it. `refetchOnWindowFocus` is the backstop, wired to real `focus` events because
  `visibilitychange` never fires between two visible Electron windows.
- The error boundary is **app-wide, not per-section**: a throw in one widget takes the whole page
  to the German fallback panel.
- **Overlay layers, top → bottom**, decided once so a transient notification never outranks a menu
  the user is actively choosing from (#175): boot splash (`z-index:9999`, `index.html`) › the
  announcement overlay (`z-[60]`) › **popover menus (`POPOVER_LAYER` = `z-[55]`, `lib/popover.ts`,
  applied to every dropdown — the four `useAnchoredPopover` menus, the season switcher and the
  editor's emoji dropdown)** › the toast stack (`z-50`, `Toast.tsx`) › `Modal` (`z-40`,
  `fields.tsx`) › a menu's click-away backdrop (`z-30`) › the sticky header (`z-20`). The backdrop
  stays *below* the toast on purpose: a click on a live toast must fire its „Rückgängig", never be
  eaten as a menu-dismiss. This is the *visual* order; the keyboard/Escape order is a separate token
  (`ANNOUNCEMENT_DEPTH`/`topModalDepth`, `fields.tsx`) that has to agree with it — toasts are not in
  it, which is what let one overlap an open menu in the first place.
- **UI strings are German.** Match the surrounding language in labels, toasts, dialogs and menu
  items; code identifiers and comments are English, except domain fields that are German in the
  schema (`saison`, `erledigt_am`, `priority` values `hoch`/`mittel`/`niedrig`).

## Windows (plural)

N `BrowserWindow`s over the one in-process server, each pinned to its own season.
`createWindow()` (`electron/main.ts`) is the only constructor — the `setWindowOpenHandler` deny
stays, since a child window would not inherit the preload. Secondary windows cascade off the
focused one and load with `?noboot` (they skip the boot gesture; the flag lives in the search
component, where HashRouter never looks). Placement is `electron/cascade.ts`, kept pure so
`check:unit` can drive it: the window size is **fitted to the work area** first — 1440×900 on a
1440×875 laptop panel leaves zero pixels to offset into — and the wrap **advances** through the
anchors that fit instead of resetting to one, which is what made every Cmd+N past the second
land on the same pixel (PR50-06). New windows open unpinned and adopt the registry
default from the first response echo — `switchSeason()` moves that default, so Cmd+N opens the
last-switched season, not necessarily the opener's.

**The Dock is macOS's second way to ask for a window** (WP-67). `app.dock?.setMenu` — set beside
`Menu.setApplicationMenu`, before the first window exists, and typed `Dock | undefined` so the
optional call *is* the platform branch — puts „Neues Fenster" in the icon's context menu: the same
label and the same argument-less `createWindow()` that Cmd+N and `second-instance` already call.
Clicking the icon runs `activatePlan()` (`electron/activate.ts`, pure, so `check:unit` can drive
the branch matrix that no launch here ever will): nothing live left → open a window; a window
already on screen → do nothing, the convention Finder and Safari follow, because minimizing the
other one was deliberate; everything minimized → `restore()` all of them. That last branch is the
fix: on a Dock click one window comes back with no help from the app, and with two minimized the
second was reachable only from the Fenster menu or Exposé. **What restores that one is left
unnamed on purpose** — the app can observe neither which part of macOS does it nor exactly when —
and nothing depends on it, because the plan is computed on the state at the moment of the click,
which a probe measured as still fully minimized; macOS' own restore first showed up in the next
sample, 657 ms later.
Which window ends up frontmost afterwards is macOS's; the guarantee is only that none is left in
the Dock.

**Which of those three the click is, is read off the windows** — never from the `hasVisibleWindows`
the `activate` event carries (WP-67b). On Electron 43.3.0 / macOS 15.6 that flag is `true` while
*every* window is minimized, so the version of this handler that trusted it never reached the
branch it had just been given, and the reported bug survived its own fix. „On screen" is therefore
`some(w => !w.isMinimized())` over the live windows. `isMinimized()` and not `isVisible()`, which
settles Cmd+H as well: a window hidden without being minimized counts as on screen, so unhiding the
app brings back what was up and leaves what was in the Dock in the Dock.

**The cross-window behaviour has a gate**, `npm run check:browser` (WP-R6): the season switch
staying window-local, a UI write reaching the other window while a `curl` write deliberately does
not, the 410 recovery of a window whose season was deleted out of band, and the focus refetch that
backs all of it — asserted on the *second* focus, since #54's failure mode was silence. Windows
are pages in one `BrowserContext` there, which is the Electron shape: BroadcastChannel is
partitioned per context, season pins live in per-page `sessionStorage`.

`WINDOW_PREFERRED` (1440×900) and `WINDOW_MINIMUM` (624×560) live in `cascade.ts` rather than
`main.ts`, because the only thing that ever checks them is `cascade.test.ts`, which cannot import
`main.ts` — `electron/tsconfig.json` is `include: ["*.ts"]` and `main.ts` imports `electron`. The
minimum is a **window** size, not a viewport: `useContentSize` is false, so the frame comes off
before the renderer sees anything (a customer's boot log shows a 1440-wide window reporting
`innerWidth: 1426` on Windows 11, and macOS takes nothing off the sides). That difference is why
it is 624 and not 640 — 640 is exactly Tailwind's `sm:` breakpoint, and a floor that lands on it
would give the *same* window a two-column layout on one platform and one column on the other.

**The first window of a launch may come from disk** (`electron/windowBounds.ts`, WP-55): the
first window of a launch — and only it — writes `getNormalBounds()` plus its maximized flag to
`window-bounds.json` in `userData` on `close`, and the first window of the next launch reopens
there. Secondary windows never write, because their position is a cascade offset off whatever was
focused: letting them save it walked the remembered rectangle +28/+28 down the screen on every
launch that quit with two windows open. Secondary windows always cascade on the way in too —
restoring more than one would have to decide which season goes where, which is not something
bounds know. `usableBounds()` is the pure half and the one that is
tested: it refuses a rectangle that no longer overlaps any attached work area, because bounds
saved on an external monitor otherwise restore a window onto coordinates that no longer exist,
and the symptom the user reports is that the app does not start. The file sits beside
`app-log.jsonl` and deliberately **not** in `seasons.json` — the registry is exported, imported
and backed up, and one machine's monitor layout has no business travelling inside another's data.

**Main never reloads a window to refresh it.** The one thing main knows and the renderers do not
— the registry-wide backup folder changed, from any window's picker, the Datei menu or the
first-launch prompt — travels as `backup-config-changed` (`electron/preload.ts` →
`onBackupConfigChanged`). WP-54's diagnostics pair (`get-diagnostics`, `save-diagnostics`) is
`invoke`/`handle` like everything else, because everything else starts in a renderer. A reload
would be the one path in the app that destroys another window's unsaved editor drafts, which have
no `beforeunload` behind them (PR50-05).

**There are exactly two `webContents.send` channels, and they are opposites in both halves.**
`backup-config-changed` goes to **every** window and carries **nothing** — a pure signal, like the
broadcast messages, answered with the same coalesced blanket invalidate; a renderer refetches
rather than being told a value, which is what keeps main out of the business of knowing what the
UI shows. `update-download-progress` (WP-60) goes to the **one** window that started the download
— main derives it from the `install-update` invoke's `event.sender`, and the other windows' update
cards are not in that state — and it carries **a value**, the percentage. That is the whole reason
it exists: electron-updater's progress lives in the main process and nowhere else, so „refetch
instead" has nothing to refetch from. A third channel should have to argue against both of those
sentences before it is added; the payload one is the load-bearing half. The channel name is
spelt out twice (`electron/updater.ts`, `electron/preload.ts`) because preload is its own esbuild
bundle and must not import `electron-updater` — grep is the coupling, as it is for
`backup-config-changed` and for `auftakt-season`.

The rest of the update path is deliberately *not* on that channel. The download's own failures
settle the `install-update` promise instead: `downloadUpdate()` alone leaves some of them pending
(electron-updater reports them through `error`), so the download is raced against `error` and
`update-downloaded`, and a failure reaches the user as the same German dialog a failed check
already used. And the gap after `quitAndInstall(true, true)` — NSIS running silently while a
virus scanner takes a minute or more over the fresh `.exe`, with no window left anywhere — is
**not reachable by any progress bar at all**. It is answered before it starts, in the restart
dialog, which names the three steps and the wait. `isSilent = false` would buy NSIS's own progress
window at the price of extra clicks and was rejected.

Two consequences of `autoUpdater` being a **process-wide singleton while windows are not**.
First, both update dialogs are parented like every other dialog in the app — `alive`/`messageBox`/
`saveDialog`/`openDialog` moved out of `main.ts` into **`electron/dialogs.ts`** for it, since
`main.ts` imports `updater.ts` and could not share them the other way. Unparented, a Windows
dialog is modal to nothing and can sit *behind* the window (PR50-14), which on this path means a
card apparently frozen at 100 % with the explanation hidden on another z-order — the failure the
package exists to remove. Second, `downloadInFlight` stops a *second* window touching the
singleton mid-download: `checkForUpdates()` emits `error` on the same emitter the download's
failure arm listens to (so window B's offline check would abort window A's download) and rewrites
the `updateInfoAndProvider` that download reads. While one runs, a check answers from the cache —
it could not be news anyway — and a second install offers a German „wird bereits heruntergeladen"
instead of racing.

`get-diagnostics` takes **no argument**: main derives `app-log.jsonl`'s path from
`app.getPath('userData')` and hands the renderer finished summary text plus a path it may only
display. A path *from* the renderer would be a filesystem call pointed anywhere on the machine —
the same hole the scheme allowlist closes for `openExternal` (X-02).

`save-diagnostics` is the exception, and it exists because a `mailto:` cannot carry an attachment
(see `docs/DECISIONS.md`): it writes the log plus the machine's details to the desktop so the
customer has one named file to attach — under two headings since WP-69f, „Startprotokoll" with
every boot line in it and „Laufzeitprotokoll" with the tail of the runtime ones, because one
count over a file holding both kinds named neither of them. Writing is now *all* it does — it revealed the file in the
Finder until WP-66, and nothing on the feedback path opens a window the customer did not ask for
any more, `shell.showItemInFolder` appearing nowhere in the app. It takes two arguments and trusts
neither. The
report body is capped like the boot payload is, and the file name comes from the mail's own
reference — validated by `isBundleRef` in `electron/diagnostics.ts` against `AF-` plus ten digits,
an alphabet in which no separator, no `..` and no drive letter can be spelt. The renderer picks a
*name*; main still picks the directory — and the suffix, when a bundle of that name is already
lying on the desktop, returning the name it actually wrote so the mail can carry that one. So the
rule above is narrowed rather than dropped. That
validator is deliberately **not** imported from the client module that generates refs — main
checking with the renderer's own checker is not checking.

The startup chores are memoized, so N
`boot-settled` calls are one run; `window-all-closed` only fires when the last window closes, so
the quit grace is window-count-agnostic; a second app launch opens a new window
(`second-instance`). The single-instance lock stays — two *processes* would race the port and
corrupt WAL sidecars on import.

## The app log: one file, two kinds of line

`electron/appLog.ts` owns `app-log.jsonl` in userData — the packaged app's only landing place for
evidence, holding both the boot reports (one line per settle, WP-61) and the runtime lines WP-69
added: a crash, a 500, a failed update, a React render error. The server runs in-process and a
Finder-launched app has no stdio, so packaged main tees `console.error`/`console.warn` into the
log before `startServer()`'s import; `console.log` deliberately is not teed. The legacy
`boot-log.jsonl` is renamed onto the new name once by `migrateBootLog` — a rename, not a merge, so
cross-version boot history survives the update.

**`src` is the discriminator, and boot lines never carry it.** A boot report keeps its exact WP-61
shape `{v, …report, at, app}` because `scripts/check-boot.mjs` and the cross-version analysis read
it field by field; a runtime line is `{v:1, …entry, at, app, src}` with `src: 'main' | 'renderer'`
(the in-process server's lines arrive through the tee as `main`). Every reader splits on
`'src' in line` and nothing has to guess.

Writes go through `appendAndRotate`: append, and past `APP_LOG_MAX_BYTES` (512 KB) rewrite the
tail down to `APP_LOG_KEEP_LINES`/`APP_LOG_KEEP_BYTES`. The renderer is the untrusted side, so a
line is bounded twice — per field (`event ≤ 64`, `msg ≤ 500`, `stack ≤ 3000`) and whole
(`BOOT_REPORT_MAX_CHARS` / `APP_LOG_EVENT_MAX_CHARS`, 4 KB each); `check:boot` reads the boot cap
out of this file rather than duplicating it. Like `backup.ts`, the module imports nothing from
`electron` and never reads anything it was not handed — no environment, no user name, no path
lookups — which keeps it testable from `check:unit` and keeps the diagnostics bundle's
no-personal-data promise checkable.

`electron/diagnostics.ts` prints the file into the customer bundle (`Auftakt-Diagnose-AF-….txt`,
written to the desktop; the customer mails it themselves, nothing opens): boot lines under
„Startprotokoll", the runtime tail under „Laufzeitprotokoll" — one file, split at print time. The
full shape of the decision — one file not two, the tee not a logger module, `uncaughtException`
exits, no minidumps — is `docs/DECISIONS.md` „One log file, and a crash writes its own bundle".

## Packaging

`scripts/build.mjs` esbuilds the server to one ESM file (no externals — SQLite is `node:sqlite`,
built into Electron's Node, so the app carries no native module) and main/preload to CJS. Installers are
built in CI, not locally: pushing a `v*` tag runs `.github/workflows/build.yml`, which builds the
macOS `.dmg` and Windows NSIS installer, attaches build provenance (public repos only — the step
is gated on `!github.event.repository.private`), and publishes a release.
Shipping = bump the root `package.json` version, commit, then tag.

The app is not Apple-signed (only ad-hoc signed via `scripts/afterSign.cjs`), which is why the
README documents the `xattr -dr com.apple.quarantine` step.

Icons are generated from `logo.svg` by `npm run icons` (`scripts/icons.mjs`, needs `rsvg-convert`;
the `.icns` step additionally needs macOS `iconutil` and is skipped elsewhere). It writes
`build/icon.icns`, `build/icon.ico`, `build/icon.png` and copies the master to
`client/public/favicon.svg` — all four are committed, and `.gitignore` whitelists the three under
`build/`. `electron-builder.yml` names `mac.icon` and `win.icon` explicitly rather than relying on
the `buildResources` convention.

The two raster targets are **not** the same artwork scaled. macOS gets an 824×824 squircle centred
in 1024, which is Apple's grid — a full-bleed tile renders visibly larger and squarer than every
neighbour in the dock. Windows masks nothing, so there the plate is the icon: full bleed, carrying
the master's own corner radius. Both containers hold one bitmap per size and each is drawn for its
own pixel count: below ~48 px the silhouette's hairline detail (locks of hair, the collar, the
lapel) falls under a pixel and averages into grey, so `dilationFor` grows the outline by a fraction
of a pixel to keep it as ink. That does not make 16 px legible — the artwork is far too detailed —
it makes it clean rather than muddy. Before this script Windows had no `.ico` at all and
electron-builder derived every entry, 16 px included, by downsampling the single 1024 PNG.

Do not ship `logo-cutout.svg` as the app icon — its silhouette is a transparent knockout, so the
dock wallpaper shows through the figure.
