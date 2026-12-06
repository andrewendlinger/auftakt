import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';

/**
 * `app-log.jsonl` in userData: boot reports (one line per settle, WP-61) and runtime errors
 * (WP-69) in one file — the packaged app has no stdio, so this is its only evidence.
 *
 * `src` is the discriminator. A boot line keeps its WP-61 shape `{v, …report, at, app}` and never
 * carries `src` (`scripts/check-boot.mjs` and the cross-version analysis read it field by field);
 * a runtime line is `{v:1, …entry, at, app, src}`. Readers split on `'src' in line`, so the boot
 * builder must never take an `src`. See docs/DECISIONS.md „One log file, and a crash writes its
 * own bundle".
 *
 * Imports nothing from `electron`, so `client/src/lib/appLog.test.ts` reaches it from
 * `check:unit`, and reads nothing it was not handed — no environment, user name or path lookups —
 * which keeps the bundle's no-personal-data promise checkable.
 */

export const APP_LOG_NAME = 'app-log.jsonl';
/** The pre-WP-69 name; only `migrateBootLog` uses it. */
export const BOOT_LOG_NAME = 'boot-log.jsonl';

/**
 * Rotation trigger and the two bounds the rewrite trims to. Both bounds, because a runtime line
 * can be 4 KB: 500 of them alone exceed the trigger, and every append would rotate again.
 * Keep `APP_LOG_KEEP_BYTES * 2 <= APP_LOG_MAX_BYTES`.
 */
export const APP_LOG_MAX_BYTES = 512 * 1024;
export const APP_LOG_KEEP_LINES = 500;
export const APP_LOG_KEEP_BYTES = 256 * 1024;

/**
 * The renderer is untrusted: past this a boot report is not a report, and must not fill the
 * disk. `scripts/check-boot.mjs` reads this literal out of this file.
 */
export const BOOT_REPORT_MAX_CHARS = 4096;
/** Same ceiling for a runtime line, whole and serialised: a stack plus a message, no more. */
export const APP_LOG_EVENT_MAX_CHARS = 4096;

/** Per-field caps, applied first so an overlong stack loses its own tail, not the whole event. */
export const APP_LOG_FIELD_CAPS: Readonly<Record<string, number>> = {
  event: 64,
  msg: 500,
  stack: 3000,
};

/**
 * Where a runtime line came from; its presence is what makes a line *not* a boot report. No
 * 'server': the in-process server's console output arrives through main's tee as 'main'. Add one
 * only if the server ever leaves the process.
 */
export type AppLogSource = 'main' | 'renderer';

/** The wrapper fields of a runtime line. Stamped by main, never by whoever sent the entry. */
export interface AppLogMeta {
  at: string;
  app: string;
  src: AppLogSource;
}

/* ---- writing ------------------------------------------------------------------------ */

/**
 * Pure: wrap an untrusted renderer payload into one JSONL boot line, or null if it is not a
 * plausible report (not a plain object, unserialisable, or oversized). The wrapper's fields land
 * last so a payload cannot spoof `at`/`app`. No `src` — see the header.
 */
export function bootLogLine(report: unknown, meta: { at: string; app: string }): string | null {
  if (typeof report !== 'object' || report === null || Array.isArray(report)) return null;
  let body: string;
  try {
    body = JSON.stringify({ ...report, at: meta.at, app: meta.app });
  } catch {
    return null; // cyclic, or a throwing toJSON — not a report
  }
  if (body.length > BOOT_REPORT_MAX_CHARS) return null;
  return body;
}

/**
 * Pure: wrap one runtime event into a JSONL line, or null. Like `bootLogLine`, plus `event`,
 * `msg` and `stack` are cut to their caps first — they come from stacks and console arguments of
 * no controlled length. The meta lands last, so an entry cannot claim `at`, `app` or `src`.
 */
