/**
 * Renders whatever `overlay.ts` says is open in this window: a „⋯" / right-click menu, the page
 * picker behind „Verschieben nach…" and the reference actions, or one of the season dialogs.
 */
import { PagePicker, RemoveBereichDialog, type SubTarget } from './dialogs';
import { findItem, isWithin, ITEM_META, pageById, placementOf, layoutOf, type Page } from './model';
import { overlay, useOverlay } from './overlay';
import { NewSeasonDialog, targetLabel, TransferDialog } from './seasonDialogs';
import { addReference, bereichName, bereichTargets, canReference, moveBereichToPage, moveItem, movePage, useProto } from './store';
import { MenuItem, Popover } from './ui';

export function OverlayHost({ windowSeasonId }: { windowSeasonId: string }) {
  const o = useOverlay();
  const st = useProto();
  if (!o) return null;
  const close = () => overlay.close();

  if (o.type === 'menu') {
    return (
      <Popover anchor={o.anchor} onClose={close} width={280}>
        {o.title && <div className="truncate px-2.5 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">{o.title}</div>}
        <div data-menu-list>
          {o.entries.map((e) => (
            <div key={e.tag}>
              {e.separator && <div className="my-1 border-t border-neutral-100" />}
              <MenuItem
                disabled={e.disabled}
                hint={e.hint}
                onClick={() => {
                  close();
                  e.run();
                }}
              >
                <span data-menu={e.tag}>{e.label}</span>
              </MenuItem>
            </div>
          ))}
        </div>
      </Popover>
    );
  }

  if (o.type === 'new-season') return <NewSeasonDialog from={windowSeasonId} onClose={close} />;

  if (o.type === 'remove-bereich') {
    const season = st.seasons[o.seasonId];
    const page = season && pageById(season, o.pageId);
    if (!season || !page) return null;
    return <RemoveBereichDialog key={o.bereichId} season={season} page={page} bereichId={o.bereichId} onClose={close} />;
  }

  if (o.type === 'transfer') {
    return (
      <TransferDialog
        key={`${o.target.kind}:${o.target.id}`}
        target={o.target}
        initialMode={o.mode}
        initialSeason={o.dstSeasonId}
        initialPage={o.dstPageId}
        viaDrop={o.viaDrop}
        onClose={close}
      />
    );
  }

  if (o.type === 'show-here' || o.type === 'also-under') {
    const season = st.seasons[o.seasonId];
    const page = season && pageById(season, o.pageId);
    if (!season || !page) return null;
    const here = o.type === 'show-here';
    return (
      <PagePicker
        season={season}
        title={here ? `Hier auch zeigen — unter „${page.name}"` : `„${page.name}" auch zeigen unter…`}
        intro={
          here
            ? 'Die gewählte Seite bleibt, wo sie ist, und erscheint zusätzlich hier — mit Verweis-Pfeil, wie ein Alias.'
            : `„${page.name}" bleibt, wo es ist, und erscheint zusätzlich unter der gewählten Seite.`
        }
        disabledReason={(p: Page) => (here ? canReference(season, p.id, page.id) : canReference(season, page.id, p.id))}
        onPick={(id) => {
          close();
          if (here) addReference(season.id, id, page.id);
          else addReference(season.id, page.id, id);
        }}
        onClose={close}
      />
    );
  }

  // move-to
  const t = o.target;
  const season = st.seasons[t.seasonId];
  if (!season) return null;
  let disabledReason: (p: Page) => string | null;
  let subTargets: ((p: Page) => SubTarget[]) | undefined;
  let pick: (id: string, key?: string) => void;
  if (t.kind === 'page') {
    const page = pageById(season, t.id);
    disabledReason = (p) => (isWithin(season, p.id, t.id) ? 'liegt darin' : p.id === page?.parentId ? 'liegt schon hier' : null);
    pick = (id) => movePage(season.id, t.id, id);
  } else if (t.kind === 'bereich') {
    disabledReason = (p) => (p.id === t.pageId ? 'ist hier' : null);
    pick = (id) => moveBereichToPage(season.id, t.pageId, t.id, id);
  } else {
    const kind = t.kind;
    const item = findItem(season, kind, t.id);
    const sub = kind === 'task' && !!(item as { parentTaskId?: string } | undefined)?.parentTaskId;
    disabledReason = (p) => (p.id === item?.pageId ? 'liegt hier' : null);
    // A page with several lists of this kind offers each of them — its own page included.
    subTargets = (p) => {
      const lists = bereichTargets(season, p, kind);
      if (lists.length < 2) return [];
      const here = p.id === item?.pageId ? placementOf(layoutOf(season, p), ITEM_META[kind].bereich, item?.bereichKey) : undefined;
      return lists.map((b) => ({
        key: b.id,
        label: bereichName(b),
        reason: b.id === here ? 'liegt hier' : here && sub ? 'bleibt bei ihrer Aufgabe' : null,
      }));
    };
    pick = (id, key) => moveItem(season.id, kind, t.id, id, key);
  }
  return (
    <PagePicker
      season={season}
      title={`„${targetLabel(season, t)}" verschieben nach…`}
      disabledReason={disabledReason}
      subTargets={subTargets}
      onPick={(id, key) => {
        close();
        pick(id, key);
      }}
      onClose={close}
    />
  );
}
