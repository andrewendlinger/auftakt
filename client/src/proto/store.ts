/**
 * In-memory state with localStorage persistence. No server, no fetch.
 *
 * One external store (`useSyncExternalStore`), immutable updates per season, and a tiny hash
 * router: `#/s/<season>/p/<page>`. The hash is the source of truth for *where* you are, so the
 * browser's back/forward and a reload both land on the same page.
 */
import { useSyncExternalStore } from 'react';
import { pickArtistColor } from '../lib/colors';
import {
  childrenOf,
  cloneLayout,
  layoutOf,
  pageById,
  rootPage,
  sameLayout,
  typeById,
  uid,
  type Bereich,
  type BereichConfig,
  type ID,
  type Page,
  type PageType,
  type Season,
  type TaskStatus,
} from './model';
import { seedSeasons } from './seed';

const KEY = 'auftakt-core-v2-mockup';
const VERSION = 3;

export interface ProtoState {
  v: number;
  seasonOrder: ID[];
  seasons: Record<ID, Season>;
  /** Sidebar disclosure, by page id (ids are unique across seasons). */
  expanded: Record<ID, boolean>;
  sidebarOpen: boolean;
}

function fresh(): ProtoState {
  const list = seedSeasons();
  const expanded: Record<ID, boolean> = {};
  for (const s of list) for (const p of s.pages) expanded[p.id] = true;
  return {
    v: VERSION,
    seasonOrder: list.map((s) => s.id),
    seasons: Object.fromEntries(list.map((s) => [s.id, s])),
    expanded,
    sidebarOpen: true,
  };
}

function load(): ProtoState {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ProtoState;
      if (parsed.v === VERSION) return parsed;
    }
  } catch {
    /* fall through to a fresh seed */
  }
  return fresh();
}

let state: ProtoState = load();
const listeners = new Set<() => void>();

function emit() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* quota — the mockup keeps working in memory */
  }
  for (const l of listeners) l();
}

export function getState(): ProtoState {
  return state;
}

function set(next: ProtoState) {
  state = next;
  emit();
}

export function useProto(): ProtoState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

function updateSeason(seasonId: ID, fn: (s: Season) => void): void {
  const cur = state.seasons[seasonId];
  if (!cur) return;
  const next = structuredClone(cur);
  fn(next);
  set({ ...state, seasons: { ...state.seasons, [seasonId]: next } });
}

function restoreSeason(snapshot: Season): void {
  set({ ...state, seasons: { ...state.seasons, [snapshot.id]: snapshot } });
}

export function resetMockup(): void {
  localStorage.removeItem(KEY);
  state = fresh();
  emit();
  toastStore.dismiss();
  const first = state.seasonOrder[0]!;
  navigate(first, rootPage(state.seasons[first]!).id, true);
}

// ---------------------------------------------------------------- routing

export interface Route {
  seasonId: ID | null;
  pageId: ID | null;
}

function parseHash(): Route {
  const m = /^#\/s\/([^/]+)\/p\/([^/?]+)/.exec(window.location.hash);
  return { seasonId: m?.[1] ?? null, pageId: m?.[2] ?? null };
}

let route = parseHash();
const routeListeners = new Set<() => void>();
window.addEventListener('hashchange', () => {
  route = parseHash();
  for (const l of routeListeners) l();
});

export function useRoute(): Route {
  return useSyncExternalStore(
    (cb) => {
      routeListeners.add(cb);
      return () => routeListeners.delete(cb);
    },
    () => route,
  );
}

export function navigate(seasonId: ID, pageId: ID, replace = false): void {
  const hash = `#/s/${seasonId}/p/${pageId}`;
  if (window.location.hash === hash) return;
  if (replace) {
    history.replaceState(null, '', hash);
    route = parseHash();
    for (const l of routeListeners) l();
  } else {
    window.location.hash = hash;
  }
}

// ---------------------------------------------------------------- toasts with undo

export interface Toast {
  id: number;
  message: string;
  undo?: () => void;
}

let toast: Toast | null = null;
const toastListeners = new Set<() => void>();
let toastTimer: number | undefined;

export const toastStore = {
  show(message: string, undo?: () => void) {
    window.clearTimeout(toastTimer);
    toast = { id: Date.now(), message, undo };
    for (const l of toastListeners) l();
    toastTimer = window.setTimeout(() => toastStore.dismiss(), 8000);
  },
  dismiss() {
    window.clearTimeout(toastTimer);
    toast = null;
    for (const l of toastListeners) l();
  },
};

