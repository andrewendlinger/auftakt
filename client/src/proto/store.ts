/**
 * In-memory state with localStorage persistence. No server, no fetch.
 *
 * Shared across windows: every window of the mockup reads and writes the same localStorage key and
 * tells the others through a BroadcastChannel, so a second window pinned to another season sees a
 * copy arrive the moment it is made. Per window (sessionStorage): which season it shows, which
 * tree rows are collapsed, whether the sidebar is open — as in the real app's per-window seasons.
 *
 * Every change a user would want back goes through `transact`, which records only what the change
 * touched (per entity, per field) and offers to put exactly that back. Unlike increment A's
 * snapshot undo, undoing a move no longer rolls back whatever else happened since.
 */
import { useSyncExternalStore } from 'react';
import { pickArtistColor } from '../lib/colors';
import {
  bereicheOfKind,
  childrenOf,
  cloneLayout,
  findBereich,
  findItem,
  ITEM_META,
  ITEM_OF_KIND,
  isWithin,
  itemLabel,
  KINDS,
  layoutOf,
  ordered,
  ownItemsIn,
  pageById,
  placementOf,
  rootPage,
  rowsOfKind,
  sameLayout,
  subtree,
  typeById,
  uid,
  type Bereich,
  type BereichConfig,
  type ID,
  type ItemKind,
  type Page,
  type PageType,
  type Season,
  type TaskStatus,
} from './model';
import { builtinTypes, defaultSetup, seedSeasons } from './seed';
import { copyPages, movePagesAcross, rekeyItem, transferBereich, transferItem, writeLayout, type Include, type Target } from './transfer';

const KEY = 'auftakt-core-v2-mockup';
const VERSION = 5;

export interface ProtoState {
  v: number;
  seasonOrder: ID[];
  seasons: Record<ID, Season>;
}

function fresh(): ProtoState {
  const list = seedSeasons();
  return { v: VERSION, seasonOrder: list.map((s) => s.id), seasons: Object.fromEntries(list.map((s) => [s.id, s])) };
}

function read(): ProtoState | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ProtoState;
      if (parsed.v === VERSION) return parsed;
    }
  } catch {
    /* fall through to a fresh seed */
  }
  return null;
}

let state: ProtoState = read() ?? fresh();
// Persist a fresh seed right away, so a second window opened before any change shares it.
if (!localStorage.getItem(KEY)) localStorage.setItem(KEY, JSON.stringify(state));
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(KEY) : null;
channel?.addEventListener('message', () => {
  const next = read();
  if (next) {
    state = next;
    notify();
  }
});

function set(next: ProtoState) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* quota — the mockup keeps working in memory */
  }
  channel?.postMessage('changed');
  notify();
}

