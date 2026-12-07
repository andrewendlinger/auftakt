import type {
  AcrossResult,
  AnnouncementFeed,
  BereichRemoval,
  Contact,
  ContactCreate,
  ContactUpdate,
  CustomColumn,
  CustomColumnCreate,
  CustomColumnUpdate,
  DashboardData,
  DeleteResult,
  EventCreate,
  EventItem,
  EventUpdate,
  ID,
  ImageUpload,
  ImageUploaded,
  LandingContent,
  LandingPatch,
  LinkCreate,
  LinkItem,
  LinkUpdate,
  OptionReassign,
  OptionUsage,
  Page,
  PageCreate,
  PageDependents,
  PagePlace,
  PageRef,
  PageType,
  PageTypeCreate,
  PageTypeUpdate,
  PageUpdate,
  PrintData,
  SearchResults,
  SeasonCreate,
  SeasonCreated,
  SeasonList,
  SeasonPatch,
  SeasonStatsMap,
  Settings,
  Task,
  TaskCreate,
  TaskUpdate,
  TemplateAdoption,
  TextCreate,
  TextRow,
  TextUpdate,
  TransferInclude,
  TransferResult,
  TransferWhat,
  TreePage,
  BatchView,
  WritableSettings,
} from './types';
import { getWindowSeason, pinFromResponse, seasonGone } from '../lib/season';

const BASE = '/api';

export class ApiError extends Error {
  status: number;
  /**
   * The parsed error response, when there was one. `failure()` reads it anyway to find the
   * German `error` string, so keeping it costs nothing and it is what lets a caller act on a
   * rejection rather than only report it: the landing's 409 carries the content the write lost
   * to, so `useLanding().update()` re-applies onto it without a second GET.
   */
  body?: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * The window's season as a request header — every call out of this module carries it. Unpinned
 * requests send nothing, resolve the server's default and pin from the echo (see applySeason).
 */
function seasonHeader(): Record<string, string> {
  const season = getWindowSeason();
  return season !== null ? { 'x-auftakt-season': String(season) } : {};
}

/**
 * The season half of every response. 410 means this window's season was deleted (410 is
 * reserved for exactly that; row-level misses stay 404): drop the pin and restart on the
 * landing page. No echo to pin from — the middleware rejects before setting it.
 *
 * **Any request that skips this is a request the app cannot recover from.** That was PR50-04:
 * the .xlsx export was a plain `<a href>`, so its 410 arrived as a navigation instead, and the
 * window sat on the raw JSON with no pin cleared and no way back.
 */
function applySeason(res: Response): void {
  if (res.status === 410) seasonGone();
  else pinFromResponse(res.headers.get('x-auftakt-season'));
}

/** A non-ok response as the thrown error, preferring the server's German `error` over the status text. */
async function failure(res: Response): Promise<ApiError> {
  let msg = res.statusText;
  let body: unknown;
  try {
    body = await res.json();
    const j = body as { error?: string };
    if (j?.error) msg = j.error;
  } catch {
    /* ignore */
  }
  return new ApiError(res.status, msg, body);
}

async function http<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...seasonHeader(),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  applySeason(res);
  if (!res.ok) throw await failure(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** `attachment; filename="auftakt-aufgaben.xlsx"` → the name, so the server keeps owning it. */
function dispositionName(header: string | null): string | undefined {
  return /filename="?([^";]+)"?/i.exec(header ?? '')?.[1];
}

/**
 * Fetch a file and hand it to the browser's download machinery — the same layer as every other
 * request, on purpose: `seasonHeader()` routes it and `applySeason()` recovers it. The
 * alternative, a plain `<a href>` to the endpoint, cannot send a header and has no recovery at
 * all; a 410 answer is JSON with no `Content-Disposition`, so Chromium renders it and the
 * Electron window — no address bar, no Back, and Reload re-fetches the same `no-store` 410 —
 * is stranded until it is closed (PR50-04).
 */
