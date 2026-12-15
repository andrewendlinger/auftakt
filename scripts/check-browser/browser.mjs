/**
 * Chromium, the windows opened in it, and the locators every scenario file reaches for.
 *
 * Every wait and selector here is a trap out of `docs/VERIFYING.md`; each produced a wrong
 * verification result at least once. That file stays the specification — a new trap is written
 * down there first and encoded here second.
 */
import { sleep } from '../lib/wait.mjs';
import { ACTION_TIMEOUT, CPU_THROTTLE, EDITOR_GONE_MS, UI } from './config.mjs';
import { check } from './report.mjs';
import { chromium } from 'playwright-core';

/** The window every case but L runs in — comfortably wider than anything the app needs. */
export const WIDE = { width: 1400, height: 1000 };

/**
 * The key that puts the caret at the end of the line. Playwright replays the host's own key
 * bindings, and on macOS `End` is „scroll to the end of the document": once the page is tall
 * enough to scroll, the caret stays where it was and what follows types or selects in the wrong
 * place. A Mac user reaches the line end with ⌘→, which is what this sends there.
 */
export const LINE_END = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

/**
 * The two viewports the smallest window the app allows really produces (WP-55, case L).
 *
 * `MINIMUM` is 624×560, but that is the *window*: `useContentSize` is false, so the frame comes
 * off before the renderer sees anything. Driving at 624×560 checks a window nobody has.
 */
export const NARROW = [
  // Windows 11, whose frame a customer's boot log measures at 14×62.
  { label: 'Windows', width: 610, height: 498 },
  // macOS takes nothing off the sides.
  { label: 'macOS', width: 624, height: 532 },
];

/**
 * The width `TaskSortEditor`'s `<select>` has while it still holds nothing but „Spalte wählen…" —
 * measured at both narrow viewports. It is the *stuck* state case L must not measure in, and the
 * reference the precondition there asks to have been left behind; the healthy width is a layout
 * number (412 px at 610, 424 at 624) and deliberately not asserted.
 */
export const PLACEHOLDER_SELECT_PX = 181;

/**
 * One context per window *size*. `reducedMotion: 'reduce'` is the documented escape hatch: it
 * removes the boot overlay outright (DECISIONS.md) instead of racing its phases. The overlay does
 * not exist on the dev server anyway, but row animations do.
 *
 * A second context is only ever *wrong* for the cross-window cases — see `windows`, where the
 * whole point is that BroadcastChannel is partitioned per context. A viewport is the one thing
 * that cannot be shared, and `setViewportSize` on a page laid out at 1400 measures a reflow
 * rather than a first layout, which is not the state a user's window is ever in.
 */
export const windowContext = (browser, viewport) =>
  browser.newContext({ reducedMotion: 'reduce', viewport });

export async function launch() {
  const browser = await chromium.launch();
  const cap = ACTION_TIMEOUT;
  const rate = CPU_THROTTLE;
  if (cap !== null || rate !== null) {
    // Every context, the ones a case makes itself included.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const made = await newContext(options);
      if (cap !== null) made.setDefaultTimeout(cap);
      if (rate !== null) {
        // Throttled before `newPage` returns, so the first navigation already runs slow.
        const newPage = made.newPage.bind(made);
        made.newPage = async () => {
          const page = await newPage();
          const cdp = await made.newCDPSession(page);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate });
          return page;
        };
      }
      return made;
    };
  }
  return { browser, context: await windowContext(browser, WIDE) };
}

/** Interactive, not `networkidle` — which lies when a query 500s or hangs. */
export const ready = (page, timeout = 20_000) =>
  page.waitForSelector('html[data-app-ready]', { timeout }).then(() => page);

/**
 * Bare `#/` is the season's root page; the landing page is `#/saisons`. `#/dashboard` still lands
 * on `#/`, by a `replace`.
 *
 * `prepare` runs on the fresh page *before* the first navigation, which is the only moment an
 * init script can be installed — `stubElectron` below has to be in place before the renderer
 * looks for `window.auftakt`, and a page that has already loaded cannot be given one.
 */
export async function open(context, hashPath = '/', prepare) {
  const page = await context.newPage();
  page.on('pageerror', (e) => check(`no page error (${hashPath})`, false, e.message));
  if (prepare) await prepare(page);
  await page.goto(`${UI}/#${hashPath}`);
  return ready(page);
}

/**
 * Several Electron-shaped windows: one context, N pages. Never `newContext()` twice —
 * BroadcastChannel is partitioned per context, so a cross-window check against two contexts
 * passes vacuously, nothing having been delivered and nothing expected.
 */