export function getState(): ProtoState {
  return state;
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

/** A change nobody needs to undo (typing, ticking, a layout drag). */
export function updateSeason(seasonId: ID, fn: (s: Season) => void): void {
  const cur = state.seasons[seasonId];
  if (!cur) return;
  const next = structuredClone(cur);
  fn(next);
  set({ ...state, seasons: { ...state.seasons, [seasonId]: next } });
}

export function resetMockup(): void {
  localStorage.removeItem(KEY);
  sessionStorage.removeItem(UI_KEY);
  ui = { collapsed: {}, sidebarOpen: true };
  for (const l of uiListeners) l();
  set(fresh());
  toastStore.dismiss();
  const first = state.seasonOrder[0]!;
  navigate(first, rootPage(state.seasons[first]!).id, true);
}

// ---------------------------------------------------------------- transactions with a targeted undo

export interface Draft {
  seasons: Record<ID, Season>;
  seasonOrder: ID[];
}

type EntColl = 'types' | 'pages' | 'tasks' | 'events' | 'contacts' | 'links';
const COLLS: EntColl[] = ['types', 'pages', 'tasks', 'events', 'contacts', 'links'];
type Ent = { id: ID } & Record<string, unknown>;

type Inverse =
  | { t: 'season-remove'; id: ID }
  | { t: 'season-add'; season: Season; index: number }
  | { t: 'season-fields'; id: ID; fields: Record<string, unknown> }
  | { t: 'remove'; sid: ID; coll: EntColl; id: ID }
  | { t: 'add'; sid: ID; coll: EntColl; entity: Ent; index: number }
  | { t: 'patch'; sid: ID; coll: EntColl; id: ID; fields: Record<string, unknown> };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const ents = (s: Season, c: EntColl) => s[c] as unknown as Ent[];

/** What it takes to get from `after` back to `before` — only what differs. */
function inverseOf(before: ProtoState, after: Draft): Inverse[] {
  const out: Inverse[] = [];
  for (const sid of Object.keys(after.seasons)) if (!before.seasons[sid]) out.push({ t: 'season-remove', id: sid });
  for (const sid of Object.keys(before.seasons)) {
    const b = before.seasons[sid]!;
    const a = after.seasons[sid];
    if (!a) {
      out.push({ t: 'season-add', season: b, index: before.seasonOrder.indexOf(sid) });
      continue;
    }
    if (same(a, b)) {
      after.seasons[sid] = b; // untouched seasons keep their identity
      continue;
    }
    const fields: Record<string, unknown> = {};
    for (const k of ['label', 'period', 'setup'] as const) if (!same(a[k], b[k])) fields[k] = b[k];
    if (Object.keys(fields).length) out.push({ t: 'season-fields', id: sid, fields });
    for (const coll of COLLS) {
      const bl = ents(b, coll);
      const al = ents(a, coll);
      const bm = new Map(bl.map((e) => [e.id, e]));
      const am = new Map(al.map((e) => [e.id, e]));
      for (const e of al) if (!bm.has(e.id)) out.push({ t: 'remove', sid, coll, id: e.id });
      bl.forEach((e, index) => {
        const now = am.get(e.id);
        if (!now) {
          out.push({ t: 'add', sid, coll, entity: e, index });
          return;
        }
        const f: Record<string, unknown> = {};
        for (const k of new Set([...Object.keys(e), ...Object.keys(now)])) if (!same(e[k], now[k])) f[k] = e[k];
        if (Object.keys(f).length) out.push({ t: 'patch', sid, coll, id: e.id, fields: f });
      });
    }
  }
  return out;
}

function applyInverse(inv: Inverse[]): void {
  const d: Draft = { seasons: structuredClone(state.seasons), seasonOrder: [...state.seasonOrder] };
  for (const x of inv) {
    if (x.t === 'season-remove') {
      delete d.seasons[x.id];
      d.seasonOrder = d.seasonOrder.filter((s) => s !== x.id);
      continue;
    }
    if (x.t === 'season-add') {
      d.seasons[x.season.id] = structuredClone(x.season);
      if (!d.seasonOrder.includes(x.season.id)) d.seasonOrder.splice(x.index, 0, x.season.id);
      continue;
    }
    const s = d.seasons[x.t === 'season-fields' ? x.id : x.sid];
    if (!s) continue;
    if (x.t === 'season-fields') Object.assign(s, structuredClone(x.fields));
    else if (x.t === 'remove') Object.assign(s, { [x.coll]: ents(s, x.coll).filter((e) => e.id !== x.id) });
    else if (x.t === 'add') {
      const list = ents(s, x.coll);
      if (!list.some((e) => e.id === x.entity.id)) list.splice(Math.min(x.index, list.length), 0, structuredClone(x.entity));
    } else {
      const e = ents(s, x.coll).find((y) => y.id === x.id);
      if (e)
        for (const [k, v] of Object.entries(x.fields)) {
          if (v === undefined) delete e[k];
          else e[k] = structuredClone(v);
        }
    }
  }
  set({ ...state, seasons: d.seasons, seasonOrder: d.seasonOrder });
}

/**
 * Run a change on a draft of all seasons. `fn` returns the toast's message, or `false` to abort.
 * The toast's „Rückgängig" restores exactly the entities and fields the change touched.
 */
export function transact(fn: (d: Draft) => string | false, action?: ToastAction): boolean {
  const before = state;
  const d: Draft = { seasons: structuredClone(state.seasons), seasonOrder: [...state.seasonOrder] };
  const message = fn(d);
  if (message === false) return false;
  const inv = inverseOf(before, d);
  set({ ...state, seasons: d.seasons, seasonOrder: d.seasonOrder });
  toastStore.show(
    message,
    inv.length
      ? () => {
          applyInverse(inv);
          toastStore.dismiss();
        }
      : undefined,
    action,
  );
  return true;
}

// ---------------------------------------------------------------- routing + the window's season

export interface Route {
  seasonId: ID | null;
  pageId: ID | null;
}

const WINDOW_SEASON = 'auftakt-core-v2-window-season';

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

/** The season this window was last pinned to (survives a reload; a second window has its own). */
export function windowSeason(): ID | null {
  return sessionStorage.getItem(WINDOW_SEASON);
}

export function navigate(seasonId: ID, pageId: ID, replace = false): void {
  sessionStorage.setItem(WINDOW_SEASON, seasonId);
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

/** Open another window of the mockup on a season — the real app's „Saison in neuem Fenster". */
export function openWindow(seasonId: ID): void {
  const s = state.seasons[seasonId];
  if (!s) return;
  const url = `${window.location.pathname}#/s/${seasonId}/p/${rootPage(s).id}`;
  window.open(url, `auftakt-${seasonId}`, 'popup=yes,width=1280,height=860');
}

// ---------------------------------------------------------------- toasts

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  message: string;
  undo?: () => void;
  action?: ToastAction;
}

let toast: Toast | null = null;
const toastListeners = new Set<() => void>();
let toastTimer: number | undefined;

export const toastStore = {
  show(message: string, undo?: () => void, action?: ToastAction) {
    window.clearTimeout(toastTimer);
    toast = { id: Date.now(), message, undo, action };
    for (const l of toastListeners) l();
    toastTimer = window.setTimeout(() => toastStore.dismiss(), 9000);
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

// ---------------------------------------------------------------- per-window UI state

const UI_KEY = 'auftakt-core-v2-ui';

interface UiState {
  collapsed: Record<ID, boolean>;
  sidebarOpen: boolean;
}

let ui: UiState = (() => {
  try {
    const raw = sessionStorage.getItem(UI_KEY);
    if (raw) return JSON.parse(raw) as UiState;
  } catch {
    /* default below */
  }
  return { collapsed: {}, sidebarOpen: true };
})();
const uiListeners = new Set<() => void>();

function setUi(next: UiState) {
  ui = next;
  sessionStorage.setItem(UI_KEY, JSON.stringify(ui));
  for (const l of uiListeners) l();
}

export function useUi(): UiState {
  return useSyncExternalStore(
    (cb) => {
      uiListeners.add(cb);
      return () => uiListeners.delete(cb);
    },
    () => ui,
  );
}

export function setExpanded(pageId: ID, open: boolean): void {
  if (!ui.collapsed[pageId] === open) return;
  setUi({ ...ui, collapsed: { ...ui.collapsed, [pageId]: !open } });
}

export function setSidebarOpen(open: boolean): void {
  setUi({ ...ui, sidebarOpen: open });
}

// ---------------------------------------------------------------- pages

function renumber(s: Season, parentId: ID, ids: ID[]): void {
  ids.forEach((pid, i) => {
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
  renumber(s, oldParent, childrenOf(s, oldParent).map((p) => p.id).filter((x) => x !== pageId));
  const siblings = childrenOf(s, parentId).map((p) => p.id).filter((x) => x !== pageId);
  siblings.splice(Math.max(0, Math.min(index, siblings.length)), 0, pageId);
  renumber(s, parentId, siblings);
  // Shown under its new home anyway — a reference there would be a duplicate.
  page.alsoUnder = page.alsoUnder.filter((u) => u !== parentId);
}

export function movePage(seasonId: ID, pageId: ID, parentId: ID, index = Infinity): boolean {
  const s = state.seasons[seasonId];
  const page = s && pageById(s, pageId);
  if (!s || !page || page.parentId === null || isWithin(s, parentId, pageId)) return false;
  if (page.parentId === parentId) {
    const before = childrenOf(s, parentId).map((p) => p.id);
    const after = before.filter((x) => x !== pageId);
    after.splice(Math.max(0, Math.min(index, after.length)), 0, pageId);
    if (after.join() === before.join()) return false;
  }
  const target = pageById(s, parentId);
  const ok = transact((d) => {
    applyMove(d.seasons[seasonId]!, pageId, parentId, index);
    return page.parentId === parentId ? `„${page.name}" neu einsortiert` : `„${page.name}" liegt jetzt unter „${target?.name ?? ''}"`;
  });
  if (ok) setExpanded(parentId, true);
  return ok;
}

export function createPage(seasonId: ID, parentId: ID, typeId: ID): ID {
  const pid = uid('p');
  updateSeason(seasonId, (s) => {
    const type = typeById(s, typeId);
    const parent = pageById(s, parentId);
    // A page directly under the festival starts its own colour family (today's artist colour);
    // deeper pages inherit a shade of their nearest coloured ancestor.
    const color =
      parent && parent.parentId === null ? pickArtistColor(childrenOf(s, parentId).map((p) => p.color ?? '')) : undefined;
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

// ---------------------------------------------------------------- references („erscheint auch hier")

/** Why `pageId` cannot also be shown under `underId` — or null if it can. */
export function canReference(s: Season, pageId: ID, underId: ID): string | null {
  const p = pageById(s, pageId);
  if (!p || p.parentId === null) return 'die Festivalseite steht schon über allem';
  if (underId === pageId || isWithin(s, underId, pageId)) return 'nicht unter sich selbst';
  if (p.parentId === underId) return 'liegt schon hier';
  if (p.alsoUnder.includes(underId)) return 'wird hier schon gezeigt';
  return null;
}

export function addReference(seasonId: ID, pageId: ID, underId: ID): boolean {
  const s = state.seasons[seasonId];
  if (!s || canReference(s, pageId, underId)) return false;
  const ok = transact((d) => {
    const p = pageById(d.seasons[seasonId]!, pageId)!;
    p.alsoUnder = [...p.alsoUnder, underId];
    return `„${p.name}" erscheint jetzt auch unter „${pageById(s, underId)?.name ?? ''}"`;
  });
  if (ok) setExpanded(underId, true);
  return ok;
}

/** Remove a reference. The page itself is never touched. */
export function removeReference(seasonId: ID, pageId: ID, underId: ID): void {
  transact((d) => {
    const s = d.seasons[seasonId]!;
    const p = pageById(s, pageId);
    if (!p || !p.alsoUnder.includes(underId)) return false;
    p.alsoUnder = p.alsoUnder.filter((u) => u !== underId);
    return `Verweis entfernt — „${p.name}" selbst bleibt unter „${pageById(s, p.parentId)?.name ?? ''}"`;
  });
}

// ---------------------------------------------------------------- moving content between pages

export const bereichName = (b: Bereich) => b.title ?? KINDS[b.kind].label;

/**
 * Move one row: onto another page (into `toKey`, or else that page's primary Bereich of its kind,
 * added if missing), or into another Bereich of the page it is on.
 */
export function moveItem(seasonId: ID, kind: ItemKind, id: ID, toPageId: ID, toKey?: ID): boolean {
  const s = state.seasons[seasonId];
  const item = s && findItem(s, kind, id);
  const to = s && pageById(s, toPageId);
  if (!s || !item || !to) return false;
  const label = itemLabel(kind, item);
  const bereichKind = ITEM_META[kind].bereich;
  const target = toKey ? findBereich(layoutOf(s, to), toKey)?.b : undefined;
  if (toKey && !target) return false;
  if (item.pageId === toPageId) {
    if (!target || placementOf(layoutOf(s, to), bereichKind, item.bereichKey) === toKey) return false;
    if (kind === 'task' && (item as { parentTaskId?: ID }).parentTaskId) {
      toastStore.show(`„${label}" ist eine Unteraufgabe — sie steht immer bei ihrer Aufgabe`);
      return false;
    }
    return transact((d) => (rekeyItem(d.seasons[seasonId]!, kind, id, toKey!) ? `„${label}" liegt jetzt in „${bereichName(target)}"` : false));
  }
  return transact((d) => {
    const ds = d.seasons[seasonId]!;
    const r = transferItem(ds, ds, kind, id, toPageId, 'move', toKey);
    if (target) return `„${label}" liegt jetzt in „${bereichName(target)}" auf „${to.name}"`;
    const extra = r.added ? ` — dort Bereich „${bereichName(r.added)}" angelegt` : '';
    return `„${label}" liegt jetzt auf „${to.name}"${extra}`;
  });
}

/** The page's Bereiche a row of this kind could be moved into — only worth offering when there are several. */
export function bereichTargets(s: Season, page: Page, kind: ItemKind): Bereich[] {
  return bereicheOfKind(layoutOf(s, page), ITEM_META[kind].bereich);
}

export function moveBereichToPage(seasonId: ID, fromPageId: ID, bereichId: ID, toPageId: ID): boolean {
  const s = state.seasons[seasonId];
  const from = s && pageById(s, fromPageId);
  const to = s && pageById(s, toPageId);
  const b = s && from ? findBereich(layoutOf(s, from), bereichId)?.b : undefined;
  if (!s || !from || !to || !b || fromPageId === toPageId) return false;
  return transact((d) => {
    const ds = d.seasons[seasonId]!;
    const r = transferBereich(ds, ds, fromPageId, bereichId, toPageId, 'move');
    if (!r) return false;
    const what = r.rows ? ` mit ${r.rows} ${r.rows === 1 ? 'Eintrag' : 'Einträgen'}` : '';
    const besides = r.besides ? ` — neben „${bereichName(r.besides)}"` : '';
    return `Bereich „${bereichName(b)}"${what} liegt jetzt auf „${to.name}"${besides}`;
  });
}

// ---------------------------------------------------------------- removing a Bereich that holds entries

/** A content Bereich (or a Gruppe's content children) and the page's own rows placed in it. */
export interface Holding {
  bereich: Bereich;
  count: number;
  /** Other Bereiche of the same kind on the page that would stay — where the rows could go instead. */
  alternatives: Bereich[];
}

/** What removing `bereichId` from the page would leave without a Bereich. Empty = remove without asking. */
export function holdings(s: Season, page: Page, bereichId: ID): Holding[] {
  const layout = layoutOf(s, page);
  const found = findBereich(layout, bereichId);
  if (!found) return [];
  const parts = [found.b, ...(found.b.children ?? [])];
  const gone = new Set(parts.map((x) => x.id));
  const out: Holding[] = [];
  for (const x of parts) {
    if (!ITEM_OF_KIND[x.kind]) continue;
    const count = ownItemsIn(s, page, x, rowsOfKind(s, x.kind)).length;
    if (!count) continue;
    out.push({ bereich: x, count, alternatives: bereicheOfKind(layout, x.kind).filter((o) => !gone.has(o.id)) });
  }
  return out;
}

/**
 * Remove a Bereich — top level or out of its Gruppe. Its rows go to another Bereich of their kind
 * on the page (`to`: per removed Bereich, default the first that stays) or into the bin with it.
 */
export function removeBereich(seasonId: ID, pageId: ID, bereichId: ID, entries: 'move' | 'delete', to: Record<ID, ID> = {}): boolean {
  const s = state.seasons[seasonId];
  const page = s && pageById(s, pageId);
  if (!s || !page) return false;
  const layout = layoutOf(s, page);
  const found = findBereich(layout, bereichId);
  if (!found) return false;
  const held = holdings(s, page, bereichId);
  if (entries === 'move' && held.some((h) => !h.alternatives.length)) return false;
  return transact((d) => {
    const ds = d.seasons[seasonId]!;
    const p = pageById(ds, pageId)!;
    const notes: string[] = [];
    for (const h of held) {
      const ik = ITEM_OF_KIND[h.bereich.kind]!;
      const coll = ITEM_META[ik].coll;
      const ids = new Set(ownItemsIn(ds, p, h.bereich, rowsOfKind(ds, h.bereich.kind)).map((r) => r.id));
      const what = `${h.count} ${h.count === 1 ? ITEM_META[ik].label : ITEM_META[ik].plural}`;
      if (entries === 'move') {
        const dest = h.alternatives.find((a) => a.id === to[h.bereich.id]) ?? h.alternatives[0]!;
        for (const r of rowsOfKind(ds, h.bereich.kind)) if (ids.has(r.id)) r.bereichKey = dest.id;
        notes.push(`${what} jetzt in „${bereichName(dest)}"`);
      } else {
        // A deleted task takes its subtasks along, wherever they were drawn.
        const rows = (ds[coll] as { id: ID; parentTaskId?: ID }[]).filter((r) => !ids.has(r.id) && !(r.parentTaskId && ids.has(r.parentTaskId)));
        Object.assign(ds, { [coll]: rows });
        notes.push(`${what} gelöscht`);
      }
    }
    const next = cloneLayout(layoutOf(ds, p));
    const without = found.groupId
      ? next.map((b) => (b.id === found.groupId ? { ...b, children: (b.children ?? []).filter((c) => c.id !== bereichId) } : b))
      : next.filter((b) => b.id !== bereichId);
    writeLayout(ds, pageId, ordered(without).map((b, i) => ({ ...b, y: i })));
    const name = found.b.title ?? KINDS[found.b.kind].label;
    return `„${name}" entfernt${notes.length ? ` — ${notes.join(', ')}` : ''}`;
  });
}

// ---------------------------------------------------------------- across seasons

export function transferToSeason(target: Target, mode: 'copy' | 'move', dstSeasonId: ID, dstPageId: ID, inc: Include): boolean {
  const src0 = state.seasons[target.seasonId];
  const dst0 = state.seasons[dstSeasonId];
  if (!src0 || !dst0 || target.seasonId === dstSeasonId) return false;
  const dstPage = pageById(dst0, dstPageId);
  const verb = mode === 'copy' ? 'kopiert' : 'verschoben';
  const where = `${dst0.label} › ${dstPage?.name ?? ''}`;
  const typeNote = (n: PageType[]) => (n.length ? ` · Typ ${n.map((t) => `„${t.name}"`).join(', ')} dort angelegt` : '');
  return transact(
    (d) => {
      const src = d.seasons[target.seasonId]!;
      const dst = d.seasons[dstSeasonId]!;
      if (target.kind === 'page') {
        const page = pageById(src, target.id);
        if (!page) return false;
        const r =
          mode === 'move'
            ? movePagesAcross(src, dst, target.id, dstPageId)
            : copyPages(src, dst, new Set(inc.subpages ? subtree(src, target.id).map((p) => p.id) : [target.id]), dstPageId, inc);
        const sub = r.pages > 1 ? ` mit ${r.pages - 1} ${r.pages === 2 ? 'Unterseite' : 'Unterseiten'}` : '';
        return `„${page.name}"${sub} nach ${where} ${verb}${typeNote(r.createdTypes)}`;
      }
      if (target.kind === 'bereich') {
        const from = pageById(src, target.pageId);
        const b = from && findBereich(layoutOf(src, from), target.id)?.b;
        if (!b) return false;
        const r = transferBereich(src, dst, target.pageId, target.id, dstPageId, mode);
        if (!r) return false;
        return `Bereich „${bereichName(b)}" nach ${where} ${verb}${r.besides ? ` — neben „${bereichName(r.besides)}"` : ''}`;
      }
      const item = findItem(src, target.kind, target.id);
      if (!item) return false;
      const r = transferItem(src, dst, target.kind, target.id, dstPageId, mode);
      return `„${itemLabel(target.kind, item)}" nach ${where} ${verb}${r.added ? ` — dort Bereich „${bereichName(r.added)}" angelegt` : ''}`;
    },
    { label: 'Dort öffnen', run: () => navigate(dstSeasonId, dstPageId) },
  );
}

export interface NewSeasonSpec {
  label: string;
  period: string;
  setupFrom: ID | null;
  pagesFrom: { seasonId: ID; selected: ID[]; include: Include } | null;
}

export function createSeason(spec: NewSeasonSpec): { seasonId: ID; rootId: ID } {
  const sid = uid('s');
  const rootId = uid('p');
  transact((d) => {
    const setupSrc = spec.setupFrom ? d.seasons[spec.setupFrom] : undefined;
    const season: Season = {
      id: sid,
      label: spec.label,
      period: spec.period || undefined,
      setup: setupSrc ? structuredClone(setupSrc.setup) : defaultSetup(),
      types: setupSrc ? structuredClone(setupSrc.types) : builtinTypes(),
      pages: [],
      tasks: [],
      events: [],
      contacts: [],
      links: [],
    };
    if (!season.types.some((t) => t.id === 'festival')) season.types.unshift(builtinTypes()[0]!);
    season.pages.push({
      id: rootId,
      typeId: 'festival',
      parentId: null,
      order: 0,
      name: spec.label,
      notes: spec.period || undefined,
      layout: null,
      alsoUnder: [],
      texts: {},
    });
    let n = 0;
    if (spec.pagesFrom) {
      const src = d.seasons[spec.pagesFrom.seasonId];
      if (src) n = copyPages(src, season, new Set(spec.pagesFrom.selected), rootId, spec.pagesFrom.include).pages;
    }
    d.seasons[sid] = season;
    d.seasonOrder.push(sid);
    return `„${spec.label}" angelegt${setupSrc ? ` mit der Einrichtung von ${setupSrc.label}` : ''}${
      n ? ` und ${n} ${n === 1 ? 'Seite' : 'Seiten'}` : ''
    }`;
  });
  return { seasonId: sid, rootId };
}

// ---------------------------------------------------------------- layouts and templates

export function setLayout(seasonId: ID, pageId: ID, layout: Bereich[]): void {
  updateSeason(seasonId, (s) => writeLayout(s, pageId, layout));
}

export function setLayoutUndoable(seasonId: ID, pageId: ID, layout: Bereich[], message: string): void {
  transact((d) => {
    writeLayout(d.seasons[seasonId]!, pageId, layout);
    return message;
  });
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
  transact((d) => {
    const draft = d.seasons[seasonId]!;
    const t = draft.types.find((x) => x.id === type.id);
    const page = draft.pages.find((x) => x.id === pageId);
    if (!t || !page || !page.layout) return false;
    t.template = cloneLayout(page.layout);
    // Pages whose own layout now happens to equal the new template follow it again.
    for (const other of draft.pages) {
      if (other.typeId === t.id && other.layout && sameLayout(other.layout, t.template)) other.layout = null;
    }
    return `Neue Vorlage für alle ${type.plural} übernommen`;
  });
}

export function resetToTemplate(seasonId: ID, pageId: ID): void {
  const s = state.seasons[seasonId];
  const p = s && pageById(s, pageId);
  if (!s || !p) return;
  transact((d) => {
    const page = pageById(d.seasons[seasonId]!, pageId);
    if (page) page.layout = null;
    return `„${p.name}" folgt wieder der Vorlage`;
  });
}

// ---------------------------------------------------------------- types

export function createType(seasonId: ID, t: Pick<PageType, 'name' | 'plural' | 'icon' | 'color'>, templateFrom: ID | null): ID {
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
            { id: uid('b'), kind: 'notiz', x: 0, y: 0, w: 6, title: 'Notizen', config: {} },
            { id: uid('b'), kind: 'kontakte', x: 6, y: 1, w: 6, config: {} },
            { id: uid('b'), kind: 'aufgaben', x: 0, y: 2, w: 12, config: {} },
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

/** A new task in the list it was typed into — that list's key, unless it is the page's primary one. */
export function addTask(seasonId: ID, pageId: ID, title: string, bereichKey?: ID): void {
  updateSeason(seasonId, (s) => {
    const p = pageById(s, pageId);
    const primary = p ? bereicheOfKind(layoutOf(s, p), 'aufgaben')[0]?.id : undefined;
    s.tasks.push({ id: uid('t'), pageId, title, status: 'offen', ...(bereichKey && bereichKey !== primary ? { bereichKey } : {}) });
  });
}
