import { canonLayout, CONTENT_KINDS, flatBereiche, GRID_COLUMNS, readingOrder, type Bereich, type BereichKind, type ContentKind } from '../lib/bereiche';
import { defaultTemplate, type BuiltinType } from '../schema';
import { V1_LABEL_DEFAULTS, V1_SPECS, type V1PageKind } from './translateLayout';

/**
 * The cut-over arrangement (SPEC §7, Option C, decided 2026-12-07): every converted page moves
 * onto its type's new template. `translateLayout` first says what each page shows today; this
 * step keeps of that only what the template has no Bereich for — the page's own texts and link
 * lists, and items of a kind the template lacks — appended below the template in today's order.
 * Views the template lacks (Statistik, roll-ups) go; „+ Bereich" brings them back. An item kind
 * the season never had a row of is left out of its templates (`withoutKinds`).
 *
 * The Projekt text slot takes a name on at least half of the season's Projekt pages; a page
 * without that name puts its first own text there instead, under its own title, so no page shows
 * an empty slot while a text of its own sits below. Pure.
 */

type PageType = BuiltinType['key'];

export interface CutoverPage {
  id: number;
  type: PageType;
  kind: V1PageKind;
  /** As v1 showed it: only live pages name the recurring texts and count in the report. */
  live: boolean;
  /** Today's arrangement, translated, its own sections keyed `cs<id>`. */
  faithful: readonly Bereich[];
  /** The page's text sections by id → name (a Bereich title drops an empty name). */
  textNames: ReadonlyMap<number, string>;
  /** Unkeyed items (all but link-list links) per kind, v1-live. */
  direct: Readonly<Record<ContentKind, number>>;
  /** The faithful Bereich showing them, per kind. */
  homes: Readonly<Partial<Record<ContentKind, string>>>;
  /** Page types of the page's live children. */
  childTypes: readonly string[];
}

export interface CutoverInput {
  pages: readonly CutoverPage[];
  labels: ReadonlyMap<string, string>;
  plurals: Readonly<Record<string, string>>;
  /** Item kinds the season never had a single row of, trashed ones included. */
  unused: ReadonlySet<ContentKind>;
}

export interface CutoverReport {
  /** Live pages following their template afterwards, of all live pages. */
  follow: Record<PageType, [number, number]>;
  /** Bereiche each live page keeps below its template, in page order; and by kind. */
  appended: Record<PageType, number[]>;
  appendedKinds: Record<PageType, Partial<Record<BereichKind, number>>>;
  /** Today's Bereiche on live pages that go: a kind the template lacks, holding nothing. */
  removed: Record<PageType, Partial<Record<BereichKind, number>>>;
  /**
   * Headings of today's Bereiche that stay on live pages: an old default word given up for the
   * kind label or the template's title, or a user-chosen one (section name, renamed heading) kept.
   */
  titles: Record<PageType, { dropped: number; kept: number }>;
  /** Renamed headings no Bereich carries any more. */
  renamesLost: number;
  /** Text names made template Notizen (0: the slot is „Notizen"); live texts in them by name. */
  slots: Record<PageType, number>;
  slotTexts: number;
  /** Live texts that filled a slot their page had no text of that name for, keeping their title. */
  slotsFilled: number;
  /** Names that would qualify for a slot on a type whose template has none — they stay per page. */
  recurringWithoutSlot: Record<PageType, number>;
  /** Link lists that took their page's otherwise empty Links slot. */
  listsInSlot: Record<PageType, number>;
  /** Item kinds the season never used, left out of its templates; and the Bereiche that took, per type. */
  omitted: { kinds: ContentKind[]; bereiche: Record<PageType, number> };
}

export interface CutoverResult {
  templates: Record<PageType, Bereich[]>;
  /** Per page: its own layout, or null where it follows its template. */
  layouts: Map<number, Bereich[] | null>;
  /** Live text section id → Bereich key. */
  textKeys: Map<number, string>;
  report: CutoverReport;
}

const TYPES: readonly PageType[] = ['festival', 'kuenstler', 'projekt'];
const CS_KEY = /^cs(\d+)$/;

/** The old heading each template Bereich stands in for — a renamed one keeps its name. */
const TEMPLATE_HEADINGS: Record<PageType, Readonly<Record<string, string>>> = {
  festival: { aufmerksamkeit: 'dash.aufmerksamkeit', termine: 'dash.events', aufgaben: 'dash.tasks', links: 'dash.links' },
  kuenstler: { projekte: 'artist.projekte', termine: 'artist.termine', kontakte: 'artist.kontakte', aufgaben: 'artist.aufgaben', links: 'artist.links' },
  projekt: { termine: 'project.termine', kontakte: 'project.kontakte', aufgaben: 'project.aufgaben', links: 'project.links' },
};
/** Became the Künstler type's name, which the Übersicht's list shows — not a heading of its own. */
const TYPE_NAME_LABEL = 'dash.artists';

