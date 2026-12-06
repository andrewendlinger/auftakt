/**
 * The decidable half of a slow bundled-server start (WP-72): the thresholds, the status page the
 * cream window shows before a renderer exists, the two dialogs and the four log lines. Imports
 * nothing from `electron`, so `client/src/lib/serverWait.test.ts` reaches it from `check:unit`.
 * main.ts owns the loop and the window; this file owns every number and sentence in it.
 *
 * A virus scan of a freshly updated binary can take a minute or more, so the wait is announced
 * and then asked about, never abandoned — see docs/DECISIONS.md „A slow server start is waited
 * out and named, never abandoned at ten seconds".
 */

/* ---- the numbers ---------------------------------------------------------------------- */

/** When the wait gets its status page: ten seconds is already the longest silence the app has. */
export const ANNOUNCE_AFTER_MS = 10_000;

/**
 * How long one cycle waits before it asks: past the update dialog's „eine Minute oder mehr", so
 * the promised scan is never interrupted. „Weiter warten" starts a fresh cycle, so this is the
 * spacing between questions, not a total.
 */
export const PATIENCE_MS = 90_000;

/**
 * Granted rounds before a dialog mentions „Neuinstallation": two, i.e. the third question,
 * ~4½ minutes in — only then is „broken installation" an honest guess rather than a reflex.
 */
export const REINSTALL_AFTER_ROUNDS = 2;

/** The health poll's first delay, and its ceiling before and after the wait has been announced. */
export const POLL_FIRST_MS = 15;
export const POLL_MAX_MS = 150;
export const POLL_SLOW_MAX_MS = 500;

/**
 * Per-poll ceiling on `/api/health`. Not a latency budget (loopback answers or refuses at once):
 * it stops one wedged connection from swallowing the whole patience, which the elapsed check
 * cannot see because it only runs between polls.
 */
export const HEALTH_TIMEOUT_MS = 5_000;

/**
 * Doubling, capped: tight while an ordinary launch is plausible (listen is a few ticks behind
 * the import, so a flat interval would charge itself to almost every start), gentler once the
 * slow start has been announced.
 */
export function nextPollDelay(delay: number, announced: boolean): number {
  return Math.min(delay * 2, announced ? POLL_SLOW_MAX_MS : POLL_MAX_MS);
}

/* ---- the state machine ---------------------------------------------------------------- */

/** What the loop does next, given how long the current cycle has run. */
export type WaitStep =
  /** Keep polling; nothing to say yet. */
  | 'poll'
  /** Put the status page in the window — once per launch. */
  | 'announce'
  /** Patience is up: ask „Weiter warten" or „Beenden". */
  | 'ask';

/**
 * `cycleMs` is the time since this cycle began: the launch, or the last „Weiter warten". Total
 * elapsed time belongs to the log, not to this decision.
 *
 * Invariant: while nothing is announced, the only possible step is the announcement. A blocked
 * event loop (the 3.4 MB server import compiles synchronously, through the scanner) can hand in
 * two minutes on the first call, and nobody may be asked to keep waiting for something they were
 * never told about. The status page then precedes the dialog by one poll.
 */
export function waitStep(cycleMs: number, announced: boolean): WaitStep {
  if (!announced) return cycleMs >= ANNOUNCE_AFTER_MS ? 'announce' : 'poll';
  return cycleMs >= PATIENCE_MS ? 'ask' : 'poll';
}

/* ---- the status page ------------------------------------------------------------------ */

/**
 * Phase A's colour and the window's `backgroundColor`, so the slow path does not flash
 * („cream is the honest first frame", DECISIONS.md).
 */
export const STATUS_BACKGROUND = '#f6f6f4';
/** The wordmark's ink, and a muted grey that still clears AA on the cream. */
export const STATUS_INK = '#1c1c1e';
export const STATUS_MUTED = '#55555a';

export const STATUS_HEADLINE = 'Auftakt startet…';
/**
 * The restart dialog's own sentence, near verbatim, so the customer recognises it. „nicht
 * mehrfach klicken" is there because a second launch hits the single-instance lock and exits
 * without a word, which reads as „kaputt" (no extra window follows: the PR144-02 drain only
 * answers when no window is left).
 */
export const STATUS_LINES: readonly string[] = [
  'Das dauert diesmal länger als sonst: Nach einem Update prüfen Virenscanner die neue ' +
    'Programmdatei zuerst, das kostet auf manchen Rechnern eine Minute oder mehr.',
  'Bitte einfach warten und nicht mehrfach klicken — Auftakt öffnet sich von selbst.',
];

/**
 * The whole page, self-contained: nothing can be fetched (the missing server is the point), and
 * it must stay cheap to render. The font stack is the boot overlay's. Nothing from the machine
 * goes in — no error, path or version; a path carries an account name. The `<title>` keeps
 * Chromium from naming the window after this URL.
 */
