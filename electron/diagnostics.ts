/**
 * The diagnostics bundle: every logged boot plus the latest runtime failures, as one `.txt` on
 * the desktop for the customer to attach (WP-54; two sections since WP-69f). A `mailto:` can
 * neither attach a file nor carry the log in its body — see docs/DECISIONS.md „A `mailto:` cannot
 * attach, so the app writes the file instead". Imports nothing from `electron`, so
 * `client/src/lib/diagnostics.test.ts` holds this text from `check:unit`; main passes the facts in.
 */

import {
  APP_LOG_NAME,
  countEntries,
  splitAppLog,
  tailAppLog,
  type BootDiagnostics,
} from './appLog';

/** What `get-diagnostics` returns: the boot log's digest, plus one line about the machine. */
export interface Diagnostics extends BootDiagnostics {
  /** „Windows 11 Pro (10.0.26100) · 2560×1440 @1.5×" — '' when the facts are unavailable. */
  system: string;
}

/** One screen, as `screen.getAllDisplays()` describes it. */
export interface DisplayFacts {
  width: number;
  height: number;
  /** `scaleFactor` — 1.5 on the customer's Windows machine, 2 on a Retina Mac. */
  scale: number;
  rotation: number;
  colorDepth: number;
  internal: boolean;
}

/** Everything main can say about the machine without asking the user anything. */
export interface SystemFacts {
  app: string;
  packaged: boolean;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  /** `process.getSystemVersion()` — '15.6' on macOS, '10.0.26100' on Windows. */
  osVersion: string;
  /** `os.version()` — a product name on Windows, the kernel banner on macOS. */
  osName: string;
  /** `os.release()`. */
  osRelease: string;
  cpu: string;
  cores: number;
  memTotal: number;
  memFree: number;
  displays: DisplayFacts[];
  locale: string;
  systemLocale: string;
  timeZone: string;
  /** `app.getGPUFeatureStatus()` — the `gpu_compositing` key is the one WP-61 turns on. */
  gpu: Record<string, string>;
  /** Vendor and device out of `app.getGPUInfo('basic')`, already flattened to a line. */
  gpuDevice: string;
  userData: string;
  dataDir: string;
  /** `os.homedir()`, so `redactHome` has a prefix to strip. Never printed itself. */
  home: string;
}

export const BUNDLE_PREFIX = 'Auftakt-Diagnose-';

/**
 * Whether an IPC argument may become a filename. `AF-` + ten digits cannot spell a separator,
 * `..` or a drive letter, so the renderer picks a name and main still picks the directory (X-02).
 * Not imported from `client/src/lib/feedbackMail.ts` on purpose: main checking with the
 * renderer's own validator is not checking.
 */
export function isBundleRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^AF-\d{10}$/.test(ref);
}

/** The bundle's name, and the only place the mail's reference becomes a filename. */
export function diagnosticsFileName(ref: string): string {
  return `${BUNDLE_PREFIX}${ref}.txt`;
}

/**
 * The first free name on the desktop: `…-2.txt`, `…-3.txt` after that. The reference has minute
 * resolution, so a second report within the minute would overwrite the file the first mail still
 * asks for; main returns the name it actually wrote. `taken` is passed in to keep this free of `fs`.
 */
export function uniqueBundleName(ref: string, taken: (name: string) => boolean): string {
  const first = diagnosticsFileName(ref);
  if (!taken(first)) return first;
  for (let n = 2; n < 100; n++) {
    const name = `${BUNDLE_PREFIX}${ref}-${n}.txt`;
    if (!taken(name)) return name;
  }
  // Overwriting the last beats failing to write, which would cost the mail its attachment line.
  return `${BUNDLE_PREFIX}${ref}-99.txt`;
}

