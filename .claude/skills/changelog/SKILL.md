---
name: changelog
description: Write the user-facing German changelog entry for an Auftakt version — decide what a festival user would actually notice in the commit range, write it as one short entry in CHANGELOG.md, and put it on the GitHub release before that release is published. Use when the user wants a changelog, release notes, a what's-new text, wants to know what changed in a version, or wants an entry rewritten because it reads like a commit log. The release skill calls this at step 2 and again at step 5.5; "write the changelog" on its own is this skill without the rest of the release.
---

# Changelog

Someone who runs a festival office opened Auftakt after an update, and something looks
different. This entry is the only text that tells them why. They read it once, in about
twenty seconds, standing up — and eventually in a popup on the first launch of a new
version. That card *does* scroll (`max-h-[calc(100vh-6rem)]`, `overflow-y-auto`), so nothing is
ever clipped — but a reader who has to scroll has already stopped reading, which amounts to the
same discipline.

**A reader can land on several entries at once.** Someone on 0.11.0 who updates after 0.12.1
shipped gets one card carrying *both*, each under its own `### heading`, newest first
(`changelogSince`). So every entry has to stay short on its own account: five skipped versions
are five stacked entries, and the `Außerdem` folds are what keep that readable.

**It is not a commit log with nicer words.** The commits are already written, in English,
for the person maintaining the code. This is a second, separate act of writing for a
different reader, and almost everything in the range does not survive into it.

**`reference/worked-example-0.12.0.md` is the ground truth.** It carries a full reduction —
26 commits in, three bullets out — with the bucket decision for every one of them, the five
rounds of correction it took, and the final entry. Read it before writing; where it and this
file disagree, it wins.

## Andre approves it — rendered, not as markdown

**Never commit a changelog entry, and never write a release body, without Andre having seen it
and answered.** This is a stop, not a review step to drive through.

He asked for this on 2026-08-27, after a 0.12.0 entry went in unseen, was tagged, and then read
far too long on screen — while obeying every cap under „Length" below. The caps are not the test.
„Read once, in about twenty seconds, standing up" is, and sentences of 25–40 words fail it however
few of them there are.

Show him a **rendered screenshot of the real card**, not the markdown. The popup is where this
text lives, and its length, its line breaks and how much of the card the `Außerdem` line eats are
only visible there.

### Rendering the card

`APP_VERSION` is injected from the root `package.json` at build time (`client/vite.config.ts:29`)
and `CHANGELOG.md` is imported `?raw` (`CHANGELOG_MD` in `client/src/lib/changelog.ts`), so both must already be
in place. The order is: **bump → write the entry → render → show → revise → then commit.**

**The trap that makes the card invisible.** `changelogAnnouncement` returns `null` when the seen
version is `null` — a first start is deliberately greeted with nothing (`changelogAnnouncement` in `lib/changelog.ts`)
— and the `version === null` effect in `AnnouncementOverlay.tsx` then *silently* records the current version. A fresh `.demo` has
no seen version, so without the patch below you get no card and no error, and the same is true of
any real installation that has never confirmed one.

```bash
npm run demo                      # rebuilds .demo, starts :5317 / :4317
# with it running — the server re-reads the registry per request, so no restart:
python3 -c "import json,io; p='.demo/seasons.json'; d=json.load(io.open(p)); \
  d['announcementsSeen']={'version':'<the previous version>'}; \
  io.open(p,'w').write(json.dumps(d,ensure_ascii=False,indent=2))"
curl -s localhost:4317/api/announcements   # must name the previous version, not null
```

Then drive `http://localhost:5317/#/` with the shared Playwright runtime
(`~/.claude/tools/playwright/node_modules` — never install one, see CLAUDE.md), wait ~3 s, and
screenshot `.fixed.inset-0` last. Stop the stack **by process, not by port**.

Give Andre the **absolute** path to the PNG.

## The reader

**Assume they are impatient and skim.** They are not studying this; they glance at it and
want it gone. So surface only what is important *and only what actually concerns them* — a change
they cannot act on and would never notice is noise, however much work it was. Andre's rule
(2026-08-27): three bullets that name a thing in the app, and everything else folded away.

They know the app's vocabulary, because they use it daily: Künstler, Projekt, Saison,
Termin, Aufgabe, Unteraufgabe, Papierkorb, Übersicht, Einstellungen.

They do not know — and must never be asked to care — what a work package, a lockfile, a
type check, `better-sqlite3` or Electron is. A sentence that only makes sense after an
explanation of how the app is built has failed, however much work it describes.

## The three buckets

Take the commit range and ask of every commit exactly one question:

> Would they notice this while doing their work, without being told to look?

**Bucket 1 — a bullet.** They can see it, click it, or it changes what the app does with
their data. New capability, changed behaviour, a bug they could plausibly have hit.

