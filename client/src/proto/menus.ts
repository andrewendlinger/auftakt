/**
 * The „⋯" / right-click menus of pages, Bereiche and items — one list of actions per kind of
 * thing, so the sidebar, the page header and the rows all offer the same.
 */
import { pageById, type ID, type Season } from './model';
import { overlay, type MenuEntry } from './overlay';
import { navigate, removeReference } from './store';
import type { Target } from './transfer';

const seasonEntries = (target: Target): MenuEntry[] => [
  {
    label: 'Kopieren nach Saison…',
    hint: 'Eine andere Saison, eine Seite dort, was mitkommt',
    tag: 'copy-season',
    separator: true,
    run: () => overlay.open({ type: 'transfer', target, mode: 'copy' }),
  },
  {
    label: 'Verschieben nach Saison…',
    tag: 'move-season',
    run: () => overlay.open({ type: 'transfer', target, mode: 'move' }),
  },
];

export function pageMenu(season: Season, pageId: ID): MenuEntry[] {
  const p = pageById(season, pageId);
  if (!p) return [];
  const target: Target = { kind: 'page', seasonId: season.id, id: pageId };
  const isRoot = p.parentId === null;
  return [
    {
      label: 'Verschieben nach…',
      hint: 'Ein anderes Zuhause im Seitenbaum',
      tag: 'move-to',
      disabled: isRoot,
      run: () => overlay.open({ type: 'move-to', target }),
    },
    {
      label: 'Hier auch zeigen…',
      hint: `Eine andere Seite zusätzlich unter „${p.name}" zeigen`,
      tag: 'show-here',
      separator: true,
      run: () => overlay.open({ type: 'show-here', seasonId: season.id, pageId }),
    },
    {
      label: 'Auch zeigen unter…',
      hint: 'Ein Verweis — die Seite bleibt, wo sie ist',
      tag: 'also-under',
      disabled: isRoot,
      run: () => overlay.open({ type: 'also-under', seasonId: season.id, pageId }),
    },
    ...(isRoot ? [] : seasonEntries(target)),
  ];
}

/** A reference row: open the real page, or remove just the reference. */
export function refMenu(season: Season, pageId: ID, underId: ID): MenuEntry[] {
  const p = pageById(season, pageId);
  const home = pageById(season, p?.parentId);
  return [
    { label: 'Original öffnen', hint: home ? `Liegt unter „${home.name}"` : undefined, tag: 'open', run: () => navigate(season.id, pageId) },
    {
      label: 'Verweis entfernen',
      hint: 'Die Seite selbst bleibt unverändert',
      tag: 'remove-ref',
      separator: true,
      run: () => removeReference(season.id, pageId, underId),
    },
  ];
}

export function contentMenu(target: Target): MenuEntry[] {
  return [
    { label: 'Verschieben nach…', hint: 'Auf eine andere Seite dieser Saison', tag: 'move-to', run: () => overlay.open({ type: 'move-to', target }) },
    ...seasonEntries(target),
  ];
}
