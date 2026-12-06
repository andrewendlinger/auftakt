/**
 * One JSON round trip against the server a gate has booted.
 *
 * Four gates had their own spelling of this — `req`, `post`, `send` and an `api` that throws —
 * differing only in what they do with the result. The round trip itself is the shared part.
 */

/**
 * `fetch` on a connection of its own. Gates import it under the global's name, so every call
 * to the server a gate booted goes through it, including ones added later.
 *
 * The global `fetch` keeps each socket open after its response and hands it to the next request.
 * A gate whose event loop is blocked longer than the server's keep-alive timeout (Node's 5 s) —
 * check-backup building a fixture database synchronously on a slow runner — never sees the server
 * close that socket, sends its next request into it and fails with „other side closed" against a
 * server that is up. `Connection: close` ends every connection with its response, so nothing is
 * left to go stale. A server that really died still fails: the fresh connect is refused.
 *
 * @type {typeof globalThis.fetch}
 */
export const fetch = (input, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('connection', 'close');
  return globalThis.fetch(input, { ...init, headers });
};

/**
 * `body` is `any` on purpose, and so is the parsed response.
 *
 * `Response.json()` is typed `Promise<unknown>`, and every assertion in these gates reads a field
 * off the result. Narrowing each one would mean restating the API's whole response shape inside
 * the very scripts whose job is to catch the server disagreeing with that shape — the check would
 * then be against this file's idea of the API rather than against the API.
 *
 * Never throws on a non-2xx: a 4xx is an assertion subject here at least as often as it is a
 * failure, so the status is returned rather than raised. `ok` rides along for the callers that do
 * want to raise.
 *
 * „No body" is `undefined` and only `undefined`, deliberately. One of the gates this replaced
 * keyed on truthiness instead, which is the same thing for every call site that exists — none
 * passes a falsy-but-defined body — and quietly different for one that does not: `body: null`
 * would have sent no body at all there, and sends the four characters `null` here. `undefined` is
 * the JavaScript answer to „the argument was omitted"; `null` is a value, and a route that reads
 * a body has every right to be told about it.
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
    // Spread after the content type, so a caller can override it; and no headers at all when
    // there is no body, which is what a bare GET should send.
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, ok: res.ok, body: await res.json().catch(() => empty) };
}