export async function windows(context, n = 2, hashPath = '/') {
  const pages = [];
  for (let i = 0; i < n; i++) pages.push(await open(context, hashPath));
  return pages;
}

/**
 * Pin a window to a season. The pin — and the fresh QueryClient that goes with it — apply only
 * with a *document* reload; a hash `goto` after setting it renders the old season's cache and
 * reads as "pinning is broken" against working code.
 */
export async function pin(page, id, hashPath = '/') {
  await page.evaluate((v) => sessionStorage.setItem('auftakt-season', v), String(id));
  await page.goto(`${UI}/#${hashPath}`);
  await page.reload();
  return ready(page);
}

export const seasonPin = (page) => page.evaluate(() => sessionStorage.getItem('auftakt-season'));

/** The header switcher's chip, minus its ▾. */
export const chip = async (page) =>
  (await page.locator('button[title$="wechseln"]').first().innerText()).replace('▾', '').trim();

/**
 * Toasts stack and hold 6 s, so filter by the text under test — never `.first()`, never a sleep.
 *
 * Six seconds is also a *deadline*: `ToastProvider` dismisses on a plain `setTimeout` and hovering
 * does not pause it, so anything that has to click a toast's own button must do so before the
 * assertions that merely read the state it announced.
 */
export const toast = (page, re) => page.locator('.pointer-events-auto').filter({ hasText: re });

/**
 * A card, addressed by text it contains — `Card` is the app's `div.rounded-2xl`, and the headings
 * inside it are CSS-uppercased, so `hasText` (case-insensitive, substring) is the handle that
 * survives that. Every selector inside a settings card goes through this rather than through the
 * page: „Speichern", `input[type="number"]` and `<select>` are all ambiguous on a tab that holds
 * four cards.
 */
export const cardWith = (page, text) => page.locator('div.rounded-2xl').filter({ hasText: text });

/**
 * The topmost dialog. Every `Modal` is a `div.fixed.inset-0` and the newest is the last of them.
 *
 * Scoping to it is not tidiness: the task table's row 🗑 carries `title="Löschen"`, so a page-wide
 * button selector is ambiguous on any page that has tasks on it — and this is also what makes
 * „Löschen" addressable inside *two stacked* dialogs.
 */
export const topDialog = (page) => page.locator('.fixed.inset-0').last();

/**
 * „It is there" — and the reason it is a wait rather than a `count()`.
 *
 * `ready()` resolves on `html[data-app-ready]`, which `BootReady` also sets from an
 * **unconditional** 700 ms budget (`DATA_BUDGET_MS`, the escape hatch for a first load whose query
 * is retrying), so a page can be „ready" with its queries still in flight. A one-shot count taken
 * straight after `reload()` therefore reads 0 against working code on a slow runner. Wait for the
 * node, then count it.
 */
export const shown = (locator, timeout = 10_000) =>
  locator
    .first()
    .waitFor({ timeout })
    .then(() => true)
    .catch(() => false);

/**
 * „It is gone", as a wait rather than as a count.
 *
 * An undo toast commits a React round *before* the unmount it announces — the toast's setState
 * and TanStack's cache notification land in different batches — so a `count()` read the moment
 * the toast is on screen races the second batch and fails against working code. A locator that
 * matches nothing satisfies `detached` immediately, which is why every caller below asserts the
 * node was there *first*.
 */
export const gone = (locator, timeout = 10_000) =>
  locator
    .first()
    .waitFor({ state: 'detached', timeout })
    .then(() => true)
    .catch(() => false);

/**
 * Wait until the `scroll` events the page has queued have actually been **delivered**.
 *
 * A scroll is performed synchronously; its event is not. Chromium dispatches it in the next
 * „update the rendering" step, and nothing on the driving side waits for that: neither
 * `scrollIntoViewIfNeeded()` nor `click()`, which runs its own `scrollRectIntoViewIfNeeded`
 * *after* the visible/stable/enabled wait and dispatches the mouse events with no frame in
 * between. `useAnchoredPopover` closes on any scroll outside its menu, so a popover opened in that
 * window is shut one frame later by the scroll that opened it — the run then reads „the menu does
 * not open", or „the entry is not there", or „the entry would not be clicked", depending only on
 * which wait was in flight (docs/VERIFYING.md, #155).
 *
 * Two `requestAnimationFrame`s: a frame's scroll steps run *before* its animation-frame callbacks,
 * so one already proves delivery and the second is the margin. Bounded and swallowed like
 * everything else here — a page whose frames have stopped must redden a line, never hang the run.
 */
export const scrollSettled = (page, timeout = 2000) =>
  Promise.race([
    page
      .evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
      .catch(() => false),
    sleep(timeout).then(() => false),
  ]);

