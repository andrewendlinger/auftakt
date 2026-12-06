/**
 * The port guard every boot-a-server gate opens with. Without it a gate talks to whatever already
 * answers — typically a leaked `tsx watch` from another run, pointing at a deleted temp data dir —
 * and every assertion after that reads as a product bug that is not one.
 */
import { createServer } from 'node:net';

/**
 * Is anything listening there? Asked per address family: Express binds `127.0.0.1`, but Vite binds
 * only `[::1]` (macOS resolves `localhost` to `::1` first), so a `127.0.0.1:5317` probe reports a
 * running dev server's port free. `EADDRNOTAVAIL` / `EAFNOSUPPORT` mean the family is not
 * configured (a runner without IPv6) — free, not busy.
 *
 * @param {number} port
 * @param {string} host
 * @returns {Promise<boolean>}
 */
export async function busy(port, host) {
  const probe = createServer();
  try {
    await /** @type {Promise<void>} */ (
      new Promise((res, rej) => {
        probe.once('error', rej);
        probe.listen(port, host, () => res());
      })
    );
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'EADDRINUSE') return true;
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return false;
    throw err;
  }
  await new Promise((res) => probe.close(res));
  return false;
}

/**
 * Refuse to run while anything holds one of `ports`: print the caller's refusal — it says what that
 * gate would have done to the server it found — and exit 1. Not a throw: nothing is spawned yet,
 * and a stack trace would only bury the message.
 *
 * @param {number[]} ports
 * @param {(port: number, host: string) => string} refusal what to print, given the port that was
 *   taken and the address family it was taken on
 * @param {{ hosts?: string[] }} [opts] which families to probe; the two gates that own a port a
 *   Vite might be on probe both, the ones that only ever meet an Express probe `127.0.0.1`
 */
export async function requireFreePorts(ports, refusal, { hosts = ['127.0.0.1', '::1'] } = {}) {
  for (const port of ports) {
    for (const host of hosts) {
      if (!(await busy(port, host))) continue;
      console.error(refusal(port, host));
      process.exit(1);
    }
  }
}
