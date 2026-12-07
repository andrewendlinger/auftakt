/**
 * The mockup's shell: the dark top bar with the season switcher, the page tree on the left, the
 * page on the right. Seasons stay separate databases; switching one swaps the whole tree.
 *
 * Each browser window is pinned to its own season (sessionStorage), like the real app's
 * per-window seasons; „In neuem Fenster" in the switcher opens a second one. All windows share one
 * store, so a page copied in one appears in the other at once.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRightIcon, PlusIcon } from '../components/icons';
import { NewPageMenu, NewTypeDialog } from './dialogs';
import { SidebarIcon, WindowsIcon } from './icons';
import { pageById, rootPage, type ID } from './model';
import { overlay } from './overlay';
import { OverlayHost } from './OverlayHost';
import { PageView } from './PageView';
import { Sidebar } from './Sidebar';
import { createPage, createType, navigate, openWindow, resetMockup, setSidebarOpen, useProto, useRoute, useUi, windowSeason } from './store';
import { Btn, Popover, SeasonCtx, ToastHost, type SeasonCtxValue } from './ui';

export function App() {
  const st = useProto();
  const { sidebarOpen } = useUi();
  const route = useRoute();
  const pinned = windowSeason();
  const seasonId =
    route.seasonId && st.seasons[route.seasonId]
      ? route.seasonId
      : pinned && st.seasons[pinned]
        ? pinned
        : st.seasonOrder[0]!;
  const season = st.seasons[seasonId]!;
  const page = pageById(season, route.pageId) ?? rootPage(season);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [renameNext, setRenameNext] = useState<ID | null>(null);
  const [newPage, setNewPage] = useState<{ parentId: ID; anchor: DOMRect } | null>(null);
  const [newType, setNewType] = useState<{ after?: (typeId: ID) => void } | null>(null);

  // Also pins the season for this window when it was opened on a link (navigate writes the pin first).
  useEffect(() => {
    navigate(seasonId, page.id, true);
  }, [route.seasonId, route.pageId, seasonId, page.id]);

  useEffect(() => {
    if (scroller) scroller.scrollTop = 0;
  }, [page.id, scroller]);

  const makePage = useCallback(
    (parentId: ID, typeId: ID) => {
      const id = createPage(seasonId, parentId, typeId);
      setRenameNext(id);
      navigate(seasonId, id);
    },
    [seasonId],
  );

  const ctx: SeasonCtxValue = useMemo(
    () => ({
      season,
      go: (id: ID) => navigate(season.id, id),
      renameNext,
      setRenameNext,
      openNewPage: (parentId, anchor, presetType) => {
        if (presetType) makePage(parentId, presetType);
        else if (anchor) setNewPage({ parentId, anchor });
      },
      openNewType: (after) => setNewType({ after }),
    }),
    [season, renameNext, makePage],
  );

  return (
    <SeasonCtx.Provider value={ctx}>
      <div className="flex h-full flex-col">
        <TopBar sidebarOpen={sidebarOpen} />
        <div className="flex min-h-0 flex-1">
          {sidebarOpen && <Sidebar currentId={page.id} />}
          <main ref={setScroller} className="proto-scroll relative min-w-0 flex-1 overflow-y-auto" data-main>
            <PageView key={`${season.id}:${page.id}`} page={page} scroller={scroller} />
          </main>
        </div>
      </div>

      {newPage && (
        <NewPageMenu
          season={season}
          parentId={newPage.parentId}
          anchor={newPage.anchor}
          onClose={() => setNewPage(null)}
          onPick={(typeId) => {
            const parentId = newPage.parentId;
            setNewPage(null);
            makePage(parentId, typeId);
          }}
          onNewType={() => {
            const parentId = newPage.parentId;
            setNewPage(null);
            setNewType({ after: (typeId) => makePage(parentId, typeId) });
          }}
        />
      )}
      {newType && (
        <NewTypeDialog
          season={season}
          onClose={() => setNewType(null)}
          onCreate={(t, from) => {
            const id = createType(season.id, t, from);
            const after = newType.after;
            setNewType(null);
            after?.(id);
          }}
        />
      )}
      <OverlayHost windowSeasonId={season.id} />
      <ToastHost />
    </SeasonCtx.Provider>
  );
}

function TopBar({ sidebarOpen }: { sidebarOpen: boolean }) {
  return (
    <header className="z-30 flex h-12 shrink-0 items-center gap-3 bg-neutral-900 px-4 text-white shadow-md">
      <button
        type="button"
        onClick={() => setSidebarOpen(!sidebarOpen)}
        className={`rounded-lg p-1.5 transition hover:bg-white/10 ${sidebarOpen ? 'text-white/80' : 'text-white/50'}`}
        title={sidebarOpen ? 'Seitenbaum ausblenden' : 'Seitenbaum einblenden'}
        aria-label="Seitenbaum umschalten"
      >
        <SidebarIcon />
      </button>
      <span className="text-lg font-bold tracking-tight">Auftakt</span>
      <SeasonSwitcher />
      <span className="ml-auto hidden rounded-full border border-white/15 px-2.5 py-0.5 text-[11px] font-medium text-white/55 md:inline">
        Klick-Mockup · Kern v2 · Inkrement 2b
      </span>
      <ResetButton />
    </header>
  );
}

function SeasonSwitcher() {
  const st = useProto();
  const route = useRoute();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const current = st.seasons[route.seasonId ?? ''] ?? st.seasons[st.seasonOrder[0]!]!;
  return (
    <>
      <button
        type="button"
        data-season-switcher
        onClick={(e) => setAnchor(e.currentTarget.getBoundingClientRect())}
        className="flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-0.5 text-sm text-white/80 transition hover:bg-white/20"
        title="Saison wechseln"
      >
        {current.label}
        <ChevronRightIcon className="h-3 w-3 rotate-90 opacity-70" />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={280}>
          <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Saison</div>
          {st.seasonOrder.map((sid) => {
            const s = st.seasons[sid]!;
            const on = sid === current.id;
            return (
              <div key={sid} className="group flex items-center gap-1 rounded-lg hover:bg-neutral-100">
                <button
                  type="button"
                  data-season={sid}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm"
                  onClick={() => {
                    setAnchor(null);
                    if (!on) navigate(sid, rootPage(s).id);
                  }}
                >
                  <span className="w-4 shrink-0 text-neutral-500">{on ? '✓' : ''}</span>
                  <span className="min-w-0">
                    <span className={`block truncate ${on ? 'font-semibold' : ''}`}>{s.label}</span>
                    {s.period && <span className="block truncate text-[11px] text-neutral-400">{s.period}</span>}
                  </span>
                  <span className="ml-auto shrink-0 text-xs text-neutral-400">{s.pages.length} Seiten</span>
                </button>
                <button
                  type="button"
                  data-open-window={sid}
                  title={`${s.label} in einem neuen Fenster öffnen — z. B. neben diesem, um Seiten hinüberzuziehen`}
                  className="mr-1 rounded-md p-1.5 text-neutral-400 opacity-0 transition hover:bg-white hover:text-neutral-800 group-hover:opacity-100"
                  onClick={() => {
                    setAnchor(null);
                    openWindow(sid);
                  }}
                >
                  <WindowsIcon />
                </button>
              </div>
            );
          })}
          <div className="my-1 border-t border-neutral-100" />
          <button
            type="button"
            data-new-season
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm font-medium text-neutral-700 hover:bg-neutral-100"
            onClick={() => {
              setAnchor(null);
              overlay.open({ type: 'new-season' });
            }}
          >
            <PlusIcon className="h-3.5 w-3.5" /> Neue Saison…
          </button>
          <div className="mx-2 mb-1 mt-1 text-[11px] leading-snug text-neutral-400">
            Jede Saison bleibt eine eigene Datenbank. Jedes Fenster zeigt seine eigene Saison; ⧉ öffnet eine daneben.
          </div>
        </Popover>
      )}
    </>
  );
}

function ResetButton() {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3500);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <Btn
      variant="dark"
      data-reset
      className={armed ? 'bg-red-600! text-white! hover:bg-red-500!' : ''}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        resetMockup();
      }}
      title="Alle Änderungen verwerfen und die Beispieldaten neu laden"
    >
      {armed ? 'Wirklich zurücksetzen?' : 'Mockup zurücksetzen'}
    </Btn>
  );
}
