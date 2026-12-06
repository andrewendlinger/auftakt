import {
  BrowserWindow,
  dialog,
  type MessageBoxOptions,
  type MessageBoxSyncOptions,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from 'electron';

/**
 * Every dialog hangs off the window that asked for it, if it is still alive, and is titled
 * „Auftakt" unless the call names its own title.
 *
 * Parenting matters: with several windows, only the parent says whose season a dialog is about
 * (macOS does not even show an open-dialog's title); on Windows an unparented dialog is modal to
 * nothing and can fall behind the window, inviting a second picker over a pending destructive
 * confirm (PR50-14). `alive` is checked per call, because callers await between dialogs and
 * parenting to a window closed meanwhile throws.
 *
 * `dialog.*` is called from this file only (WP-60, WP-73); the one exception is the pre-ready
 * `showErrorBox`, whose first argument already is its title.
 */
export function alive(win: BrowserWindow | null): win is BrowserWindow {
  return win !== null && !win.isDestroyed();
}

/**
 * The fallback title (WP-73). Without one, Windows captions a box with `app.getName()`: the
 * lowercase package name. Never fix that by renaming the app (`app.setName`, a top-level
 * `productName`) — that also moves `userData`, and on macOS every installation would lose sight
 * of its database. See docs/DECISIONS.md „The app keeps its lowercase name; the dialogs carry the
 * capitalised one".
 */
const TITLE = 'Auftakt';

/** `title` after the spread, so an explicit one wins and an absent one still gets the default. */
function titled<T extends { title?: string }>(opts: T): T & { title: string } {
  return { ...opts, title: opts.title ?? TITLE };
}

export function messageBox(win: BrowserWindow | null, opts: MessageBoxOptions) {
  const o = titled(opts);
  return alive(win) ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o);
}

/**
 * Never parented and never awaited: the one caller is the `uncaughtException` handler, whose
 * next statement ends the process — an async dialog there would never appear.
 */
export function messageBoxSync(opts: MessageBoxSyncOptions) {
  return dialog.showMessageBoxSync(titled(opts));
}

export function saveDialog(win: BrowserWindow | null, opts: SaveDialogOptions) {
  const o = titled(opts);
  return alive(win) ? dialog.showSaveDialog(win, o) : dialog.showSaveDialog(o);
}

export function openDialog(win: BrowserWindow | null, opts: OpenDialogOptions) {
  const o = titled(opts);
  return alive(win) ? dialog.showOpenDialog(win, o) : dialog.showOpenDialog(o);
}
