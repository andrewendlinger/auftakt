/**
 * The demo stack — the Express on :4325 and the Vite on :5317, or in the built mode one server on
 * its own port — and the JSON round trip to it.
 *
 * In the default mode `scripts/demo.mjs` is the stack, deliberately — it already rebuilds `.demo`
 * before starting, already runs the two dev servers in their own process group and already reaps
 * that group.
 */
import { spawn, spawnSync } from 'node:child_process';
import { join, sep } from 'node:path';
import { fetch, request } from '../lib/http.mjs';
import { group, tailLog } from '../lib/server.mjs';
import { waitUntil } from '../lib/wait.mjs';
import { API, BUILT, CLIENT_DIST, DEMO_DIR, PORT, UI, root } from './config.mjs';

/**
 * `Response.json()` is typed `Promise<unknown>` and every assertion below reads a field off the
 * result; narrowing each would mean restating the API's response shape inside the script whose
 * job is to catch the server disagreeing with it.
 * @returns {Promise<any>}
 */
export async function api(path, init) {
  const res = await fetch(`${API}${path}`, init);
  return res.json().catch(() => ({}));
}

/**
 * Bind an API path to one season, for the fixture seasons the cases below work in.
 *
 * `?season=` is the header's twin — the middleware takes either, and a bare `fetch` has no header
 * to send. One factory rather than one closure per case: the two differ only in the id, and a
 * second copy is how the query-vs-`?` branch would start disagreeing with itself.
 */
export const scoped = (id) => (path) => `${path}${path.includes('?') ? '&' : '?'}season=${id}`;

/**
 * A request body as JSON, or `{}` for anything that is not.
 *
 * The `page.on('request')` listeners below run **outside** this file's `try`, so a `JSON.parse`
 * that throws in one is an unhandled rejection that ends the process instead of failing a line —
 * the same class the route handlers' `catch` closes. Nothing on these pages sends a non-JSON
 * PATCH body today; this is what keeps that from being load-bearing.
 * @returns {any}
 */
export const jsonOr = (raw) => {
  try {
    return JSON.parse(raw ?? '{}');
  } catch {
    return {};
  }
};

/** @returns {Promise<{ status: number, body: any }>} */
export async function send(method, path, body) {
  return request(`${API}${path}`, { method, body });
}

/**
 * The stack is `scripts/demo.mjs`, not a hand-rolled spawn pair: it already rebuilds `.demo`
 * before starting, already runs the two dev servers in their own process group and already
 * reaps that group. `AUFTAKT_PORT` reaches both halves — the server binds it and Vite proxies
 * `/api` to it (client/vite.config.ts) — and `server/src/demo.ts` pins `AUFTAKT_DATA_DIR` to
 * `<repo>/.demo` itself and refuses an inherited one, so this cannot touch `.data/`.
 */
/** @type {import('node:child_process').ChildProcess | null} */
export let stack = null;
/** Last ~8 KB of the stack's output, dumped when it fails to come up or a case explodes. */
export const stackLog = tailLog(8000);

// No temp dir to drop: `demo.mjs` owns `<repo>/.demo` and leaves it behind on purpose, so what
// the next `npm run demo` starts against is exactly what this run drove.
export const { adopt, shutdown } = group({ graceMs: 3000 });