export function appLogLine(entry: unknown, meta: AppLogMeta): string | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
  let body: string;
  try {
    // Inside the try: `Object.entries` runs getters, and a hostile one throws.
    const capped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry)) {
      const cap = APP_LOG_FIELD_CAPS[key];
      capped[key] = cap !== undefined && typeof value === 'string' ? value.slice(0, cap) : value;
    }
    // `v` after the spread too: the envelope version is the wrapper's to stamp.
    const line = (e: Record<string, unknown>) =>
      JSON.stringify({ ...e, v: 1, at: meta.at, app: meta.app, src: meta.src });
    body = line(capped);
    if (body.length > APP_LOG_EVENT_MAX_CHARS && typeof capped.stack === 'string') {
      // The field cap counts raw characters, this one serialized ones, and JSON doubles a Windows
      // stack's backslashes. Shorten the stack, then drop it, rather than lose the deepest crashes.
      body = line({ ...capped, stack: capped.stack.slice(0, (APP_LOG_FIELD_CAPS.stack ?? 0) / 2) });
      if (body.length > APP_LOG_EVENT_MAX_CHARS) {
        const { stack: _dropped, ...rest } = capped;
        body = line(rest);
      }
    }
  } catch {
    return null; // cyclic, a throwing getter or toJSON — not an event
  }
  if (body.length > APP_LOG_EVENT_MAX_CHARS) return null;
  return body;
}

/**
 * Pure: the content to rewrite once past `APP_LOG_MAX_BYTES` — the newest whole lines fitting
 * both bounds. A single line over the byte budget is kept anyway rather than empty the log.
 */
export function trimAppLog(
  content: string,
  keepLines = APP_LOG_KEEP_LINES,
  keepBytes = APP_LOG_KEEP_BYTES,
): string {
  return lastLines(content, keepLines, keepBytes);
}

/** How many lines the bundle's runtime section shows, and the ceiling in bytes over them. */
export const BUNDLE_TAIL_LINES = 200;
export const BUNDLE_TAIL_BYTES = 64 * 1024;

/** Pure: the bundle's runtime tail — `trimAppLog`'s rule, with a budget sized for a person. */
export function tailAppLog(
  content: string,
  maxLines = BUNDLE_TAIL_LINES,
  maxBytes = BUNDLE_TAIL_BYTES,
): string {
  return lastLines(content, maxLines, maxBytes);
}

/**
 * The newest lines fitting both bounds, oldest first, with a trailing newline. Bytes, not
 * characters, because the trigger reads `statSync().size`.
 */
function lastLines(content: string, maxLines: number, maxBytes: number): string {
  const lines = content.split('\n').filter((l) => l.length > 0);
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < maxLines; i--) {
    const line = lines[i] ?? '';
    const size = Buffer.byteLength(line, 'utf8') + 1; // the '\n' it is stored with
    if (kept.length > 0 && bytes + size > maxBytes) break;
    bytes += size;
    kept.push(line);
  }
  kept.reverse();
  return kept.length > 0 ? kept.join('\n') + '\n' : '';
}

/** How many entries a log holds — non-empty lines, which is what the bundle header counts. */
export function countEntries(content: string): number {
  return content.split('\n').filter((l) => l.length > 0).length;
}

/**
 * Append one line and rotate past the cap. Synchronous on purpose: the boot report lands just
 * before the startup backup's VACUUM INTO, and the runtime writer must survive an
 * `uncaughtException` handler that exits on its next statement. Not a TOCTOU: one writer, which
 * never yields between the three calls (docs/DECISIONS.md, the dismissed `js/file-system-race`
 * alerts).
 */
function appendAndRotate(dir: string, line: string): void {
  const file = join(dir, APP_LOG_NAME);
  appendFileSync(file, line + '\n', 'utf8');
  if (statSync(file).size > APP_LOG_MAX_BYTES) {
    writeFileSync(file, trimAppLog(readFileSync(file, 'utf8')), 'utf8');
  }
}

/**
 * Append one settle. Swallows everything: a diagnostic must not break the boot it diagnoses. An
 * invalid payload still writes a marker line — a renderer sending garbage is itself a finding.
 */
