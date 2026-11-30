# Worked example — 0.12.0, the reference entry

**This is the ground truth for „Was ist neu".** Agreed with Andre on 2026-08-27 over nine
rounds of revision, each one judged against a rendered screenshot of the card rather than the
Markdown. When a future entry and `SKILL.md` disagree, this file
is what the entry should look like.

It exists because the hard part is not the writing, it is the **discarding**: 26 commits went in,
three sentences came out. What follows is that whole reduction, kept so nobody has to re-derive it.

---

## 1. What went in — `git log --oneline v0.11.0..HEAD`, 26 commits

```
a7c754a Show the first window before the server starts and never hide it (#144)
da0272f Give the packaged app a runtime log and crash capture (WP-69) (#145)
94120f2 Name the userData folder lowercase in the log recipe (#146)
2b9c838 Correct the browser gate's stale header prose (#147)
98e5ad3 Describe the app log in the architecture doc (WP-69) (#148)
362680c Retire the Notion importer (#149)
a187f7a Index the browser gate's area letters in VERIFYING.md (#151)
6a01188 Say why the agent tooling is ignored, and unhook a comment from TODO.md (#152)
cf5be99 Drop the meaningless 0.5.0 from the sub-package manifests (#154)
93e6f15 Pin the gates' assertion totals against silent drift (#150)
01a8866 State the supported-versions policy in SECURITY.md (#153)
f154fe7 Wait the pill menu out of the scroll its own click performs (WP-77) (#156)
5e14149 Name the pre-import folder only where it exists (WP-80) (#164)
2f87d3a Wait out a slow server start instead of exiting at ten seconds (WP-72) (#159)
69209c1 Cut the feedback flow to two clicks (WP-75) (#158)
32b533e Give the demo the sizes a real installation has (WP-78) (#165)
cfa96c7 Give every dialog the capitalised name in its title bar (WP-73) (#160)
6ed26c4 Give the print sheet a way back and save it as a PDF (WP-71) (#157)
0696465 Fill the Schriftfarbe swatches instead of lettering them (WP-74) (#161)
5c7b74e Record what the customer-data audit settled (WP-79) (#163)
4ada41f Guard the gate scripts against null (WP-76) (#162)
7c4ba1f Record the boot gate's warm gap as accepted (WP-70) (#167)
7d0cbd6 Wait for the answers the landing conflict cases read (WP-81) (#168)
d3d0d9d Pin the two WP-48 layout shapes and the parked section (WP-78a) (#169)
83ea7e7 Send one page's column writes one at a time (WP-82) (#170)
bdb7991 Release 0.12.0 (#171)
```

## 2. The classification — 3 bullets, 3 folded, 20 silent