async function download(path: string, fallbackName: string): Promise<void> {
  const res = await fetch(BASE + path, { headers: seasonHeader() });
  applySeason(res);
  if (!res.ok) throw await failure(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = dispositionName(res.headers.get('content-disposition')) ?? fallbackName;
  // Attached before the click: a detached anchor is not reliably actionable, and revoking on
  // the next task rather than inline keeps the URL alive until the download has taken it.
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * The one query-string encoder. Module-private again since the .xlsx export stopped building
 * its own URL: it was the only outside caller, and the second copy it once carried disagreed
 * about which values are droppable (SHL-30). Keep it that way — a URL built out there is a URL
 * built without `seasonHeader()`.
 */
function qs(params?: Record<string, unknown>): string {
  if (!params) return '';
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return '';
  return '?' + entries.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
}

/**
 * `Create`/`Update` have no defaults on purpose. They used to default to `Partial<T>` — the whole
 * row — so every non-writable column type-checked and was silently dropped by the server's
 * allowlist (CCL-24). Requiring both makes a future one-argument `resource<Foo>()` a compile
 * error rather than a quiet reopening of that hole.
 */
function resource<T, Create, Update>(path: string) {
  return {
    list: (params?: Record<string, unknown>) => http<T[]>('GET', path + qs(params)),
    get: (id: ID) => http<T>('GET', `${path}/${id}`),
    create: (data: Create) => http<T>('POST', path, data),
    update: (id: ID, data: Update) => http<T>('PATCH', `${path}/${id}`, data),
    remove: (id: ID) => http<DeleteResult>('DELETE', `${path}/${id}`),
    /** Restores the whole batch the row was trashed with (C4). */
    restore: (id: ID) => http<T>('POST', `${path}/${id}/restore`),
    /** Renumber sort_order to match `ids`. Only exists server-side where sort_order is writable. */
    reorder: (ids: ID[]) => http<{ ok: true; count: number }>('POST', `${path}/reorder`, { ids }),
  };
}

export const api = {
  /**
   * A page's overview numbers — Statistik, Braucht Aufmerksamkeit, Nächste Termine and the
   * Unterseiten cards. `below` widens them to the roll-up scope (home subtree plus references).
   */
  dashboard: (pageId: ID, below: boolean) =>
    http<DashboardData>('GET', `/dashboard${qs({ page_id: pageId, below: below ? 1 : undefined })}`),
  /** The task export (M4-C wires it up); the filename comes back in `Content-Disposition`. */
  exportTasks: (params: { page_id?: ID; below?: 1; scope?: 'live' | 'archive' | 'all' }) =>
    download(`/export/tasks.xlsx${qs(params)}`, 'auftakt-aufgaben.xlsx'),
  getSettings: () => http<Settings>('GET', '/settings'),
  /**
   * `rev` names the generation the patch was computed from: the server answers 409 (carrying the
   * current settings) rather than overwriting a newer one. Omitted for an unconditional write.
   */
  patchSettings: (patch: Partial<WritableSettings>, rev?: number) =>
    http<Settings>('PATCH', '/settings', rev === undefined ? patch : { ...patch, rev }),

  pages: {
    /** The whole live tree, without `notes`; `get` has the full row. */
    ...resource<Page, PageCreate, PageUpdate>('/pages'),
    tree: () => http<TreePage[]>('GET', '/pages'),
    /** What a delete would hide with the page — counted live rows of the subtree. */
    dependents: (id: ID) => http<PageDependents>('GET', `/pages/${id}/dependents`),
    /** Posting the answer's `before` back is the undo. */
    move: (id: ID, to: { parent_id: ID; index: number; refs?: PageRef[] }) =>
      http<{ before: PagePlace; page: Page }>('POST', `/pages/${id}/move`, to),
    addRef: (id: ID, underId: ID) => http<PageRef>('POST', `/pages/${id}/refs`, { under_id: underId }),
    removeRef: (id: ID, underId: ID) => http<{ deleted: boolean }>('DELETE', `/pages/${id}/refs/${underId}`),
    /** A Bereich with entries needs `entries`: 'move' (to `to`, else the primary) or 'delete'. */
    removeBereich: (id: ID, key: string, body: { entries?: 'move' | 'delete'; to?: string | Record<string, string> } = {}) =>
      http<BereichRemoval>('DELETE', `/pages/${id}/bereiche/${encodeURIComponent(key)}`, body),
  },
  types: {
    ...resource<PageType, PageTypeCreate, PageTypeUpdate>('/types'),
    /** „Als Vorlage für alle <Typ>": the page's layout becomes the type's template. */
    adopt: (id: ID, pageId: ID) => http<TemplateAdoption>('POST', `/types/${id}/adopt`, { page_id: pageId }),
  },
  texts: resource<TextRow, TextCreate, TextUpdate>('/texts'),
  contacts: resource<Contact, ContactCreate, ContactUpdate>('/contacts'),
  events: {
    ...resource<EventItem, EventCreate, EventUpdate>('/events'),
    duplicate: (id: ID) => http<EventItem>('POST', `/events/${id}/duplicate`),
  },
  tasks: {
    ...resource<Task, TaskCreate, TaskUpdate>('/tasks'),
    /**
     * Soft-delete a task and its whole live subtree in one batch. Pass the answered ids to
     * `restoreTree`, so a descendant already in the Papierkorb is not resurrected (TTU-35).
     */
    removeTree: (id: ID) => http<{ ids: ID[]; deleted: boolean; batch: number | null }>('DELETE', `/tasks/${id}/tree`),
    restoreTree: (id: ID, ids: ID[]) => http<{ ids: ID[] }>('POST', `/tasks/${id}/tree/restore`, { ids }),
  },
  links: resource<LinkItem, LinkCreate, LinkUpdate>('/links'),
  customColumns: resource<CustomColumn, CustomColumnCreate, CustomColumnUpdate>('/custom-columns'),
  /**
   * Store an image for the flowing text (WP-37) and get back the reference to write into the
   * Markdown. The **server** composes that URL, so the stored form is decided in one place.
   */
  uploadImage: (body: ImageUpload) => http<ImageUploaded>('POST', '/images', body),

  /** Move or copy a page, a Bereich or an item — within this season or into another one. */
  transfer: (body: {
    what: TransferWhat;
    to: { season?: ID; page_id: ID; key?: string; index?: number };
    mode: 'move' | 'copy';
    include?: Record<string, boolean>;
  }) => http<TransferResult>('POST', '/transfer', body),
  /** The undo of every journaled action — transfer, Bereich removal, template adoption. */
  undoToken: (token: string) => http<{ ok: true }>('POST', `/transfer/${encodeURIComponent(token)}/undo`),

  /** How many rows hold each option value, and the bulk rewrite that lets one be retired. */
  usage: () => http<OptionUsage>('GET', '/usage'),
  reassignOption: (r: OptionReassign) => http<{ ok: true; changed: number }>('POST', '/usage/reassign', r),

  /** The Papierkorb, one entry per user action. */
  trash: {
    list: () => http<BatchView[]>('GET', '/deleted'),
    restore: (batch: number) => http<unknown>('POST', `/trash/${batch}/restore`),
    purge: (batch: number) => http<{ removed: unknown }>('DELETE', `/trash/${batch}`),
  },

  seasons: () => http<SeasonList>('GET', '/seasons'),
  seasonStats: () => http<SeasonStatsMap>('GET', '/seasons/stats'),
  createSeason: (body: SeasonCreate) => http<SeasonCreated>('POST', '/seasons', body),
  activateSeason: (id: ID) => http<SeasonList>('POST', `/seasons/${id}/activate`),
  updateSeason: (id: ID, patch: SeasonPatch) => http<SeasonList>('PATCH', `/seasons/${id}`, patch),
  deleteSeason: (id: ID) => http<SeasonList>('DELETE', `/seasons/${id}`),
  reorderSeasons: (ids: ID[]) => http<SeasonList>('POST', '/seasons/reorder', { ids }),
  updateSeasonTerms: (terms: { season?: string | null; seasonPlural?: string | null }) =>
    http<SeasonList>('PATCH', '/seasons/terms', terms),

  /** Cross-season landing-page content (Notizen, Dokumente, Textfelder, Layout). */
  landing: {
    get: () => http<LandingContent>('GET', '/landing'),
    /** `rev` names the generation the patch was computed from; a stale one is refused with 409. */
    patch: (patch: LandingPatch, rev?: number) =>
      http<LandingContent>('PATCH', '/landing', rev === undefined ? patch : { ...patch, rev }),
  },

  /**
   * The announcement overlay's feed (WP-63). `seen` takes a version *or* an id, never a day — the
   * server stamps that, so the client keeps having no date logic at all.
   */
  announcements: {
    get: () => http<AnnouncementFeed>('GET', '/announcements'),
    seen: (what: { version?: string; id?: string }) =>
      http<AnnouncementFeed>('POST', '/announcements/seen', what),
  },
};

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Seasons and surfaces (M4-C) — reads of *another* season, the cross-season transfer, search and
 * the Ein-Pager. Apart from `api` so the two milestones' additions never touch the same lines.
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

/**
 * A request against a named season rather than the window's. Never adopts a pin, and a 410 is that
 * season's answer, not this window's: `seasonGone()` here would throw a window off its own season
 * because a season it only *looked at* was deleted.
 */
async function httpIn<T>(season: ID, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-auftakt-season': String(season),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 410) throw new ApiError(410, 'Diese Saison gibt es nicht mehr.');
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

/** Transfer body as the server takes it; `to.page_id` absent across seasons = its default place. */
export interface TransferBody {
  what: TransferWhat;
  to: { season?: ID; page_id?: ID; key?: string; index?: number };
  mode: 'move' | 'copy';
  include?: Partial<TransferInclude>;
}

/**
 * One season's data, whichever season the window shows — the source of „Neue Saison" and the
 * target of „nach Saison …". A season still at generation 1 is converted by its first read, as by
 * any window that opens it.
 */
export function inSeason(season: ID) {
  const get = <T>(path: string) => httpIn<T>(season, 'GET', path);
  return {
    tree: () => get<TreePage[]>('/pages'),
    types: () => get<PageType[]>('/types'),
    columns: () => get<CustomColumn[]>('/custom-columns'),
    settings: () => get<Settings>('/settings'),
    tasks: () => get<Task[]>('/tasks'),
    /** Done longer ago than `ARCHIVE_AFTER_DAYS` — not in `tasks`, but a move takes them along. */
    archivedTasks: () => get<Task[]>('/tasks?scope=archive'),
    contacts: () => get<Contact[]>('/contacts'),
    links: () => get<LinkItem[]>('/links'),
    texts: () => get<TextRow[]>('/texts'),
    events: () => get<EventItem[]>('/events'),
    /** Run with *this* season as the source — what a drop from another window needs. */
    transfer: (body: TransferBody) => httpIn<AcrossResult>(season, 'POST', '/transfer', body),
  };
}

export const surfaces = {
  search: (q: string) => http<SearchResults>('GET', `/search${qs({ q })}`),
  print: (id: ID, unterseiten?: boolean) =>
    http<PrintData>('GET', `/print/${id}${qs({ unterseiten: unterseiten === undefined ? undefined : unterseiten ? 1 : 0 })}`),
  /** Aged-done tasks, by deadline — the Archiv. */
  archive: () => http<Task[]>('GET', `/tasks${qs({ scope: 'archive', order: 'due' })}`),
};
