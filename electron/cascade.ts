/**
 * Where a new BrowserWindow goes. Imports nothing from `electron` — work areas and window bounds
 * come in as plain rectangles — so `client/src/lib/cascade.test.ts` can drive it from `check:unit`.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** The diagonal step between two cascaded windows. */
export const CASCADE_STEP = 28;

/** The window size the app asks for; `fittedSize` shrinks it to whatever the display allows. */
export const WINDOW_PREFERRED: Size = { width: 1440, height: 900 };

/**
 * The `BrowserWindow` minWidth/minHeight, which Electron enforces — placement never goes below it.
 * Here rather than in main.ts so `cascade.test.ts` can import it.
 *
 * A *window* size: the frame comes off before the renderer sees it, by a per-platform amount
 * (Windows 11: 1440 → `innerWidth` 1426; macOS: nothing). 624, not 640, keeps the narrowest
 * window below Tailwind's `sm:` (640) on every platform, so it lays out the same everywhere
 * (WP-55). 560 tall fits a 1366×768 panel at 125 % scaling (≈566 DIP of work area).
 */
export const WINDOW_MINIMUM: Size = { width: 624, height: 560 };

/** Room kept free for the cascade: three steps, i.e. four anchors per axis. */
const CASCADE_ROOM = 3 * CASCADE_STEP;

/**
 * The preferred size, shrunk to leave cascade room, never below `minimum` (Electron enforces it)
 * nor above the work area. Unshrunk, 1440×900 on a 1440×875 work area leaves zero pixels to
 * cascade into (PR50-06). The minimum can still eat the room — 560 tall on 566 leaves 6 px — so
 * `cascadeAnchors` counts what is actually left, per axis.
 */
export function fittedSize(workArea: Rect, preferred: Size, minimum: Size): Size {
  return {
    width: fitAxis(workArea.width, preferred.width, minimum.width),
    height: fitAxis(workArea.height, preferred.height, minimum.height),
  };
}

function fitAxis(available: number, preferred: number, min: number): number {
  return Math.max(min, Math.min(preferred, Math.max(min, available - CASCADE_ROOM)));
}

/**
 * Every position on the cascade lattice, diagonal first so the fallback still looks like a
 * cascade. Counted per axis: on a 1366×768 panel at 125 % there are four columns but one row,
 * and a square diagonal would offer one position where four exist.
 */
export function cascadeAnchors(workArea: Rect, size: Size): Point[] {
  const cols = Math.max(1, Math.floor((workArea.width - size.width) / CASCADE_STEP) + 1);
  const rows = Math.max(1, Math.floor((workArea.height - size.height) / CASCADE_STEP) + 1);
  const at = (i: number, j: number) => ({ x: workArea.x + i * CASCADE_STEP, y: workArea.y + j * CASCADE_STEP });

  const diagonal = Math.min(cols, rows);
  const anchors: Point[] = [];
  for (let k = 0; k < diagonal; k++) anchors.push(at(k, k));
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) if (i !== j || i >= diagonal) anchors.push(at(i, j));
  }
  return anchors;
}

/**
 * Whether a window already sits close enough to `p` to read as the same place. Half a step: a
 * full step lets the off-lattice first window (Electron centres it) veto two adjacent anchors.
 */
function occupied(p: Point, taken: readonly Point[]): boolean {
  const tolerance = CASCADE_STEP / 2;
  return taken.some((t) => Math.abs(t.x - p.x) < tolerance && Math.abs(t.y - p.y) < tolerance);
}

function fits(p: Point, size: Size, workArea: Rect): boolean {
  return (
    p.x >= workArea.x &&
    p.y >= workArea.y &&
    p.x + size.width <= workArea.x + workArea.width &&
    p.y + size.height <= workArea.y + workArea.height
  );
}

/**
 * The bounds for a secondary window: one step down-right from its source window or, when that
 * leaves the work area or lands on an open window, the first free anchor (PR50-06).
 *
 * `taken` is the whole state, not a counter: stepped positions and anchors share one lattice, so
 * a counter walks back over used anchors after a wrap. Asking where the windows are cannot
 * drift, and frees a slot when one closes.
 */
export function cascadeBounds(
  src: Point,
  workArea: Rect,
  preferred: Size,
  minimum: Size,
  taken: readonly Point[],
): Rect {
  const size = fittedSize(workArea, preferred, minimum);
  const anchors = cascadeAnchors(workArea, size);
  const stepped = { x: src.x + CASCADE_STEP, y: src.y + CASCADE_STEP };
  const spot =
    [stepped, ...anchors].find((p) => fits(p, size, workArea) && !occupied(p, taken)) ??
    // More windows than anchors: overlap at the first one.
    anchors[0]!;
  return { ...spot, ...size };
}