| commit | bucket | why |
|---|---|---|
| **WP-71** print sheet way back + PDF (#157) | **1** | A customer *reported* it: „ich komme nicht mehr raus. Ich kann nur Auftakt komplett schließen." A dead end they hit. |
| **WP-74** Schriftfarbe swatches (#161) | **1** | A customer reported seeing six of eight colours. They look at this palette every time they colour a note. |
| **WP-75** feedback in two clicks (#158) | **1** | Seven to nine clicks became two. They meet it whenever something goes wrong. |
| **WP-72** slow start after update (#159) | **2** | Real, and it killed a customer's launch — but it fires on *one* start after *one* update, and the honest description („ein Virenscanner prüft die neue Programmdatei") needs a paragraph. „Läuft flüssiger" is what they'd notice. |
| **#144** window before the server starts | **2** | Visible, but as an absence — nothing was ever *wrong* on screen, it just arrives sooner. |
| **WP-82** column writes serialised (#170) | **2** | A genuine data-loss race, but only reachable when the machine stalls; the app talks to a local server at ~5 ms. „Weitere kleine Verbesserungen." |
| **WP-73** capitalised dialog titles (#160) | **3** | „auftakt" vs „Auftakt" in a title bar. Nobody has ever acted differently because of it. |
| **WP-69** runtime log + crash capture (#145, #148) | **3** | Invisible. It makes *diagnosis* possible, which serves Andre, not the reader. |
| **WP-76**, **WP-77**, **WP-78**, **WP-78a**, **WP-79**, **WP-80**, **WP-81**, **WP-70** | **3** | Gates, fixtures, docs, decision records. |
| **#146**, **#147**, **#149**, **#150**, **#151**, **#152**, **#153**, **#154** | **3** | Docs, CI, manifests, the retired Notion importer. |
| **#171** `Release 0.12.0` | **3** | Always. It describes itself. |

**The ratio is the lesson: 26 in, 3 bullets out.** Most of a range is bucket 3, and a version
where the gates got better is still a version where nothing happened *for the reader*.

Note what did **not** earn a bullet despite being large: WP-72 is 762 lines and fixed a launch
that died on a customer's machine. Effort is not the measure — noticing is.

## 3. What came out

```markdown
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
```

The character after each emoji is an **en space (U+2002)**. A second ordinary space would have
been collapsed by HTML and done nothing.

## 4. The rounds it took, and what each one fixed

Kept because every one was a real correction, and the first draft made all of them.

1. **Too verbose.** The first draft had a 30-word headline, 25-word bullets and a 40-word
   `Außerdem` — and obeyed every cap in `SKILL.md`. *The caps are a ceiling far above the target.*
2. **Drop the headline.** „Diese Version räumt die Sackgassen weg" — a skimmer's eye slides past a
   summary line, and „Sackgassen" is a figure of speech a festival office has no reason to decode.
3. **Name the thing, say what broke.** „Druckansicht verbessert / Man kam nicht mehr aus der
   Ansicht heraus — das ist behoben", not a benefit slogan. Three bullets, not four or five.
4. **Emoji yes, colour no.** The emoji give the eye an anchor per line and survive everywhere.
   Coloured lead-ins (`tc-` spans) were tried and rejected: GitHub strips the class so the release
   page and the card stop matching, and WP-74 had *just* established these eight tones are
   indistinguishable at small sizes.
5. **Bold on its own line; `Außerdem` recedes.** Two-line bullets so the bold lines form a
   scannable column, and the fold in grey with dash markers so it reads as an aside.
6. **The emoji replaces the bullet.** A disc *and* an emoji said the same thing twice. Emoji at
   the end of the lead-in was tried first and is worse — it lands at a different x on every line,
   so instead of an anchor column you get three scattered specks.
7. **Version headings became chapter rules.** Subtle grey left-aligned headings were tried and
   clashed with the fold, which is also subtle, grey and left-aligned; centred between two rules
   is the one shape nothing else in the card uses.
8. **Width over brevity, once.** The final wording ran to 79 characters and wrapped. A smaller
   description font alone could not fix it (36rem at 0.82rem still wrapped) — the card went
   32.5rem → 38rem, with the description at 0.86rem and the lead-in held at 0.95rem.
9. **„Außerdem" left of everything, arrow on the right.** Putting its marker in the emoji gutter
   made the fold look like a fourth, unlabelled entry. Hard left is structurally different, which
   is what it is.

## 5. Rules this example fixes

- **No headline sentence.** Straight into the bullets.
- **Three bullets.** Each is: emoji + en space + bold lead-in naming the thing in the app,
  **newline**, then **one line** of description.
- **The description must not wrap.** Verified, not eyeballed: a DOM `Range` after the `<br>`,
  `getClientRects().length === 1`. Budget ~78 characters at the card's full width; ~45 holds at
  every window the app allows.
- **`Außerdem` is a `<details>` fold**, no emoji inside, hard left with its arrow on the right,
  ending in „Weitere kleine Verbesserungen."
- **Everything visual is CSS**, in `client/src/index.css` under `.announcement-body` plus the
  card width in `AnnouncementOverlay.tsx`. It applies to every future entry — do not re-specify
  any of it in the Markdown.
- **The gate reads this file.** `check-browser/cases/announcements.mjs` builds probes from the
  real `CHANGELOG.md`, so a change of entry *shape* can turn it red — it did here, when the last
  line became `</details>`. That is the gate working, not a nuisance.