export function startStack() {
  if (BUILT) {
    startBuilt();
    return;
  }
  stack = adopt(
    spawn(process.execPath, [join(root, 'scripts', 'demo.mjs')], {
      cwd: root,
      env: { ...process.env, AUFTAKT_PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    }),
  );
  stackLog.attach(stack);
}

/** Run an npm step to completion, or stop the run with its output — nothing is spawned yet. */
function step(what, command, env = process.env) {
  console.log(`${what} …`);
  const t = Date.now();
  // One command string: args beside `shell: true` are concatenated unescaped anyway (DEP0190).
  const done = spawnSync(command, { cwd: root, env, encoding: 'utf8', shell: true });
  if (done.status !== 0) {
    console.error(`FAIL  ${what} ist fehlgeschlagen (Code ${done.status})\n${done.stdout}\n${done.stderr}`);
    process.exit(1);
  }
  console.log(`… ${Date.now() - t} ms`);
}

/**
 * The built mode: build the client into this port's own dir (a stale `client/dist` would be a
 * silent false green, and a shared one is rebuilt under a parallel run), seed `.demo-<port>`
 * (`AUFTAKT_DEMO_SLOT`; demo.ts still ignores an inherited data dir), and serve both from one
 * server. `AUFTAKT_CLIENT_DIST` makes it the packaged app's origin rule: only its own port.
 */
function startBuilt() {
  step(`client wird gebaut nach ${CLIENT_DIST}`, `npm --prefix client run build -- --outDir "${CLIENT_DIST}" --emptyOutDir`);
  step(`Demo-Daten werden gebaut in ${DEMO_DIR}`, 'npm run demo:seed', { ...process.env, AUFTAKT_DEMO_SLOT: String(PORT) });
  stack = adopt(
    spawn('npm --prefix server run start', {
      cwd: root,
      env: { ...process.env, AUFTAKT_PORT: String(PORT), AUFTAKT_DATA_DIR: DEMO_DIR, AUFTAKT_CLIENT_DIST: CLIENT_DIST },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
      detached: process.platform !== 'win32',
    }),
  );
  stackLog.attach(stack);
}

/**
 * Both halves have to answer: the API and the client (Vite, or the built one from the same server).
 *
 * A dead stack ends the wait immediately rather than at the deadline — `demo.mjs` exits within a
 * second when the seed fails, and two minutes of polling a process that is gone reports „kam nicht
 * hoch" for what is really a seeding error sitting in `stackLog`.
 */
export async function waitForStack() {
  let apiUp = false;
  await waitUntil(
    async () => {
      if (!apiUp) apiUp = (await fetch(`${API}/health`)).ok;
      return apiUp && (await fetch(UI)).ok;
    },
    {
      timeoutMs: 120_000,
      intervalMs: 400,
      dead: () => (stack?.exitCode == null ? null : `Stack ist beendet (Code ${stack.exitCode})\n${stackLog.read()}`),
      onTimeout: () => `Stack kam nicht hoch (API ${apiUp ? 'ok' : 'stumm'})\n${stackLog.read()}`,
    },
  );
}

/**
 * Believe nothing until the server is the *demo* server — and this run's: a stale process
 * answering from a deleted inode passes both documented confirmations, and in the built mode a
 * neighbour's `.demo-<port>` would too.
 */
export async function assertDemo() {
  const reg = await api('/seasons');
  if (!String(reg.activeFile ?? '').startsWith(DEMO_DIR + sep)) {
    throw new Error(`Server auf :${PORT} ist nicht der Demo-Server dieses Laufs (activeFile=${reg.activeFile}, erwartet ${DEMO_DIR})`);
  }
  return reg;
}

/** A page's id by its `origin` (`artist:1`, `project:1`) — what the legacy URLs resolve by. */
export async function pageIdOf(q, origin) {
  const pages = await api(q('/pages'));
  return (Array.isArray(pages) ? pages : []).find((p) => p.origin === origin)?.id ?? null;
}

/**
 * The layout a page shows, and whether it is its own: `layout` NULL means it follows its type's
 * template (trap 9), so the template is what is on screen. `null` when the page is not there.
 * @returns {Promise<{ own: boolean, layout: any[] } | null>}
 */
export async function layoutOf(q, id) {
  const page = await api(q(`/pages/${id}`));
  if (!page || page.id !== id) return null;
  const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : (v ?? []));
  if (page.layout != null) return { own: true, layout: parse(page.layout) };
  const types = await api(q('/types'));
  const type = (Array.isArray(types) ? types : []).find((t) => t.id === page.type_id);
  return { own: false, layout: parse(type?.template) };
}
