import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Outlet, useMatch, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import type { ID } from '../api/types';
import { nearestLive, pathTo, type PageTree } from '../lib/pageTree';
import { isValidId } from '../lib/routeParams';
import { GlobalSearch } from './GlobalSearch';
import { SeasonSwitcher } from './SeasonSwitcher';
import { BoxIcon, CalendarIcon, SidebarIcon, SlidersIcon, TrashIcon } from './icons';
import { useToast } from './Toast';
import { ErrorState, Spinner } from './ui';
import { pageHref, useTreeIndex } from './page/atoms';
import { NewPageMenu } from './page/PageActions';
import { PageView } from './page/PageView';
import { Sidebar } from './page/Sidebar';
import { TransferHost } from './season/TransferDialog';

function navClass({ isActive }: { isActive: boolean }): string {
  return `inline-flex items-center rounded-lg px-3 py-1.5 text-sm font-medium transition max-sm:px-2 ${
    isActive ? 'bg-white/20 text-white' : 'text-white/75 hover:bg-white/10 hover:text-white'
  }`;
}

/**
 * Fixed page names, deliberately not `EditableLabel`: renaming the app's own navigation only
 * obscures where a link leads. Under `sm` the four words do not fit beside the search — at the
 * smallest window (WP-55) they pushed the bar past its edge — so each shows its icon there and
 * keeps the word as its accessible name.
 */
const NAV: Array<{ to: string; label: string; icon: ReactNode }> = [
  { to: '/archiv', label: 'Archiv', icon: <BoxIcon /> },
  { to: '/papierkorb', label: 'Papierkorb', icon: <TrashIcon /> },
  { to: '/saisons', label: 'Saisons', icon: <CalendarIcon /> },
  { to: '/einstellungen', label: 'Einstellungen', icon: <SlidersIcon /> },
];

const SIDEBAR_KEY = 'auftakt.sidebar.hidden';

/** What every route under the shell can reach: the page tree and the „+ Unterseite" menu. */
export interface ShellContext {
  tree: PageTree;
  treeReady: boolean;
  openNewPage: (parentId: ID, anchor: DOMRect) => void;
}

export function useShell(): ShellContext {
  return useOutletContext<ShellContext>();
}

/**
 * The app frame: the dark top bar (sidebar toggle, brand, season switch, search, Archiv, Papierkorb, Saisons, Einstellungen),
 * the page tree on the left, and the scrolling content on the right. The tree is read once here
 * and handed down, so the sidebar and the page view never disagree about it.
 */
export function Layout() {
  const { tree, ready, isError, refetch } = useTreeIndex();
  const pageMatch = useMatch('/p/:id');
  const rootMatch = useMatch('/');
  const highlighted = pageMatch ? Number(pageMatch.params.id) : rootMatch ? tree.root?.id : undefined;
  const [hidden, setHidden] = useState(() => sessionStorage.getItem(SIDEBAR_KEY) === '1');
  const [menu, setMenu] = useState<{ parentId: ID; anchor: DOMRect } | null>(null);
  const openNewPage = useCallback((parentId: ID, anchor: DOMRect) => setMenu({ parentId, anchor }), []);
  useEffect(() => sessionStorage.setItem(SIDEBAR_KEY, hidden ? '1' : '0'), [hidden]);

  return (
    <div className="flex h-full flex-col">
      <header className="z-40 flex h-12 shrink-0 items-center gap-3 bg-neutral-900 px-3 text-white shadow-md">
        <button
          type="button"
          onClick={() => setHidden((h) => !h)}
          title={hidden ? 'Seitenbaum einblenden' : 'Seitenbaum ausblenden'}
          aria-label={hidden ? 'Seitenbaum einblenden' : 'Seitenbaum ausblenden'}
          aria-pressed={!hidden}
          className="rounded-lg p-1.5 text-white/70 transition hover:bg-white/10 hover:text-white"
          data-sidebar-toggle
        >
          <SidebarIcon />
        </button>
        <Link to="/" className="text-lg font-bold tracking-tight transition hover:text-white/80">
          Auftakt
        </Link>
        <SeasonSwitcher />
        <div className="flex min-w-0 flex-1 justify-center px-2">
          <GlobalSearch tree={tree} />
        </div>
        <nav className="flex shrink-0 items-center gap-1">
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} className={navClass} title={n.label}>
              <span className="sm:hidden">{n.icon}</span>
              <span className="max-sm:sr-only">{n.label}</span>
            </NavLink>
          ))}
        </nav>
      </header>
      <div className="flex min-h-0 flex-1">
        {!hidden && <Sidebar tree={tree} currentId={highlighted} onNewPage={openNewPage} />}
        <main className="min-w-0 flex-1 overflow-y-auto" data-main>
          {isError && !ready ? (
            <div className="p-8">
              <ErrorState title="Die Seiten konnten nicht geladen werden." onRetry={refetch} />
            </div>
          ) : (
            <Outlet context={{ tree, treeReady: ready, openNewPage } satisfies ShellContext} />
          )}
        </main>
      </div>
      {menu && <NewPageMenu tree={tree} parentId={menu.parentId} anchor={menu.anchor} onClose={() => setMenu(null)} />}
      <TransferHost />
    </div>
  );
}

