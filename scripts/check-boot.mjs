/**
 * Regression guard for the boot gesture — the one surface `npm run check:browser` deliberately
 * cannot reach.
 *
 *   npm run check:boot
 *
 * Its own gate (issue #115; docs/DECISIONS.md „The boot gate asserts accounting, never a timing"):
 * the overlay exists only in a built bundle (`'%PROD%' !== 'true'`), so this builds the client and
 * serves it from the real Express server as the packaged app does; the frame watchdog decides the
 * outcome per launch; and `reducedMotion: 'reduce'` — the escape hatch every other driving script
 * relies on, which case L guards — removes it outright.
 *
 * **What is asserted, in three tiers.**
 *
 * (a) *Invariants*, on every single boot: the legal outcome/why sets, `v: 3`, the clocks in order
 *     and inside `endMs`, `frames` present exactly when the gesture started, `abort:hitch` if and
 *     only if a judged delta reached `HITCH_MS`, `drops <= n` (the WP-61b cap, as arithmetic), the
 *     reveal beating bootBail, the report fitting the cap `electron/appLog.ts` applies to it, and
 *     the two channels — `localStorage` and the `bootSettled` bridge — carrying the same object.
 * (b) *State*: `.boot-show` observed as „svg visible while every clock but the dead man's switch
 *     still sits paused", and the phase-A invariant that a cross which never played shows nothing.
 * (c) *Caused outcomes only*: an outcome is asserted where — and only where — this file injected
 *     the cause (a slot-addressed main-thread block, a delayed asset, a dispatched pointerdown).
 *
 * **Nothing here asserts an uncaused timing.** No bound on `readyMs`, `med` or `p95`; no „must not
 * abort" without an injected reason. A red therefore means the accounting changed, never that the
 * runner was busy.
 *
 * Four bounds do read a clock, declared here because an undeclared bound is how this rots. Three
 * read the *CSS* clock, wall time the machine does not move: a played gesture's `endMs − startMs`
 * inside a 300 ms band (2599 ms at full speed, 2613 ms at 20× CPU throttling), the same under
 * 2500 ms for an aborted run, and `endMs < 7000` — a live reveal beats bootBail's dead man's
 * switch. The fourth is a floor of twenty judged frames on a played gesture, missed only below
 * ~8 fps. Readiness inside the 1200 ms deadline is decided by the *cache*, not the machine (83 ms
 * warm, 1574 ms cold-and-throttled; docs/VERIFYING.md), which is why case L2 runs first.
 *
 * **Injected shapes are sized from the cadence the run reports**, never absolutely (50 ms is
 * tolerated at 120 Hz and a `hitch` at 60), and clear their threshold by a computed margin — a
 * shape sitting *on* `drops >= n/4` is flaky by construction (docs/VERIFYING.md).
 *
 * **Not touched:** the animation, aesthetics, exact durations; anything that needs Electron main
 * (the `app-log.jsonl` writer and digest are `client/src/lib/appLog.test.ts`'s — this gate asserts
 * the report object the *page* produces); and whether pre-rastering makes later frames cheap
 * (WP-61b), a trace pair on real hardware. It asserts the mechanism, never the benefit.
 *
 * Runs on :4327 with a throwaway data dir, without :5317 or `.demo`, so it can run beside a live
 * `npm run demo`. It does rebuild `client/dist`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createCheck } from './lib/check.mjs';
import { fetch } from './lib/http.mjs';
import { requireFreePorts } from './lib/ports.mjs';
import { group, tailLog } from './lib/server.mjs';
import { waitUntil } from './lib/wait.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 4317 is the dev server; 4319/4321/4323/4325 belong to check-backup/dates/api/browser. One port:
// this server serves the built client, and `AUFTAKT_CLIENT_DIST` flips `isPackaged`, so the origin
// under test is the production one.
const PORT = 4327;
const BASE = `http://localhost:${PORT}`;

/**
 * The three constants the injected shapes are computed against — a deliberate second copy of
 * `client/index.html`'s, so moving one is a red (`assertBundle`) rather than a gate that re-derives
 * its shapes and passes (reverting WP-61's `HITCH_MS` 50 → 58, #90, would slip through case E3).
 */
const HITCH_MS = 58;
const WARM_FRAMES = 2;
/** The uniformly-slow test's floor. Case F has to clear it to abort at all — see there. */
const SLOW_MS = 22;

/** Every door the report may name. An unknown one is a report this gate has not been taught. */
const WHYS = new Set([
  'done',
  'deadline',
  'click',
  'app-failed',
  'hold-max',
  'gesture-max',
  'warm',
  'secondary',
  'reduced-motion',
  'no-prod',
  'abort:hitch',
  'abort:slow',
  'abort:drops',
  'abort:starved',
]);

const { check, count, pin } = createCheck();

/**
 * Every assertion a full run makes, exactly — pinned only when nothing failed and nothing stood
 * down, so a cadence that stands E/E2/E3 (or F) down is never a red. A new case moves it.
 */
const EXPECTED_CHECKS = 210;