/**
 * Replace the home directory with `~` everywhere: the bundle is mailed, and the account name
 * names the customer. Literal splits, not a RegExp (Windows paths are all backslashes).
 * Best-effort, which is why the customer gets to read the file before attaching it.
 *
 * Four spellings on Windows: the raw path; JSONL's doubled backslashes (logged stacks and
 * messages name paths); and the ESM server's `file:///C:/Users/…` stack frames, slash-normalised
 * and percent-encoded (`encodeURI` agrees with `pathToFileURL` on home-directory names).
 */
export function redactHome(text: string, home: string): string {
  if (!home) return text;
  const slashed = home.split('\\').join('/');
  const forms = new Set([home, home.split('\\').join('\\\\'), slashed, encodeURI(slashed)]);
  let out = text;
  for (const form of forms) out = out.split(form).join('~');
  return out;
}

/** German decimal comma, fixed to one place. Not `Intl`: this has to be the same everywhere. */
function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1).replace('.', ',')} GB`;
}

/** „2560×1440 @1.5×" — the two numbers a compositing fault is read from first. */
function displayLabel(d: DisplayFacts): string {
  const scale = String(d.scale).replace('.', ',');
  return `${d.width}×${d.height} @${scale}×`;
}

/**
 * The OS as a person names it: `os.version()` is a product name on Windows but the kernel banner
 * on macOS. The numeric version stays, since support matches it against a changelog.
 */
export function osLabel(facts: SystemFacts): string {
  const { platform, osName, osVersion, osRelease } = facts;
  if (platform === 'win32') {
    const name = osName || 'Windows';
    return osVersion ? `${name} (${osVersion})` : name;
  }
  if (platform === 'darwin') return osVersion ? `macOS ${osVersion}` : 'macOS';
  if (platform === 'linux') return osRelease ? `Linux ${osRelease}` : 'Linux';
  return [platform, osRelease].filter(Boolean).join(' ');
}

/**
 * The one line the mail body can afford: the OS and the primary screen's scaling, the first
 * guesses at a rendering fault. Everything else waits in the bundle.
 */
export function systemLine(facts: SystemFacts): string {
  const first = facts.displays[0];
  return [osLabel(facts), first ? displayLabel(first) : ''].filter(Boolean).join(' · ');
}

/** Label column wide enough for the longest key below, so the block reads as a table. */
function row(label: string, value: string): string {
  return `${label.padEnd(12)}${value}`;
}

/** Continuation lines under a `row`, aligned with its value column. */
function contRows(values: string[]): string[] {
  return values.map((v) => `${''.padEnd(12)}${v}`);
}

/** The German block describing the machine. Every line is optional but the first. */
export function formatSystemInfo(facts: SystemFacts): string {
  const lines: string[] = [];
  lines.push(row('Auftakt', `${facts.app}${facts.packaged ? '' : ' (Entwicklungsmodus)'}`));
  lines.push(
    row('Laufzeit', `Electron ${facts.electron} · Chrome ${facts.chrome} · Node ${facts.node}`),
  );
  lines.push(row('System', `${osLabel(facts)} · ${facts.platform} ${facts.arch}`));
  if (facts.cpu) lines.push(row('Prozessor', `${facts.cpu} · ${facts.cores} Kerne`));
  if (facts.memTotal > 0) {
    lines.push(row('Speicher', `${gib(facts.memTotal)} gesamt · ${gib(facts.memFree)} frei`));
  }

  if (facts.displays.length > 0) {
    const [first, ...rest] = facts.displays;
    const describe = (d: DisplayFacts) =>
      [
        displayLabel(d),
        `${d.colorDepth} Bit`,
        d.internal ? 'intern' : 'extern',
        d.rotation ? `${d.rotation}° gedreht` : '',
      ]
        .filter(Boolean)
        .join(' · ');
    if (first) lines.push(row('Bildschirme', describe(first)));
    lines.push(...contRows(rest.map(describe)));
  }

  lines.push(
    row(
      'Sprache',
      `${facts.locale} · System ${facts.systemLocale} · Zeitzone ${facts.timeZone}`,
    ),
  );

  // A boot gesture that flashes on one machine only is usually `gpu_compositing:
  // disabled_software` or a blocklisted driver — neither guessable from the timings.
  const gpuKeys = Object.keys(facts.gpu).sort();
  if (facts.gpuDevice || gpuKeys.length > 0) {
    lines.push(row('Grafik', facts.gpuDevice || '(unbekannt)'));
    lines.push(...contRows(gpuKeys.map((k) => `${k}: ${facts.gpu[k]}`)));
  }

  const folders = [facts.userData, facts.dataDir].filter(
    (p, i, all) => p && all.indexOf(p) === i,
  ) as string[];
  if (folders.length > 0) {
    const [first, ...rest] = folders;
    if (first) lines.push(row('Ordner', first));
    lines.push(...contRows(rest));
  }

  return lines.join('\n');
}

