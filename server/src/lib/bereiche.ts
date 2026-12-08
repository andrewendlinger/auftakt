/**
 * The Bereich JSON shared by `pages.layout` and `page_types.template` (SPEC §1): one shape,
 * validated on every write, compared by what the user sees. Pure — no database, no `../db`.
 */

export const BEREICH_KINDS = [
  'aufgaben',
  'termine',
  'kontakte',
  'links',
  'notiz',
  'unterseiten',
  'aufmerksamkeit',
  'statistik',
  'gruppe',
] as const;
export type BereichKind = (typeof BEREICH_KINDS)[number];

/** The kinds items live in; `notiz` holds a `texts` row instead. */
export const CONTENT_KINDS = ['aufgaben', 'termine', 'kontakte', 'links'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

/** Label, width a new Bereich gets, and narrowest width per kind — the mockup's `KINDS`. */
export const KIND_META: Record<BereichKind, { label: string; w: number; minW: number }> = {
  aufgaben: { label: 'Aufgaben', w: 12, minW: 4 },
  termine: { label: 'Termine', w: 5, minW: 3 },
  kontakte: { label: 'Kontakte', w: 4, minW: 3 },
  links: { label: 'Links & Dokumente', w: 4, minW: 3 },
  notiz: { label: 'Notiz', w: 12, minW: 2 },
  unterseiten: { label: 'Unterseiten', w: 12, minW: 3 },
  aufmerksamkeit: { label: 'Braucht Aufmerksamkeit', w: 6, minW: 3 },
  statistik: { label: 'Statistik', w: 12, minW: 3 },
  gruppe: { label: 'Gruppe', w: 6, minW: 4 },
};

export const GRID_COLUMNS = 12;
export const MIN_FIXED_HEIGHT = 88;

export interface BereichConfig {
  /** „inkl. Unterseiten"; on Unterseiten: all levels instead of direct children. */
  rollup?: boolean;
  /** Unterseiten: page-type *keys*, so a template copies across seasons unchanged. */
  typeFilter?: string[];
}

export interface Bereich {
  /** Unique across the layout incl. Gruppe children; `texts`/items point here via `bereich_key`. */
  key: string;
  kind: BereichKind;
  x: number;
  w: number;
  /** Order key of the masonry flow (reading order is by y, then x), not a row. */
  y: number;
  /** Fixed height in px; absent = grows with its content. */
  h?: number;
  title?: string;
  config?: BereichConfig;
  /** `gruppe` only, one level deep. */
  children?: Bereich[];
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A string that can name a Bereich — what `bereich_key` columns accept. */
export function isBereichKey(v: unknown): v is string {
  return typeof v === 'string' && KEY_RE.test(v);
}

/**
 * Check a layout and return it normalised to the known fields, or the first problem in German.
 * Unknown fields are dropped rather than refused, so a newer client's extra field cannot brick a
 * write; a wrong value of a known field is refused.
 */
export function validateLayout(raw: unknown): { ok: true; layout: Bereich[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'Layout muss eine Liste sein' };
  const keys = new Set<string>();
  const one = (v: unknown, inGroup: boolean): Bereich | string => {
    if (!v || typeof v !== 'object') return 'Bereich muss ein Objekt sein';
    const b = v as Record<string, unknown>;
    if (typeof b.key !== 'string' || !KEY_RE.test(b.key)) return 'Bereich ohne gültigen Schlüssel';
    if (keys.has(b.key)) return `Schlüssel „${b.key}“ doppelt`;
    keys.add(b.key);
    if (typeof b.kind !== 'string' || !(BEREICH_KINDS as readonly string[]).includes(b.kind)) {
      return `Bereich „${b.key}“: unbekannte Art`;
    }
    const kind = b.kind as BereichKind;
    if (!isInt(b.x) || !isInt(b.w) || typeof b.y !== 'number' || !Number.isFinite(b.y)) {
      return `Bereich „${b.key}“: x, w und y müssen Zahlen sein`;
    }
    // Inside a Gruppe the children stack in the group's own width, so x/w carry no meaning there.
    if (!inGroup) {
      if (b.x < 0 || b.x + b.w > GRID_COLUMNS) return `Bereich „${b.key}“ liegt außerhalb des Rasters`;
      if (b.w < KIND_META[kind].minW) return `Bereich „${b.key}“ ist schmaler als erlaubt`;
    }
    const out: Bereich = { key: b.key, kind, x: b.x, w: b.w, y: b.y };
    if (b.h !== undefined && b.h !== null) {
      if (!isInt(b.h) || b.h < MIN_FIXED_HEIGHT) return `Bereich „${b.key}“: ungültige Höhe`;
      out.h = b.h;
    }
    if (b.title !== undefined && b.title !== null) {
      if (typeof b.title !== 'string') return `Bereich „${b.key}“: Titel muss Text sein`;
      if (b.title.trim()) out.title = b.title;
    }
    if (b.config !== undefined && b.config !== null) {
      if (typeof b.config !== 'object') return `Bereich „${b.key}“: ungültige Einstellungen`;
      const c = b.config as Record<string, unknown>;
      const config: BereichConfig = {};
      if (c.rollup !== undefined) {
        if (typeof c.rollup !== 'boolean') return `Bereich „${b.key}“: rollup muss wahr/falsch sein`;
        if (c.rollup) config.rollup = true;
      }
      if (c.typeFilter !== undefined) {
        if (!Array.isArray(c.typeFilter) || !c.typeFilter.every((t) => typeof t === 'string')) {
          return `Bereich „${b.key}“: Typfilter muss eine Liste von Schlüsseln sein`;
        }
        if (c.typeFilter.length) config.typeFilter = [...(c.typeFilter as string[])];
      }
      if (Object.keys(config).length) out.config = config;
    }
    if (b.children !== undefined && b.children !== null) {
      if (kind !== 'gruppe') return `Bereich „${b.key}“: nur eine Gruppe hat Unterbereiche`;
      if (!Array.isArray(b.children)) return `Gruppe „${b.key}“: Unterbereiche müssen eine Liste sein`;
      const children: Bereich[] = [];
      for (const c of b.children) {
        if (c && typeof c === 'object' && (c as { kind?: unknown }).kind === 'gruppe') {
          return `Gruppe „${b.key}“: Gruppen lassen sich nicht verschachteln`;
        }
        const child = one(c, true);
        if (typeof child === 'string') return child;
        children.push(child);
      }
      out.children = children;
    }
    return out;
  };
  const layout: Bereich[] = [];
  for (const v of raw) {
    const b = one(v, false);
    if (typeof b === 'string') return { ok: false, error: b };
    layout.push(b);
  }
  return { ok: true, layout };
}

/** Reading order: by order key, then column. */
export function readingOrder<T extends { x: number; y: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Every Bereich in reading order, Gruppe children right after their Gruppe. */
export function flatBereiche(layout: readonly Bereich[]): Bereich[] {
  const out: Bereich[] = [];
  for (const b of readingOrder(layout)) {
    out.push(b);
    for (const c of readingOrder(b.children ?? [])) out.push(c);
  }
  return out;
}

/** A Bereich by key, top level or inside a Gruppe (`group` is then that Gruppe). */
export function findBereich(layout: readonly Bereich[], key: string): { b: Bereich; group: Bereich | null } | undefined {
  for (const b of layout) {
    if (b.key === key) return { b, group: null };
    for (const c of b.children ?? []) if (c.key === key) return { b: c, group: b };
  }
  return undefined;
}

/** A copy of the layout without the Bereich `key` (a Gruppe goes with its children). */
export function withoutBereich(layout: readonly Bereich[], key: string): Bereich[] {
  return cloneLayout(layout)
    .filter((b) => b.key !== key)
    .map((b) => (b.children ? { ...b, children: b.children.filter((c) => c.key !== key) } : b));
}

export function cloneLayout(layout: readonly Bereich[]): Bereich[] {
  return JSON.parse(JSON.stringify(layout)) as Bereich[];
}

/** The primary Bereich of a kind: the first in reading order — where NULL and unknown keys land. */
export function primaryKey(layout: readonly Bereich[], kind: BereichKind): string | null {
  return flatBereiche(layout).find((b) => b.kind === kind)?.key ?? null;
}

/** Where an item of `kind` with `bereichKey` shows on a page with this layout (SPEC §1 placement). */
export function placementKey(layout: readonly Bereich[], kind: BereichKind, bereichKey: string | null): string | null {
  if (bereichKey !== null) {
    const hit = flatBereiche(layout).find((b) => b.key === bereichKey && b.kind === kind);
    if (hit) return hit.key;
  }
  return primaryKey(layout, kind);
}

/**
 * Canonical form for „does this page still follow its template": order, x, w, h, title, config —
 * and the key, because a page's texts and keyed items point at keys and must still find them once
 * the page falls back to the template.
 */
export function canonLayout(layout: readonly Bereich[]): string {
  const norm = (b: Bereich): unknown => ({
    key: b.key,
    kind: b.kind,
    x: b.x,
    w: b.w,
    h: b.h ?? null,
    title: b.title ?? null,
    rollup: !!b.config?.rollup,
    typeFilter: [...(b.config?.typeFilter ?? [])].sort(),
    children: readingOrder(b.children ?? []).map(norm),
  });
  return JSON.stringify(readingOrder(layout).map(norm));
}

export function sameLayout(a: readonly Bereich[], b: readonly Bereich[]): boolean {
  return canonLayout(a) === canonLayout(b);
}