export function useToast(): Toast | null {
  return useSyncExternalStore(
    (cb) => {
      toastListeners.add(cb);
      return () => toastListeners.delete(cb);
    },
    () => toast,
  );
}

/** Snapshot the season, run the change, offer to put the snapshot back. */
function undoable(seasonId: ID, message: string, fn: (s: Season) => void): void {
  const before = state.seasons[seasonId];
  if (!before) return;
  updateSeason(seasonId, fn);
  toastStore.show(message, () => {
    restoreSeason(before);
    toastStore.dismiss();
  });
}

// ---------------------------------------------------------------- sidebar state

export function setExpanded(pageId: ID, open: boolean): void {
  if (!!state.expanded[pageId] === open) return;
  set({ ...state, expanded: { ...state.expanded, [pageId]: open } });
}

export function setSidebarOpen(open: boolean): void {
  set({ ...state, sidebarOpen: open });
}

// ---------------------------------------------------------------- pages

function renumber(s: Season, parentId: ID, ordered: ID[]): void {
  ordered.forEach((pid, i) => {
    const p = s.pages.find((x) => x.id === pid);
    if (p) {
      p.parentId = parentId;
      p.order = i;
    }
  });
}

/** Re-home a page (and everything under it) at `index` among `parentId`'s children. */
function applyMove(s: Season, pageId: ID, parentId: ID, index: number): void {
  const page = s.pages.find((p) => p.id === pageId);
  if (!page || page.parentId === null) return;
  const oldParent = page.parentId;
  const oldSiblings = childrenOf(s, oldParent).map((p) => p.id).filter((x) => x !== pageId);
  renumber(s, oldParent, oldSiblings);
  const siblings = childrenOf(s, parentId).map((p) => p.id).filter((x) => x !== pageId);
  siblings.splice(Math.max(0, Math.min(index, siblings.length)), 0, pageId);
  renumber(s, parentId, siblings);
}

export function movePage(seasonId: ID, pageId: ID, parentId: ID, index: number): boolean {
  const s = state.seasons[seasonId];
  const page = s && pageById(s, pageId);
  if (!s || !page || page.parentId === null) return false;
  const oldParent = page.parentId;
  const oldIndex = childrenOf(s, oldParent).findIndex((p) => p.id === pageId);
  if (oldParent === parentId) {
    const before = childrenOf(s, parentId).map((p) => p.id);
    const after = before.filter((x) => x !== pageId);
    after.splice(Math.max(0, Math.min(index, after.length)), 0, pageId);
    if (after.join() === before.join()) return false;
  }

  updateSeason(seasonId, (draft) => applyMove(draft, pageId, parentId, index));
  setExpanded(parentId, true);
  const target = pageById(state.seasons[seasonId]!, parentId);
  const msg =
    oldParent === parentId
      ? `„${page.name}" neu einsortiert`
      : `„${page.name}" liegt jetzt unter „${target?.name ?? ''}"`;
  toastStore.show(msg, () => {
    updateSeason(seasonId, (draft) => applyMove(draft, pageId, oldParent, oldIndex));
    setExpanded(oldParent, true);
    toastStore.dismiss();
  });
  return true;
}

export function createPage(seasonId: ID, parentId: ID, typeId: ID): ID {
  const pid = uid('p');
  updateSeason(seasonId, (s) => {
    const type = typeById(s, typeId);
    const parent = pageById(s, parentId);
    // A page directly under the festival starts its own colour family (today's artist colour);
    // deeper pages inherit a shade of their nearest coloured ancestor.
    const color =
      parent && parent.parentId === null
        ? pickArtistColor(childrenOf(s, parentId).map((p) => p.color ?? ''))
        : undefined;
    s.pages.push({
      id: pid,
      typeId,
      parentId,
      order: childrenOf(s, parentId).length,
      name: `Neue Seite (${type.name})`,
      color,
      layout: null,
      alsoUnder: [],
      texts: {},
    });
  });
  setExpanded(parentId, true);
  return pid;
}

export function patchPage(seasonId: ID, pageId: ID, patch: Partial<Pick<Page, 'name' | 'notes' | 'code'>>): void {
  updateSeason(seasonId, (s) => {
    const p = s.pages.find((x) => x.id === pageId);
    if (p) Object.assign(p, patch);
  });
}

export function setPageText(seasonId: ID, pageId: ID, bereichId: ID, text: string): void {
  updateSeason(seasonId, (s) => {
    const p = s.pages.find((x) => x.id === pageId);
    if (p) p.texts = { ...p.texts, [bereichId]: text };
  });
}

// ---------------------------------------------------------------- layouts and templates

