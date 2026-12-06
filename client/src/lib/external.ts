/**
 * Open a URL/mailto outside the app. Under Electron this routes through the
 * preload `window.auftakt.openExternal` bridge (→ shell.openExternal); in the
 * browser it falls back to a new tab. React never touches Electron directly.
 */

/** Mirror of `UpdateStatus` in electron/updater.ts — the bridge's update-check result. */
export interface UpdateStatus {
  current: string;
  latest: string | null;
  url: string;
  updateAvailable: boolean;
  /** true when the app can download + install itself (packaged Windows). */
  canInstall: boolean;
}

/** Mirror of `Diagnostics` in electron/diagnostics.ts — what the support mail draws on. */
export interface Diagnostics {
  /** German, already sanitized, ready to paste into a mail body. Never empty. */
  summary: string;
  /** false when no log file exists yet — dev never writes one, nor does a first launch. */
  hasLog: boolean;
  /** Display only — the renderer never sends a path back over the bridge (X-02). */
  file: string;
  /** „Windows 11 Pro (10.0.26100) · 2560×1440 @1.5×" — one line, built by main. */
  system: string;
}

/** Mirror of `DiagnosticsSave` in electron/main.ts — `name` is what the mail says to attach. */
export type DiagnosticsSave = { ok: true; name: string } | { ok: false };

declare global {
  interface Window {
    auftakt?: {
      openExternal?: (url: string) => void;
      /** Pass the window's season pin so the file operation targets it, not the default. */
      exportDatabase?: (seasonId?: number) => void;
      importDatabase?: (seasonId?: number) => void;
      chooseBackupDir?: () => void;
      /**
       * Save the calling window's page as a PDF (WP-71), replacing `window.print()`, which on
       * Windows opens a printer list. `title` is only a proposed name: main slugs it and the
       * dialog picks the directory, so the renderer never names a path (X-02). Resolves when the
       * save is over, however it ended — every dialog on this path is main's.
       */
      savePdf?: (title: string) => Promise<void>;
      /**
       * Main→renderer: the registry-wide backup folder changed. A pure signal to refetch; returns
       * its unsubscribe. The sole listener is in `main.tsx`, sharing the BroadcastChannel one's
       * coalesced invalidate.
       */
      onBackupConfigChanged?: (cb: () => void) => () => void;
      getVersion?: () => Promise<string>;
      /** refresh=false → cached silent startup check (null if it failed); true → fresh check, may reject. */
      checkForUpdates?: (refresh: boolean) => Promise<UpdateStatus | null>;
      installUpdate?: () => Promise<void>;
      /**
       * Main→renderer: the percentage (0–100) of the `installUpdate()` this window started,
       * addressed to this window alone (WP-60). Returns its unsubscribe — the sole listener is
       * `UpdateCard`'s effect, not a document-lifetime one.
       */
      onUpdateProgress?: (cb: (percent: number) => void) => () => void;
      /**
       * "The boot screen is gone." Called from the overlay's single exit path in
       * `client/index.html`, not from React — React never learns the overlay existed.
       * Releases the startup chores the main process is holding back (see main.ts).
       * The optional payload is the boot report, which main appends to
       * app-log.jsonl in userData (electron/appLog.ts).
       */
      bootSettled?: (report?: unknown) => Promise<void>;
      /**
       * One runtime line into that same app-log.jsonl (WP-69e). Fire-and-forget: its callers are
       * error paths with no better plan. `unknown`, because main validates, budgets and caps the
       * payload; call it through `lib/logEvent.ts`, which dedupes and caps on this side.
       */
      logEvent?: (payload: unknown) => void;
      /** The last boots, already summarized by main — see electron/appLog.ts (WP-54). */
      getDiagnostics?: () => Promise<Diagnostics>;
      /**
       * Write the full log + machine details to the desktop as `Auftakt-Diagnose-<ref>.txt`, since
       * a `mailto:` cannot attach — and only write it (WP-66). Main re-validates `ref` before it
       * becomes a filename (X-02).
       */
      saveDiagnostics?: (ref: string, report: string) => Promise<DiagnosticsSave>;
      platform?: string;
    };
  }
}

/**
 * Only these schemes may reach `shell.openExternal` / `window.open`: stored `links.url` and landing
 * URLs render as buttons past the Markdown allowlist, so an imported `file:`, `smb:` (Windows UNC →
 * NTLM leak) or custom-protocol URL would otherwise open. Main re-checks — the renderer is the
 * untrusted side — so this arm is UX plus the browser-dev fallback (X-02).
 */
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function isAllowedExternalUrl(url: string): boolean {
  try {
    return ALLOWED_EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false; // unparseable / relative → not an external link → block
  }
}

export function openExternal(url: string): void {
  if (!isAllowedExternalUrl(url)) {
    console.warn('Blockierter externer Link (nicht unterstütztes Format):', url);
    window.alert('Dieser Link kann nicht geöffnet werden (nicht unterstütztes Format).');
    return;
  }
  const bridge = window.auftakt?.openExternal;
  if (bridge) {
    bridge(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
