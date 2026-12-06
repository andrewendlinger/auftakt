/** The child process a gate runs its server or dev stack in, and what it needs (DBW-10, DBW-11). */
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { sleep } from './wait.mjs';

/**
 * Keep the tail of a child's output for failure messages — „Server kam nicht hoch" is useless
 * without it. `limit` caps it for `check-browser`'s Vite, which prints on every request.
 *
 * @param {number} [limit] characters to keep; `Infinity` for the gates whose child is quiet
 */
export function tailLog(limit = Infinity) {
  let text = '';
  return {
    /** @param {import('node:child_process').ChildProcess} child */
    attach(child) {
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => {
          text = (text + chunk).slice(-limit);
        });
      }
    },
    /** Forget everything so far — for the gate that stops and restarts its server mid-run. */
    reset() {
      text = '';
    },
    read: () => text,
  };
}

/**
 * A child spawned into its own process group, with the kill, cleanup, shutdown and signal wiring
 * that go with one.
 *
 * A group (DBW-10), because with `shell: true` the pid is the shell's, and `child.kill()` never
 * reaches the npm/tsx process holding the port; a survivor breaks the next run. So `detached` on
 * POSIX and a negative pid, `taskkill /t` on Windows. Signal handlers (DBW-11), because without one
 * Ctrl-C never emits `'exit'` and `cleanup` never runs. The caller keeps its reference to the
 * child and hands it over with `adopt`.
 *
 * @param {{ graceMs: number, cleanup?: () => void }} opts `graceMs` is how long `shutdown` waits
 *   for the group to actually be gone before dropping the temp dirs: the server re-creates its
 *   data dir on the next registry write, so removing it first leaves it behind.
 */
export function group({ graceMs, cleanup: extra }) {
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;

  function kill() {
    if (!child?.pid) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        process.kill(-child.pid, 'SIGTERM'); // negative pid = the whole process group
      }
    } catch {
      /* already gone */
    }
  }

  let cleanedUp = false;
  /** Last-ditch cleanup for the `'exit'` handler, where nothing may be awaited. */
  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    kill();
    extra?.();
  }
  process.on('exit', cleanup);

  /**
   * Stop the group, wait for it to actually be gone, then clean up and leave.
   * @param {number} code
   * @returns {Promise<never>}
   */
  async function shutdown(code) {
    kill();
    if (child) await Promise.race([once(child, 'exit'), sleep(graceMs)]);
    cleanup();
    process.exit(code);
  }

  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
    process.on(signal, () => {
      void shutdown(130);
    });
  }

  return {
    /**
     * @template {import('node:child_process').ChildProcess} T
     * @param {T} spawned must have been spawned with `detached: process.platform !== 'win32'`
     * @returns {T}
     */
    adopt(spawned) {
      child = spawned;
      return spawned;
    },
    kill,
    cleanup,
    shutdown,
  };
}
