/** A–E · the season matrix in two windows, and the export that carries it */

import { sleep } from '../../lib/wait.mjs';
import { chip, clickIfThere, open, pin, ready, seasonPin, shown, tile, toast, windows } from '../browser.mjs';
import { RUN } from '../config.mjs';
import { STALE_MS } from '../probes.mjs';
import { check } from '../report.mjs';
import { api, scoped, send } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runSeasons(fixtures) {
  const { HOME, cloneSeason, context, data, emptySeason } = fixtures;
  // ======================================================================== A · the #54 canary
  //
  // The focus listener behind `refetchOnWindowFocus` is the backstop under the cross-window
  // broadcast. `handleFocus(true)` routed it through query-core's `setFocused`, a no-op once
  // `#focused` already holds that value — and two windows side by side are both permanently
  // visible, so `visibilitychange` never resets it. The backstop fired once per window lifetime
  // and was silent afterwards (#54).
  //
  // Which is why the assertion is on the SECOND focus. A case that only watches the first one
  // passes against the defect.
  console.log('A · Fokus-Refetch (#54)');
  const [a, b] = await windows(context, 2);

  /** @type {string[]} */
  let seen = [];
  a.on('request', (r) => {
    if (r.url().includes('/api/')) seen.push(r.url());
  });

  // The window must be the visible one: query-core falls back to `document.visibilityState`
  // when no boolean was ever set, and a background tab legitimately refetches nothing.
  await a.bringToFront();
  check(
    'canary precondition: the window is visible',
    (await a.evaluate(() => document.visibilityState)) === 'visible',
  );

  const focusRound = async () => {
    await sleep(STALE_MS + 500); // everything on screen is stale again
    seen = [];
    await a.evaluate(() => window.dispatchEvent(new Event('focus')));
    await sleep(1500);
    return seen.length;
  };

  const first = await focusRound();
  const again = await focusRound();
  check('the first focus refetches', first > 0, `${first} Anfragen`);
  check('the SECOND focus refetches too (#54)', again > 0, `${again} Anfragen`);

  // ======================================================================== B · the broadcast
  //
  // Only a window's own write path posts the invalidate (`useInvalidateAll`), so the negative
  // control is as load-bearing as the positive one — and it is asserted twice, because "the row
  // never showed up" also passes when the selector is simply wrong.
  console.log('\nB · Broadcast zwischen zwei Fenstern');
  await pin(a, data.id);
  await pin(b, data.id);
  const D = scoped(data.id);
  const root = (await api(D('/pages'))).find?.((p) => p.parent_id === null);

  // The root page's own Aufgaben Bereich; the page holds one composer per Aufgaben tile.
  const typed = `Broadcast ${RUN}`;
  const composer = tile(a, 'aufgaben').locator('input[placeholder^="Neue Aufgabe"]');
  check('the root page has its task composer', await shown(composer));
  await composer.fill(typed);
  await composer.press('Enter');
  await check(
    'the UI write reaches the other window',
    await b
      .locator('td', { hasText: typed })
      .first()
      .waitFor({ timeout: 8000 })
      .then(() => true)
      .catch(() => false),
  );

  const quiet = `Curl ${RUN}`;
  // `?season=` is the header's twin — the middleware takes either, and a bare fetch has no
  // header to send.
  await send('POST', D('/tasks'), { page_id: root?.id, title: quiet });
  await sleep(900); // longer than the 150 ms coalescer plus a refetch
  check(
    'a write that bypasses the UI does not broadcast',
    (await b.locator('td', { hasText: quiet }).count()) === 0,
  );
  await b.reload();
  await ready(b);
  check(
    '…and it was really there (the control is not vacuous)',
    (await b.locator('td', { hasText: quiet }).count()) > 0,
  );

  // ======================================================================== C · the switch
  //
  // Season switching is window-local: repin and reload *this* window, move the registry default
  // for future windows best-effort, and leave every other window alone.
  console.log('\nC · Saisonwechsel ist fensterlokal');
  const target = await emptySeason('Wechselziel');
  // A season created over the API broadcasts nothing, so the switcher menu of a window that was
  // already open does not list it — the click would wait out its timeout on a button that is not
  // there. Only a reload makes a curl-created season visible.
  await a.reload();
  await ready(a);
  const chipBefore = await chip(b);

  // The old document re-renders with the new chip before the reload lands, so wait for the
  // document change — URL and readiness are already true.
  await Promise.all([
    a.waitForEvent('domcontentloaded', { timeout: 15_000 }),
    (async () => {
      await a.locator('button[title$="wechseln"]').first().click();
      await a.locator('button', { hasText: target.label }).last().click();
    })(),
  ]);
  await a.waitForURL(/#\/$/, { timeout: 15_000 });
  await ready(a);

  check('the switching window follows', (await chip(a)) === target.label, await chip(a));
  check('…and repins', (await seasonPin(a)) === String(target.id));
  await sleep(600);
  check('the other window stays where it was', (await chip(b)) === chipBefore, chipBefore);
  check(
    'the registry default follows the switch',
    (await api('/seasons')).activeId === target.id,
    String((await api('/seasons')).activeId),
  );

  // Back to the demo's own season, so the fixtures above are deletable again: deleteSeason
  // refuses the registry default, by design.
  await send('POST', `/seasons/${HOME}/activate`);

  // ======================================================================== D · 410 recovery
  //
  // The delete has to be out of band. Deleting through another window's UI broadcasts an
  // invalidate, and the pinned window then heals *before* the step under test — the repro
  // silently stops reproducing.
  console.log('\nD · Saison unter einem Fenster gelöscht');
  const doomed = await emptySeason('Opfer');
  const c = await open(context, '/');
  await pin(c, doomed.id);
  check('the third window sits on the doomed season', (await chip(c)) === doomed.label);

  const del = await send('DELETE', `/seasons/${doomed.id}`);
  check('the season is gone server-side', del.status === 200, `HTTP ${del.status}`);

  // Any request from that window now answers 410. A focus is the honest trigger: no navigation,
  // no reload, exactly what a user coming back to the window does.
  await sleep(STALE_MS + 500);
  await c.evaluate(() => window.dispatchEvent(new Event('focus')));

  await c.waitForURL(/#\/saisons$/, { timeout: 15_000 }).catch(() => {});
  await ready(c);
  check(
    'the window recovers to the season list',
    (await c.evaluate(() => location.hash)) === '#/saisons',
    await c.evaluate(() => location.hash),
  );
  await check(
    'and says so',
    await toast(c, /gelöscht/)
      .first()
      .waitFor({ timeout: 10_000 })
      .then(() => true)
      .catch(() => false),
  );
  check('the dead pin is dropped', (await seasonPin(c)) !== String(doomed.id));

  // ======================================================================== D2 · the term
  //
  // The toast waits for `['seasons']` before naming the season, so it lands one query after the
  // page — that wait is the whole point of the case (PR50-13).
  console.log('\nD2 · Der Hinweis nennt den umbenannten Begriff');
  await send('PATCH', '/seasons/terms', { season: 'Festival' });
  const doomed2 = await emptySeason('Opfer 2');
  await pin(c, doomed2.id);
  await send('DELETE', `/seasons/${doomed2.id}`);
  await sleep(STALE_MS + 500);
  await c.evaluate(() => window.dispatchEvent(new Event('focus')));
  await c.waitForURL(/#\/saisons$/, { timeout: 15_000 }).catch(() => {});
  await check(
    'the toast uses „Festival“',
    await toast(c, /Festival/)
      .first()
      .waitFor({ timeout: 10_000 })
      .then(() => true)
      .catch(() => false),
  );
  await send('PATCH', '/seasons/terms', { season: null });

  // ======================================================================== E · the export
  //
  // The .xlsx export is a button that fetches through api/client, not an `<a href>`: only that
  // layer sends the season header, and only it recovers from the 410 that answers a deleted
  // season — as a navigation that 410 renders as raw JSON and strands the window (PR50-04).
  // A page with Unterseiten offers two scopes in a menu, a page without them one button: 21 is
  // the first, 1 the second.
  console.log('\nE · Excel-Export trägt die Saison');
  await pin(a, data.id, '/p/21');
  /** @type {Array<{ season: string, url: string }>} */
  const exports = [];
  a.on('request', (r) => {
    if (r.url().includes('.xlsx')) exports.push({ season: r.headers()['x-auftakt-season'] ?? '', url: r.url() });
  });
  const exportMenu = a.locator('[data-export-page]');
  const below = a.locator('[data-menu-entry="export-below"]');
  const menuOpened = (await clickIfThere(exportMenu)) && (await shown(below, 5000));
  const [download] = await Promise.all([
    a.waitForEvent('download', { timeout: 20_000 }).catch(() => null),
    menuOpened ? clickIfThere(below) : Promise.resolve(false),
  ]);
  const name = download?.suggestedFilename() ?? '';
  check('the export downloads a file', name.endsWith('.xlsx'), name || (menuOpened ? 'kein Download' : 'kein Menü'));
  check(
    'the export request carries this window’s season',
    exports.some((x) => x.season === String(data.id)),
    exports.map((x) => x.season).join(','),
  );
  check(
    '„inkl. Unterseiten“ asks for the page and what is below it',
    exports.some((x) => /[?&]page_id=21\b/.test(x.url) && /[?&]below=1\b/.test(x.url)),
    exports.map((x) => x.url.replace(/^.*\/api/, '')).join(' '),
  );

  const doomed3 = await cloneSeason('Opfer 3');
  await pin(c, doomed3.id, '/p/1');
  await send('DELETE', `/seasons/${doomed3.id}`);
  await clickIfThere(c.locator('[data-export-page]'));
  await c.waitForURL(/#\/saisons$/, { timeout: 15_000 }).catch(() => {});
  await ready(c);
  check(
    'a dead pin does not strand the export',
    (await c.locator('pre').count()) === 0 && (await c.evaluate(() => location.hash)) === '#/saisons',
    await c.evaluate(() => location.hash),
  );
}
