/**
 * AY · the old URLs: `#/dashboard`, `#/artist/:id` and `#/project/:id` land on the tree's routes by
 * the page's `origin`, by a `replace` (Seitenbaum trap 19); a `#/print/…` from the retired print
 * sheet lands on the same address without `print/`.
 *
 * Read-only, so it runs on HOME.
 */

import { open, pageView, shown } from '../browser.mjs';
import { UI } from '../config.mjs';
import { check } from '../report.mjs';
import { pageIdOf, scoped } from '../stack.mjs';

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runRoutes(fixtures) {
  const { HOME, context } = fixtures;
  const H = scoped(HOME);
  console.log('\nAY · alte Adressen');

  const artist1 = await pageIdOf(H, 'artist:1');
  const project1 = await pageIdOf(H, 'project:1');
  check('precondition: artist 1 and project 1 are pages 21 and 1 by origin', artist1 === 21 && project1 === 1, `${artist1}, ${project1}`);

  const w = await open(context, '/dashboard');
  const hash = () => w.evaluate(() => location.hash);
  const landed = (to) =>
    w
      .waitForURL((u) => u.hash === `#${to}`, { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
  /** A hash change to `from`, then the redirect to `to`. */
  const lands = async (from, to) => {
    await w.goto(`${UI}/#${from}`);
    return landed(to);
  };

  check('#/dashboard lands on #/, the root page', (await landed('/')) && (await shown(pageView(w, 20))), await hash());

  const viaArtist = await lands('/artist/1', '/p/21');
  check('#/artist/1 → #/p/21, the page with origin artist:1', viaArtist && (await shown(pageView(w, 21))), await hash());
  const viaProject = await lands('/project/1', '/p/1');
  check('#/project/1 → #/p/1', viaProject && (await shown(pageView(w, 1))), await hash());
  // Back returns to the page before the legacy URL: the legacy hash was replaced.
  await w.goBack();
  check('…and Back skips the replaced legacy hash', await landed('/p/21'), await hash());

  const printPage = await lands('/print/p/1', '/p/1');
  check('#/print/p/1 → #/p/1, the page itself', printPage && (await shown(pageView(w, 1))), await hash());
  const printArtist = await lands('/print/artist/1', '/p/21');
  check('#/print/artist/1 → #/p/21, through the legacy redirect', printArtist && (await shown(pageView(w, 21))), await hash());

  // A trashed page (project 9) and an id that never existed: the missing page, and no loop.
  const missing = w.getByText('Seite nicht gefunden');
  for (const from of ['/project/9', '/artist/999']) {
    await w.goto(`${UI}/#${from}`);
    const said = await shown(missing);
    // Long enough for a redirect loop to have moved the hash at least once.
    await w.waitForTimeout(600);
    check(`#${from} shows „Seite nicht gefunden“ and stays put`, said && (await hash()) === `#${from}`, await hash());
  }

  /** @type {string[]} */
  const stale = [];
  for (const route of ['/', '/p/21', '/p/1']) {
    await w.goto(`${UI}/#${route}`);
    await shown(w.locator('[data-page]'));
    const n = await w.locator('a[href^="#/artist"], a[href^="#/project"]').count();
    if (n) stale.push(`${route}: ${n}`);
  }
  check('no link to #/artist or #/project on #/, #/p/21, #/p/1', stale.length === 0, stale.join(', '));
}