export function writeBootReport(dir: string, report: unknown, appVersion: string): void {
  try {
    const meta = { at: new Date().toISOString(), app: appVersion };
    const line =
      bootLogLine(report, meta) ??
      JSON.stringify({ outcome: 'invalid-report', at: meta.at, app: meta.app });
    appendAndRotate(dir, line);
  } catch {
    /* unwritable userData, torn read — the boot goes on */
  }
}

/**
 * Append one runtime event, with `writeBootReport`'s swallow and marker rules. `at` is stamped
 * here: the clock belongs to main, not to whoever produced the entry.
 */
export function writeAppLog(
  dir: string,
  entry: unknown,
  meta: { app: string; src: AppLogSource },
): void {
  try {
    const full: AppLogMeta = { at: new Date().toISOString(), app: meta.app, src: meta.src };
    const line =
      appLogLine(entry, full) ?? JSON.stringify({ v: 1, event: 'invalid-log-event', ...full });
    appendAndRotate(dir, line);
  } catch {
    /* unwritable userData, a full disk — whatever was being reported matters more */
  }
}

/** Ceiling on the whole formatted message. `APP_LOG_FIELD_CAPS.msg` cuts it again if used there. */
export const CONSOLE_ARGS_MAX_CHARS = 2000;

/**
 * Format `console.error`/`console.warn` arguments into one message for the tee (WP-69b).
 * Must never throw: it runs inside the wrapped `console.error`, and on the `uncaughtException`
 * path a throw would take out the crash line. Hence `getters: false`, a try per argument (a
 * hostile `[util.inspect.custom]`) and one around everything.
 */
export function formatConsoleArgs(args: unknown[]): string {
  try {
    const parts: string[] = [];
    let len = 0;
    for (const arg of args) {
      const part = formatArg(arg);
      parts.push(part);
      len += part.length + 1;
      if (len > CONSOLE_ARGS_MAX_CHARS) break; // a thousand arguments is not a message
    }
    const out = parts.join(' ');
    return out.length > CONSOLE_ARGS_MAX_CHARS
      ? out.slice(0, CONSOLE_ARGS_MAX_CHARS - 4).trimEnd() + ' […]'
      : out;
  } catch {
    return '[unformattable console arguments]';
  }
}

/**
 * `formatConsoleArgs` with the first Error's stack lifted into its own field, which gets 3000
 * characters instead of sharing `msg`'s 500 — for the server's `console.error('API-Fehler',
 * method, path, err)`. Never throws either.
 */
export function splitConsoleArgs(args: unknown[]): { msg: string; stack?: string } {
  try {
    let stack: string | undefined;
    const flat = args.map((arg) => {
      if (!(arg instanceof Error)) return arg;
      try {
        stack ??= typeof arg.stack === 'string' ? arg.stack : undefined;
        return `${arg.name}: ${arg.message}`;
      } catch {
        return '[unformattable]'; // a throwing name/message/stack getter
      }
    });
    return { msg: formatConsoleArgs(flat), stack };
  } catch {
    return { msg: '[unformattable console arguments]' };
  }
}

/** One argument. An Error is worth its stack; everything else gets a shallow inspect. */
function formatArg(arg: unknown): string {
  try {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
    return inspect(arg, {
      depth: 2,
      colors: false,
      getters: false,
      breakLength: Infinity,
      maxArrayLength: 20,
      maxStringLength: 500,
    });
  } catch {
    return '[unformattable]';
  }
}

/**
 * One-time rename of the pre-WP-69 `boot-log.jsonl` onto `app-log.jsonl`, so the boot history
 * survives the update. A rename, not a merge: the old file holds boot lines only. Idempotent — an
 * existing unified file is never overwritten.
 */
export function migrateBootLog(dir: string): void {
  try {
    const legacy = join(dir, BOOT_LOG_NAME);
    const unified = join(dir, APP_LOG_NAME);
    if (existsSync(legacy) && !existsSync(unified)) renameSync(legacy, unified);
  } catch {
    /* a locked or unreadable userData — the app logs to the new name and loses the history */
  }
}