/** Why the last `clickIfThere` gave up. Read it through `clickFailure()` below. */
let lastClickFailure = '';

/**
 * Playwright's own reason for the click that just failed — its first line plus the last line of
 * its call log, which is the one that says *why*: „element was detached from the DOM, retrying",
 * „… intercepts pointer events", „element is not stable".
 *
 * Those three are different defects that a bare `false` renders identical, and the difference is
 * the whole diagnosis: WP-83 took four CI reds to place because „geklickt false" was all the run
 * ever said, while Playwright had known since the first one that the node had gone. A case that
 * folds a click's boolean into an assertion should fold this into the detail beside it.
 *
 * Cleared by the next successful click, so read it while the `false` is still in hand.
 */
export const clickFailure = () => lastClickFailure;

/** The first line and the last call-log line, ANSI stripped and bounded. */
const clickReason = (err) => {
  const lines = String(err?.message ?? err)
    // Playwright colours its call log, and the codes would land in the failure detail.
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return 'unbekannt';
  // The *last* call-log line is usually „- waiting 500ms" — Playwright's retry, not its reason. So
  // scan back for the line that names a failed actionability step, and only fall back to the last
  // one when none of them says anything.
  const why =
    [...lines]
      .reverse()
      .find((l) =>
        /detached|intercepts pointer events|not stable|not visible|not enabled|is disabled|not editable|outside of the viewport|hit target/i.test(
          l,
        ),
      ) ?? lines[lines.length - 1];
  const head = lines[0];
  return (why === head ? head : `${head} ${why}`).slice(0, 160);
};

/**
 * Click something a broken build may simply not have.
 *
 * Every button a case addresses is one a reverted fix can delete, and an unguarded `click()` on a
 * locator that matches nothing waits out its timeout and then **throws** — which takes the whole
 * run down at the first red instead of letting the assertions after it report. A canary has to go
 * red by assertion, and a canary that removes one button should not hide what the other fourteen
 * still do.
 *
 * Up here beside `shown` and `gone` rather than inside the run: the cases are one `const` scope,
 * so a helper declared among them is in its own temporal dead zone for every case *above* it —
 * and U2, four hundred lines earlier, needs this one too. That reads as
 * „Cannot access 'clickIfThere' before initialization" and ends the run at the case that reached
 * for it.
 */
export const clickIfThere = (locator, timeout = 5000, opts = {}) =>
  locator
    .first()
    .click({ timeout, ...opts })
    .then(() => {
      lastClickFailure = '';
      return true;
    })
    .catch((e) => {
      lastClickFailure = clickReason(e);
      return false;
    });

/**
 * Click one of a row's hover actions (✎, 🗑, the swatch, ⇄). They sit in `HOVER_ACTIONS`, which is
 * `pointer-events-none` until the row is hovered, and a click's hit test runs before it moves the
 * mouse — so a plain click times out as „… intercepts pointer events" against working code. Hovers
 * `row` first, then clicks `selector` inside it. Reports like `clickIfThere`.
 */
export async function rowAction(row, selector, timeout = 5000) {
  await row.first().hover({ timeout }).catch(() => {});
  return clickIfThere(row.first().locator(selector), timeout);
}

/**
 * A task row's action (+, ⇄, swatch, 🗑). They unfold from the ⋯ in the row's last cell, not on
 * row hover (`ROW_ACTIONS` in TaskTable), so `rowAction`'s hover reveals nothing here.
 */
export async function taskAction(row, selector, timeout = 5000) {
  await row.first().locator('td:last-child').hover({ timeout }).catch(() => {});
  return clickIfThere(row.first().locator(selector), timeout);
}

/**
 * Unfold every task list's „Erledigt" within `scope`: done tasks start folded, so a case that reads
 * a done row has to open them first. Returns how many it opened.
 * @param {import('playwright-core').Page | import('playwright-core').Locator} scope
 */
export async function unfoldDone(scope) {
  // A page view is up before its task list: counting then finds no „Erledigt" and opens nothing.
  // So wait for the list first — its rows, or „Erledigt" alone when every task is done.
  await scope
    .locator('tbody[data-group-id], tbody[data-done-section]')
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  const folded = scope.locator('tbody[data-done-section]:not([data-open]) button');
  const left = () => folded.count().catch(() => 0);
  let opened = 0;
  // One at a time, each awaited: clicking the same heading twice before React re-rendered it would
  // fold it again.
  for (let n = await left(); n > 0 && opened < 20; n = await left()) {
    await folded.first().click({ timeout: 5000 }).catch(() => {});
    opened++;
    await until(left, (m) => m < n, 3000);
  }
  return opened;
}

