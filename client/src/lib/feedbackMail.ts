/**
 * What leaves the app when somebody reports something (WP-54, WP-66, WP-75). The artefact is the
 * file `save-diagnostics` writes to the desktop (`Auftakt-Diagnose-<ref>.txt`), which the customer
 * attaches to their own mail; this module composes its „Meldung" text and the optional `mailto:`.
 * Pure, so `check:unit` holds the encoding and the length budget. One optional box since WP-75 —
 * docs/DECISIONS.md „Zwei Klicks bis zum Bericht — die Fragen sind gestrichen".
 */

/** Where feedback goes. One address, hardcoded: there is one maintainer and no intake service. */
export const FEEDBACK_TO = 'auftakt@e-mail.de';

/**
 * How long the finished `mailto:` may get: Windows passes it through ShellExecute, not dependable
 * much past 2 KB, and clients truncate silently. Measured encoded — a newline costs 3 characters,
 * an umlaut 6.
 */
export const MAILTO_MAX_CHARS = 1900;

/**
 * The optional note's `maxLength`, sized for the file, not the mail: main caps the bundle's
 * „Meldung" at `BOOT_REPORT_MAX_CHARS` (4096). The mail is the derived copy, which `mailBody` clips
 * visibly in the compose window.
 */
export const FEEDBACK_NOTE_MAX = 2000;

/**
 * The „Meldung" of a report with no words in it, the default since WP-75. An empty section would
 * read as a file that lost them; this says so in `CRASH_REPORT_TEXT`'s voice and asks for a sentence.
 */
export const FEEDBACK_NO_NOTE =
  'Ohne eigenen Text gespeichert: Der Bericht wurde in Auftakt über „Feedback senden“ angelegt.\n' +
  'Was unmittelbar davor getan wurde, weiß nur, wer davorsaß — ein Satz dazu in der E-Mail hilft sehr.';

/* ---- the report's own name ---------------------------------------------------------- */

/**
 * `AF-YYMMDDHHMM` — tells reports apart in an inbox and threads a reply. Minute resolution in naive
 * local time (`shared/time.ts`); `now` is passed in so tests can pin it. It also names the
 * diagnostics file, the one renderer value that reaches a filename, so main re-checks the shape
 * itself — `isBundleRef` in `electron/diagnostics.ts`, deliberately not imported from here (X-02).
 */
export function feedbackRef(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `AF-${p(now.getFullYear() % 100)}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}`;
}

/**
 * What `save-diagnostics` puts in the bundle's „Meldung": the note or the stand-in above, nothing
 * else — the bundle carries the rest. Also the key the dialog remembers a written bundle under, so
 * it must depend on the note alone.
 */
export function feedbackReport(note: string): string {
  return note.trim() || FEEDBACK_NO_NOTE;
}

/* ---- the optional mail -------------------------------------------------------------- */

export interface FeedbackContext {
  /** `feedbackRef` at the moment the dialog opened. */
  ref: string;
  /** From `getVersion`; '' while unknown or in the browser. */
  version: string;
  /** `window.auftakt?.platform` — 'darwin' | 'win32' | …; '' in the browser. */
  platform: string;
  /**
   * „Windows 11 (10.0.26100) · 2560×1440 @1.5×" — main's one-line machine clause, which
   * replaces the bare platform label when it is there. '' without a bridge.
   */
  system: string;
  /** `Diagnostics.summary`, or '' when there is no bridge. Only travels without a file. */
  diagnostics: string;
  /** File name of the bundle main wrote; '' when none was (see the dialog). */
  attachment: string;
}

/** What a person recognises, not what `process.platform` calls it. */
function platformLabel(platform: string): string {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return platform;
}

/** Reference and version — what an inbox shows without opening anything. */
export function feedbackSubject(ctx: FeedbackContext): string {
  return `${ctx.ref ? `[${ctx.ref}] ` : ''}Auftakt-Feedback${ctx.version ? ` (v${ctx.version})` : ''}`;
}

/**
 * The body: the one thing left to do, then what the person wrote, then the machine — the client
 * opens on the first line, and everything below is headed („Meldung" is the bundle's word too).
 * `!!` and `---`, not `===`/`##`/box drawing: `encodeURIComponent` leaves `!` and `-` alone, and
 * `---` is not the `-- ` signature delimiter clients fold away.
 */
export function feedbackBody(note: string, ctx: FeedbackContext): string {
  const parts: string[] = [];

  // First and in capitals: the one step no program can take for the customer (RFC 6068 gives a
  // `mailto:` no way to attach).
  if (ctx.attachment) {
    parts.push(
      `!! BITTE NOCH ANHÄNGEN: ${ctx.attachment}\n` +
        'Die Datei liegt auf deinem Schreibtisch. Hineinziehen, dann abschicken.',
    );
  }

  // The note rides along although the file carries it: a compose window without the sentence
  // just written looks like it was lost.
  const said = note.trim();
  if (said) parts.push(`--- Meldung\n${said}`);

  const technical = ['--- Technische Angaben (bitte stehen lassen)'];
  // „(bitte stehen lassen)" marks what is not theirs to tidy.
  if (ctx.ref) technical.push(`Kennung: ${ctx.ref}`);
  // `system` already names the OS, so it stands in for the platform label rather than
  // following it — otherwise every mail says „Windows · Windows 11".
  const machine = ctx.system || platformLabel(ctx.platform);
  if (ctx.version) {
    technical.push(`Auftakt ${ctx.version}${machine ? ` · ${machine}` : ''}`);
  } else if (machine) {
    technical.push(machine);
  }
  // Only without an attachment, which carries the whole log rather than five folded lines.
  if (ctx.diagnostics && !ctx.attachment) technical.push(ctx.diagnostics);
  parts.push(technical.join('\n'));

  return `${parts.join('\n\n')}\n`;
}

function url(subject: string, body: string): string {
  // encodeURIComponent never emits `+` for a space, so the round trip through a
  // `URLSearchParams` reader is exact — which is what the test asserts on.
  return `mailto:${FEEDBACK_TO}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Cut a raw string and mark the cut. Never applied to an encoded one — that breaks escapes. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()} […]`;
}

/**
 * The body as the URL will really carry it: two rungs, machine before person. The digest is
 * spendable — in the attachment in full, or a machine's guess — and the person's words go last,
 * marked.
 */
function mailBody(note: string, ctx: FeedbackContext): string {
  const subject = feedbackSubject(ctx);
  const fits = (body: string) => url(subject, body).length <= MAILTO_MAX_CHARS;

  const full = feedbackBody(note, ctx);
  if (fits(full)) return full;

  // 1 · the digest — only ever in the body when no bundle was written.
  const lean = { ...ctx, diagnostics: '' };
  const withoutDigest = feedbackBody(note, lean);
  if (fits(withoutDigest)) return withoutDigest;

  // 2 · the note, halved until it fits and marked `[…]`. The loop halves while the budget is
  // still above 40, so the last cut can land between 21 and 40 characters — even all-umlaut
  // that is at most ~240 encoded against a subject and a technical block of about 300.
  let budget = note.length;
  let body = withoutDigest;
  while (budget > 40) {
    budget = Math.floor(budget / 2);
    body = feedbackBody(clip(note, budget), lean);
    if (fits(body)) break;
  }
  return body;
}

/** The finished URL: the subject, and the body the ladder settled on. */
export function feedbackMailto(note: string, ctx: FeedbackContext): string {
  return url(feedbackSubject(ctx), mailBody(note, ctx));
}
