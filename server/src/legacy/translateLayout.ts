import type { Bereich, BereichConfig, BereichKind } from '../lib/bereiche';

/**
 * Generation-1 page layouts → Bereich JSON (SPEC §3 „Layout translation"). Pure, so `check:unit`
 * can pin it. It replays what the old client rendered, exactly: `SectionArranger`'s merge, the
 * per-page section specs, the label registry and the 2-column CSS grid — frozen copies, because a
 * conversion has to reproduce what a customer saw, not what the current code would show.
 */

export type V1PageKind = 'dash' | 'artist' | 'project';

export interface V1Entry {
  key: string;
  width: 'full' | 'half';
  hidden?: boolean;
}

interface V1Spec {
  key: string;
  labelKey: string;
  mandatory?: boolean;
  defaultHidden?: boolean;
  fullWidth?: boolean;
  defaultWidth?: 'half';
  kind: BereichKind;
  config?: BereichConfig;
}

/** The old pages' section specs, in spec order (= the order unseen keys are appended in). */
export const V1_SPECS: Record<V1PageKind, readonly V1Spec[]> = {
  dash: [
    { key: 'artists', labelKey: 'dash.artists', mandatory: true, kind: 'unterseiten', config: { rollup: true, typeFilter: ['kuenstler'] } },
    { key: 'events', labelKey: 'dash.events', kind: 'termine', config: { rollup: true } },
    { key: 'termine', labelKey: 'dash.termine', defaultHidden: true, kind: 'termine' },
    { key: 'kontakte', labelKey: 'dash.kontakte', defaultHidden: true, kind: 'kontakte' },
    { key: 'links', labelKey: 'dash.links', defaultHidden: true, kind: 'links' },
    { key: 'stats', labelKey: 'dash.stats', kind: 'statistik', config: { rollup: true } },
    { key: 'tasks', labelKey: 'dash.tasks', mandatory: true, fullWidth: true, kind: 'aufgaben' },
    { key: 'aufmerksamkeit', labelKey: 'dash.aufmerksamkeit', fullWidth: true, kind: 'aufmerksamkeit', config: { rollup: true } },
  ],
  artist: [
    { key: 'projekte', labelKey: 'artist.projekte', kind: 'unterseiten', config: { typeFilter: ['projekt'] } },
    { key: 'termine', labelKey: 'artist.termine', kind: 'termine', config: { rollup: true } },
    { key: 'aufmerksamkeit', labelKey: 'artist.aufmerksamkeit', fullWidth: true, kind: 'aufmerksamkeit', config: { rollup: true } },
    { key: 'stats', labelKey: 'artist.stats', defaultHidden: true, kind: 'statistik', config: { rollup: true } },
    { key: 'kontakte', labelKey: 'artist.kontakte', kind: 'kontakte' },
    { key: 'links', labelKey: 'artist.links', kind: 'links' },
    { key: 'aufgaben', labelKey: 'artist.aufgaben', mandatory: true, fullWidth: true, kind: 'aufgaben' },
  ],
  project: [
    { key: 'termine', labelKey: 'project.termine', kind: 'termine' },
    { key: 'kontakte', labelKey: 'project.kontakte', defaultWidth: 'half', kind: 'kontakte' },
    { key: 'links', labelKey: 'project.links', defaultWidth: 'half', kind: 'links' },
    { key: 'stats', labelKey: 'project.stats', defaultHidden: true, kind: 'statistik', config: { rollup: true } },
    { key: 'aufmerksamkeit', labelKey: 'project.aufmerksamkeit', defaultHidden: true, fullWidth: true, kind: 'aufmerksamkeit', config: { rollup: true } },
    { key: 'aufgaben', labelKey: 'project.aufgaben', mandatory: true, fullWidth: true, kind: 'aufgaben' },
  ],
};