/**
 * Poll `read()` until `ok` accepts the answer, then hand the last value back — the *caller* still
 * makes the assertion, so a run that never reaches the expected state fails with the value that
 * was really there instead of with a bare timeout.
 *
 * Every drag and every undo below is one request behind the gesture that triggered it, and a
 * fixed sleep there is a coin toss in both directions (the scratchpad scripts this gate lifts
 * slept 600 ms after each drag and 200 ms × 20 after an undo).
 *
 * @template T
 * @param {() => Promise<T>} read
 * @param {(v: T) => boolean} ok
 * @returns {Promise<T>}
 */
export async function until(read, ok, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let last = await read();
  while (!ok(last) && Date.now() < deadline) {
    await sleep(150);
    last = await read();
  }
  return last;
}

/**
 * What runs mid-gesture, before the release or the drop — where the hints are on screen.
 * @typedef {(page: import('playwright-core').Page) => Promise<any>} During
 */

/** Where a live ⠿ says what it is. The one under a header-click sort says something else — see AT. */
export const HANDLE = '[title^="Zum Verschieben ziehen"]';

/**
 * Every live ⠿ that starts a native move: the reorder one above, the task row's under a header
 * sort (it still drags away to a Bereich or a page, trap 5), and a Termin's, which never reorders.
 * The disabled task handle („Spaltensortierung aktiv …") matches neither.
 */
export const MOVE_HANDLE = `${HANDLE}, [title^="Ziehen: in einen anderen"]`;

/**
 * Press and hold the primary button on a row's ⠿ — the first half of a drag, and the half that
 * decides whether there is one at all.
 *
 * Every reorderer but the arranger's runs `useDragReorder` in `mode: 'armed'`, so the row is not
 * `draggable` until a primary-button `pointerdown` lands on its handle: `locator.dragTo()` on the
 * row body is a silent no-op that reads as „reordering is broken". Match the title with `^=`,
 * never `=` — in a link list *with* categories the tooltip carries the qualifier and an exact
 * match finds nothing.
 *
 * **The return value is the gesture's own report.** A handle that is not there is a legitimate
 * state on one of these surfaces (the task table under a header-click sort renders a *disabled*
 * one with a different tooltip), and an unguarded `boundingBox()` there costs 30 s and then ends
 * the run. So a missing handle reddens a line instead: every case below whose assertion is that
 * *nothing* moved folds this boolean into its check, because „nothing moved" is also what a
 * gesture that never started looks like. Where the assertion is that something did move, the
 * assertion itself is that proof.
 */
export async function grabHandle(page, row, handle = HANDLE, timeout = 5000) {
  // Both bounded: a locator that matches nothing waits out Playwright's 30 s default here as
  // readily as anywhere else, and this function's whole contract is that it *reports* instead.
  await row.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
  await row.hover({ timeout }).catch(() => {}); // `opacity-40` at rest (WP-35), hit-testable either way
  const h = await row
    .locator(handle)
    .first()
    .boundingBox({ timeout })
    .catch(() => null);
  if (!h) return false;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  return true;
}

/**
 * The point a pointer can actually reach on `target`: the middle of the part of it that is on
 * screen — clipped by every scrolling ancestor (the page column, the sidebar's tree) and, inside
 * the page column, by the sticky page bar that covers whatever scrolled up under it. A target
 * taller than the window, or half scrolled away, is otherwise aimed at a midpoint behind the bar
 * or off screen: `mouse.move` lands on something else and the release reads exactly like a
 * refused drop. `null` when nothing of it is visible. Scrolls it in once if it is off screen, and
 * centres it if the bar still covers it: Playwright counts a target half under the bar as in view,
 * so its own scroll leaves it there.
 *
 * @returns {Promise<{ x: number, y: number } | null>}
 */
export async function aimAt(target, timeout = 5000) {
  const aim = () =>
    target
      .first()
      .evaluate(
        (el) => {
          const r = el.getBoundingClientRect();
          let top = r.top;
          let bottom = Math.min(r.bottom, window.innerHeight - 12);
          let left = r.left;
          let right = r.right;
          for (let p = el.parentElement; p; p = p.parentElement) {
            const o = getComputedStyle(p);
            if (!/(auto|scroll|hidden|clip)/.test(o.overflowY + o.overflowX)) continue;
            const pr = p.getBoundingClientRect();
            top = Math.max(top, pr.top);
            bottom = Math.min(bottom, pr.bottom);
            left = Math.max(left, pr.left);
            right = Math.min(right, pr.right);
          }
          const bar = el.closest('[data-main]')?.querySelector('[data-page-bar]');
          if (bar && !bar.contains(el)) top = Math.max(top, bar.getBoundingClientRect().bottom);
          return bottom > top + 2 && right > left + 2 ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null;
        },
        undefined,
        { timeout },
      )
      .catch(() => null);
  const t = await aim();
  if (t) return t;
  await target.first().scrollIntoViewIfNeeded({ timeout }).catch(() => {});
  const scrolled = await aim();
  if (scrolled) return scrolled;
  await target
    .first()
    .evaluate((el) => el.scrollIntoView({ block: 'center' }), undefined, { timeout })
    .catch(() => {});
  return aim();
}