**Bucket 2 — the `Außerdem` line.** Real fixes and speed-ups they would only notice as an
absence: something that used to be slow, or broke rarely, or looked slightly wrong. These
are never enumerated. They get one collective sentence at the end, and that is the whole
point of the line — it acknowledges the work without spending the reader's attention on it.

**Bucket 3 — silence.** Refactors, type changes, CI, test gates, dependency bumps, README
and documentation, internal renames. These do not appear at all, not even in `Außerdem`.

Also bucket 3, always: **the `Release X.Y.Z` bump PR itself.** GitHub's generated notes
list it every single time, and it says nothing to anybody.

The test that settles most arguments:

> **If you have to explain how the app works internally before the benefit makes sense, it
> is bucket 3.**

„Die Aufgaben-Tabelle rendert jetzt über einen gemeinsamen Spalten-Descriptor" is bucket 3
no matter how large the change was. Effort spent is not the measure; noticing is.

One exception runs the other way: **a security fix jumps from 3 to 1.** If a user's data
was at risk, say so plainly, even though nothing looks different afterwards.

## Length

A popup is read standing up, by someone who is skimming. These are caps, and they are
generous — an entry that merely clears them can still be far too long:

- **No headline sentence.** Go straight to the bullets. It was tried and dropped on 2026-08-27:
  a summary line is the first thing a skimmer's eye slides past, and it tempts you into a
  figure of speech („die Sackgassen") that a festival office has no reason to decode.
- **Three bullets, not five.** Three is the working number. If a fourth is fighting for a place,
  it belongs in `Außerdem`.
- **Each bullet is two lines.** One emoji, then a bold lead-in naming the thing *in the app*
  („Druckansicht verbessert“, „Farbiger Text“, „Feedback senden“) — then a **newline**, then one
  line of description. The bold lines form a column the eye can scan on its own, which is the
  whole point of the shape.
- **That description must not wrap.** It is the one measurable rule here — see „Checking the
  one-line rule“ below. The card was widened to 38rem for it, so the budget is **~78 characters**
  at full width; below a ~660 px viewport a line that long wraps anyway, so **~45 holds
  everywhere** and is the better target when the sentence allows it.
- **Say what broke and that it is fixed**, not a benefit slogan.
- **`Außerdem` is a `<details>` fold**, not a line — see the template below. Three short items,
  **no emoji inside**, the last one „Weitere kleine Verbesserungen.“

A patch release is often nothing but the `Außerdem` fold. That is a correct entry, not a lazy
one; a short entry tells the reader the truth, which is that they can get back to work.

## Voice

Write what the user can now do, not what was built:

| no | yes |
|---|---|
| Farb-Attribut für Aufgaben ergänzt | Aufgaben lassen sich einfärben |
| Rendering der erledigten Zeilen vereinheitlicht | Erledigtes ist in der ganzen Zeile ausgegraut |
| Spalten-Konfiguration pro Kontext eingeführt | Jede Seite zeigt die Spalten, die dort zählen |

- **German, present tense, active, and „du".** The app already says „Du hast die neueste
  Version" (`client/src/pages/SettingsPage.tsx`), so the changelog says du. Never „Sie".
- **Use the app's own nouns**, capitalised the way the UI capitalises them. A noun that
  appears in no menu and on no page needs replacing with one that does.
- **Vivid means specific, not loud.** „Der Papierkorb hält Gelöschtes 30 Tage" beats
  „verbesserte Wiederherstellung". Concrete numbers, real place names in the app, the
  actual gesture. No „endlich", no „deutlich verbessert", no exclamation marks.
- **One emoji per bullet, on the lead-in, and nowhere else.** Reversed on 2026-08-27 — this
  rule said „no emoji“. It gives the skimming eye an anchor per line, and unlike a `tc-` colour
  it survives GitHub’s sanitizer, so the card and the release page still read as one document.
  Nothing inside the `Außerdem` fold: that half is meant to recede.
- **Fix typos, always — including in an entry copied forward.** A migrated or reused entry
  earns the same proofread as a new one; a spelling error in committed prose is still one the
  moment it ships. Denglisch the app already uses („Listen item") is not a typo — leave it.
  (Andre, 2026-08-29, migrating the never-shipped 0.12.0 entry to 0.12.1: „funktionert" fixed.)
- **Never appears:** WP-, PR- or issue numbers, file names, SHAs, library names and
  versions, or „Refactor" / „Bugfix" / „Performance" as a bullet heading.

  The one door left open is a library that *is* the release: „Electron 33 → 43" earned its
  line in v0.6.0 because catching up ten major versions was the entire point of that
  version. That is rare. If the library is not the headline, it is not in the entry.

## Worked examples

**The full one is `reference/worked-example-0.12.0.md`** — 26 commits reduced to three bullets,
every bucket decision shown, and the five rounds of correction the first draft needed. Nothing
below replaces reading it.

Older commits, for the bucket call alone (their *wording* predates the current shape — take the
bucket, not the prose):

| commit subject | bucket | why |
|---|---|---|
| `Strike and grey out every cell of a done task, not just its title (WP-58)` | 1 | they see it on every done row |
| `Let every page decide which task columns it shows (WP-59)` | 1 | changes what each page shows them |
| `Replace the live DB atomically on import (DBW-04)` | 1 | their data was at risk — a safety fix is always a bullet |
| `Give the print sheet a way back and save it as a PDF (WP-71)` | 1 | a dead end they reported hitting |
| `Put the caret where the note was clicked (WP-56)` | 2 | an annoyance, not a capability |
| `Wait out a slow server start instead of exiting at ten seconds (WP-72)` | 2 | 762 lines, fixed a real dead launch — and still bucket 2, because it fires on one start after one update. **Effort is not the measure** |
| `Give every dialog the capitalised name in its title bar (WP-73)` | 3 | „auftakt“ vs „Auftakt“ in a title bar; nobody ever acted differently |
| `Give the packaged app a runtime log and crash capture (WP-69)` | 3 | invisible; it serves diagnosis, not the reader |
| `Clear the nanoid advisory in the client lockfile` | 3 | — |
| `Rewrite the README for the people who install it (WP-R7)` | 3 | the README is not the app |
| `Release 0.9.2` | 3 | always |


## Writing one

1. **Read the range.** `git log --oneline <last-tag>..HEAD`, then read the bodies of
   anything you cannot classify from the subject alone — the commit bodies in this repo
   are long and say what was wrong, which is usually enough to decide the bucket.
2. **Classify every commit** into 1, 2 or 3 before writing a word. Most of the range will
   be 3. That is expected and correct.
3. **Write the bullets first, then the headline.** The headline is easier once you can see
   what the version turned out to be about — and if no bullet stands out enough to name it,
   the headline should say that honestly („Diese Version bringt keine neuen Funktionen.",
   as v0.6.0 did).
4. **Cut.** Five bullets maximum, one sentence each. Read it aloud once; anything that
   makes you explain a mechanism goes to bucket 2 or 3. Then cut again: the caps are a
   ceiling, not a target, and a 30-word headline clears the cap and still fails the reader.
5. **Render it and show Andre.** See the section at the top — the screenshot of the card is
   what he approves, and nothing is committed before he has answered.

## Where it goes

### `CHANGELOG.md`, at the repository root

Committed, German, newest version first. One entry per released version:

````markdown
## 0.12.0 — 27. August 2026

- 🖨️ **Druckansicht verbessert**
  Man kam nicht mehr aus der Ansicht heraus — das ist behoben.
- 🎨 **Farbiger Text**
  Textfarben sind im Menü nun besser zu erkennen.
- 💬 **Feedback senden**
  Zum Feedback senden braucht es jetzt nur noch zwei Klicks in den Einstellungen.

<details>
<summary>Außerdem</summary>

- Der App-Start ist insgesamt flüssiger.
- Weitere kleine Verbesserungen.

</details>
````

That is the real 0.12.0 entry, agreed line by line against the rendered card —
`reference/worked-example-0.12.0.md` shows the 26 commits it came from and every round it took.

**The character after each emoji is an en space (U+2002), not a plain space.** HTML collapses a
run of ordinary spaces, so typing two does nothing; the CSS gutter is tuned to this exact
character, and swapping it back breaks the alignment silently.

**The fold needs no code change.** `details` and `summary` are already in rehype-sanitize’s GitHub
default `tagNames`, which `lib/markdownPipeline.ts` extends rather than replaces, and `rehypeRaw`
parses the raw HTML ahead of it. **The blank line after `<summary>` is required**: without it
CommonMark keeps swallowing the block and the bullets never become a list.

### The card’s layout is CSS, and already shipped

Under `.announcement-body` in `client/src/index.css`, plus the card width in
`AnnouncementOverlay.tsx`. All of it applies to every future entry — never restate any of it in
the Markdown, and never reach for a `<span class="tc-…">` (the sanitizer admits only that one
class shape, GitHub strips it anyway, and coloured lead-ins were tried and rejected).

| what | rule |
|---|---|
| the emoji **is** the bullet | `> ul { list-style: none; padding-left: 1.69em }` + `> li { text-indent: -1.69em }` — a hanging indent, so only the first line is pulled out and the description lands under the lead-in |
| the description steps down | `> li { font-size: 0.86rem }`, `> li > strong { font-size: 0.95rem }` — both in `rem` so they do not compound |
| version headings | `h3` centred between two rules — see „More than one entry" below |
| the fold recedes | `details { color: #6e6e6e; font-size: 0.9rem }` (5.10:1 on white) |
| „Außerdem" is hard left | `summary { list-style: none }` + `summary::after` for the arrow — the native triangle is a marker whose width and side the page cannot set |
| the fold’s items nest | `details ul { padding-left: 1.25rem }`, `details li::marker { content: "– " }` |
| card width | `w-[min(38rem,100%)]` in `AnnouncementOverlay.tsx` — raised from 32.5rem so a ~79-character line fits |

**`rem`, not `em`, wherever two elements have to share a column.** The fold sits at `0.9rem` and
the entries at `0.86rem`, so an `em` gutter computes to two different pixel widths and the columns
drift. The entries’ own indent is the exception and stays in `em`: it tracks the emoji and the en
space, which scale with it.

### More than one entry

Someone who skipped a release gets one card carrying every entry above their marker, newest first,
each under a `### heading` (`changelogSince`). The headings are **centred between two rules**
rather than merely small and grey — the fold below is also small, grey and left-aligned, and two
quiet grey lines meaning different things read as the same thing. So every entry has to stay short
on its own account: five skipped versions are five stacked entries.


### Checking the one-line rule

The description under each bold lead-in must not wrap. Measure it — do not eyeball it. With the
card on screen (see „Rendering the card“ above), take a DOM `Range` from after each `<br>` to the
end of its `<li>` and assert `getClientRects().length === 1`:

```js
const r = document.createRange();
r.setStartAfter(li.querySelector('br'));
r.setEndAfter(li.lastChild);
r.getClientRects().length   // 1 = one line
```

Run it at **1400 and 820 px**, which is where the card is at full width. Measured budget at
38rem/0.86rem: **~78 characters fits, and the wrap threshold is a ~660 px viewport.**

**Below ~660 px a long line wraps, and that is accepted.** The app’s smallest window is around
546 DIP (the half-screen case `cascade.test.ts` pins), so on a half-screen split the longest
description goes to two lines. Nothing breaks and the alignment holds. Shorter is still better —
at ~45 characters it holds at every width the app allows — but the budget is not a hard gate.

### The GitHub release body

The same entry, plus the two things a release page needs and the file does not.

Compose it as: the `CHANGELOG.md` entry (without its `## X.Y.Z` heading — the release title
carries that), then `## Download`, then the compare link. Give the release a real title in
the v0.6.0 style rather than the bare tag:

```bash
gh release edit vX.Y.Z --title "Auftakt X.Y.Z — <headline>" --notes-file <file>
```

The `## Download` block is boilerplate; only the version numbers change:

````markdown
## Download

- **macOS (Apple Silicon):** `Auftakt-X.Y.Z-arm64.dmg` — nach dem Download einmalig
  `xattr -dr com.apple.quarantine /Applications/Auftakt.app` ausführen, siehe README.
  Für Intel-Macs gibt es keinen Build.
- **Windows:** `Auftakt-Setup-X.Y.Z.exe` — SmartScreen meldet einen unbekannten
  Herausgeber, da der Installer nicht signiert ist.

Beide Installer wurden von GitHub Actions aus diesem Quellcode gebaut. Prüfen:

```bash
gh attestation verify Auftakt-X.Y.Z-arm64.dmg --repo andrewendlinger/auftakt
```

**Full Changelog**: https://github.com/andrewendlinger/auftakt/compare/vA.B.C...vX.Y.Z
````

**The Download block never goes into `CHANGELOG.md`.** The file answers „was hat sich
geändert"; the release page additionally answers „wie installiere ich das". Keeping the
`xattr` and SmartScreen paragraphs out of the file is what keeps the popup readable.

## Traps

- **`generate_release_notes: true` stays in `.github/workflows/build.yml`.** It is tempting
  to switch it off now that the body gets overwritten, but its output is the completeness
  checklist in the release skill's step 5.5 — the only mechanical guard against forgetting
  a PR. Read the generated body, then overwrite it. Do not "clean up" the workflow.
- **Write the body while the release is still a draft.** The draft window is the only point
  where the text can be fixed before anyone reads it, and update checks pick a published
  release up immediately.
- **`main` may have moved past the bump commit.** If the tag names HEAD and commits landed
  after the release PR, the entry does not describe them. Re-read
  `git log <bump-sha>..HEAD` before tagging; anything in bucket 1 or 2 there needs a
  changelog amendment first.
- **A commit written in German is still a commit.** Several subjects in this repo are
  German (`Bilder im Text (WP-37)`); that does not make them user-facing prose. Rewrite it
  as a benefit like any other.
- **Never `git add -A`.** `CHANGELOG.md` is staged by name. This repository is public and
  `files/`, `.data/` and `.notion-import*/` hold real personal data.