/**
 * A case that could not be exercised, with the measured reason: a cadence too slow for its shape,
 * or an injected gap the runner pushed over `HITCH_MS`. Printed as it happens and in the summary,
 * so „skipped its way to green" never reads as „green".
 */
let notExercised = 0;
/** Which cases stood down, so the summary can ask whether anything is left. */
const stoodDown = new Set();
function skipCase(name, why) {
  notExercised++;
  stoodDown.add(name);
  console.log(`  --    ${name} — nicht ausgeführt: ${why}`);
}

/**
 * The cases that carry the drops arithmetic. Each of E, E2 and E3 may stand down on evidence; all
 * three at once (a median past ~29 ms) would be a green that asserted nothing about WP-61b, so that
 * is a failing check, not a note.
 */
const DROPS_CASES = ['E', 'E2', 'E3'];

// ---------------------------------------------------------------------------- the stack

/**
 * Build the client here rather than requiring one: it takes 0.4 s, and a stale `client/dist` is a
 * silent false green. Announced, because it overwrites `npm run build`'s output.
 */
function buildClient() {
  console.log('client wird gebaut (überschreibt client/dist) …');
  const t = Date.now();
  // Captured, not inherited: a good build only prints chunk-size advice. A failure prints all.
  const built = spawnSync('npm', ['--prefix', 'client', 'run', 'build'], {
    cwd: root,
    encoding: 'utf8',
    shell: true,
  });
  if (built.status !== 0) {
    console.error(`FAIL  vite build ist fehlgeschlagen (Code ${built.status})\n${built.stdout}\n${built.stderr}`);
    process.exit(1);
  }
  console.log(`… gebaut in ${Date.now() - t} ms`);
}

const dataDir = mkdtempSync(join(tmpdir(), 'auftakt-boot-'));

/** @type {import('node:child_process').ChildProcess | null} */
let server = null;
/** Last ~8 KB of the server's output, dumped when it fails to come up. */
const serverLog = tailLog(8000);

const { adopt, shutdown } = group({
  graceMs: 3000,
  cleanup: () => {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* a temp dir that outlives the run is not worth failing over */
    }
  },
});

