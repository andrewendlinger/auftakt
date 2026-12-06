/**
 * The blocking dependency audit: fails only on high or critical advisories in packages that end
 * up inside the app. Advisories in build tooling (electron-builder, node-gyp, vite, …) do not
 * block — they cannot be fixed here before their maintainers release, and the weekly
 * `.github/workflows/audit.yml` keeps them visible.
 *
 *   node scripts/audit-shipped.mjs [dir …]   audit each directory (default: . server client)
 *   node scripts/audit-shipped.mjs --self-test
 *
 * What ships, checked against scripts/build.mjs and electron-builder.yml:
 * - every directory's production tree — server/ is bundled by esbuild, client/ by vite, and the
 *   root's `dependencies` are packed by electron-builder;
 * - the root devDependencies in SHIPPED_DEV.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCheck, MARKERS } from './lib/check.mjs';

/**
 * Root devDependencies that ship. `self`: only the package; `tree`: it and its dependencies.
 * A new root devDependency that electron/*.ts imports belongs here — esbuild bundles it.
 * @type {Record<string, 'self' | 'tree'>}
 */
const SHIPPED_DEV = {
  // The runtime itself. Its own dependencies only download the binary at install time.
  electron: 'self',
  // Bundled into main.cjs by scripts/build.mjs.
  'electron-updater': 'tree',
};

const BLOCKING = new Set(['high', 'critical']);

/**
 * Where `name` resolves from the package at `from`, the way Node's lookup walks node_modules.
 * @param {Record<string, any>} packages the lockfile's `packages`
 * @param {string} from a lockfile path, '' for the root
 * @param {string} name
 * @returns {string | null}
 */
function resolveDep(packages, from, name) {
  let base = from;
  for (;;) {
    const at = `${base ? `${base}/` : ''}node_modules/${name}`;
    if (packages[at]) return at;
    if (!base) return null;
    const i = base.lastIndexOf('/node_modules/');
    base = i === -1 ? '' : base.slice(0, i);
  }
}

/**
 * The lockfile paths of every package that ships.
 * @param {{ packages: Record<string, any> }} lock a parsed package-lock.json (v2/v3)
 * @returns {Set<string>}
 */
function shippedPaths(lock) {
  const { packages } = lock;
  /** @type {Set<string>} */
  const shipped = new Set();
  /** @param {string} from @param {string} name @param {boolean} [deep] */
  const visit = (from, name, deep = true) => {
    const at = resolveDep(packages, from, name);
    if (!at || shipped.has(at)) return;
    shipped.add(at);
    if (!deep) return;
    const p = packages[at];
    // An optional peer (e.g. `typescript`, `@types/react`) is the host's choice, not shipped by this package.
    const peers = Object.keys(p.peerDependencies ?? {}).filter((n) => !p.peerDependenciesMeta?.[n]?.optional);
    for (const dep of new Set([...Object.keys({ ...p.dependencies, ...p.optionalDependencies }), ...peers])) {
      visit(at, dep);
    }
  };
  const root = packages[''];
  for (const name of Object.keys({ ...root.dependencies, ...root.optionalDependencies })) visit('', name);
  for (const [name, how] of Object.entries(SHIPPED_DEV)) {
    if (root.devDependencies?.[name]) visit('', name, how === 'tree');
  }
  return shipped;
}

/**
 * The advisories that block: high or critical, filed against the package itself (not inherited
 * through a dependency — that one is reported under its own name), at a path that ships.
 * @param {{ vulnerabilities?: Record<string, any> }} report `npm audit --json` (v2)
 * @param {Set<string>} shipped
 * @returns {{ name: string, paths: string[], advisories: { title: string, severity: string, url: string }[] }[]}
 */
function blocking(report, shipped) {
  const out = [];
  for (const v of Object.values(report.vulnerabilities ?? {})) {
    const advisories = v.via.filter((a) => typeof a === 'object' && BLOCKING.has(a.severity));
    const paths = v.nodes.filter((n) => shipped.has(n));
    if (advisories.length && paths.length) out.push({ name: v.name, paths, advisories });
  }
  return out;
}

