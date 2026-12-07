import type { Bereich, BereichKind, ContentKind, PageType } from '../api/types';

/**
 * The Bereich rules the client needs to *display* a layout — a restatement of
 * server/src/lib/bereiche.ts (placement, reading order). Pure, so `check:unit` reaches it; keep
 * the two in step, since an item the client places differently from the server is an item shown
 * in the wrong list.
 */

/** Label and whether the kind offers „inkl. Unterseiten" — the mockup's `KINDS`, minus layout sizes. */
export const KIND_META: Record<BereichKind, { label: string; rollup: boolean }> = {
  aufgaben: { label: 'Aufgaben', rollup: true },
  termine: { label: 'Termine', rollup: true },
  kontakte: { label: 'Kontakte', rollup: true },
  links: { label: 'Links & Dokumente', rollup: true },
  notiz: { label: 'Notiz', rollup: false },
  unterseiten: { label: 'Unterseiten', rollup: true },
  aufmerksamkeit: { label: 'Braucht Aufmerksamkeit', rollup: true },
  statistik: { label: 'Statistik', rollup: true },
  gruppe: { label: 'Gruppe', rollup: false },
};

export const CONTENT_KINDS: readonly ContentKind[] = ['aufgaben', 'termine', 'kontakte', 'links'];

export function isContentKind(kind: BereichKind): kind is ContentKind {
  return (CONTENT_KINDS as readonly string[]).includes(kind);
}

/**
 * A stored layout or template, read defensively: anything that is not a list of objects with a
 * key, a kind and numbers where numbers belong is dropped rather than thrown on mid-render. The
 * server validates every write, so this only meets a hand-edited or newer-than-us blob.
 */
export function parseLayout(raw: string | null | undefined): Bereich[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const one = (v: unknown, inGroup: boolean): Bereich | null => {
    if (!v || typeof v !== 'object') return null;
    const b = v as Record<string, unknown>;
    if (typeof b.key !== 'string' || typeof b.kind !== 'string' || !(b.kind in KIND_META)) return null;
    const num = (n: unknown, d: number) => (typeof n === 'number' && Number.isFinite(n) ? n : d);
    const out: Bereich = {
      key: b.key,
      kind: b.kind as BereichKind,
      x: num(b.x, 0),
      w: Math.max(1, num(b.w, 12)),
      y: num(b.y, 0),
    };
    if (typeof b.h === 'number') out.h = b.h;
    if (typeof b.title === 'string' && b.title) out.title = b.title;
    if (b.config && typeof b.config === 'object') out.config = b.config as Bereich['config'];
    if (!inGroup && out.kind === 'gruppe' && Array.isArray(b.children)) {
      out.children = b.children.map((c) => one(c, true)).filter((c): c is Bereich => c !== null);
    }
    return out;
  };
  return parsed.map((v) => one(v, false)).filter((b): b is Bereich => b !== null);
}

export function readingOrder<T extends { x: number; y: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Every Bereich in reading order, a Gruppe's children right after their Gruppe. */
export function flatBereiche(layout: readonly Bereich[]): Bereich[] {
  const out: Bereich[] = [];
  for (const b of readingOrder(layout)) {
    out.push(b);
    for (const c of readingOrder(b.children ?? [])) out.push(c);
  }
  return out;
}

/** The first Bereich of a kind in reading order — where NULL and unknown keys land. */
export function primaryKey(layout: readonly Bereich[], kind: BereichKind): string | null {
  return flatBereiche(layout).find((b) => b.kind === kind)?.key ?? null;
}

/** The Bereich an item with this `bereich_key` shows in (SPEC §1 placement rule). */
export function placementKey(layout: readonly Bereich[], kind: BereichKind, bereichKey: string | null): string | null {
  if (bereichKey !== null) {
    const hit = flatBereiche(layout).find((b) => b.key === bereichKey && b.kind === kind);
    if (hit) return hit.key;
  }
  return primaryKey(layout, kind);
}

/** The heading a Bereich shows: its own title, else a name derived from what it holds. */
export function bereichTitle(b: Bereich, types: readonly PageType[]): string {
  if (b.title) return b.title;
  if (b.kind === 'unterseiten') {
    const f = b.config?.typeFilter ?? [];
    const t = f.length === 1 ? types.find((x) => x.key === f[0]) : undefined;
    if (t) return b.config?.rollup ? `Alle ${t.plural}` : t.plural;
  }
  return KIND_META[b.kind].label;
}

/** The layout with one Bereich's config replaced — the write behind its toggles. */
export function withConfig(layout: readonly Bereich[], key: string, config: Bereich['config']): Bereich[] {
  const set = (b: Bereich): Bereich => (b.key === key ? { ...b, config } : b);
  return layout.map((b) => (b.children ? { ...set(b), children: b.children.map(set) } : set(b)));
}