function startServer() {
  server = adopt(
    spawn('npm', ['--prefix', 'server', 'run', 'start'], {
      cwd: root,
      env: {
        ...process.env,
        AUFTAKT_DATA_DIR: dataDir,
        AUFTAKT_PORT: String(PORT),
        // The point: the server serves `client/dist` at its own origin, as the packaged app does.
        AUFTAKT_CLIENT_DIST: join(root, 'client', 'dist'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
      // Own process group, so the whole shell/npm/tsx tree goes down at once (DBW-10).
      detached: process.platform !== 'win32',
    }),
  );
  serverLog.attach(server);
}

const waitForServer = () =>
  waitUntil(() => fetch(`${BASE}/api/health`).then((r) => r.ok), {
    timeoutMs: 60_000,
    intervalMs: 200,
    dead: () => (server?.exitCode == null ? null : `Server ist beendet (Code ${server.exitCode})\n${serverLog.read()}`),
    onTimeout: () => `Server kam nicht hoch\n${serverLog.read()}`,
  });

/**
 * Believe nothing until the served document is the production overlay: against an unreplaced
 * `%PROD%` every report reads `skip / no-prod`, a green-looking nothing. Also guards the constants
 * the injected shapes are computed from.
 *
 * @returns {Promise<string>} the served index.html
 */
async function assertBundle() {
  const html = await (await fetch(`${BASE}/`)).text();
  // All three read literals out of an inline `<script>`; if Vite ever minifies it, all three fail
  // at once — hence the shared hint.
  const hint = 'kein Treffer — wenn alle drei Zeilen rot sind, minifiziert der Build inzwischen das Inline-Skript';
  check('the served document carries the overlay', html.includes('id="boot-overlay"'), hint);
  check(
    "…and it is a production build ('%PROD%' replaced)",
    html.includes("'true' !== 'true'"),
    html.includes('%PROD%') ? 'unersetzt' : hint,
  );
  check(
    `…and still declares HITCH_MS ${HITCH_MS} / WARM_FRAMES ${WARM_FRAMES} / SLOW_MS ${SLOW_MS}, which this gate's shapes are derived from`,
    html.includes(`var HITCH_MS = ${HITCH_MS};`) &&
      html.includes(`var WARM_FRAMES = ${WARM_FRAMES};`) &&
      html.includes(`var SLOW_MS = ${SLOW_MS};`),
    hint,
  );
  return html;
}

/**
 * The cap main applies to a report before `app-log.jsonl`, read out of `electron/appLog.ts` so the
 * two cannot drift: an oversized report becomes `{"outcome":"invalid-report"}`, and nothing else
 * checks the real overlay's report fits. A regex that stops matching fails rather than defaults.
 */
function reportCap() {
  const src = readFileSync(join(root, 'electron', 'appLog.ts'), 'utf8');
  const m = /BOOT_REPORT_MAX_CHARS\s*=\s*(\d+)/.exec(src);
  return m ? Number(m[1]) : NaN;
}

// ---------------------------------------------------------------------------- the browser

/**
 * Everything this gate observes from inside the page, via `addInitScript` — the only moment early
 * enough, since `data-boot` is set while the document parses. Recorders, except where a case asks
 * for a cause:
 *
 * - the **bridge stub**: `bootSettled` is the channel main writes `app-log.jsonl` from, so the
 *   report is captured there and compared with the `localStorage` copy. Omitted for case M.
 * - the **phase log** (`data-boot`) and **class log**, sampled with the svg's visibility and every
 *   animation's play state — what makes `.boot-show` assertable as a state.
 * - **slot-addressable injection**: our rAF, registered from a `MutationObserver` microtask, runs
 *   after the watchdog's in every frame from `data-boot="play"`, so blocking in callback *k*
 *   inflates delta *k*; delta 1 is `warm` (docs/VERIFYING.md).
 * - the two **dispatched pointerdowns**, the only way to hit the hold and show frames unraced.
 *
 * `observe(document, …)`, not `document.documentElement`: there is none yet when an init script
 * runs, and the throw would silently disable everything after it.
 *
 * @typedef {object} BootOpts what a case asks this harness to do to the boot it is about to take
 * @property {{ slot: number, ms: number }[]} [plan] frames to block, addressed by slot (delta 1 is
 *   `warm`), each for that many milliseconds
 * @property {'throw' | 'hold-click' | 'show-click' | null} [mode] the one injected cause, if any
 * @property {number} [delayMs] how long the bundle is held back, and with it readiness
 * @property {boolean} [reduce] take the boot in the `reducedMotion: 'reduce'` context
 * @property {boolean} [bridge] install the `window.auftakt` stub (case M is the run without one)
 * @property {boolean} [noboot] load with `?noboot=1`
 *
 * @param {BootOpts} opts
 */
function pageHarness(opts) {
  const w = /** @type {any} */ (window);
  w.__boot = [];
  w.__phase = [];
  w.__marks = [];
  if (opts.bridge) {
    // Only `bootSettled` records; the rest is what the app touches during a boot.
    w.auftakt = {
      bootSettled: (r) => {
        w.__boot.push(r);
        return Promise.resolve();
      },
      getVersion: () => Promise.resolve('0.0.0-test'),
      onBackupConfigChanged: () => () => {},
      platform: 'darwin',
    };
  }
  if (opts.mode === 'throw') {
    // `window.onerror` → `signalFailed()` → `html[data-app-failed]`, which `start()` reads. The
    // listener is on `auftakt:mounted` because that fires before readiness is announced.
    document.addEventListener('auftakt:mounted', () => {
      throw new Error('boom (injected by check:boot)');
    });
  }
  const plan = opts.plan ?? [];
  const obs = new MutationObserver((records) => {
    for (const rec of records) {
      const el = /** @type {any} */ (rec.target);
      if (rec.attributeName === 'data-boot') {
        const phase = document.documentElement.dataset.boot;
        w.__phase.push({ phase, inert: !!(/** @type {any} */ (document.getElementById('root'))?.inert) });
        if (phase === 'hold' && opts.mode === 'hold-click') {
          document.getElementById('boot-overlay')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        }
        if (phase === 'play' && plan.length > 0) {
          const last = plan[plan.length - 1].slot;
          let k = 0;
          const step = () => {
            k++;
            for (const p of plan) {
              if (p.slot !== k) continue;
              const until = performance.now() + p.ms;
              while (performance.now() < until) {
                /* block the main thread, which is what the watchdog measures */
              }
            }
            if (k <= last) requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }
      }
      if (rec.attributeName === 'class' && el?.id === 'boot-overlay') {
        const svg = el.querySelector('svg');
        const anims = document.getAnimations();
        w.__marks.push({
          cls: el.className,
          phase: document.documentElement.dataset.boot,
          vis: svg ? getComputedStyle(svg).visibility : 'weg',
          paused: anims.filter((a) => a.playState === 'paused').length,
          running: anims
            .filter((a) => a.playState === 'running')
            .map((a) => /** @type {any} */ (a).animationName ?? '?'),
        });
        if (opts.mode === 'show-click' && el.className.includes('boot-show')) {
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        }
      }
    }
  });
  obs.observe(document, { attributes: true, subtree: true, attributeFilter: ['data-boot', 'class'] });
}

/** @type {import('playwright-core').Browser | null} */
let browser = null;
/** @type {import('playwright-core').BrowserContext | null} */
let ctx = null;
/** @type {import('playwright-core').BrowserContext | null} */
let reduceCtx = null;

/**
 * One cold boot, harvested. A fresh page per case, not a reload (sessionStorage is per tab): a cold
 * start sharing the context's HTTP and code caches, like an installed app's later launches, which
 * keeps `readyMs` far from the 1200 ms deadline (docs/VERIFYING.md).
 *
 * @param {BootOpts} [opts]
 */
async function boot({ plan = [], mode = null, delayMs = 0, reduce = false, bridge = true, noboot = false } = {}) {
  const page = await /** @type {import('playwright-core').BrowserContext} */ (reduce ? reduceCtx : ctx).newPage();
  /** @type {string[]} */
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.addInitScript(pageHarness, { plan, mode, bridge });
  if (delayMs > 0) {
    // The bundle, held back — the honest way to reach the deadline, the hold's failsafe and a hold
    // long enough to click into. The emoji chunk and the stylesheet do not match this glob.
    await page.route('**/assets/index-*.js', async (route) => {
      await new Promise((r) => setTimeout(r, delayMs));
      await route.continue();
    });
  }
  await page.goto(`${BASE}/${noboot ? '?noboot=1' : ''}`);
  const settled = await page
    .waitForSelector('html[data-boot="done"]', { timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  const got = await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    // `any`: the parsed report, the string this leaves behind when it will not parse, or `null`
    // when the key is not there — case M reads fields off it, the invariants read the marker.
    /** @type {any} */
    let ls = null;
    try {
      ls = JSON.parse(localStorage.getItem('auftakt-boot-report') ?? 'null');
    } catch {
      ls = 'unparsbar';
    }
    return {
      bridge: w.__boot ?? [],
      phase: w.__phase ?? [],
      marks: w.__marks ?? [],
      ls,
      overlay: !!document.getElementById('boot-overlay'),
      rootInert: !!(/** @type {any} */ (document.getElementById('root'))?.inert),
    };
  });
  await page.close();
  const r = got.bridge[0] ?? got.ls ?? null;
  console.log(
    `  ·     ${r?.outcome ?? '?'}/${r?.why ?? '?'} · bereit ${r?.readyMs} · show ${r?.showMs} · start ${r?.startMs} · ende ${r?.endMs}` +
      (r?.frames
        ? ` · lead ${r.frames.lead} warm ${r.frames.warm}/${r.frames.warm2} · n ${r.frames.n} med ${r.frames.med} p95 ${r.frames.p95} worst ${r.frames.worst} drops ${r.frames.drops}`
        : ''),
  );
  return { settled, errs, ...got, r };
}

/** The `.boot-show` samples that precede `.boot-play` — the two paused, visible frames (WP-61b). */
const showFrames = (g) =>
  g.marks.filter((m) => m.cls.includes('boot-show') && !m.cls.includes('boot-play') && !m.cls.includes('boot-cross'));

const CAP = reportCap();

/**
 * Tier (a): what every boot must satisfy, whatever door it left by. Only `endMs < 7000` reads a
 * clock, and it is the statement that a live reveal beats bootBail (moved to 7000 in WP-61b).
 */
function invariants(tag, g) {
  const r = g.r;
  check(`${tag}: settled, the node is gone and #root is live`, g.settled && !g.overlay && !g.rootInert);
  check(`${tag}: no page error`, g.errs.length === 0, g.errs[0] ?? '');
  check(`${tag}: the report is v:3`, r?.v === 3, `v=${r?.v}`);
  check(`${tag}: the outcome is one of play/cross/skip`, ['play', 'cross', 'skip'].includes(r?.outcome), String(r?.outcome));
  check(`${tag}: the door has a name this gate knows`, WHYS.has(r?.why), String(r?.why));
  const clocks = ['readyMs', 'showMs', 'startMs'].map((k) => r?.[k]).filter((v) => typeof v === 'number');
  check(
    `${tag}: ready → show → start → end, in order and all inside endMs`,
    clocks.every((v, i) => v >= 0 && (i === 0 || v >= clocks[i - 1])) && clocks.every((v) => v <= r?.endMs),
    `${r?.readyMs} / ${r?.showMs} / ${r?.startMs} / ${r?.endMs}`,
  );
  check(
    `${tag}: a gesture that started was shown first (startMs ⇒ showMs)`,
    r?.startMs === null || typeof r?.showMs === 'number',
    `show ${r?.showMs}, start ${r?.startMs}`,
  );
  check(
    `${tag}: frames are recorded exactly when the gesture started`,
    (typeof r?.startMs === 'number') === (r?.frames !== null && r?.frames !== undefined),
    `start ${r?.startMs}, frames ${r?.frames ? 'ja' : 'nein'}`,
  );
  check(`${tag}: the reveal beat bootBail (endMs < 7000)`, r?.endMs < 7000, `${r?.endMs}`);
  const len = JSON.stringify(r ?? null).length;
  check(
    `${tag}: the report fits the cap main applies to it (${CAP})`,
    Number.isFinite(CAP) && len <= CAP,
    Number.isFinite(CAP) ? `${len} Zeichen` : 'BOOT_REPORT_MAX_CHARS nicht gefunden',
  );
  if (r?.frames) {
    const f = r.frames;
    check(
      `${tag}: abort:hitch if and only if a judged delta reached ${HITCH_MS}`,
      (r.why === 'abort:hitch') === (f.worst >= HITCH_MS),
      `why ${r.why}, worst ${f.worst}`,
    );
    check(`${tag}: every late delta was billed once (drops ≤ n)`, f.drops <= f.n, `${f.drops} / ${f.n}`);
    check(
      `${tag}: lead and both exempt head frames are recorded`,
      [f.lead, f.warm, f.warm2].every((v) => typeof v === 'number'),
      `lead ${f.lead}, warm ${f.warm}, warm2 ${f.warm2}`,
    );
  }
  if (g.bridge.length > 0) {
    check(
      `${tag}: the bridge and localStorage carry the same report`,
      JSON.stringify(g.bridge[0]) === JSON.stringify(g.ls),
      JSON.stringify(g.ls)?.slice(0, 120),
    );
  }
}

// ---------------------------------------------------------------------------- the run

/*
 * Refuse to run while anything holds :4327 — before the build, or the run measures a bundle
 * nobody built here.
 */
await requireFreePorts(
  [PORT],
  (port, host) =>
    `FAIL  Port ${port} ist belegt (${host}) — vermutlich ein übrig gebliebener Server aus einem\n` +
    `      früheren Lauf. Dieser Lauf würde gegen dessen Bundle prüfen.\n` +
    `      Beenden mit:  lsof -ti tcp:${port} | xargs kill`,
);
buildClient();
startServer();
await waitForServer();
console.log(`\nBundle auf ${BASE} (Datenverzeichnis ${dataDir})\n`);

try {
  await assertBundle();
  browser = await chromium.launch();
  ctx = await browser.newContext({ reducedMotion: 'no-preference', viewport: { width: 1400, height: 1000 } });
  // Its own context, since `reducedMotion` is per context — and caches are too, so L runs last.
  reduceCtx = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1400, height: 1000 } });

  // ---- L2: a secondary window skips — and warms the caches for everything below ----------------
  {
    const g = await boot({ noboot: true });
    check(
      'L2: ?noboot skips the gesture as `secondary`',
      g.r?.outcome === 'skip' && g.r?.why === 'secondary',
      `${g.r?.outcome}/${g.r?.why}`,
    );
    check('L2: …and never holds', g.phase.map((p) => p.phase).join('→') === 'done', g.phase.map((p) => p.phase).join('→'));
    invariants('L2', g);
  }

  // ---- A: a cold boot of the built bundle plays the gesture to its end -------------------------
  const first = await boot();
  invariants('A', first);
  const played = check(
    'A: a cold boot plays the gesture through to `done`',
    first.r?.outcome === 'play' && first.r?.why === 'done',
    `${first.r?.outcome}/${first.r?.why}, bereit ${first.r?.readyMs} ms` +
      (first.r?.why === 'deadline' ? ' — die App war nicht binnen GESTURE_DEADLINE bereit' : ''),
  );
  check(
    'A: the phases walk hold → play → done',
    first.phase.map((p) => p.phase).join('→') === 'hold→play→done',
    first.phase.map((p) => p.phase).join('→'),
  );
  check(
    'A: #root is inert while the overlay holds and free once it is gone',
    first.phase.some((p) => p.phase === 'hold' && p.inert) && first.rootInert === false,
    JSON.stringify(first.phase),
  );
  const span = (first.r?.endMs ?? 0) - (first.r?.startMs ?? 0);
  check(
    'A: the reveal came from the gesture’s own fade, not a failsafe (2500 < endMs − startMs < 2800)',
    played && span > 2500 && span < 2800,
    `${Math.round(span)} ms`,
  );
  check(
    'A: the watchdog judged well past its first window',
    (first.r?.frames?.n ?? 0) > 20,
    `n ${first.r?.frames?.n}, med ${first.r?.frames?.med}`,
  );

  /**
   * The cadence this machine delivers, and the gap sizes derived from it. A block of `b` ms in an
   * rAF callback yields a delta of `floor(b / med) * med`, so a gap of `k` intervals is asked for
   * as `k * med + 1` (45 ms gives 41.7 at an 8.3 ms median, 33.3 at 16.7).
   *
   * `STEPS` is the most intervals still under `HITCH_MS` — three at 60 Hz, six at 120. `GAP_A` asks
   * for that (the customer's 50.1 ms at 60 Hz) and `GAP_B` for about half, re-enacting his aborted
   * window (50.1 + 33.3): the pair is what lets case E discriminate the WP-61b cap at both refresh
   * rates, which neither a lone gap nor a hardcoded size can.
   *
   * `med + 0.2`, because `med` is reported to one decimal: reading 8.2 vs 8.3 flips
   * `floor(57.9 / med)` between seven (58.3 ms real, over the bound) and six — one run in three.
   * `STEPS_SAFE` is one interval lower, for case E2, which needs *late* gaps, so an overshoot in E
   * and E3 cannot take the whole drops family down.
   *
   * `HITCH_MS` itself is guarded by `assertBundle`, not by E/E3 aborting on a revert to 50 — that
   * is decided in the first decimal. The `abort:hitch` invariant catches a change to the judge.
   */
  const med = first.r?.frames?.med ?? 0;
  const STEPS = med > 0 ? Math.floor((HITCH_MS - 0.1) / (med + 0.2)) : 0;
  const STEPS_SAFE = Math.max(2, STEPS - 1);
  const gap = (k) => Math.round(k * med) + 1;
  const GAP_A = gap(STEPS);
  const GAP_B = gap(Math.ceil(STEPS / 2));
  const GAP_SAFE = gap(STEPS_SAFE);
  // Below two intervals a gap cannot be billed as a lost slot, so the drops shapes stand down on
  // the arithmetic, with the number, rather than go red for a slow panel.
  const gapsUsable = played && STEPS >= 2;
  console.log(
    `\n  Kadenz: med ${med} ms — die tolerierte Bandbreite fasst ${STEPS} Bilder;` +
      ` Lücken ${GAP_A}/${GAP_B} ms, robuste ${GAP_SAFE} ms\n`,
  );

  /**
   * Did an injected gap land past `HITCH_MS` after all (the runner added a frame)? The cases stand
   * down on it with the number; the `abort:hitch` invariant still holds over such a run.
   */
  const overshot = (g) => (g.r?.frames?.worst ?? 0) >= HITCH_MS;

  /**
   * Boot a shape, and if `drops` is over the ceiling, boot it once more and believe the second
   * reading. The ceiling is the one subject the runner contributes to (its own late frames are
   * billed too); an uncapped bill is over it every time, machine noise almost never twice. One
   * announced retry rescues a noisy run, never a defect — and skips nothing.
   */
  async function bootUnderCeiling(label, opts, ceiling) {
    let g = await boot(opts);
    if (!overshot(g) && (g.r?.frames?.drops ?? 0) > ceiling) {
      console.log(
        `  ⚠     ${label}: drops ${g.r?.frames?.drops} über der Schranke ${ceiling} — der Lauf hatte eigene` +
          ` Aussetzer, wird einmal wiederholt`,
      );
      g = await boot(opts);
    }
    return g;
  }

  // ---- B: `.boot-show` — visible while every clock but the bail still sits at zero -------------
  {
    const g = await boot();
    const s = showFrames(g);
    check('B: .boot-show lands before .boot-play, once', s.length === 1, JSON.stringify(g.marks.map((m) => m.cls)));
    check(
      'B: the svg is visible while the overlay is still holding',
      s[0]?.vis === 'visible' && s[0]?.phase === 'hold',
      JSON.stringify(s[0] ?? null),
    );
    check(
      'B: …and nothing but the dead man’s switch is running',
      s[0]?.paused === 11 && s[0]?.running.join() === 'bootBail',
      `${s[0]?.paused} pausiert, laufend: ${s[0]?.running.join() || 'nichts'}`,
    );
    check(
      'B: the raster is paid between showMs and startMs',
      typeof g.r?.showMs === 'number' && typeof g.r?.startMs === 'number' && g.r.showMs <= g.r.startMs,
      `${g.r?.showMs} → ${g.r?.startMs}`,
    );
  }

  // ---- C / C2: the two exempt head frames (WP-61) ----------------------------------------------
  for (const slot of [2, 1]) {
    const tag = slot === 2 ? 'C' : 'C2';
    const field = slot === 2 ? 'warm2' : 'warm';
    const g = await boot({ plan: [{ slot, ms: 150 }] });
    invariants(tag, g);
    check(
      `${tag}: a 150 ms block in slot ${slot} is recorded as ${field}`,
      (g.r?.frames?.[field] ?? 0) >= 140,
      `${field} ${g.r?.frames?.[field]}`,
    );
    check(
      `${tag}: …and judged by nobody`,
      g.r?.why !== 'abort:hitch' && (g.r?.frames?.worst ?? 999) < HITCH_MS,
      `why ${g.r?.why}, worst ${g.r?.frames?.worst}`,
    );
  }

  // ---- D: past the exemption a real hitch still aborts ------------------------------------------
  {
    const g = await boot({ plan: [{ slot: WARM_FRAMES + 1, ms: 150 }] });
    invariants('D', g);
    check(
      `D: the same 150 ms in slot ${WARM_FRAMES + 1} — the first judged delta — crosses as abort:hitch`,
      g.r?.outcome === 'cross' && g.r?.why === 'abort:hitch',
      `${g.r?.outcome}/${g.r?.why}`,
    );
    check('D: …on the injected delta itself', (g.r?.frames?.worst ?? 0) >= 140, `worst ${g.r?.frames?.worst}`);
  }

  // ---- E: the customer's window, re-enacted (WP-61b) --------------------------------------------
  if (!gapsUsable) skipCase('E', `die tolerierte Bandbreite fasst nur ${STEPS} Bilder (med ${med} ms)`);
  else {
    const g = await bootUnderCeiling(
      'E',
      {
        plan: [
          { slot: 5, ms: GAP_A },
          { slot: 7, ms: GAP_B },
        ],
      },
      4,
    );
    invariants('E', g);
    if (overshot(g)) skipCase('E', `die eingespielte Lücke ist übergelaufen (${g.r?.frames?.worst} ≥ ${HITCH_MS})`);
    else {
      check(
        'E: two tolerated gaps in one window play through to `done`',
        g.r?.outcome === 'play' && g.r?.why === 'done',
        `${g.r?.outcome}/${g.r?.why}, worst ${g.r?.frames?.worst}`,
      );
      // Exact arithmetic, not a product of the *rounded* median (33.3 against 33.4 once went red).
      // Below: each gap was billed at all; capped, each bills one, leaving two frames of room for
      // the runner's own. Uncapped the pair bills three at 60 Hz and seven at 120: the WP-61b
      // canary.
      check(
        'E: both gaps were late enough to be billed, and each was billed once',
        (g.r?.frames?.drops ?? 0) >= 2 && (g.r?.frames?.drops ?? 99) <= 4,
        `drops ${g.r?.frames?.drops}, worst ${g.r?.frames?.worst}, med ${g.r?.frames?.med}`,
      );
    }
  }

  // ---- E2: a fourth late frame in the same window still crosses ---------------------------------
  if (!gapsUsable) skipCase('E2', `die tolerierte Bandbreite fasst nur ${STEPS} Bilder (med ${med} ms)`);
  else {
    // `GAP_SAFE`, not `GAP_A`: four *late* frames an overshoot cannot reach, so the family check
    // stays satisfiable when E and E3 stand down.
    const g = await boot({ plan: [5, 7, 9, 11].map((slot) => ({ slot, ms: GAP_SAFE })) });
    invariants('E2', g);
    // Four, not three: three sits exactly on `drops >= n / 4` at an 8.3 ms median and was flaky
    // (docs/VERIFYING.md carries the arithmetic).
    if (overshot(g)) skipCase('E2', `die eingespielte Lücke ist übergelaufen (${g.r?.frames?.worst} ≥ ${HITCH_MS})`);
    else
      check(
        'E2: four late frames in one window cross anyway (drops or starved)',
        g.r?.outcome === 'cross' && /^abort:(drops|starved)$/.test(g.r?.why),
        `${g.r?.outcome}/${g.r?.why}, drops ${g.r?.frames?.drops}`,
      );
  }

  // ---- E3: the largest gap HITCH_MS still calls noise --------------------------------------------
  if (!gapsUsable) skipCase('E3', `die tolerierte Bandbreite fasst nur ${STEPS} Bilder (med ${med} ms)`);
  else {
    const g = await bootUnderCeiling('E3', { plan: [{ slot: 6, ms: GAP_A }] }, 3);
    invariants('E3', g);
    const worst = g.r?.frames?.worst ?? 0;
    if (overshot(g)) skipCase('E3', `die eingespielte Lücke ist übergelaufen (${worst} ≥ ${HITCH_MS})`);
    else {
      check(
        `E3: a lone ${worst} ms gap inside the tolerated band plays on`,
        g.r?.outcome === 'play' && g.r?.why === 'done',
        `${g.r?.outcome}/${g.r?.why}, worst ${worst}`,
      );
      // Uncapped this gap bills `round(worst/med) - 1` — five at 8.3 ms, the 120 Hz false abort
      // WP-61b repaired. Capped, one, with two frames of room. The floor (as in E) stops a boot
      // with no gap at all — an injection that silently stopped (docs/VERIFYING.md, the
      // init-script observer) — from passing.
      check(
        'E3: …and is billed once, not per slot it spans',
        (g.r?.frames?.drops ?? 0) >= 1 && (g.r?.frames?.drops ?? 99) <= 3,
        `drops ${g.r?.frames?.drops}, worst ${worst}`,
      );
    }
  }

  // ---- F: cadence that degrades after two clean windows aborts ----------------------------------
  //
  // In intervals, like every shape: a flat 30 ms block inverted this case's outcome below ~34 Hz.
  // `SLOW_FACTOR_STEPS` is the fewest intervals whose product with `med` clears the uniformly-slow
  // test's floor, `nominal > max(SLOW_MS, quick * 1.35)` — with 29 clean frames first, `SLOW_MS`
  // decides: two at 60 Hz (33.4 > 22), three at 120 (24.9 > 22).
  if (!gapsUsable) skipCase('F', `die tolerierte Bandbreite fasst nur ${STEPS} Bilder (med ${med} ms)`);
  else {
    const k = Math.max(2, Math.floor(SLOW_MS / med) + 1);
    if (k > STEPS) skipCase('F', `eine Verlangsamung um ${k} Bilder überschritte HITCH_MS (med ${med} ms)`);
    else {
      // From slot 30, so `quick` has a low tenth percentile first — slowness from frame one is the
      // watchdog's documented blind spot.
      const block = Math.round(k * med) + 1;
      const g = await boot({ plan: Array.from({ length: 60 }, (_, i) => ({ slot: i + 30, ms: block })) });
      invariants('F', g);
      check(
        'F: a cadence that degrades mid-gesture aborts (slow or drops — the door is not fixed)',
        g.r?.outcome === 'cross' && /^abort:(slow|drops)$/.test(g.r?.why),
        `${g.r?.outcome}/${g.r?.why}, ${k} Bilder à ${med} ms, med ${g.r?.frames?.med}, quick ${g.r?.frames?.quick}`,
      );
      // Against the *gesture's* clock: slot 30's wall time scales with `med`, so a fixed `endMs`
      // ceiling means nothing on a slow runner. `endMs - startMs` is CSS wall time (see header).
      check(
        'F: …and does not reach the gesture’s own fade',
        (g.r?.endMs ?? 9999) - (g.r?.startMs ?? 0) < 2500,
        `${Math.round((g.r?.endMs ?? 0) - (g.r?.startMs ?? 0))} ms nach dem Start`,
      );
    }
  }

  // ---- G: a click during the hold forfeits the gesture and shows nothing -------------------------
  {
    const g = await boot({ mode: 'hold-click', delayMs: 900 });
    invariants('G', g);
    check(
      'G: a pointerdown in the hold crosses as `click`, with the gesture never started',
      g.r?.outcome === 'cross' && g.r?.why === 'click' && g.r?.startMs === null && g.r?.showMs === null,
      `${g.r?.outcome}/${g.r?.why}, show ${g.r?.showMs}, start ${g.r?.startMs}`,
    );
    check(
      'G: the phase-A promise holds — nothing was ever drawn',
      g.marks.every((m) => m.vis !== 'visible'),
      JSON.stringify(g.marks.map((m) => [m.cls, m.vis])),
    );
  }

  // ---- H: a click inside the show frames — the v:3 signature -------------------------------------
  {
    const g = await boot({ mode: 'show-click' });
    invariants('H', g);
    check(
      'H: a cross inside the show frames files showMs with startMs null',
      typeof g.r?.showMs === 'number' && g.r?.startMs === null && g.r?.why === 'click',
      `show ${g.r?.showMs}, start ${g.r?.startMs}, why ${g.r?.why}`,
    );
    check(
      'H: the parked hand does not ride the fade — .boot-show is stripped',
      g.marks.filter((m) => m.cls.includes('boot-cross')).every((m) => m.vis === 'hidden'),
      JSON.stringify(g.marks.map((m) => [m.cls, m.vis])),
    );
  }

  // ---- I: past the deadline the gesture is forfeit ------------------------------------------------
  {
    const g = await boot({ delayMs: 1500 });
    invariants('I', g);
    check(
      'I: readiness past GESTURE_DEADLINE crosses as `deadline`',
      g.r?.outcome === 'cross' && g.r?.why === 'deadline' && (g.r?.readyMs ?? 0) > 1200,
      `${g.r?.outcome}/${g.r?.why}, bereit ${g.r?.readyMs}`,
    );
    check('I: …showing nothing on the way out', g.marks.every((m) => m.vis !== 'visible'));
  }

  // ---- J: the hold has a floor -------------------------------------------------------------------
  {
    const g = await boot({ delayMs: 4200 });
    invariants('J', g);
    check(
      'J: an app that never signals is revealed by hold-max',
      g.r?.why === 'hold-max' && g.r?.outcome === 'cross',
      `${g.r?.outcome}/${g.r?.why}`,
    );
    check(
      'J: …at HOLD_MAX plus its cross-fade, far short of the bail',
      (g.r?.endMs ?? 0) > 3400 && (g.r?.endMs ?? 9999) < 4200,
      `${g.r?.endMs} ms`,
    );
  }

  // ---- K: an app that collapsed reveals without celebrating ---------------------------------------
  {
    const g = await boot({ mode: 'throw' });
    check(
      'K: a throw before readiness crosses as `app-failed`',
      g.r?.outcome === 'cross' && g.r?.why === 'app-failed',
      `${g.r?.outcome}/${g.r?.why}`,
    );
  }

  // ---- M: without a bridge the report still files --------------------------------------------------
  {
    const g = await boot({ bridge: false });
    check('M: a page with no window.auftakt throws nothing', g.errs.length === 0 && g.bridge.length === 0, g.errs[0] ?? '');
    check(
      'M: …and localStorage still carries the report',
      g.ls?.v === 3 && g.ls?.outcome === 'play',
      `${g.ls?.outcome}/${g.ls?.why}`,
    );
  }

  // ---- L: reduced motion removes it outright — the hatch the whole suite depends on ----------------
  {
    const g = await boot({ reduce: true });
    check(
      'L: prefers-reduced-motion skips the gesture outright',
      g.r?.outcome === 'skip' && g.r?.why === 'reduced-motion',
      `${g.r?.outcome}/${g.r?.why}`,
    );
    check(
      'L: …without ever holding, so no driving script waits for a phase',
      g.phase.map((p) => p.phase).join('→') === 'done',
      g.phase.map((p) => p.phase).join('→'),
    );
    check('L: …and #root is never inert', g.phase.every((p) => !p.inert) && !g.rootInert);
    check('L: the overlay node is gone', !g.overlay);
  }

  const anyDrops = DROPS_CASES.some((c) => !stoodDown.has(c));
  check(
    'the drops arithmetic was exercised at all (E, E2 or E3)',
    anyDrops,
    anyDrops ? '' : `alle drei standen ab — med ${med} ms, die tolerierte Bandbreite fasst ${STEPS} Bilder`,
  );

  if (count.failures === 0 && notExercised === 0) pin(EXPECTED_CHECKS);

  console.log(
    `\n${count.failures ? `✗ ${count.failures} Fehler` : '✓ alles ok'} (${count.checks} Prüfungen)` +
      (notExercised ? ` — ${notExercised}× nicht ausgeführt (siehe -- oben)` : ''),
  );
} catch (err) {
  check('run completed', false, err instanceof Error ? err.message : String(err));
  if (serverLog.read()) console.error(`\n--- Server-Ausgabe (Ende) ---\n${serverLog.read().slice(-2000)}`);
} finally {
  if (browser) await browser.close();
}

await shutdown(count.failures === 0 ? 0 : 1);