/* ---- reading it back out (WP-54) ---------------------------------------------------
 *
 * The summary is triage for a support mail, not analysis (`warm`/`quick` left out): the boot
 * lines tell apart `deadline`, `abort:*` and `reduced-motion`, which all look like „the
 * animation flashed". Everything here filters to boot lines first, so counts count boots.
 */

/** How many recent settles the summary folds in. Five fit a mail body; the file keeps 500. */
export const BOOT_SUMMARY_LINES = 5;
/** Hard ceiling on the summary whatever the log holds — it travels inside a `mailto:` URL. */
export const BOOT_SUMMARY_MAX_CHARS = 1200;
/**
 * Longest string lifted from the log into the summary. `bootLogLine` never inspects fields, so
 * `why` is untrusted: long enough to bloat the mailto past what Windows passes on, or carrying a
 * real newline that forges report lines. `tidy()` collapses and cuts to this.
 */
const SUMMARY_FIELD_MAX = 40;

/** What `get-diagnostics` hands the renderer. Mirrored in `client/src/lib/external.ts`. */
export interface BootDiagnostics {
  /** German, already sanitized, ready to paste into a mail body. Never empty. */
  summary: string;
  /** false when no log file exists yet — dev never writes one, nor does a first launch. */
  hasLog: boolean;
  /** Absolute path, for display only. The renderer never sends a path back (X-02). */
  file: string;
}

/** A plain object, or null. Arrays out — the same rule `bootLogLine` applies on the way in. */
function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** A finite number, or null. Catches the `null`s the report writes for "not measured". */
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** An untrusted string, flattened to one line and cut to length. See `SUMMARY_FIELD_MAX`. */
function tidy(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const flat = v.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_FIELD_MAX);
  return flat.length > 0 ? flat : null;
}

/**
 * The discriminator, in one place. `in`, not `=== undefined`: a `"src":null` line came from the
 * runtime writer too.
 */
export function isBootLine(line: Record<string, unknown>): boolean {
  return !('src' in line);
}

/** A log's raw lines, sorted into the two kinds. Every non-empty line is in exactly one. */
export interface AppLogSplit {
  /** Boot reports — the lines `isBootLine` accepts, in file order. */
  boot: string[];
  /** Everything else: runtime events, and any line that is not a JSON object at all. */
  runtime: string[];
}

/**
 * Pure: sort a log's raw lines into boot and runtime, unchanged — the bundle prints the file's
 * own text (WP-69f). A line that is not a JSON object counts as runtime, so nothing is dropped: a
 * rotated file can carry a torn line, and in a crash report that is itself a finding.
 */
export function splitAppLog(content: string): AppLogSplit {
  const boot: string[] = [];
  const runtime: string[] = [];
  for (const line of content.split('\n')) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      runtime.push(line);
      continue;
    }
    const r = obj(parsed);
    (r && isBootLine(r) ? boot : runtime).push(line);
  }
  return { boot, runtime };
}