export function statusDocument(): string {
  const paragraphs = STATUS_LINES.map((line) => `<p>${line}</p>`).join('');
  return [
    '<!doctype html>',
    '<html lang="de">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>Auftakt</title>',
    '<style>',
    'html,body{margin:0;height:100%}',
    `body{background:${STATUS_BACKGROUND};color:${STATUS_INK};display:flex;align-items:center;`,
    "justify-content:center;font:400 15px/1.6 'Inter',ui-sans-serif,system-ui,-apple-system,",
    "'Segoe UI',Roboto,sans-serif;-webkit-font-smoothing:antialiased}",
    'main{max-width:32em;padding:0 32px;text-align:center}',
    'h1{margin:0 0 14px;font-size:17px;font-weight:600;letter-spacing:0.2px}',
    `p{margin:0 0 10px;color:${STATUS_MUTED}}`,
    'p:last-child{margin:0}',
    '</style>',
    '</head>',
    `<body><main><h1>${STATUS_HEADLINE}</h1>${paragraphs}</main></body>`,
    '</html>',
  ].join('');
}

/**
 * Longest the loop waits for the status page to load. main.ts waits so this navigation is not
 * still in flight when the app's own load supersedes it — Electron would reject that successor
 * with ERR_ABORTED (electron#17526). Bounded so a wedged renderer cannot swallow the patience.
 */
export const STATUS_LOAD_CAP_MS = 3_000;

export const STATUS_URL_PREFIX = 'data:text/html;charset=utf-8,';

/** Percent-encoded: the page contains `#f6f6f4`, and a raw `#` would start the URL fragment. */
export function statusUrl(): string {
  return STATUS_URL_PREFIX + encodeURIComponent(statusDocument());
}

/* ---- the question --------------------------------------------------------------------- */

/** The index of „Weiter warten" in `waitDialog().buttons`; every other answer ends the launch. */
export const KEEP_WAITING = 0;

/** A `MessageBoxOptions` in everything but the import — `main.ts` hands it straight to `dialog`. */
export interface WaitDialog {
  type: 'info' | 'warning';
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

/**
 * The question when a cycle's patience is up. No reinstall advice before
 * `REINSTALL_AFTER_ROUNDS`: a reinstall hands the scanner yet another new binary. `cancelId` ===
 * `defaultId` === „Weiter warten", so neither Esc nor Return can end a launch by accident.
 */
export function waitDialog(rounds: number): WaitDialog {
  const persistent = rounds >= REINSTALL_AFTER_ROUNDS;
  return {
    type: persistent ? 'warning' : 'info',
    message: 'Auftakt startet immer noch.',
    detail: persistent
      ? 'So lange dauert auch eine Virenprüfung selten. Hilft weiteres Warten nicht: Auftakt ' +
        'beenden, den Rechner neu starten und Auftakt noch einmal öffnen. Bleibt es dabei, hilft ' +
        'eine Neuinstallation — deine Daten bleiben dabei erhalten.'
      : 'Nach einem Update prüfen Virenscanner die neue Programmdatei zuerst, das kostet auf ' +
        'manchen Rechnern eine Minute oder mehr. Sehr wahrscheinlich ist genau das gerade los.\n\n' +
        'Beim Beenden geht nichts verloren — Auftakt lässt sich jederzeit wieder öffnen.',
    buttons: ['Weiter warten', 'Beenden'],
    defaultId: KEEP_WAITING,
    cancelId: KEEP_WAITING,
  };
}

/* ---- what the log gets ---------------------------------------------------------------- */

/** The four moments of a slow start that are worth a line in `app-log.jsonl`. */
export type WaitEvent =
  /** The wait crossed `ANNOUNCE_AFTER_MS` and the status page went up. */
  | 'slow'
  /** It came up after all — the outcome line that closes the story. */
  | 'ready'
  /** The user answered „Weiter warten". */
  | 'again'
  /** The user answered „Beenden"; this launch is over. */
  | 'quit';

const WAIT_LEVELS: Readonly<Record<WaitEvent, string>> = {
  slow: 'warn',
  ready: 'info',
  again: 'warn',
  quit: 'error',
};

const WAIT_EVENTS: Readonly<Record<WaitEvent, string>> = {
  slow: 'server-slow',
  ready: 'server-slow-ready',
  again: 'server-slow-again',
  quit: 'server-slow-quit',
};

/**
 * One runtime line for `logMain`. `ms` is the total elapsed wait, not the cycle's, so a triager
 * reads „needed 74 s" directly. A fast start writes nothing: every line describes something the
 * customer saw. `rounds` only once there is one; the shared `server-slow` prefix is for grep.
 */
export function waitLogEntry(
  what: WaitEvent,
  elapsedMs: number,
  rounds = 0,
): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    level: WAIT_LEVELS[what],
    event: WAIT_EVENTS[what],
    ms: Math.round(elapsedMs),
  };
  if (rounds > 0) entry.rounds = rounds;
  return entry;
}