/**
 * Carry a held pointer onto `target`: interpolated steps, then a 2-px nudge (trap 2).
 *
 * Both halves are load-bearing. Chromium only turns a press into a native drag once the pointer
 * has actually travelled, so a single `mouse.move` to the destination starts nothing; and the
 * last `dragover` before the release is what sets the drop target, so a move that ends exactly on
 * the previous coordinate can leave `overKey` where the run before it was. The point is
 * `aimAt`'s — the target's hittable middle, not its geometric one.
 */
export async function dragOver(page, target, timeout = 5000) {
  const t = await aimAt(target, timeout);
  // A target that is not there at all is a legitimate state for a case driving a broken build, and
  // an unguarded `evaluate` would wait out its timeout and then **throw** — ending the run with
  // the pointer still down. Report it instead, and let go first: a held button outlives the case.
  if (!t) {
    await page.mouse.up().catch(() => {});
    return false;
  }
  await page.mouse.move(t.x, t.y, { steps: 25 });
  await page.mouse.move(t.x, t.y + 2, { steps: 5 });
  return true;
}

/**
 * A native drag, whole: grab `source`'s handle, carry it onto `target`, release. Item rows drag
 * by their ⠿ and a page by its header icon — natively, so they can leave the window; sidebar rows
 * and grid tiles do not (see `pointerDrag`). `during` runs before the release, while the hint
 * (`[data-drop-hint]`) is on screen; `alt` holds Alt through the drop (a copy across seasons).
 * `ok: false` means it did not happen — no handle, or no target — and the pointer is let go.
 *
 * @param {{ handle?: string, alt?: boolean, during?: During }} [opts]
 * @returns {Promise<{ ok: boolean, during?: any }>}
 */
export async function nativeDrag(page, source, target, opts = {}) {
  const { handle = HANDLE, alt = false, during } = opts;
  if (!(await grabHandle(page, source, handle))) return { ok: false };
  if (alt) await page.keyboard.down('Alt');
  try {
    if (!(await dragOver(page, target))) return { ok: false }; // `dragOver` released it
    const seen = during ? await during(page) : undefined;
    await page.mouse.up();
    return { ok: true, during: seen };
  } finally {
    if (alt) await page.keyboard.up('Alt');
  }
}

/** `nativeDrag`'s verdict alone, for the reorder cases that read the result off the server. */
export async function dragHandleOnto(page, source, target, handle = HANDLE) {
  return (await nativeDrag(page, source, target, { handle })).ok;
}

/** The open page, picked up by its header icon (`[data-page-drag]`) and dropped on `target`. */
/** @param {{ alt?: boolean, during?: During }} [opts] */
export const dragPageIcon = (page, target, opts = {}) =>
  nativeDrag(page, page.locator('[data-page-header]'), target, { ...opts, handle: '[data-page-drag]' });

/**
 * `arrayMoveTo` spelled out over ids — the drag semantic („lift `from` out, re-insert it where
 * `to` sits"), so an expectation below is *computed* from the order that was really on screen
 * rather than written down as a literal that a fixture change would quietly invalidate.
 */
export function moveTo(ids, from, to) {
  const i = ids.indexOf(from);
  const j = ids.indexOf(to);
  if (i < 0 || j < 0 || i === j) return ids;
  const next = [...ids];
  next.splice(i, 1);
  next.splice(j, 0, from);
  return next;
}

/**
 * How often `surfaceSettled` had to fall back to a reload. Printed with the summary, because the
 * fallback is the one path here that cannot fail: see there.
 */
export let reloadedSurfaces = 0;

/**
 * How often a popover had to be opened a second time, because the scroll its own click performed
 * shut it again (#155, `scrollSettled` above).
 *
 * Counted and printed with the summary for the reason `reloadedSurfaces` is: the retry is *right* —
 * the menu really was closed by a scroll the driver caused, and the second gesture finds the row
 * where the first left it — but a green run that reached green by racing is not the same run as one
 * that never raced, and a ⚠ six hundred lines up is not something anybody reads. The number belongs
 * on the last line, beside the total.
 */
