/** One JSON round trip against the server a gate has booted. */

/**
 * `fetch` on a connection of its own; gates import it under the global's name, so every call to
 * the server a gate booted goes through it. The global keeps each socket alive for the next
 * request, and a gate whose event loop is blocked past the server's 5 s keep-alive timeout
 * (check-backup's synchronous fixture build on a slow runner) sends its next request into a socket
 * the server already closed. `Connection: close` leaves nothing to go stale. The protection holds
 * per process, and only while no Node-side fetch to the same server goes around this wrapper. No
 * retry: the failing request was a POST, and a server that really died still fails on connect.
 *
 * @type {typeof globalThis.fetch}
 */
export const fetch = (input, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('connection', 'close');
  return globalThis.fetch(input, { ...init, headers });
};

/**
 * `body` and the parsed response are `any` on purpose: narrowing them would restate the API's
 * response shapes inside the scripts whose job is to catch the server disagreeing with them.
 *
 * Never throws on a non-2xx — a 4xx is an assertion subject as often as a failure; `ok` rides along
 * for callers that want to raise. „No body" is `undefined` only: `body: null` sends `null`.
 *
 * @param {string} url
 * @param {{ method?: string, body?: any, headers?: Record<string, string>, empty?: any }} [opts]
 *   `empty` is what an unparseable response body becomes — `{}` for the gates that go on to read
 *   fields off it, `null` for the ones that report it.
 * @returns {Promise<{ status: number, ok: boolean, body: any }>}
 */
export async function request(url, { method = 'GET', body, headers, empty = {} } = {}) {
  const res = await fetch(url, {
    method,
    // Spread after the content type, so a caller can override it; no headers for a bare GET.
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, ok: res.ok, body: await res.json().catch(() => empty) };
}