/** One record → one line. Clauses appear only when the numbers behind them do. */
function summaryLine(r: Record<string, unknown>): string {
  // String surgery, not `new Date(...)`: a timezone-reading formatter cannot be asserted on,
  // and the header says UTC.
  const at = tidy(r.at);
  const parts: string[] = [at ? at.slice(0, 16).replace('T', ' ') : '?'];

  const app = tidy(r.app);
  if (app) parts.push(`v${app}`);

  // WP-61's load-bearing pair, never dropped. `why` stays the raw token (`abort:hitch`, …) so
  // it greps against client/index.html.
  const why = tidy(r.why);
  parts.push(`${tidy(r.outcome) ?? '?'}${why ? `/${why}` : ''}`);

  const timings: string[] = [];
  const ready = num(r.readyMs);
  const start = num(r.startMs);
  const end = num(r.endMs);
  if (ready !== null) timings.push(`bereit ${Math.round(ready)}`);
  if (start !== null) timings.push(`Start ${Math.round(start)}`);
  if (end !== null) timings.push(`Ende ${Math.round(end)}`);
  if (timings.length > 0) parts.push(`${timings.join(' · ')} ms`);

  const f = obj(r.frames);
  const n = f && num(f.n);
  if (f && n !== null) {
    // med/p95/worst are null together — `packed()` returns them only for a non-empty run.
    const med = num(f.med);
    const p95 = num(f.p95);
    const worst = num(f.worst);
    let frames = `${n} Bilder`;
    if (med !== null && p95 !== null && worst !== null) {
      frames += `, Median ${med} / p95 ${p95} / max ${worst} ms`;
    }
    // Absent (not null) when no frame was seen at all, so `num()` covers both shapes.
    const drops = num(f.drops);
    if (drops !== null && drops > 0) frames += `, ${drops} Aussetzer`;
    parts.push(frames);
  }

  // Only when the reveal fade misbehaved; 'ok' says nothing.
  const verdict = obj(r.tail) && tidy(obj(r.tail)?.verdict);
  if (verdict && verdict !== 'ok') parts.push(`Nachlauf ${verdict}`);

  return parts.join(' · ');
}

/**
 * Pure: fold the last `keep` boot records into a short German block, oldest first — the mail
 * composer's truncation ladder drops from the top, so the boot that prompted the report survives
 * longest. Torn, non-JSON and array lines fall out at the parse, runtime lines at `isBootLine`.
 */
export function summarizeBootLog(content: string, keep = BOOT_SUMMARY_LINES): string {
  const records: Record<string, unknown>[] = [];
  for (const line of content.split('\n')) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const r = obj(parsed);
    if (r && isBootLine(r)) records.push(r);
  }

  if (records.length === 0) {
    return 'Startdiagnose — keine Einträge (die App hat noch keinen Start protokolliert).';
  }

  // `slice(-0)` is the whole array; a caller asking for nothing gets nothing.
  const tail = keep > 0 ? records.slice(-keep) : [];
  const entries = records.length === 1 ? '1 Eintrag' : `${records.length} Einträge`;
  // Filled newest first, in whole lines, so the ceiling spends the oldest boots — a cut
  // mid-clause would read as a corrupted record.
  const head = `Startdiagnose — ${entries}, hier die neuesten (Zeit in UTC):`;
  const lines: string[] = [];
  let used = head.length;
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = summaryLine(tail[i] ?? {});
    if (used + 1 + line.length > BOOT_SUMMARY_MAX_CHARS) break;
    used += 1 + line.length;
    lines.unshift(line);
  }

  // One line longer than the whole ceiling would leave a bare header. Unreachable while every
  // field is capped at 40 characters.
  if (lines.length === 0 && tail.length > 0) {
    const newest = summaryLine(tail[tail.length - 1] ?? {});
    lines.push(`${newest.slice(0, Math.max(0, BOOT_SUMMARY_MAX_CHARS - head.length - 5)).trimEnd()} […]`);
  }

  // The count is of the log, and „die neuesten" carries no number: the mail composer drops
  // further lines from under this header on the way into a `mailto:`.
  const header = lines.length < records.length ? head : `Startdiagnose — ${entries} (Zeit in UTC):`;
  return [header, ...lines].join('\n');
}

/**
 * Read the log and summarize its boot lines. One IO entry point, so `hasLog` cannot drift from
 * `summary`; swallows everything, like `writeBootReport`.
 */
export function bootDiagnostics(dir: string): BootDiagnostics {
  const file = join(dir, APP_LOG_NAME);
  let content = '';
  let hasLog = false;
  try {
    hasLog = existsSync(file);
    if (hasLog) content = readFileSync(file, 'utf8');
  } catch {
    /* unreadable userData — report it as "no log", which is what the user can act on */
    hasLog = false;
  }
  return { summary: summarizeBootLog(content), hasLog, file };
}