/** The old `LABEL_DEFAULTS` (client/src/lib/labels.ts) for the ids a page section renders. */
export const V1_LABEL_DEFAULTS: Record<string, string> = {
  'dash.artists': 'Künstler',
  'dash.events': 'Nächste Termine',
  'dash.tasks': 'Aufgaben',
  'dash.festival': 'Festival-Aufgaben',
  'dash.stats': 'Aufgaben-Statistiken',
  'dash.aufmerksamkeit': 'Braucht Aufmerksamkeit',
  'dash.termine': 'Saison-Termine',
  'dash.kontakte': 'Saison-Kontakte',
  'dash.links': 'Dokumente & Links',
  'artist.termine': 'Wichtige Termine',
  'artist.projekte': 'Projekte',
  'artist.stats': 'Aufgaben-Statistiken',
  'artist.aufmerksamkeit': 'Braucht Aufmerksamkeit',
  'artist.kontakte': 'Künstler-Kontakte',
  'artist.links': 'Dokumente & Links',
  'artist.aufgaben': 'Allgemeine Aufgaben',
  'artist.projektaufgaben': 'Projekt-Aufgaben',
  'project.kicker': 'Projekt',
  'project.termine': 'Wichtige Termine',
  'project.kontakte': 'Projekt-Kontakte',
  'project.links': 'Dokumente & Links',
  'project.stats': 'Aufgaben-Statistiken',
  'project.aufmerksamkeit': 'Braucht Aufmerksamkeit',
  'project.aufgaben': 'Aufgaben',
  'landing.notizen': 'Notizen',
  'landing.dokumente': 'Dokumente',
};

/** Ids retired into another, resolved onto their target unless it has its own override. */
const V1_LEGACY_LABEL_KEYS: Record<string, string> = { 'artist.kicker': 'dash.artists' };

/** The old `resolveLabels`: stored overrides → id → text, legacy ids folded in, own ids winning. */
export function resolveV1Labels(raw: string | null): Map<string, string> {
  let rows: unknown;
  try {
    rows = raw ? JSON.parse(raw) : [];
  } catch {
    rows = [];
  }
  const list = Array.isArray(rows)
    ? rows.filter(
        (r): r is { key: string; label: string } =>
          !!r && typeof r === 'object' && typeof (r as { key?: unknown }).key === 'string' &&
          typeof (r as { label?: unknown }).label === 'string',
      )
    : [];
  const out = new Map<string, string>();
  for (const { key, label } of list) {
    const target = V1_LEGACY_LABEL_KEYS[key];
    if (target) out.set(target, label);
  }
  for (const { key, label } of list) if (key in V1_LABEL_DEFAULTS) out.set(key, label);
  return out;
}

export function v1LabelText(labels: Map<string, string>, labelKey: string): string {
  return labels.get(labelKey) ?? V1_LABEL_DEFAULTS[labelKey] ?? labelKey;
}

