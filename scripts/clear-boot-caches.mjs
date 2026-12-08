#!/usr/bin/env node
/**
 * Make the next packaged launch a first launch again, without touching data.
 *
 * A first launch is the coldest boot an install ever does — empty renderer code cache,
 * empty HTTP cache, cold GPU/shader caches, empty main-process compile cache — and it is
 * the launch the boot gesture's field stutter happened on. Relaunching cannot reproduce
 * it: the second launch is warm by construction. This script deletes exactly those caches
 * from the packaged app's userData so a cold/warm boot-report pair can be measured at will.
 *
 * Allowlist-only by construction, never a glob: the same directory holds the live
 * database (auftakt.db and its -wal/-shm, seasons.json) and origin storage — `Local
 * Storage` carries emoji-picker state and the boot report copy, and deleting it would
 * silently change the very behaviour under test. Only the names in CACHE_DIRS are ever
 * removed, one by one.
 *
 * Refuses to run while anything answers on :4317: deleting caches under a live app is a
 * corruption hazard, and a running dev server means the measurement would be wrong anyway
 * (docs/VERIFYING.md, "A running dev server hijacks a packaged app").
 *
 * On macOS the userData caches do not decide a cold start: the GPU process's compiled shaders
 * live in macOS's Metal cache, outside userData, and with that cache warm a launch plays
 * clean however empty userData is (docs/DECISIONS.md „The first start under a new Chromium
 * compiles the GPU's shaders mid-gesture"). `--os-metal` empties it too. Opt-in, because it
 * is keyed by bundle id and therefore shared with the installed app and every local build.
 *
 * Gatekeeper's first-open assessment of a freshly quarantined bundle is not reproduced —
 * re-installing from the .dmg is the faithful (heavier) repro for that.
 *
 *   node scripts/clear-boot-caches.mjs [--os-metal] [--dry-run] [profil-verzeichnis]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CACHE_DIRS = [
  'Cache', // HTTP disk cache — the asset bytes themselves
  'Code Cache', // renderer V8 code cache — the warm half of the immutable-/assets/ optimisation
  'GPUCache',
  'DawnGraphiteCache', // the Dawn/Graphite caches up to Electron 43 …
  'DawnWebGPUCache',
  'GraphiteDawnCache', // … and their Electron 45 name
  'GPUPersistentCache', // new with Electron 45
  'Shared Dictionary',
  'blob_storage',
  'v8-cache', // enableCompileCache dir — the main process's server-bundle compile (main.ts)
];

/**
 * Whose Metal cache `--os-metal` empties: the helper that hosts the GPU process. That moved from
 * the `(GPU)` helper to the plain one between Electron 43 and 45, so both are listed. Must match
 * electron-builder.yml's appId.
 */
const GPU_HELPER_IDS = ['com.auftakt.app.helper', 'com.auftakt.app.helper.GPU'];
/** Metal's per-app cache folders. Emptied, not removed — the state the rates were measured in. */
const METAL_DIRS = ['com.apple.metal', 'com.apple.metalfe', 'com.apple.gpuarchiver'];

const USAGE = `Aufruf: node scripts/clear-boot-caches.mjs [--os-metal] [--dry-run] [profil-verzeichnis]

  profil-verzeichnis  userData eines Starts mit --user-data-dir=… (Standard: die installierte App)
  --os-metal          macOS: zusätzlich den Metal-Shader-Cache der GPU-Hilfsprozesse leeren.
                      Erst damit ist ein Start auf macOS wirklich kalt. Der Cache liegt außerhalb
                      von userData und gilt pro Bundle-ID — er betrifft auch die installierte App
                      und jeden lokalen Build: deren nächster Start ist ebenfalls kalt.
  --dry-run, -n       nur auflisten, nichts löschen
  --help, -h          diese Hilfe

  Lief das Profil mit eigenem AUFTAKT_PORT, denselben Wert hier setzen — sonst prüft die
  Sperre gegen eine laufende App den falschen Port.`;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const known = new Set(['--os-metal', '--dry-run', '-n', '--help', '-h']);
const unknown = [...flags].filter((f) => !known.has(f));
if (unknown.length > 0) {
  console.error(`Unbekannte Option: ${unknown.join(' ')}\n\n${USAGE}`);
  process.exit(2);
}
if (flags.has('--help') || flags.has('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const dryRun = flags.has('--dry-run') || flags.has('-n');
const osMetal = flags.has('--os-metal');
if (osMetal && process.platform !== 'darwin') {
  console.error('--os-metal gibt es nur auf macOS.');
  process.exit(2);
}

function userDataDir() {
  switch (process.platform) {
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'Auftakt');
    case 'win32':
      return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Auftakt');
    default:
      return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Auftakt');
  }
}

function portAnswers(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (answered) => {
      sock.destroy();
      resolve(answered);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(500, () => done(false));
  });
}

// A dry run deletes nothing, so neither hazard the refusal guards against applies.
const port = Number(process.env.AUFTAKT_PORT) || 4317;
if (!dryRun && (await portAnswers(port))) {
  console.error(
    `Etwas antwortet auf :${port} — Auftakt oder ein Dev-Server läuft noch.\n` +
      'App beenden und Dev-Server stoppen (lsof -ti tcp:4317 -ti tcp:5317 | xargs kill), dann erneut.',
  );
  process.exit(1);
}

// An explicit profile path overrides the installed app's userData — a packaged app started with
// `--user-data-dir=…` keeps its caches there, and that profile deserves the same allowlist rather
// than a second copy of it somewhere else.
const dir = args.find((a) => !a.startsWith('-')) ?? userDataDir();
if (!existsSync(dir)) {
  console.error(`Kein userData-Verzeichnis unter ${dir} — war die App je installiert und gestartet?`);
  process.exit(1);
}

// One list for both modes, so a dry run shows exactly what a real run deletes.
/** @type {{ label: string, paths: string[] }[]} */
const targets = [];
for (const name of CACHE_DIRS) {
  const target = join(dir, name);
  if (existsSync(target)) targets.push({ label: name, paths: [target] });
}
if (osMetal) {
  const cacheRoot = execFileSync('getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim();
  // An empty answer would make every target below relative to the cwd.
  if (!cacheRoot.startsWith('/')) {
    console.error(`getconf DARWIN_USER_CACHE_DIR lieferte keinen absoluten Pfad („${cacheRoot}“) — nichts gelöscht.`);
    process.exit(1);
  }
  for (const id of GPU_HELPER_IDS) {
    for (const name of METAL_DIRS) {
      const target = join(cacheRoot, id, name);
      if (!existsSync(target)) continue;
      const entries = readdirSync(target).map((e) => join(target, e));
      if (entries.length > 0) targets.push({ label: `${target} (Inhalt)`, paths: entries });
    }
  }
}

for (const { label, paths } of targets) {
  if (!dryRun) for (const p of paths) rmSync(p, { recursive: true, force: true });
  console.log(`${dryRun ? 'würde löschen' : 'gelöscht'}: ${label}`);
}
if (targets.length === 0) console.log('Nichts zu löschen — die Caches waren schon leer.');
else if (!dryRun) console.log(`${targets.length} Cache-Verzeichnis(se) geleert.`);
if (osMetal) {
  console.log('Der Metal-Cache gilt pro Bundle-ID: auch der nächste Start der installierten App ist kalt.');
} else if (process.platform === 'darwin') {
  console.log('Hinweis: Der Metal-Shader-Cache bleibt warm — ohne --os-metal ist das auf macOS kein echter Erststart.');
}