export let reopenedPopovers = 0;

/** Count one such retry and say so where it happens. The case owning the gesture calls it. */
export const notePopoverReopened = (what, attempt, of) => {
  reopenedPopovers++;
  console.log(`  ⚠     das Menü der Pille „${what}“ ging beim Öffnen wieder zu (Versuch ${attempt}/${of}, #155)`);
};

/**
 * Wait for an editing surface to leave the screen, and if it will not, reload the page.
 *
 * „zu" is the surface closing on its own; „neu geladen" is the same screen reached the way a user
 * reaches a window that has been left waiting. What the assertion reads afterwards is the same
 * either way — the page renders from the same server — which is what makes the fallback sound.
 *
 * **„offen" is nearly unreachable, and that is the honest limit of this helper.** Editing state is
 * component-local `useState`, so a reload destroys it by definition: past the fallback `gone()` is
 * true because the whole document is new, not because the editor gave up its write. „offen"
 * therefore reports a *reload that failed*, never the stuck editor it nominally guards — so a
 * genuinely wedged editor would ride through as a green line whose only trace is a word in the
 * detail. Hence the counter: every fallback says so on its own line as it happens and again in the
 * summary, so „this run reloaded its way to green" can never be read as „this run was green".
 */
export const surfaceSettled = async (page, editor) => {
  if (await gone(editor, EDITOR_GONE_MS)) return 'zu';
  reloadedSurfaces++;
  console.log(
    `  ⚠     ein Editor ging ${EDITOR_GONE_MS / 1000} s lang nicht zu — Seite neu geladen ` +
      `(${page.url().replace(UI, '') || '?'})`,
  );
  await page.reload().catch(() => {});
  await ready(page).catch(() => {});
  return (await gone(editor, 10_000)) ? 'neu geladen' : 'offen';
};

// ---------------------------------------------------------------------------- the page tree

/** `#/p/:id` — every page of the tree, the root included (`#/` shows the root too). */
export const pageHash = (id) => `/p/${id}`;

/** The page view, once mounted for `id` — `ready()` alone may still be on the previous page. */
export const pageView = (page, id) => page.locator(`[data-page="${id}"]`);

/** A new window on page `id`; whether the view mounted is the caller's to assert (`shown`). */
export const openPage = (context, id, prepare) => open(context, pageHash(id), prepare);

/** Navigate an open window to page `id` within its pin — a hash change, no reload. */
export async function gotoPage(page, id, timeout = 10_000) {
  await page.goto(`${UI}/#${pageHash(id)}`);
  return shown(pageView(page, id), timeout);
}

/** A sidebar row by page id — never a reference row (`refRow`); collapsed children are not in the DOM. */
export const treeRow = (page, id) => page.locator(`[data-tree-row="${id}"]`);

/** The italic row that shows page `id` also under `under`. */
export const refRow = (page, id, under) => page.locator(`[data-ref-row="${id}"][data-ref-under="${under}"]`);

/** A Bereich of the open page by key — the grid tile, which is what moves, resizes and wobbles. */
export const tile = (page, key) => page.locator(`[data-tile="${key}"]`);

// ---------------------------------------------------------------------------- edit mode

/**
 * Click in edit mode, where the tiles wobble (`.arrange-wobble`) and Playwright's stability wait
 * never sees the target at rest: the click fails as „element is not stable" (trap 1). The gate's
 * contexts run `reducedMotion: 'reduce'`, which stops the wobble; a `no-preference` context
 * needs `force`. Decided from the page's own media query, so no case has to remember which
 * context it is in. Reports like `clickIfThere`.
 */
export async function clickSteady(locator, timeout = 5000) {
  const still = await locator
    .page()
    .evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
    .catch(() => true);
  return clickIfThere(locator, timeout, still ? {} : { force: true });
}

/** The grid in edit mode. It exists only at 12 columns and leaves itself when the window narrows (trap 6). */
export const editingGrid = (page) => page.locator('[data-grid][data-editing="true"]');

/** Enter edit mode on the open page; true once the grid says so. */
export async function editMode(page) {
  if (await editingGrid(page).count()) return true;
  if (!(await clickIfThere(page.locator('[data-edit]')))) return false;
  return shown(editingGrid(page), 5000);
}

/** „Fertig"; true once the grid has left edit mode. */
export async function leaveEditMode(page) {
  if (!(await editingGrid(page).count())) return true;
  if (!(await clickSteady(page.locator('[data-done]')))) return false;
  return gone(editingGrid(page), 5000);
}

// ---------------------------------------------------------------------------- menus

/** An entry of an open panel by its `data-menu-item` tag (`move-to`, `move-season`, `remove`, …). */
export const menuItem = (panel, tag) => panel.locator(`[data-menu-item="${tag}"]`);