/** @param {string} dir @returns {boolean} true if nothing blocks */
function auditDir(dir) {
  const npm = spawnSync('npm', ['audit', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  let report;
  try {
    report = JSON.parse(npm.stdout);
  } catch {
    report = {};
  }
  // A failed request must not read as a clean audit.
  if (!report.vulnerabilities || !report.metadata) {
    console.log(`FAIL ${dir}: npm audit gave no report\n${npm.error?.message ?? ''}${npm.stdout ?? ''}${npm.stderr ?? ''}`);
    return false;
  }
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  const found = blocking(report, shippedPaths(lock));
  const all = Object.values(report.vulnerabilities);
  const tooling = all.filter(
    (v) => !found.some((f) => f.name === v.name) && v.via.some((a) => typeof a === 'object' && BLOCKING.has(a.severity)),
  );
  const counts = Object.entries(report.metadata.vulnerabilities)
    .filter(([k, n]) => k !== 'total' && n)
    .map(([k, n]) => `${n} ${k}`);
  console.log(`${found.length ? 'FAIL' : '  ok'} ${dir}: ${counts.join(', ') || 'no advisories'}`);
  for (const f of found) {
    for (const a of f.advisories) console.log(`     ships: ${f.name} (${f.paths.join(', ')}) — ${a.severity}: ${a.title} ${a.url}`);
  }
  if (tooling.length) {
    console.log(`     not blocking, build tooling only: ${tooling.map((v) => v.name).join(', ')}`);
  }
  return found.length === 0;
}

/** The decision on a fixture: tooling never blocks, anything shipped at high or above does. */
function selfTest() {
  const { check, count } = createCheck(MARKERS.narrow);
  const lock = {
    packages: {
      '': {
        dependencies: { app: '1' },
        devDependencies: { electron: '1', 'electron-updater': '1', 'electron-builder': '1' },
      },
      'node_modules/app': { version: '1' },
      'node_modules/electron': { version: '1', dev: true, dependencies: { '@electron/get': '1' } },
      'node_modules/@electron/get': { version: '1', dev: true },
      'node_modules/electron-updater': { version: '1', dev: true, dependencies: { sax: '1' } },
      'node_modules/sax': { version: '1', dev: true },
      'node_modules/electron-builder': { version: '1', dev: true, dependencies: { tar: '7', sax: '0' } },
      'node_modules/electron-builder/node_modules/sax': { version: '0', dev: true },
      'node_modules/tar': { version: '7', dev: true },
    },
  };
  /** @param {string} severity */
  const adv = (severity) => ({ title: `${severity} advisory`, severity, url: 'https://example.invalid' });
  /** @param {string} name @param {string[]} nodes @param {...any} via */
  const vuln = (name, nodes, ...via) => ({ name, nodes, via });
  const names = (/** @type {any[]} */ vulns) =>
    blocking({ vulnerabilities: Object.fromEntries(vulns.map((v) => [v.name, v])) }, shippedPaths(lock))
      .map((b) => b.name)
      .sort()
      .join(',');

  const tooling = [
    vuln('tar', ['node_modules/tar'], adv('high')),
    vuln('electron-builder', ['node_modules/electron-builder'], 'tar'),
    vuln('@electron/get', ['node_modules/@electron/get'], adv('critical')),
    vuln('electron', ['node_modules/electron'], '@electron/get'),
    vuln('sax', ['node_modules/electron-builder/node_modules/sax'], adv('high')),
    vuln('app', ['node_modules/app'], adv('moderate')),
  ];
  check('build tooling, an inherited severity and a moderate do not block', names(tooling) === '', names(tooling));

  const shipped = [
    vuln('app', ['node_modules/app'], adv('critical')),
    vuln('electron', ['node_modules/electron'], adv('high')),
    vuln('sax', ['node_modules/sax', 'node_modules/electron-builder/node_modules/sax'], adv('high')),
  ];
  check('production, electron and electron-updater’s tree block', names(shipped) === 'app,electron,sax', names(shipped));
  return count.failures === 0;
}

if (process.argv[2] === '--self-test') {
  process.exit(selfTest() ? 0 : 1);
} else {
  const dirs = process.argv.slice(2);
  const results = (dirs.length ? dirs : ['.', 'server', 'client']).map(auditDir);
  process.exit(results.every(Boolean) ? 0 : 1);
}