/**
 * Store a page's layout. A layout identical to its type's template collapses back to `null`, so
 * a page that was changed and changed back follows the template again instead of being marked
 * as deviating forever.
 */
function writeLayout(s: Season, pageId: ID, layout: Bereich[]): void {
  const p = s.pages.find((x) => x.id === pageId);
  if (!p) return;
  p.layout = sameLayout(layout, typeById(s, p.typeId).template) ? null : cloneLayout(layout);
}

export function setLayout(seasonId: ID, pageId: ID, layout: Bereich[]): void {
  updateSeason(seasonId, (s) => writeLayout(s, pageId, layout));
}

export function setLayoutUndoable(seasonId: ID, pageId: ID, layout: Bereich[], message: string): void {
  undoable(seasonId, message, (s) => writeLayout(s, pageId, layout));
}

function patchBereichIn(items: Bereich[], bereichId: ID, fn: (b: Bereich) => void): Bereich[] {
  const next = cloneLayout(items);
  for (const b of next) {
    if (b.id === bereichId) fn(b);
    for (const c of b.children ?? []) if (c.id === bereichId) fn(c);
  }
  return next;
}

export function setBereichConfig(seasonId: ID, pageId: ID, bereichId: ID, patch: BereichConfig): void {
  updateSeason(seasonId, (s) => {
    const p = s.pages.find((x) => x.id === pageId);
    if (!p) return;
    writeLayout(s, pageId, patchBereichIn(layoutOf(s, p), bereichId, (b) => Object.assign(b.config, patch)));
  });
}

export function renameBereich(seasonId: ID, pageId: ID, bereichId: ID, title: string): void {
  updateSeason(seasonId, (s) => {
    const p = s.pages.find((x) => x.id === pageId);
    if (!p) return;
    writeLayout(s, pageId, patchBereichIn(layoutOf(s, p), bereichId, (b) => (b.title = title || undefined)));
  });
}

/** „Als Vorlage für alle <Typ> übernehmen": the page's layout becomes the type's template. */
export function adoptAsTemplate(seasonId: ID, pageId: ID): void {
  const s = state.seasons[seasonId];
  const p = s && pageById(s, pageId);
  if (!s || !p || !p.layout) return;
  const type = typeById(s, p.typeId);
  undoable(seasonId, `Neue Vorlage für alle ${type.plural} übernommen`, (draft) => {
    const t = draft.types.find((x) => x.id === type.id);
    const page = draft.pages.find((x) => x.id === pageId);
    if (!t || !page || !page.layout) return;
    t.template = cloneLayout(page.layout);
    // Pages whose own layout now happens to equal the new template follow it again.
    for (const other of draft.pages) {
      if (other.typeId === t.id && other.layout && sameLayout(other.layout, t.template)) other.layout = null;
    }
  });
}

export function resetToTemplate(seasonId: ID, pageId: ID): void {
  const s = state.seasons[seasonId];
  const p = s && pageById(s, pageId);
  if (!s || !p) return;
  undoable(seasonId, `„${p.name}" folgt wieder der Vorlage`, (draft) => {
    const page = draft.pages.find((x) => x.id === pageId);
    if (page) page.layout = null;
  });
}

// ---------------------------------------------------------------- types

export function createType(
  seasonId: ID,
  t: Pick<PageType, 'name' | 'plural' | 'icon' | 'color'>,
  templateFrom: ID | null,
): ID {
  const tid = uid('typ');
  updateSeason(seasonId, (s) => {
    const src = templateFrom ? s.types.find((x) => x.id === templateFrom) : undefined;
    s.types.push({
      id: tid,
      ...t,
      builtin: false,
      template: src
        ? cloneLayout(src.template)
        : [
            { id: uid('b'), kind: 'notiz', x: 0, y: 0, w: 6, h: 4, title: 'Notizen', config: {} },
            { id: uid('b'), kind: 'kontakte', x: 6, y: 0, w: 6, h: 4, config: {} },
            { id: uid('b'), kind: 'aufgaben', x: 0, y: 4, w: 12, h: 6, config: {} },
          ],
    });
  });
  return tid;
}

// ---------------------------------------------------------------- content

export function setTaskStatus(seasonId: ID, taskId: ID, status: TaskStatus): void {
  updateSeason(seasonId, (s) => {
    const t = s.tasks.find((x) => x.id === taskId);
    if (t) t.status = status;
  });
}

export function addTask(seasonId: ID, pageId: ID, title: string): void {
  updateSeason(seasonId, (s) => {
    s.tasks.push({ id: uid('t'), pageId, title, status: 'offen' });
  });
}