/** `parseLayoutEntries` on a settings array or an entity's JSON text; anything unreadable is `[]`. */
export function parseV1Layout(raw: unknown): V1Entry[] {
  let value = raw;
  if (typeof raw === 'string') {
    if (!raw) return [];
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: V1Entry[] = [];
  for (const item of value as unknown[]) {
    if (typeof item === 'string') {
      if (item) out.push({ key: item, width: 'full' });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const e = item as { key?: unknown; width?: unknown; hidden?: unknown };
    const key = String(e.key ?? '');
    if (!key) continue;
    out.push({ key, width: e.width === 'half' ? 'half' : 'full', ...(e.hidden === true ? { hidden: true } : {}) });
  }
  return out;
}

/** A live custom section on the page being translated, with the Bereich key it becomes. */
export interface OwnSection {
  id: number;
  type: 'text' | 'links';
  name: string;
  key: string;
}

export interface TranslateInput {
  kind: V1PageKind;
  /** The page's effective stored layout: its own, else the type's Standard, else []. */
  stored: readonly V1Entry[];
  /** Live sections of this page, in list order (sort_order, id). */
  own: readonly OwnSection[];
  /** Every live section id in the season — tells a foreign `cs<id>` from a dead one. */
  liveSectionIds: ReadonlySet<number>;
  labels: Map<string, string>;
}

export interface Dropped {
  hidden: number;
  foreignCs: number;
  deadCs: number;
  fakten: number;
  other: number;
}

export interface Translated {
  bereiche: Bereich[];
  dropped: Dropped;
  /** Visible built-ins the merge appended because the stored layout never named them. */
  appendedBuiltins: number;
}

const CS_KEY = /^cs(\d+)$/;

export function translateLayout(input: TranslateInput): Translated {
  const specs = V1_SPECS[input.kind];
  const builtin = new Set(specs.map((s) => s.key));
  const mandatory = new Set(specs.filter((s) => s.mandatory).map((s) => s.key));
  const ownByCs = new Map(input.own.map((s) => [`cs${s.id}`, s]));
  // Object.keys(sections) in the old page: spec order, then the page's widgets.
  const known = [...specs.map((s) => s.key), ...input.own.map((s) => `cs${s.id}`)];
  const knownSet = new Set(known);

  // The merge (SectionArranger's `full`): `hidden` only on non-mandatory built-ins, first entry
  // per key wins, unseen known keys appended with their spec width and tombstone.
  const full: Array<V1Entry & { appended?: boolean }> = [];
  const seen = new Set<string>();
  for (const e of input.stored) {
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    const keepHidden = e.hidden === true && builtin.has(e.key) && !mandatory.has(e.key);
    full.push({ key: e.key, width: e.width, ...(keepHidden ? { hidden: true } : {}) });
  }
  let appendedBuiltins = 0;
  for (const k of known) {
    if (seen.has(k)) continue;
    const spec = specs.find((s) => s.key === k);
    full.push({ key: k, width: spec?.defaultWidth ?? 'full', ...(spec?.defaultHidden ? { hidden: true } : {}), appended: true });
    if (spec && !spec.defaultHidden) appendedBuiltins++;
  }

  const dropped: Dropped = { hidden: 0, foreignCs: 0, deadCs: 0, fakten: 0, other: 0 };
  for (const e of full) {
    if (knownSet.has(e.key)) {
      if (e.hidden) dropped.hidden++;
      continue;
    }
    const cs = CS_KEY.exec(e.key);
    if (cs) input.liveSectionIds.has(Number(cs[1])) ? dropped.foreignCs++ : dropped.deadCs++;
    else if (e.key === 'fakten') dropped.fakten++;
    else dropped.other++;
  }

  const display = full
    .filter((e) => knownSet.has(e.key) && !e.hidden)
    .map((e) => (specs.find((s) => s.key === e.key)?.fullWidth ? { ...e, width: 'full' as const } : e));

  // The old grid: two columns, a full entry spans both, no dense packing — so a half after a
  // half takes the right column, anything else starts a new row on the left.
  let col = 0;
  const bereiche = display.map((e, y): Bereich => {
    let x = 0;
    let w = 12;
    if (e.width === 'half') {
      w = 6;
      x = col === 0 ? 0 : 6;
      col = col === 0 ? 1 : 0;
    } else {
      col = 0;
    }
    const section = ownByCs.get(e.key);
    if (section) {
      return { key: section.key, kind: section.type === 'text' ? 'notiz' : 'links', x, w, y, ...(section.name.trim() ? { title: section.name } : {}) };
    }
    const spec = specs.find((s) => s.key === e.key)!;
    const b: Bereich = { key: spec.key, kind: spec.kind, x, w, y, title: v1LabelText(input.labels, spec.labelKey) };
    if (spec.config) b.config = { ...spec.config, ...(spec.config.typeFilter ? { typeFilter: [...spec.config.typeFilter] } : {}) };
    return b;
  });

  return { bereiche, dropped, appendedBuiltins };
}

/** A Bereich appended below everything else, full width — for content today's layout hides. */
export function appendBereich(layout: readonly Bereich[], b: Omit<Bereich, 'x' | 'w' | 'y'>): Bereich[] {
  const y = layout.reduce((m, e) => Math.max(m, e.y), -1) + 1;
  return [...layout, { ...b, x: 0, w: 12, y }];
}
