/**
 * The constants the whole gate is measured against: the two ports, the run's own tag, and the
 * three waits that are decisions rather than guesses.
 *
 * In a module of its own because everything else here imports from it and it imports nothing —
 * which is what keeps `stack.mjs` and `browser.mjs` free of a cycle.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Two levels up, not one: this file sits in `scripts/check-browser/`, not in `scripts/`. */
export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Where the client comes from. The default — and CI's path — is Vite on :5317 against an Express on
 * :4325. `CHECK_BROWSER_SERVE=built` with `CHECK_BROWSER_PORT=<n>` is a dev-only mode: the gate builds
 * the client and its own server serves it on that one port (same origin, as the packaged app does)
 * against `.demo-<n>`, so runs on different ports go side by side and beside `npm run demo`. An
 * explicit choice, never a fallback for a busy :5317.
 */
const serve = process.env.CHECK_BROWSER_SERVE;
const builtPort = Number(process.env.CHECK_BROWSER_PORT);
if (serve !== undefined && serve !== 'built') {
  console.error(`FAIL  CHECK_BROWSER_SERVE kennt nur „built“, nicht „${serve}“`);
  process.exit(1);
}
if (serve === 'built' && !(Number.isInteger(builtPort) && builtPort > 1024 && builtPort < 65536 && builtPort !== 5317)) {
  console.error('FAIL  CHECK_BROWSER_SERVE=built braucht CHECK_BROWSER_PORT=<freier Port>, z. B. 4361');
  process.exit(1);
}
/** The built client from the gate's own server, instead of Vite. */
export const BUILT = serve === 'built';

// 4317 is the dev server, 4319/4321/4323 belong to check:backup/check:dates/check:api. In the
// default mode the client cannot move: ALLOWED_ORIGINS is built from CLIENT_DEV_PORT = 5317, so a
// Vite on any other port makes every write fail with a bare 403 that reads exactly like a broken
// feature. The built mode has no Vite, and its one origin is always allowed.
export const PORT = BUILT ? builtPort : 4325;
export const UI = BUILT ? `http://localhost:${PORT}` : 'http://localhost:5317';
export const API = `http://localhost:${PORT}/api`;
/** The demo data dir this run seeds and its server reads: one per port in the built mode. */
export const DEMO_DIR = join(root, BUILT ? `.demo-${PORT}` : '.demo');
/** Where the built mode builds the client — its own, so a parallel run's build cannot swap it. */
export const CLIENT_DIST = join(root, `.demo-${PORT}-client`);

/**
 * `CHECK_BROWSER_TIMEOUT=<ms>` caps Playwright's default action and wait timeout (30 s) in every
 * context, so a dev run against a surface that has moved fails each step fast instead of waiting
 * it out. Explicit `timeout`s in a call are left alone. Unset — as in CI — changes nothing.
 */
const timeoutEnv = process.env.CHECK_BROWSER_TIMEOUT;
export const ACTION_TIMEOUT = timeoutEnv === undefined ? null : Number(timeoutEnv);
if (ACTION_TIMEOUT !== null && !(Number.isInteger(ACTION_TIMEOUT) && ACTION_TIMEOUT >= 500)) {
  console.error(`FAIL  CHECK_BROWSER_TIMEOUT braucht Millisekunden ab 500, nicht „${timeoutEnv}“`);
  process.exit(1);
}

/**
 * `CHECK_BROWSER_CPU_THROTTLE=<rate>` slows every window's renderer by that factor (CDP
 * `Emulation.setCPUThrottlingRate`), so a dev run on a fast machine loses the races a CI runner
 * loses. Dev-only, like the built mode; unset — as in CI — changes nothing.
 */
const throttleEnv = process.env.CHECK_BROWSER_CPU_THROTTLE;
export const CPU_THROTTLE = throttleEnv === undefined ? null : Number(throttleEnv);
if (CPU_THROTTLE !== null && !(CPU_THROTTLE >= 1 && CPU_THROTTLE <= 20)) {
  console.error(`FAIL  CHECK_BROWSER_CPU_THROTTLE braucht einen Faktor von 1 bis 20, nicht „${throttleEnv}“`);
  process.exit(1);
}

export const RUN = Date.now().toString(36).slice(-5);
/**
 * The „nothing found" arm of an optional chain used as a needle. A bare `''` would make every
 * `includes` and every `hasText` match *everything*, so a fixture that had gone missing would
 * report itself as present — this makes it report itself as missing instead.
 */
export const NO_MATCH = 'kein solcher Eintrag';

/**
 * How long a dialog or an inline editor may take to leave the screen after its write has already
 * landed on the server — and why the landing cases wait for that rather than for the server.
 *
 * Every write on `#/` resolves only after a blanket `invalidate()`, and the surfaces that own the
 * gesture close on *that* promise: `RecordFormModal` closes when `useGuardedAction` returns,
 * `InlineInput` calls `onDone` when the write resolves. `invalidate()` refetches every active
 * query of its page **and broadcasts**, so every other window refetches too — and this gate keeps
 * a run's worth of windows open against one Express process. Measured on a throttled run with 24
 * pages: the server had the row after ~200 ms and the dialog stayed up **20 s**; the rename's
 * input stayed open **5.6 s** past the server. On the CI runner both are longer.
 *
 * So „the server has it" is not „the gesture is finished", and a case that proceeds on the former
 * clicks into a backdrop (AQ: `saisons: keine`) or reads a heading whose text is inside an open
 * `<input>` and therefore empty (AS: „ / ABLAGE …"). Both are how this slice failed on CI while
 * being green locally 40 times.
 *
 * **And it cannot simply be waited out.** Measured on the runner: sixty seconds was not enough for
 * either, with **no error toast** beside it — so the write was not refused, it was *unsettled*.
 * Chromium holds ~6 sockets to one origin for the whole browser, this gate keeps ~30 windows open,
 * and every invalidate fans out over all of them; a refetch can queue behind a hundred others.
 * Twenty seconds is therefore a *decision point*, not a ceiling: past it, `surfaceSettled` takes
 * the page the way a user would — a reload — and says which route it took in the failure detail.
 */
export const EDITOR_GONE_MS = 20_000;
/** The same allowance for the polls that read what an editor's close reveals. */
export const SETTLED_MS = 25_000;
/** Every fixture season carries this prefix, so `finally` can sweep leftovers of a killed run. */
export const FIXTURE = 'check:browser';
