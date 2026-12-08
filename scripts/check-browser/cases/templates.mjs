/**
 * BG–BI · templates in `templatesSeason`: the marker and „Auf Vorlage zurücksetzen", the Künstler
 * template's Termine roll-up and its preview cap (BG), adopting a page's layout for its type (BH),
 * the type editor in `#/einstellungen/typen` and its undo by journal token (BI).
 */

import { RUN, UI } from '../config.mjs';
import { clickIfThere, clickSteady, editMode, gone, gotoPage, leaveEditMode, open, pageView, pin, pressUndo, shown, tile, toast, until } from '../browser.mjs';
import { check } from '../report.mjs';
import { api, jsonOr, layoutOf, scoped, send } from '../stack.mjs';

/** A layout's keys, sorted — what „shows exactly these Bereiche" compares. */
const keySet = (layout) => (layout ?? []).map((b) => b.key).sort().join();
/** The top-level tiles a window shows, sorted. */
const tileSet = (page) =>
  page
    .locator('[data-grid] > [data-tile]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-tile')).sort().join());

/** @param {import('../fixtures.mjs').Fixtures} fixtures */
export async function runTemplates(fixtures) {
  const { context, templatesSeason } = fixtures;
  const V = scoped(templatesSeason.id);
  const projekt = (await api(V('/types'))).find?.((t) => t.key === 'projekt');
  const template = async () => JSON.parse((await api(V('/types'))).find?.((t) => t.key === 'projekt')?.template ?? '[]');
  const t = await open(context, '/');
  await pin(t, templatesSeason.id, '/p/4');
  await shown(pageView(t, 4));
  const marker = (page = t) => page.locator('[data-template-marker]').getAttribute('data-template-marker').catch(() => null);
  /** The next response to a write on `path`: its status, request body and answer (trap 10). */
  const nextWrite = (page, method, path, timeout = 8000) =>
    page
      .waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname === `/api${path}`, { timeout })
      .then(async (r) => ({ status: r.status(), body: jsonOr(r.request().postData()), answer: await r.json().catch(() => ({})) }))
      .catch(() => null);

  // ======================================================================== BG · the marker and reset
  console.log('\nBG · Vorlage: Markierung und Zurücksetzen');
  check('a page that follows its template says „Vorlage“ (page 4)', (await marker()) === 'vorlage');
  check('…and shows exactly the template’s Bereiche', (await until(() => tileSet(t), (s) => s.length > 0, 5000)) === keySet(await template()));
  await gotoPage(t, 1);
  check('a page with its own layout says „Eigenes Layout“ (page 1)', (await marker()) === 'eigen');
  await clickIfThere(t.locator('[data-template-marker]'));
  const reset = nextWrite(t, 'PATCH', '/pages/1');
  await clickIfThere(t.locator('[data-panel="template-menu"] [data-menu-item="reset-template"]'));
  const resetRes = await reset;
  const followed = keySet(await template());
  check(
    '„Auf Vorlage zurücksetzen“ stores NULL and the page shows the template',
    resetRes?.body?.layout === null &&
      (await layoutOf(V, 1))?.own === false &&
      (await until(marker, (v) => v === 'vorlage', 5000)) === 'vorlage' &&
      (await until(() => tileSet(t), (s) => s === followed, 5000)) === followed,
    JSON.stringify(resetRes?.body),
  );
  const undone = nextWrite(t, 'PATCH', '/pages/1');
  await pressUndo(t);
  await undone;
  const back = await layoutOf(V, 1);
  check(
    '…and Cmd+Z gives the page its own layout back',
    back?.own === true && keySet(back.layout).includes('cs4') && (await until(marker, (v) => v === 'eigen', 5000)) === 'eigen',
    keySet(back?.layout),
  );

  // Follower 24's projects 7 and 8 already hold events, so more there leave BI's freeze set as it is.
  const ahead = (n) => {
    const d = new Date(Date.now() + n * 86_400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  for (let i = 0; i < 8; i++) {
    await send('POST', V('/events'), { page_id: i % 2 ? 7 : 8, type: 'Termin', title: `Probe ${i + 1} ${RUN}`, start_at: ahead(30 + i), all_day: 1 });
  }
  const upcoming = (await api(V('/dashboard?page_id=24&below=1'))).upcoming?.length ?? 0;
  await gotoPage(t, 24);
  const rolled = tile(t, 'termine');
  const rows = () => rolled.locator('[data-event]').count();
  const capped = await until(rows, (n) => n === 8, 5000);
  const label = ((await rolled.locator('[data-show-all]').innerText().catch(() => '')) ?? '').trim();
  await clickIfThere(rolled.locator('[data-show-all]'));
  const all = await until(rows, (n) => n === upcoming, 5000);
  check(
    'a Künstler page following its template rolls up its sub-pages’ Termine: 8 rows and „alle N anzeigen“, all N after the click',
    (await marker()) === 'vorlage' && upcoming > 8 && capped === 8 && label === `alle ${upcoming} anzeigen` && all === upcoming,
    `${capped} · „${label}“ · ${all}/${upcoming}`,
  );

  // The root is the season itself: no type label in its header or on its Ein-Pager, while a
  // Künstler page keeps its own. The kicker's first text node is the type's name (docs/VERIFYING.md).
  {
    const typeName = async (key) => (await api(V('/types'))).find?.((x) => x.key === key)?.name ?? '';
    const [festivalName, artistName] = [await typeName('festival'), await typeName('kuenstler')];
    const kickerText = (page, id) =>
      page.locator(`[data-page="${id}"] [data-kicker]`).first().evaluate((el) => el.firstChild?.textContent?.trim() ?? '').catch(() => '');
    const artistKicker = await until(() => kickerText(t, 24), (s) => s === artistName, 5000);
    const rootPage = (await api(V('/pages'))).find?.((p) => p.parent_id === null);
    await gotoPage(t, rootPage?.id);
    const rootHeader = t.locator(`[data-page="${rootPage?.id}"] [data-page-header]`);
    const rootSeen = {
      name: ((await rootHeader.locator('[data-page-name]').textContent().catch(() => '')) ?? '').trim(),
      kickers: await rootHeader.locator('[data-kicker]').count(),
      icon: await rootHeader.locator(`[data-page-drag="${rootPage?.id}"]`).count(),
      marker: await rootHeader.locator('[data-template-marker]').count(),
    };
    check(
      'the root page’s header: its name, icon and template marker, but no type label',
      festivalName !== '' && rootSeen.name === rootPage?.name && rootSeen.kickers === 0 && rootSeen.icon === 1 && rootSeen.marker === 1,
      JSON.stringify({ ...rootSeen, type: festivalName }),
    );
    check('…while a Künstler page’s header keeps its type label (page 24)', artistKicker === artistName && artistName !== '', artistKicker || 'keine Zeile');
    const sheetKicker = async (id) => {
      const sheet = await open(context, '/');
      await pin(sheet, templatesSeason.id, `/print/p/${id}`);
      const text = await until(
        () => sheet.locator(`[data-print-sheet="${id}"] [data-print-kicker]`).first().textContent().catch(() => ''),
        (s) => !!s,
        8000,
      );
      await sheet.close();
      return (text ?? '').trim();
    };
    const [rootSheet, artistSheet] = [await sheetKicker(rootPage?.id), await sheetKicker(24)];
    check(
      '…and on the Ein-Pager: the root’s sheet is headed by the season alone, a Künstler’s by season · type',
      rootSheet === templatesSeason.label && artistSheet === `${templatesSeason.label} · ${artistName}`,
      `${rootSheet} | ${artistSheet}`,
    );
  }

  // ======================================================================== BH · adopt
  console.log('\nBH · Als Vorlage übernehmen');
  // Page 2 gets an own layout by losing its (empty) Kontakte; page 7, a follower, holds contact 5.
  await gotoPage(t, 2);
  await editMode(t);
  const dropped = nextWrite(t, 'DELETE', '/pages/2/bereiche/kontakte');
  await clickSteady(t.locator('[data-remove="kontakte"]'));
  await dropped;
  await leaveEditMode(t);
  const w4 = await open(context, '/');
  await pin(w4, templatesSeason.id, '/p/4');
  await shown(tile(w4, 'kontakte'));
  check('precondition: page 2 has its own layout without Kontakte, page 4 still shows one', (await layoutOf(V, 2))?.own === true && (await marker()) === 'eigen');

  await clickIfThere(t.locator('[data-template-marker]'));
  await clickIfThere(t.locator('[data-panel="template-menu"] [data-menu-item="adopt-template"]'));
  const asked = t.locator('[data-adopt-dialog]');
  const said = (await shown(asked)) ? await asked.innerText() : '';
  check(
    'the adopt dialog names the pages that follow and the ones with their own layout',
    /Radio-Session/.test(said) && /Solo-Rezital/.test(said) && /eigenes Layout/.test(said) && /Eröffnungskonzert/.test(said),
    said.replace(/\n/g, ' | ').slice(0, 200),
  );
  const adopted = nextWrite(t, 'POST', `/types/${projekt?.id}/adopt`);
  await clickIfThere(t.locator('[data-confirm-adopt]'));
  const answer = (await adopted)?.answer;
  check(
    'adopting makes page 2’s layout the template and hands page 2 back to it',
    !keySet(await template()).includes('kontakte') && (await layoutOf(V, 2))?.own === false,
    keySet(await template()),
  );
  const frozen = answer?.frozen ?? [];
  const note = await until(() => toast(t, /übernommen/).first().innerText().catch(() => ''), (s) => !!s, 5000);
  check(
    'the toast carries the server’s count of frozen pages (page 7 holds a contact)',
    frozen.join() === '7' && /eine Seite behält ihr Layout/.test(note) && (await layoutOf(V, 7))?.own === true,
    `${frozen.join()} · ${note.replace(/\n/g, ' ')}`,
  );
  check('page 4, open in another window, loses its Kontakte without a reload', await gone(tile(w4, 'kontakte'), 8000));
  await toast(t, /übernommen/).getByRole('button', { name: 'Rückgängig' }).first().click({ timeout: 5000 }).catch(() => {});
  const restored = await until(template, (tpl) => keySet(tpl).includes('kontakte'), 8000);
  const two = await layoutOf(V, 2);
  check(
    'its Rückgängig (the journal token) restores the template and page 2’s own layout',
    keySet(restored).includes('kontakte') && two?.own === true && !keySet(two.layout).includes('kontakte') && (await layoutOf(V, 7))?.own === false,
    keySet(two?.layout),
  );

  // ======================================================================== BI · the type editor
  console.log('\nBI · Seitentypen');
  await t.goto(`${UI}/#/einstellungen/typen`);
  const tabs = await until(
    () => t.locator('[data-type-tab]').evaluateAll((els) => els.map((e) => e.getAttribute('data-type-tab'))),
    (x) => x.length >= 4,
    8000,
  );
  check('one tab per type', tabs.join() === 'festival,kuenstler,projekt,spielstaette', tabs.join());
  await clickIfThere(t.locator('[data-type-tab="projekt"]'));
  await clickIfThere(t.locator('[data-edit-template]'));
  check('„Vorlage bearbeiten“ puts the template’s grid in edit mode', await shown(t.locator('[data-type-detail="projekt"] [data-grid][data-editing="true"]'), 5000));

  // Termine leaves the template: 5, 7, 8 and 13 hold events and are frozen; 4 holds none and follows.
  const cut = nextWrite(t, 'PATCH', `/types/${projekt?.id}`);
  await clickSteady(t.locator('[data-remove="termine"]'));
  const cutRes = await cut;
  const cutFrozen = (cutRes?.answer?.frozen ?? []).slice().sort((a, b) => a - b);
  const notice = await until(() => toast(t, /behalten ihr bisheriges Layout/).first().innerText().catch(() => ''), (s) => !!s, 5000);
  check(
    'dropping Termine from the template says how many pages keep their layout',
    cutFrozen.join() === '5,7,8,13' && /^4 Seiten behalten/.test(notice),
    `${cutFrozen.join()} · ${notice}`,
  );
  await gotoPage(w4, 4);
  const fourGone = await gone(tile(w4, 'termine'), 8000);
  await gotoPage(w4, 7);
  check(
    '…page 4 loses the box, page 7 keeps it with its Termine',
    fourGone && (await shown(tile(w4, 'termine').locator('[data-event="6"]'))) && (await layoutOf(V, 7))?.own === true,
  );
  /** The status of the next journal undo (`POST /transfer/<token>/undo`). */
  const tokenUndo = () =>
    t
      .waitForResponse((r) => r.request().method() === 'POST' && /\/api\/transfer\/[^/]+\/undo$/.test(new URL(r.url()).pathname), { timeout: 8000 })
      .then((r) => r.status())
      .catch(() => null);
  const undoRes = tokenUndo();
  await pressUndo(t);
  const undoStatus = await undoRes;
  const tplBack = await until(template, (tpl) => keySet(tpl).includes('termine'), 8000);
  const frozenBack = await Promise.all([5, 7, 8, 13].map(async (id) => (await layoutOf(V, id))?.own));
  check(
    'Cmd+Z undoes the template edit by its token, freezes included',
    undoStatus === 200 && keySet(tplBack).includes('termine') && frozenBack.every((own) => own === false),
    `${undoStatus} · ${frozenBack.join()}`,
  );

  const cutAgain = nextWrite(t, 'PATCH', `/types/${projekt?.id}`);
  await clickSteady(t.locator('[data-remove="termine"]'));
  await cutAgain;
  // Another window arranges page 7 meanwhile — the undo would now overwrite it.
  const seven = (await layoutOf(V, 7))?.layout ?? [];
  await send('PATCH', V('/pages/7'), { layout: seven.map((b) => (b.key === 'termine' ? { ...b, w: 4 } : b)) });
  const staleRes = tokenUndo();
  const refusal = await pressUndo(t);
  const staleStatus = await staleRes;
  check(
    '…refused once a frozen page was arranged since: the 409’s message is the toast',
    staleStatus === 409 && /Seitdem wurde hier etwas geändert/.test(refusal) && !keySet(await template()).includes('termine'),
    `${staleStatus} · ${refusal}`,
  );
  await leaveEditMode(t);

  // The user type: rename, symbol, colour — each reaches the sidebar.
  await clickIfThere(t.locator('[data-type-tab="spielstaette"]'));
  const named = nextWrite(t, 'PATCH', '/types/4');
  await t.locator('[data-type-field="name"]').fill('Saal');
  await t.locator('[data-type-field="name"]').press('Enter');
  await named;
  const pluraled = nextWrite(t, 'PATCH', '/types/4');
  await t.locator('[data-type-field="plural"]').fill('Säle');
  await t.locator('[data-type-field="plural"]').press('Enter');
  await pluraled;
  const counts = await until(() => t.locator('[data-type-counts]').innerText().catch(() => ''), (s) => /Saal/.test(s), 5000);
  await gotoPage(w4, 27);
  const kicker = await until(() => w4.locator('[data-kicker]').textContent().catch(() => ''), (x) => /Saal/.test(x ?? ''), 5000);
  check(
    'a renamed type reaches the sidebar’s type chips and, in another window, the page kicker',
    /Saal\s*2/.test(counts) && /Saal/.test(kicker ?? ''),
    `${counts.replace(/\n/g, ' ')} · ${kicker}`,
  );
  const iconed = nextWrite(t, 'PATCH', '/types/4');
  await clickIfThere(t.locator('[data-emoji="🎭"]'));
  await iconed;
  const coloured = nextWrite(t, 'PATCH', '/types/4');
  await clickIfThere(t.locator('[data-type-color="#0369a1"]'));
  await coloured;
  const rowIcon = t.locator('[data-tree-row="27"] [aria-hidden]').first();
  const iconOk = await until(
    async () => `${await rowIcon.innerText().catch(() => '')} ${await rowIcon.getAttribute('style').catch(() => '')}`,
    (s) => s.includes('🎭') && s.includes('3, 105, 161'),
    5000,
  );
  check('…and so do its symbol and colour, on its pages’ rows', iconOk.includes('🎭') && iconOk.includes('3, 105, 161'), iconOk);

  const del = t.locator('[data-delete-type]');
  check(
    'a type still in use cannot be deleted, and says why',
    (await del.isDisabled().catch(() => false)) && /noch Seiten/.test((await del.getAttribute('title')) ?? ''),
  );

  const typeName = `Hotel ${RUN}`;
  await clickIfThere(t.locator('[data-new-type]'));
  await t.locator('[data-new-type-name]').fill(typeName);
  const created = nextWrite(t, 'POST', '/types');
  await clickIfThere(t.locator('[data-create-type]'));
  const createdRes = await created;
  const made = createdRes?.answer;
  const tab = t.locator(`[data-type-tab="${made?.key ?? 'kein-solcher-typ'}"]`);
  // Asked in the other window: the new type reaches it without a reload.
  await clickIfThere(w4.locator('[data-new-page]'));
  const offered = await until(() => w4.locator('[data-new-page-menu]').innerText().catch(() => ''), (x) => x.includes(typeName), 5000);
  await w4.keyboard.press('Escape');
  check('„Neuer Typ“ adds a tab and an entry in „+ Seite“', (await shown(tab)) && offered.includes(typeName), offered.replace(/\n/g, ' | '));
  await clickIfThere(tab);
  const stored = typeof made?.template === 'string' ? jsonOr(made.template) : null;
  const notiz = Array.isArray(stored) ? stored.find((b) => b.kind === 'notiz') : undefined;
  const spans = await until(
    () =>
      t.evaluate(() => {
        const grid = document.querySelector('[data-grid]')?.getBoundingClientRect().width;
        const tile = document.querySelector('[data-tile="notiz1"]')?.getBoundingClientRect().width;
        return grid && tile ? `${Math.round(tile)}/${Math.round(grid)}` : '';
      }),
    (x) => /^(\d+)\/\1$/.test(x),
    5000,
  );
  check(
    '…whose template starts with a Notiz across the full width',
    notiz?.x === 0 && notiz?.w === 12 && /^(\d+)\/\1$/.test(spans),
    `${Array.isArray(stored) ? stored.map((b) => `${b.key}:${b.x}+${b.w}`).join(' ') : made?.template} · ${spans}`,
  );
  const removed = nextWrite(t, 'DELETE', `/types/${made?.id}`);
  await clickIfThere(t.locator('[data-delete-type]'));
  check('…and an unused type can be deleted', (await removed)?.status === 200 && (await gone(tab, 5000)));
  await w4.close();
  await t.close();
}