const norm = (name: string): string => name.trim().toLowerCase();
const isContent = (kind: BereichKind): kind is ContentKind => (CONTENT_KINDS as readonly string[]).includes(kind);

/** A label override that is more than the old default word, else null. */
function renamed(labels: ReadonlyMap<string, string>, labelKey: string): string | null {
  const v = labels.get(labelKey);
  return v !== undefined && v.trim() !== '' && v.trim() !== V1_LABEL_DEFAULTS[labelKey] ? v : null;
}

/**
 * A built-in type's template for a converted season: the default, renamed headings kept, and the
 * text slot (the default's first Notiz) named after the season's recurring texts — the first takes
 * the slot, the others follow it in the same column.
 */
export function cutoverTemplate(type: PageType, labels: ReadonlyMap<string, string>, slotTitles: readonly string[]): Bereich[] {
  const out: Array<Omit<Bereich, 'y'>> = [];
  let slotSeen = false;
  for (const b of readingOrder(defaultTemplate(type))) {
    const label = TEMPLATE_HEADINGS[type][b.key];
    const rename = label ? renamed(labels, label) : null;
    const { y: _y, ...rest } = b;
    if (b.kind === 'notiz' && !slotSeen) {
      slotSeen = true;
      out.push(slotTitles[0] ? { ...rest, title: slotTitles[0] } : rest);
      slotTitles.slice(1).forEach((title, i) => out.push({ key: `notiz${i + 2}`, kind: 'notiz', x: b.x, w: b.w, title }));
      continue;
    }
    out.push(rename ? { ...rest, title: rename } : rest);
  }
  return out.map((b, y) => ({ ...b, y }));
}

/**
 * `template` without its Bereiche of the `unused` kinds, roll-ups included. A run of short
 * Bereiche between full-width ones keeps its two columns; where one of them is left empty, what
 * remains alternates over both, left first, so no half row stays blank. `y` is renumbered.
 */
export function withoutKinds(template: readonly Bereich[], unused: ReadonlySet<BereichKind>): Bereich[] {
  const out: Bereich[] = [];
  let run: Bereich[] = [];
  const flush = (): void => {
    if (!run.length) return;
    const leftX = Math.min(...run.map((b) => b.x));
    const left = run.find((b) => b.x === leftX)!;
    const right = run.find((b) => b.x !== leftX);
    const kept = run.filter((b) => !unused.has(b.kind));
    const bothUsed = kept.some((b) => b.x === leftX) && kept.some((b) => b.x !== leftX);
    if (!right || bothUsed) out.push(...kept);
    else kept.forEach((b, i) => out.push({ ...b, x: (i % 2 ? right : left).x, w: (i % 2 ? right : left).w }));
    run = [];
  };
  for (const b of readingOrder(template)) {
    if (b.w < GRID_COLUMNS) {
      run.push(b);
      continue;
    }
    flush();
    if (!unused.has(b.kind)) out.push(b);
  }
  flush();
  return out.map((b, y) => ({ ...b, y }));
}

/**
 * The name for the text slot: the most common of the names on ≥ 2 pages and on at least half of
 * them — a name on fewer would leave the slot empty on most pages. Only one: a second named slot
 * would stay empty on every page carrying just one of the two. Ties go to the name that comes
 * first on more of the pages carrying both (ranked by how many others it goes before), then to
 * the one met first. Shown in its most common spelling.
 */
function recurringNames(pages: ReadonlyArray<readonly string[]>): Array<{ key: string; title: string }> {
  const pagesWith = new Map<string, number>();
  const spellings = new Map<string, Map<string, number>>();
  const positions = pages.map((names) => {
    const at = new Map<string, number>();
    names.forEach((raw, i) => {
      const n = norm(raw);
      if (!n) return;
      const forms = spellings.get(n) ?? new Map<string, number>();
      forms.set(raw.trim(), (forms.get(raw.trim()) ?? 0) + 1);
      spellings.set(n, forms);
      if (at.has(n)) return;
      at.set(n, i);
      pagesWith.set(n, (pagesWith.get(n) ?? 0) + 1);
    });
    return at;
  });
  const names = [...pagesWith].filter(([, c]) => c >= 2 && c * 2 >= pages.length).map(([n]) => n);
  if (!names.length) return [];
  const before = (a: string, b: string): boolean => {
    let ab = 0;
    let ba = 0;
    for (const at of positions) {
      if (!at.has(a) || !at.has(b)) continue;
      if (at.get(a)! < at.get(b)!) ab++;
      else ba++;
    }
    return ab > ba;
  };
  const wins = new Map(names.map((a) => [a, names.filter((b) => b !== a && before(a, b)).length]));
  const ordered = [...names].sort((a, b) => wins.get(b)! - wins.get(a)!); // stable: ties by first appearance
  const slot = [...ordered].sort((a, b) => pagesWith.get(b)! - pagesWith.get(a)!)[0]!;
  const spelling = (n: string): string => {
    let best = '';
    let most = 0;
    for (const [form, c] of spellings.get(n)!) if (c > most) [best, most] = [form, c];
    return best;
  };
  return [{ key: slot, title: spelling(slot) }];
}

