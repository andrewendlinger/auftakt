/**
 * Structural smoke test for a packaged build, run in CI right after electron-builder. Every other
 * gate reads source; this looks at what electron-builder packed — a `files` glob that stops
 * matching or a native module creeping back gives a green build and an app that dies on launch.
 * Not a launch test: the runners have no display, and these failures are visible without one.
 *
 *   node scripts/check-package.mjs
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCheck, MARKERS } from './lib/check.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = join(root, 'release');

const { check, count } = createCheck(MARKERS.narrow);

/**
 * The unpacked app directory electron-builder leaves next to the installer. Named per platform,
 * and on macOS the payload sits inside the .app bundle.
 * @returns {string | null} directory holding `resources/`, or null if no build is present
 */
function findResourcesDir() {
  if (!existsSync(releaseDir)) return null;
  for (const entry of readdirSync(releaseDir)) {
    const dir = join(releaseDir, entry);
    if (!statSync(dir).isDirectory()) continue;
    // Windows / Linux: release/win-unpacked/resources
    if (existsSync(join(dir, 'resources'))) return join(dir, 'resources');
    // macOS: release/mac-arm64/Auftakt.app/Contents/Resources
    for (const inner of readdirSync(dir)) {
      if (!inner.endsWith('.app')) continue;
      const res = join(dir, inner, 'Contents', 'Resources');
      if (existsSync(res)) return res;
    }
  }
  return null;
}

const resources = findResourcesDir();
if (!resources) {
  console.error(
    'FAIL  Kein entpacktes Build in release/ gefunden.\n' +
      '      Zuerst bauen:  npm run build && npx electron-builder --dir',
  );
  process.exit(1);
}
console.log(`\nPaket-Struktur\n\n  ${resources}\n`);

const asar = join(resources, 'app.asar');
check('the app is packed into app.asar', existsSync(asar));

// `@electron/asar`, resolved from electron-builder rather than added as a dependency; its
// `listPackage` rather than the bin, so no child process and normalised paths.
const require = createRequire(join(root, 'package.json'));
/** @type {string[]} */
let entries = [];
/** @type {(archive: string, filename: string) => Buffer} */
let extractFile;
try {
  const { listPackage, extractFile: extract } = require('@electron/asar');
  extractFile = extract;
  // `{ isPack: false }` is required by the type; `true` would annotate entries with offsets.
  entries = listPackage(asar, { isPack: false }).map((/** @type {string} */ e) =>
    e.replace(/\\/g, '/'),
  );
} catch (err) {
  console.error(`FAIL  app.asar liess sich nicht lesen: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
check('app.asar is not empty', entries.length > 0, `${entries.length} Einträge`);

// The bundles `files` in electron-builder.yml must include. `main.cjs` is package.json#main, and
// since WP-69g a two-line loader in front of `main.bundle.cjs`, so both.
for (const path of [
  '/electron/dist/main.cjs',
  '/electron/dist/main.bundle.cjs',
  '/electron/dist/preload.cjs',
  '/server/dist/index.mjs',
  '/client/dist/index.html',
  '/package.json',
]) {
  check(`app.asar contains ${path}`, entries.includes(path));
}

// The source maps, pinned: a runtime-log stack (WP-69) is readable only if the `.map` travels with
// the app, and nothing else would notice it missing — the app runs fine without one.
for (const path of [
  '/electron/dist/main.bundle.cjs.map',
  '/electron/dist/preload.cjs.map',
  '/server/dist/index.mjs.map',
]) {
  check(`app.asar contains ${path}`, entries.includes(path));
}

/**
 * One packed file's text, by the same leading-slash path the entry list uses. The separator swap is
 * the point, and Windows-only: `@electron/asar` splits on `path.sep` (`filesystem.js:60`), so the
 * POSIX-shaped entry path finds nothing on Windows (it cost the v0.12.0 tag build).
 */
function packed(/** @type {string} */ path) {
  return extractFile(asar, path.replace(/^\//, '').split('/').join(sep)).toString('utf8');
}

// The loader is the mechanism, not a wrapper to tidy away (see scripts/build.mjs): folded back
// into main.ts, every assertion above stays green and main-process stacks lose their maps.
const loader = packed('/electron/dist/main.cjs');
check(
  'the entry loader enables source maps before requiring the bundle',
  /setSourceMapsEnabled\(true\)[\s\S]*require\(['"]\.\/main\.bundle\.cjs['"]\)/.test(loader),
  // Only the code, so a red shows what the entry point does instead — the file is mostly comment.
  loader
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('//'))
    .join(' '),
);

// `sourcesContent: false` in scripts/build.mjs, asserted: the default would embed the TypeScript
// sources the `no TypeScript sources` check below keeps out.
for (const path of [
  '/electron/dist/main.bundle.cjs.map',
  '/server/dist/index.mjs.map',
]) {
  check(`${path} carries no embedded sources`, !packed(path).includes('"sourcesContent"'));
}

// No sources and no stray node_modules tree — that is the `files` allowlist leaking.
for (const [label, prefix] of [
  ['no TypeScript sources', '/server/src/'],
  ['no client sources', '/client/src/'],
]) {
  check(label, !entries.some((e) => e.startsWith(prefix)));
}

// SQLite is `node:sqlite`, so the app ships no native module: a `.node` anywhere means a native
// dependency came back, and a packed node_modules that the root `dependencies` grew again.
const unpacked = `${asar}.unpacked`;

/** Every file under `dir`, relative and slash-normalised. */
function walk(dir, base = dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(p.slice(base.length).replace(/\\/g, '/'));
  }
  return out;
}

const nodeBinaries = [...entries, ...walk(unpacked)].filter((f) => f.endsWith('.node'));
check('no native .node binary in the package', nodeBinaries.length === 0, nodeBinaries.join(', ') || '(none)');
check('no node_modules is packed', !entries.some((e) => e.startsWith('/node_modules/')));
check(
  'the server bundle takes SQLite from node:sqlite',
  /from\s*["']node:sqlite["']/.test(packed('/server/dist/index.mjs')),
);

console.log(
  count.failures === 0
    ? '\nPaket-Struktur: alles vorhanden\n'
    : `\n${count.failures} Prüfung(en) fehlgeschlagen\n`,
);
process.exit(count.failures === 0 ? 0 : 1);