function section(title: string): string {
  return `\n========== ${title} ==========\n`;
}

export interface BundleInput {
  ref: string;
  /** `localStamp()` — passed in, so this module stays pure and the tests can pin it. */
  at: string;
  /**
   * What the person wrote, verbatim, or the renderer's stand-in (`FEEDBACK_NO_NOTE`; the crash
   * path's `CRASH_REPORT_TEXT`). Never the mail's scaffolding: an attach instruction inside the
   * attached file would tell its reader to attach itself.
   */
  report: string;
  facts: SystemFacts;
  /** `app-log.jsonl` in full, unparsed — split here so each count matches the lines printed. */
  log: string;
}

/** „1 Eintrag" / „7 Einträge" — the noun rides along, the two sections counting different things. */
function counted(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * Header, report, machine, then the log in two sections (WP-69f). The person's own text comes
 * first: they open the file to check what they are about to send.
 *
 * Boot lines travel complete — they feed the cross-version timing comparison, a lost one cannot
 * be asked for again, and rotation bounds them. Runtime lines have no such ceiling, so only the
 * newest are kept (the heading says so), last in the file, where a crash bundle's reader looks.
 */
export function buildDiagnosticsBundle(input: BundleInput): string {
  const { ref, at, report, facts, log } = input;
  const { boot, runtime } = splitAppLog(log);
  // `tailAppLog`, not a slice: a byte budget as well as a line budget, and whole lines only.
  const tail = tailAppLog(runtime.join('\n'));
  const shown = countEntries(tail);
  const bootCount = counted(boot.length, 'Starteintrag', 'Starteinträge');
  const runtimeCount =
    shown < runtime.length
      ? `letzte ${shown} von ${runtime.length} Einträgen`
      : counted(runtime.length, 'Eintrag', 'Einträge');
  const parts = [
    'Auftakt-Diagnosebericht',
    `Kennung:  ${ref}`,
    `Erstellt: ${at}`,
    '',
    'Diese Datei gehört zur E-Mail mit derselben Kennung. Sie enthält keine privaten oder',
    'vertraulichen Daten — nur Angaben zum Programm und zum Rechner, das Protokoll der letzten',
    'Programmstarts und die Fehler, die dem Programm zuletzt aufgefallen sind. Du kannst sie in',
    'Ruhe durchlesen, bevor du sie anhängst.',
    section('Meldung'),
    report.trim(),
    section('Rechner'),
    formatSystemInfo(facts),
    section(`Startprotokoll (${APP_LOG_NAME}, ${bootCount})`),
    // Dev and a never-settled install have no boot lines; an empty section would read as truncated.
    boot.join('\n') ||
      '(kein Startprotokoll vorhanden — die App hat auf diesem Rechner noch keinen Start ' +
        'protokolliert)',
    section(`Laufzeitprotokoll (${APP_LOG_NAME}, ${runtimeCount})`),
    // The usual case; an empty section would read as a lost log.
    tail.trim() ||
      '(kein Laufzeitprotokoll vorhanden — die App hat auf diesem Rechner noch keinen Fehler ' +
        'protokolliert)',
    '',
  ];
  // Over the finished text: the person's own report can name a path too.
  return redactHome(parts.join('\n'), facts.home);
}