/** A panel by its `data-panel` label — portalled to the body, so never inside the row that opened it. */
const panelOf = async (page, label) => {
  const panel = page.locator(`[data-panel="${label}"]`);
  return (await shown(panel, 5000)) ? panel : null;
};

/**
 * A row's move menu: `[data-move-row]` → `[data-panel="row-move"]`. While no other season exists
 * the button *is* „Verschieben nach …" and opens the picker instead — then this answers `null`.
 */
export async function openRowMove(page, row) {
  const opened = (await row.locator('[data-row-actions]').count())
    ? await taskAction(row, '[data-move-row]')
    : await clickIfThere(row.locator('[data-move-row]'));
  if (!opened) return null;
  return panelOf(page, 'row-move');
}

/**
 * A page's menu (`[data-panel="page-menu"]`): the page bar's ⋯ for the open page, or a right-click
 * on its sidebar row for any other — the same menu either way.
 *
 * @param {import('playwright-core').Page} page
 * @param {number | null} [id]
 */
export async function openPageMenu(page, id = null) {
  const opened =
    id === null
      ? await clickIfThere(page.locator('[data-page-menu]'))
      : await clickIfThere(treeRow(page, id), 5000, { button: 'right' });
  return opened ? panelOf(page, 'page-menu') : null;
}

/** A Bereich's ⋯ (`[data-panel="bereich-settings"]`). The button exists only in edit mode, so this enters it. */
export async function openBereichMenu(page, key) {
  if (!(await editMode(page))) return null;
  if (!(await clickSteady(page.locator(`[data-bereich-settings="${key}"]`)))) return null;
  return panelOf(page, 'bereich-settings');
}

// ---------------------------------------------------------------------------- pointer gestures

/**
 * A pointer gesture — sidebar rows and grid tiles. They drag by pointer events, not natively:
 * no `dragstart`, so `locator.dragTo()` and `nativeDrag` do nothing here (trap 2). Press on
 * `from`'s hittable middle, cross the 5 px threshold, then carry in steps to `to` (a locator, or
 * a viewport point), offset by `dx`/`dy` — in the sidebar `dx` picks the depth (`TREE_INDENT`) and
 * `dy` the gap. A Bereich dragged off the grid onto a sidebar row is this gesture too, in edit
 * mode (trap 3).
 *
 * `alt` presses Alt only once past the threshold: a reference instead of a move, and only
 * mid-gesture (trap 4). `during` runs before the release, where the mid-flight cues live
 * (`[data-drop-line]`, `[data-drag-label]`, `[data-bereich-drop-chip]`, `[data-placeholder]`);
 * `release: false` leaves the button down for a case that ends the gesture with Escape.
 *
 * @param {{ dx?: number, dy?: number, alt?: boolean, release?: boolean, steps?: number, during?: During }} [opts]
 * @returns {Promise<{ ok: boolean, during?: any }>}
 */
export async function pointerDrag(page, from, to, opts = {}) {
  const { dx = 0, dy = 0, alt = false, release = true, steps = 20, during } = opts;
  const start = await aimAt(from);
  if (!start) return { ok: false };
  const end = typeof to?.evaluate === 'function' ? await aimAt(to) : to;
  if (!end) return { ok: false };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 4, start.y + 6, { steps: 3 });
  if (alt) await page.keyboard.down('Alt');
  try {
    await page.mouse.move(end.x + dx, end.y + dy, { steps });
    await page.mouse.move(end.x + dx, end.y + dy + 1, { steps: 2 });
    const seen = during ? await during(page) : undefined;
    if (release) await page.mouse.up();
    return { ok: true, during: seen };
  } finally {
    if (alt) await page.keyboard.up('Alt');
  }
}

// ---------------------------------------------------------------------------- across windows

/**
 * What a native drag out of `source` carries — the source half of a drop into another season's
 * window (BR). Two Playwright pages share no drag session, so the drop itself is handed over by
 * `dropPayload`. Recorded at `DataTransfer.prototype.setData` while a `dragstart` runs: the row's
 * handler stops propagation, so no listener after it ever sees the event, and the data is
 * unreadable once the dispatch is over. The drag then ends on the top bar, where nothing takes a
 * drop.
 *
 * @returns {Promise<{ types: string[], data: Record<string, string> } | null>}
 */