/** The padded column the non-page routes (Saisons, Einstellungen, placeholders) render in. */
export function Padded() {
  const ctx = useShell();
  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <Outlet context={ctx} />
    </div>
  );
}

/** `#/` (the root page) and `#/p/:id`. */
export function PageRoute() {
  const { tree, treeReady, openNewPage } = useShell();
  const { id } = useParams();
  const pageId = id === undefined ? tree.root?.id : Number(id);
  const leaving = useLeaveVanished(tree, treeReady ? pageId : undefined);
  if (!treeReady || leaving) return <Spinner />;
  if (pageId === undefined) return <ErrorState title="Diese Saison hat keine Startseite." />;
  // Junk in the hash, or not in the live tree: deleted, or a link from another season.
  if (!isValidId(pageId) || !tree.byId.has(pageId)) return <MissingPage />;
  return <PageView key={pageId} tree={tree} pageId={pageId} onNewPage={openNewPage} />;
}

/**
 * The page on screen dropped out of the tree — moved to another season or deleted in another
 * window. Off to its nearest ancestor still here, with one calm toast instead of „nicht gefunden".
 * A page that was never on screen here (junk, a link from another season) stays `MissingPage`.
 */
function useLeaveVanished(tree: PageTree, pageId: ID | undefined): boolean {
  const shown = useRef<{ id: ID; above: ID[] } | null>(null);
  const navigate = useNavigate();
  const { show } = useToast();
  const here = pageId !== undefined && tree.byId.has(pageId);
  const vanished = pageId !== undefined && !here && shown.current?.id === pageId;
  useEffect(() => {
    const last = shown.current;
    if (pageId !== undefined && here) {
      shown.current = { id: pageId, above: pathTo(tree, pageId).slice(0, -1).map((p) => p.id) };
    } else if (vanished && last?.id === pageId) {
      shown.current = null;
      const to = nearestLive(tree, last.above);
      navigate(to === undefined ? '/' : pageHref(tree, to), { replace: true });
      show({ message: 'Diese Seite wurde verschoben oder gelöscht.' });
    }
  }, [tree, pageId, here, vanished, navigate, show]);
  return vanished;
}

function HomeLink() {
  return (
    <Link
      to="/"
      className="mt-4 inline-flex items-center rounded-lg bg-neutral-100 px-3 py-1.5 text-sm font-medium text-neutral-700 transition hover:bg-neutral-200"
    >
      Zur Startseite
    </Link>
  );
}

function MissingPage() {
  return (
    <div className="py-20 text-center">
      <p className="text-lg font-semibold text-neutral-800">Seite nicht gefunden</p>
      <p className="mx-auto mt-2 max-w-md text-sm text-neutral-500">
        Die Seite wurde vielleicht gelöscht oder gehört zu einer anderen Saison.
      </p>
      <HomeLink />
    </div>
  );
}

/**
 * `#/artist/:id` and `#/project/:id` from before the page tree — bookmarks, desktop shortcuts,
 * links in notes. Converted pages remember where they came from in `origin`.
 */
export function LegacyRedirect({ kind }: { kind: 'artist' | 'project' }) {
  const { tree, treeReady } = useShell();
  const { id } = useParams();
  if (!treeReady) return <Spinner />;
  const origin = `${kind}:${id}`;
  const page = [...tree.byId.values()].find((p) => p.origin === origin);
  return page ? <Navigate to={`/p/${page.id}`} replace /> : <MissingPage />;
}

/**
 * `#/print/…` from when a page had a print sheet: the same address without `print/`, so
 * `print/p/7` opens page 7 and `print/artist/1` resolves through `LegacyRedirect`.
 */
export function StalePrintRedirect() {
  const { '*': rest } = useParams();
  return <Navigate to={`/${rest ?? ''}`} replace />;
}