export function cutover(input: CutoverInput): CutoverResult {
  const { labels } = input;
  const report: CutoverReport = {
    follow: { festival: [0, 0], kuenstler: [0, 0], projekt: [0, 0] },
    appended: { festival: [], kuenstler: [], projekt: [] },
    appendedKinds: { festival: {}, kuenstler: {}, projekt: {} },
    removed: { festival: {}, kuenstler: {}, projekt: {} },
    titles: { festival: { dropped: 0, kept: 0 }, kuenstler: { dropped: 0, kept: 0 }, projekt: { dropped: 0, kept: 0 } },
    renamesLost: 0,
    slots: { festival: 0, kuenstler: 0, projekt: 0 },
    slotTexts: 0,
    slotsFilled: 0,
    recurringWithoutSlot: { festival: 0, kuenstler: 0, projekt: 0 },
    listsInSlot: { festival: 0, kuenstler: 0, projekt: 0 },
    omitted: { kinds: CONTENT_KINDS.filter((k) => input.unused.has(k)), bereiche: { festival: 0, kuenstler: 0, projekt: 0 } },
  };
  const textsInOrder = (p: CutoverPage): Array<{ id: number; key: string; name: string }> =>
    readingOrder(p.faithful)
      .filter((b) => b.kind === 'notiz' && CS_KEY.test(b.key))
      .map((b) => {
        const id = Number(CS_KEY.exec(b.key)![1]);
        return { id, key: b.key, name: p.textNames.get(id) ?? '' };
      });

  // ---- templates, their text slots named after the season's recurring texts
  const templates = {} as Record<PageType, Bereich[]>;
  const slotKey: Record<PageType, Map<string, string>> = { festival: new Map(), kuenstler: new Map(), projekt: new Map() };
  const omit = (full: Bereich[], type: PageType): Bereich[] => {
    const kept = withoutKinds(full, input.unused);
    report.omitted.bereiche[type] = full.length - kept.length;
    return kept;
  };
  for (const type of TYPES) {
    const names = recurringNames(input.pages.filter((p) => p.type === type && p.live).map((p) => textsInOrder(p).map((t) => t.name)));
    const hasSlot = defaultTemplate(type).some((b) => b.kind === 'notiz');
    if (!hasSlot) {
      report.recurringWithoutSlot[type] = names.length;
      templates[type] = omit(cutoverTemplate(type, labels, []), type);
      continue;
    }
    templates[type] = omit(cutoverTemplate(type, labels, names.map((n) => n.title)), type);
    const slots = flatBereiche(templates[type]).filter((b) => b.kind === 'notiz');
    names.forEach((n, i) => slotKey[type].set(n.key, slots[i]!.key));
    report.slots[type] = names.length;
  }

  // ---- texts: one per page into each slot its name matches; a slot still empty takes the page's
  // next text without one, under that text's own title; the rest keep a key of their own
  const textKeys = new Map<number, string>();
  const fillers = new Map<number, Map<string, string | undefined>>(); // page → slot → its title there
  for (const p of input.pages) {
    const used = new Set<string>();
    const texts = textsInOrder(p);
    const own: typeof texts = [];
    for (const t of texts) {
      const slot = slotKey[p.type].get(norm(t.name));
      if (slot && !used.has(slot)) {
        used.add(slot);
        textKeys.set(t.id, slot);
        if (p.live) report.slotTexts++;
      } else {
        textKeys.set(t.id, t.key);
        own.push(t);
      }
    }
    const free = flatBereiche(templates[p.type]).filter((b) => b.kind === 'notiz' && !used.has(b.key));
    const filled = new Map<string, string | undefined>();
    for (const [i, slot] of free.entries()) {
      const t = own[i];
      if (!t) break;
      textKeys.set(t.id, slot.key);
      filled.set(slot.key, t.name.trim() ? t.name : undefined);
      if (p.live) report.slotsFilled++;
    }
    fillers.set(p.id, filled);
  }

  // ---- pages
  const usedRenames = new Set<string>();
  for (const type of TYPES) {
    for (const [key, label] of Object.entries(TEMPLATE_HEADINGS[type])) {
      const rename = renamed(labels, label);
      if (rename && templates[type].some((b) => b.key === key && b.title === rename)) usedRenames.add(label);
    }
  }
  const layouts = new Map<number, Bereich[] | null>();
  for (const p of input.pages) {
    const template = templates[p.type];
    const filled = fillers.get(p.id)!;
    const layout = template.map((b) => {
      if (!filled.has(b.key)) return structuredClone(b);
      const { title: _slotTitle, ...slot } = structuredClone(b);
      const title = filled.get(b.key);
      return title === undefined ? slot : { ...slot, title };
    });
    const extras: Bereich[] = [];
    const titles = report.titles[p.type];
    const countTitle = (labelKey: string, shown: string | undefined): void => {
      if (!p.live) return;
      const rename = renamed(labels, labelKey);
      if (rename && (labelKey === TYPE_NAME_LABEL || shown === rename)) titles.kept++;
      else titles.dropped++;
    };
    for (const b of readingOrder(p.faithful)) {
      const cs = CS_KEY.exec(b.key);
      if (cs) {
        if (p.live && b.title) titles.kept++;
        if (b.kind === 'notiz') {
          if (textKeys.get(Number(cs[1])) === b.key) extras.push(b);
          continue;
        }
        // A link list takes the Links slot when nothing else would fill it.
        const slot = layout.findIndex((t) => t.kind === 'links' && !CS_KEY.test(t.key));
        if (p.direct.links === 0 && slot >= 0) {
          const { x, w, y, h } = layout[slot]!;
          layout[slot] = { key: b.key, kind: 'links', x, w, y, ...(h !== undefined ? { h } : {}), ...(b.title ? { title: b.title } : {}) };
          if (p.live) report.listsInSlot[p.type]++;
        } else {
          extras.push(b);
        }
        continue;
      }
      const labelKey = V1_SPECS[p.kind].find((s) => s.key === b.key)?.labelKey;
      const into = template.find((t) => t.kind === b.kind && sameTypes(t, b));
      if (into) {
        if (labelKey) countTitle(labelKey, into.title);
        continue;
      }
      if (isContent(b.kind) && p.direct[b.kind] > 0 && p.homes[b.kind] === b.key) {
        const rename = labelKey ? renamed(labels, labelKey) : null;
        const { title: _old, ...rest } = b;
        extras.push(rename ? { ...rest, title: rename } : rest);
        if (labelKey) {
          countTitle(labelKey, rename ?? undefined);
          if (rename) usedRenames.add(labelKey);
        }
        continue;
      }
      if (p.live) report.removed[p.type][b.kind] = (report.removed[p.type][b.kind] ?? 0) + 1;
    }
    // Children of a type no list shows would be reachable from the sidebar only.
    for (const type of new Set(p.childTypes)) {
      const all = [...layout, ...extras];
      if (all.some((b) => b.kind === 'unterseiten' && (!b.config?.typeFilter || b.config.typeFilter.includes(type)))) continue;
      extras.push({ key: type === 'projekt' ? 'projekte' : type, kind: 'unterseiten', x: 0, w: 12, y: 0, title: input.plurals[type] ?? type, config: { typeFilter: [type] } });
    }

    // Below the template, today's widths in the old two-column flow: a half after a half pairs up.
    const keys = new Set(flatBereiche(layout).map((b) => b.key));
    let y = layout.reduce((m, b) => Math.max(m, b.y), -1) + 1;
    let col = 0;
    for (const e of extras) {
      let key = e.key;
      while (keys.has(key)) key += '_';
      keys.add(key);
      const half = e.w <= 6;
      const x = half && col === 1 ? 6 : 0;
      col = half ? 1 - col : 0;
      layout.push({ ...e, key, x, w: half ? 6 : 12, y: y++ });
    }

    const follows = canonLayout(layout) === canonLayout(template);
    layouts.set(p.id, follows ? null : layout);
    if (!p.live) continue;
    report.follow[p.type][1]++;
    if (follows) report.follow[p.type][0]++;
    report.appended[p.type].push(extras.length);
    for (const e of extras) report.appendedKinds[p.type][e.kind] = (report.appendedKinds[p.type][e.kind] ?? 0) + 1;
  }

  const headingLabels = new Set(Object.values(V1_SPECS).flatMap((specs) => specs.map((s) => s.labelKey)));
  for (const k of headingLabels) if (k !== TYPE_NAME_LABEL && renamed(labels, k) && !usedRenames.has(k)) report.renamesLost++;
  return { templates, layouts, textKeys, report };
}

/** Unterseiten lists stand in for each other only when they list the same types. */
function sameTypes(a: Bereich, b: Bereich): boolean {
  if (a.kind !== 'unterseiten') return true;
  const f = (x: Bereich): string => [...(x.config?.typeFilter ?? [])].sort().join();
  return f(a) === f(b);
}