export async function captureDragPayload(page, source, handle = MOVE_HANDLE) {
  await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    w.__dragPayload = null;
    const setData = DataTransfer.prototype.setData;
    /** @type {Record<string, string> | null} */
    let writing = null;
    DataTransfer.prototype.setData = function (type, value) {
      if (writing) writing[type] = value;
      return setData.call(this, type, value);
    };
    window.addEventListener(
      'dragstart',
      () => {
        writing = {};
        // After this dispatch, whoever handled it: restore, and keep what was written.
        setTimeout(() => {
          DataTransfer.prototype.setData = setData;
          w.__dragPayload = writing && Object.keys(writing).length ? { types: Object.keys(writing), data: writing } : null;
          writing = null;
        }, 0);
      },
      { once: true, capture: true },
    );
  });
  if (!(await grabHandle(page, source, handle))) return null;
  const neutral = await aimAt(page.locator('header'));
  if (neutral) {
    await page.mouse.move(neutral.x, neutral.y, { steps: 20 });
    await page.mouse.move(neutral.x, neutral.y + 2, { steps: 3 });
  }
  await page.mouse.up().catch(() => {});
  return until(
    () => page.evaluate(() => /** @type {any} */ (window).__dragPayload),
    (v) => !!v,
    3000,
  );
}

/**
 * Hand `payload` to `target` the way a drop from another window arrives: `dragenter` and
 * `dragover` with the type names only — a real `dragover` exposes `types` and no data, and a
 * constructed `DataTransfer` would let a handler that reads data there pass headless (trap 13) —
 * then `drop` with the data. `during` runs between the two, while the hint is on screen.
 *
 * `accepted` is the target's `preventDefault` on `dragover`; `taken` the same on `drop`. A refused
 * drag ends with a `dragend` on the window instead, as a real one would.
 * @param {{ types: string[], data: Record<string, string> }} payload
 * @param {{ alt?: boolean, during?: During }} [opts]
 * @returns {Promise<{ accepted: boolean, taken: boolean, during?: any }>}
 */
export async function dropPayload(page, target, payload, opts = {}) {
  const { alt = false, during } = opts;
  if (!payload) return { accepted: false, taken: false };
  const fire = (phases) =>
    target
      .first()
      .evaluate(
        (el, { phases, payload, alt }) => {
          const r = el.getBoundingClientRect();
          let prevented = false;
          for (const phase of phases) {
            const dt = new DataTransfer();
            for (const t of payload.types) dt.setData(t, phase === 'drop' ? (payload.data[t] ?? '') : '');
            const ev = new DragEvent(phase, {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: r.left + r.width / 2,
              clientY: r.top + r.height / 2,
              altKey: alt,
              dataTransfer: dt,
            });
            el.dispatchEvent(ev);
            prevented = ev.defaultPrevented;
          }
          return prevented;
        },
        { phases, payload, alt },
        { timeout: 5000 },
      )
      .catch(() => false);
  const accepted = await fire(['dragenter', 'dragover']);
  const seen = during ? await during(page) : undefined;
  const taken = accepted ? await fire(['drop']) : false;
  // A refused drag never drops; it ends elsewhere, which is what clears the hover.
  if (!accepted) await page.evaluate(() => window.dispatchEvent(new DragEvent('dragend'))).catch(() => {});
  return { accepted, taken, during: seen };
}

// ---------------------------------------------------------------------------- toasts in the way

/**
 * Wait until no toast is on screen. They stack up from the bottom centre for six seconds each and
 * take the pointer, so a drag that starts or ends under one never reaches what is beneath — it
 * reads as a refused drop. Call it before a gesture near the bottom of the window that follows a
 * write with a toast. True once they are gone.
 */
export const noToasts = (page, timeout = 10_000) => gone(page.locator('.fixed.bottom-4 > .pointer-events-auto'), timeout);

/**
 * Cmd+Z (or, with `redo`, Cmd+Shift+Z), and wait until that step has finished: the text of the
 * toast it raised — „… rückgängig gemacht", or the refusal — or '' if none came. Waiting for the
 * write's response is not enough: `UndoProvider` stays busy until the revert's promise settles and
 * silently drops a press that arrives meanwhile, so the next of several presses goes nowhere. The
 * toast is raised in the same tick the busy flag clears. Toasts already up are tagged first, so
 * an earlier step's identical toast cannot answer for this one.
 */
export async function pressUndo(page, { redo = false, timeout = 8000 } = {}) {
  const toasts = '.fixed.bottom-4 > .pointer-events-auto';
  await page.locator(toasts).evaluateAll((els) => els.forEach((e) => e.setAttribute('data-gate-seen', '')));
  await page.keyboard.press(redo ? 'Control+Shift+z' : 'Control+z');
  return until(() => page.locator(`${toasts}:not([data-gate-seen])`).first().innerText({ timeout: 200 }).catch(() => ''), (s) => !!s, timeout);
}
