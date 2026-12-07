import { Fragment, useMemo, useState, type ReactNode } from 'react';
import type { LayoutEntry } from '../api/types';
import { arrayMoveTo } from '../lib/arrays';
import { clearHidden, ensureEntry, markHidden, sameLayout } from '../lib/layoutEntries';
import { useDragReorder } from '../lib/dragReorder';
import { Btn, DragHandle } from './ui';
import { Modal } from './fields';
import { ChevronRightIcon, TrashIcon } from './icons';
import { useUndo, type UndoEntry } from './UndoProvider';
import type { LabelKey } from '../lib/labels';
import { useLabel } from '../hooks';

/**
 * Shape-normalise a stored layout: legacy `string[]` layouts read as all-full entries, and a
 * hand-edited or foreign value that is not an array reads as "no layout" rather than throwing
 * mid-render (PGS-15). Module-level because `useSettingsArray` takes it as a memo dep.
 *
 * Only the shape. The page-dependent half — the `hidden` self-heal, this page's own new keys,
 * which entries are visible here — stays in the component, which is where the props are.
 */
export function parseLayoutEntries(raw: unknown): LayoutEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LayoutEntry[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item === 'string') {
      if (item) out.push({ key: item, width: 'full' });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const e = item as LayoutEntry;
    const key = String(e.key ?? '');
    if (!key) continue;
    out.push({
      key,
      width: e.width === 'half' ? 'half' : 'full',
      ...(e.hidden === true ? { hidden: true } : {}),
    });
  }
  return out;
}

/**
 * Read + write access to one stored layout — `useSettingsArray(key, parseLayoutEntries)`, or the
 * landing's seasons.json blob behind an adapter.
 */
export interface LayoutStore {
  value: LayoutEntry[];
  /** The array as it is *now* — for a closure (an undo) that runs after the render that made it. */
  current: () => LayoutEntry[];
  write: (next: LayoutEntry[]) => Promise<boolean>;
  /**
   * Re-read the store's query from the server, so the two readers below answer from stored truth.
   *
   * `current()` and `owned()` read the query cache, and react-query evicts an entry `gcTime`
   * after its last observer unmounts — five minutes, the default, since `main.tsx` sets only
   * `staleTime`. A miss is indistinguishable from an empty store: an undo pressed after five
   * minutes on another page found no `['artist', 1]` row, read that as „this page holds no
   * layout of its own" and refused, and on the landing `current()` would have answered with
   * `DEFAULT_LANDING_LAYOUT` and overwritten the real arrangement with it. The undo arms
   * therefore await this first.
   *
   * It is a real request, not `ensureQueryData` (`refetchNow` in hooks.ts): a cached entry is no
   * evidence about what another window wrote, and every implementation of this reads and then
   * *writes back* (WP-53). It can therefore reject — which is the wanted end, since the throw
   * lands before any write and leaves the store untouched.
   */
  refresh?: () => Promise<void>;
  /**
   * Whether the page holds its own stored arrangement *right now* — `false` on an entity page
   * that is (again) following the standard, whose `current()` then answers with the standard's
   * array. The removal undo refuses to write when this answers false (see `removalUndoEntry`);
   * stores without a template concept omit it.
   */
  owned?: () => boolean;
  /**
   * Back to following the standard. Declared on the store because the removal undo needs it: on a page that owned no layout, the removal is what gave it one, and
   * only this hands that back. Stores without a template concept omit it.
   */
  resetToDefault?: () => Promise<boolean>;
}

/**
 * Renders a page's sections in a user-defined layout (order + per-section width),
 * persisted in a settings array of {key,width}. A "Bereiche anordnen" toggle reveals
 * a drag handle (native HTML5 drag-and-drop reorder), ▲/▼ move buttons as a keyboard
 * fallback, and a full/half width toggle. Half-width sections flow into a 2-column grid,
 * so two adjacent halves sit side by side. Unknown/new section keys are appended as full;
 * legacy string[] layouts are read as all-full. Shared by the dashboard, artist and
 * project pages.
 *
 * Where the layout lives is the caller's business — the `store` prop. Every key in an array
 * belongs to the page that wrote it (SHL-19).
 *
 * The layout still keeps two views: `full` (every stored entry, this page's new keys appended)
 * and `display` (`full` filtered to this page's sections, minus the hidden ones). All mutations
 * operate on and persist `full`; rendering uses `display`. What `full` still buys, now that the
 * sharing is gone, is that an entry survives a round trip its page cannot currently render — a
 * widget key inherited from the template, or one whose section is still loading. Retaining those
 * is safe rather than merely tidy: `custom_sections` is AUTOINCREMENT, so a purged `cs<id>` is
 * never handed back inside a season and a stale entry can never be reclaimed by a later widget,
 * which is the hazard `useRemoveLandingSection` has to close for the reusable `lt<id>`.
 *
 * Sections are optional unless listed in `mandatoryKeys`: edit mode offers a 🗑 that tombstones
 * a built-in (`hidden: true` on its entry, undoable) or soft-deletes a custom widget
 * (`onRemoveCustom`). A removed section is simply not rendered — the way back is the
 * "+ Bereich" picker, which `addAction` receives the hidden keys and a restore callback for,
 * and which is deliberately visible outside edit mode (issue #57).
 *
 * **Every mutation is computed from `full` and `full` has to be current**, which is why both
 * persistence arms publish the value they write before awaiting it. An arrange action is a
 * click, and the previous one's invalidate → refetch takes hundreds of milliseconds on a real
 * season: without the publish, the second gesture is computed from the pre-first-gesture array
 * and silently replaces it. Drag „Termine" above „Kontakte", then hit „◧ Halbe Breite" on it —
 * the drag was lost; 🗑 a section then toggle a width — the removed section is back (SHL-10).
 */
export interface SectionArrangerProps {
  /**
   * The page's layout store — the landing's seasons.json blob behind an adapter. `write` must
   * report its own failures and publish the value it writes before awaiting, the way
   * `useSettingsArray` does — see `Arranger`; `current()` is what the removal undo reads,
   * because its arms run seconds after the render that created them, and `refresh()` is what
   * keeps that read honest once the query cache has evicted the entry underneath it.
   */
  sections: Record<string, ReactNode>;
  /**
   * Section key → the heading id it is named by, so the strip below shows whatever the user
   * renamed that section's heading to. Also the built-in/custom discriminator — a key without
   * a LabelKey is a custom widget — which is the job that outlives the naming one: a key is a
   * stable layout id, the heading naming it is renamable text, so the two cannot be derived
   * from each other.
   */
  labelKeys: Record<string, LabelKey>;
  /** Names for sections without a LabelKey — the custom widgets, titled by their own name. */
  titles?: Record<string, string>;
  /** Never removable (no 🗑); a stale stored `hidden` on one of these is ignored on read. */
  mandatoryKeys: string[];
  /** Built-in keys that start hidden: appended as hidden when absent from the stored layout. */
  defaultHidden?: string[];
  /** Sections that can't be set to half width (always full, no width toggle) — e.g. the task table. */
  fullWidthKeys?: string[];
  /**
   * Width a key gets when it is first appended to a stored layout (default `'full'`). For
   * sections that should arrive half-width — a pair meant to sit side by side on pages whose
   * layout predates it. The project page's `kontakte`/`links` pair sets it (WP-48): splitting
   * one welded section into two would otherwise stack them full width on every fresh page.
   */
  defaultWidths?: Record<string, 'full' | 'half'>;
  /** Sections that still hold content — their 🗑 confirms first instead of acting at once. */
  nonEmptyKeys?: string[];
  /** Render the toolbar row *after* this section instead of above everything (the dashboard's Künstler grid). */
  toolbarAfterKey?: string;
  /** 🗑 on a custom widget's strip — the page soft-deletes the row (undoable). */
  onRemoveCustom?: (key: string) => void;
  /**
   * What the confirm dialog promises a filled custom section. The default is the soft-delete
   * story every `custom_sections` page can keep. The landing's sections are registry rows with
   * no `deleted_at` and no Archiv entry, so that page says what is actually true there instead
   * of offering a recovery that does not exist (SHL-03).
   */
  removeCustomCopy?: { body: string; confirm: string };
  /**
   * The "+ Bereich" button, always in the toolbar — not gated on edit mode, because the picker
   * is the only way back to a removed section and a route that exists only behind „✎ Bereiche
   * bearbeiten" is a route users don't find (issue #57). Fed the hidden built-ins to offer.
   */
  addAction?: (ctx: {
    hiddenKeys: string[];
    restore: (key: string) => void;
    prepend: (key: string) => void;
  }) => ReactNode;
  /**
   * The entity pages' „Layout" menu. Fed `full` rather than the stored array so a save records
   * what is on screen, defaults included. Kept a render prop so this component stays unaware that
   * a saved layout or a standard exist at all — the dashboard and the landing pass nothing.
   */
  layoutAction?: (ctx: { full: LayoutEntry[] }) => ReactNode;
}

/**
 * The undo entry for one built-in removal — a module-level factory so the closures capture only
 * the store, the key and the display name. Built inline in `Arranger` they would share that
 * render's activation context and strand its `sections` Record of ReactNode trees in the
 * ref-backed undo stack for the entry's lifetime (up to 50 entries, app-wide).
 *
 * Both arms signal failure by THROWING — `UndoProvider.perform` knows no other channel — and
 * every `LayoutStore.write` is guard-wrapped and resolves `false` instead of rejecting, so the
 * boolean is turned back into a throw here; otherwise a failed write toasts „rückgängig gemacht"
 * and moves the entry to the redo stack for a state change that never happened.
 *
 * Both arms also refuse a page that no longer `owned`s its arrangement: after „Auf Standard
 * zurücksetzen", `current()` answers with the *standard's* array, which may well carry a
 * tombstone for this key too — a tombstone check alone would pass against the wrong array and
 * write it into the entity column, freezing the standard onto a page the user just reset (the
 * template-freeze rule, WP-25).
 *
 * `released` closes the other half of that rule. On a page that was *following* the standard,
 * the removal is what gave it a layout of its own — the write has to persist the whole derived
 * array, there is nowhere else to put the tombstone. Reverting with `clearHidden` then restores
 * the picture but not the state: the page looks untouched and says „rückgängig gemacht" while
 * silently holding a frozen copy of the standard, inheriting nothing ever again, and the way back
 * („Auf Standard zurücksetzen") is one the user has no reason to look for. So the revert hands
 * the layout back instead — but only while it is still exactly what the removal wrote. An
 * arrangement made in between is the user's own and outranks the reset; keeping it and the
 * ownership with it is then the lesser loss.
 *
 * @param released the page's arrangement before the removal, when the removal is what made the
 *   page own one at all; `null` on a page that already had its own (and on stores with no
 *   template concept).
 * @param width the key's spec default width, for the redo arm's `ensureEntry` — the entry it
 *   re-creates when the tombstone vanished in between must match what the arranger's own append
 *   paths would write, not a hardcoded `full` (WP-48 closes the WP-46 edge).
 */
function removalUndoEntry(
  store: LayoutStore,
  key: string,
  name: string,
  released: LayoutEntry[] | null,
  width: 'full' | 'half',
): UndoEntry {
  const assertOwned = () => {
    if (store.owned && !store.owned()) {
      throw new Error(`page no longer holds its own layout (${key})`);
    }
  };
  return {
    label: `Bereich „${name}“`,
    apply: async () => {
      await store.refresh?.();
      // Not when `released` is set: the state a redo starts from is then the un-owned one its
      // own revert produced, and re-freezing the standard is precisely what this entry redoes.
      if (!released) assertOwned();
      if (!(await store.write(markHidden(ensureEntry(store.current(), key, width), key)))) {
        throw new Error(`re-removing ${key} was not saved`);
      }
    },
    revert: async () => {
      await store.refresh?.();
      assertOwned();
      const cur = store.current();
      // The tombstone can be gone by now — another window, an applied saved layout.
      if (!cur.some((e) => e.key === key && e.hidden === true)) {
        throw new Error(`layout entry ${key} is no longer hidden`);
      }
      if (released && store.resetToDefault && sameLayout(cur, markHidden(released, key))) {
        if (!(await store.resetToDefault())) {
          throw new Error(`releasing the layout after ${key} was not saved`);
        }
        return;
      }
      if (!(await store.write(clearHidden(cur, key)))) {
        throw new Error(`restoring ${key} was not saved`);
      }
    },
  };
}

/** The landing page's arranger; the page brings its own `LayoutStore`. */
export function SectionArranger(props: SectionArrangerProps & { store: LayoutStore }) {
  return <Arranger {...props} />;
}

function Arranger({
  store,
  sections,
  labelKeys,
  titles = {},
  mandatoryKeys,
  defaultHidden = [],
  fullWidthKeys = [],
  defaultWidths = {},
  nonEmptyKeys = [],
  toolbarAfterKey,
  onRemoveCustom,
  layoutAction,
  removeCustomCopy = {
    body: 'samt Inhalt in den Papierkorb verschieben? Du kannst den Bereich im Archiv wiederherstellen.',
    confirm: 'In den Papierkorb',
  },
  addAction,
}: SectionArrangerProps & {
  store: LayoutStore;
}) {
  const label = useLabel();
  const undo = useUndo();
  const layout = store.value;
  const persist = store.write;
  const [arranging, setArranging] = useState(false);
  // 🗑 on a *filled* section opens a confirm first: built-ins state that the content stays and
  // the section is re-addable, custom widgets that their content moves to the trash with them.
  const [removing, setRemoving] = useState<string | null>(null);

  // `sections` (fresh ReactNodes) and an inline `fullWidthKeys` literal change identity
  // every render, but the layout only depends on their string content — key the memo on
  // stable signatures so it recomputes only when the keys/widths actually change.
  const sectionSig = Object.keys(sections).join('\u0000');
  const fullWidthSig = fullWidthKeys.join('\u0000');

  const mandatorySig = mandatoryKeys.join(' ');
  const defaultHiddenSig = defaultHidden.join(' ');
  const defaultWidthsSig = Object.entries(defaultWidths)
    .map(([k, w]) => `${k}:${w}`)
    .join('\u0000');

  const { full, display, hiddenKeys } = useMemo(() => {
    const known = Object.keys(sections);
    // `hidden` only ever applies to built-ins (keys with a LabelKey): custom widgets are
    // soft-deleted rows, and a mandatory section must never disappear even if a stale entry
    // claims so — both self-heal here on read.
    const stored: LayoutEntry[] = layout.map(({ key, width, hidden }) => ({
      key,
      width,
      ...(hidden === true && key in labelKeys && !mandatoryKeys.includes(key) ? { hidden: true } : {}),
    }));
    const seen = new Set<string>();
    const full: LayoutEntry[] = [];
    for (const e of stored) {
      if (!seen.has(e.key)) {
        seen.add(e.key);
        full.push(e);
      }
    }
    for (const k of known) {
      if (!seen.has(k)) {
        full.push({
          key: k,
          width: defaultWidths[k] ?? 'full',
          ...(defaultHidden.includes(k) ? { hidden: true } : {}),
        });
      }
    }
    const display = full
      .filter((e) => known.includes(e.key) && !e.hidden)
      .map((e) => (fullWidthKeys.includes(e.key) ? { key: e.key, width: 'full' as const } : e));
    const hiddenKeys = full.filter((e) => known.includes(e.key) && e.hidden).map((e) => e.key);
    return { full, display, hiddenKeys };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the *Sig strings capture the only content used
  }, [sectionSig, layout, fullWidthSig, mandatorySig, defaultHiddenSig, defaultWidthsSig]);

  const idxInFull = (key: string) => full.findIndex((e) => e.key === key);

  const move = (key: string, dir: -1 | 1) => {
    // The neighbour comes from the *visible* list, the move happens in the full one — so one
    // press of ▼ moves this section past the next section the user can see, not past an
    // invisible foreign widget entry that happens to sit between them. Stepping over that entry
    // therefore also moves it relative to this section, which is the accepted trade above.
    const i = display.findIndex((e) => e.key === key);
    const neighbour = display[i + dir];
    if (!neighbour) return;
    const next = arrayMoveTo(full, idxInFull(key), idxInFull(neighbour.key));
    if (next !== full) void persist(next);
  };

  const toggleWidth = (key: string) => {
    if (fullWidthKeys.includes(key)) return;
    const next = full.map((e) =>
      e.key === key ? { ...e, width: e.width === 'half' ? ('full' as const) : ('half' as const) } : e,
    );
    void persist(next);
  };

  /**
   * Remove a built-in section: its entry stays in the layout as a tombstone (`hidden: true`),
   * so position and width survive for „+ Bereich" — and, unlike every other layout write, it is
   * undoable (issue #57: removal is the destructive-feeling gesture, and it used to be the least
   * guarded one). The initial write computes from `full` — only `full` knows the on-screen
   * position of a key the store never held, e.g. a section a later build appended. The undo
   * arms live in `removalUndoEntry`, which reads `store.current()` instead, for the reason
   * `useLanding` documents.
   */
  const removeBuiltin = async (key: string) => {
    const name = label(labelKeys[key]!);
    // Read *before* the write, because the write is what changes the answer on a page that was
    // still following the standard: persisting the tombstone has to persist the array around it,
    // so the page ends up owning a layout it never asked for. `full` is that array; handing it
    // to the undo is what lets the revert give the inheritance back (see `removalUndoEntry`).
    const released = store.owned && !store.owned() ? full : null;
    // The write publishes before awaiting (SHL-10), so the section leaves the screen at once —
    // only the toast and the stack entry wait for the resolved path. A removal that failed to
    // save (the guard has toasted it) must not offer „Rückgängig" for a state change that never
    // happened (PGS-09 family).
    if (!(await persist(markHidden(full, key)))) return;
    undo.pushWithToast(
      removalUndoEntry(store, key, name, released, defaultWidths[key] ?? 'full'),
      `Bereich „${name}“ entfernt.`,
    );
  };

  /** Re-add a hidden built-in at its remembered position and width. */
  const restore = (key: string) => {
    void persist(clearHidden(full, key));
  };

  /**
   * Put a just-created custom widget at the top — new Bereiche always start there. "Top"
   * means the start of the editable zone: right below `toolbarAfterKey` when the toolbar
   * sits inside the grid (the dashboard's Künstler grid stays first), else position 0.
   */
  const prepend = (key: string) => {
    const entry: LayoutEntry = { key, width: defaultWidths[key] ?? 'full' };
    // Any entry already carrying this key goes first. A landing section id *is* reused — the
    // registry's counter is `max(surviving ids) + 1`, so deleting `lt3` and adding a Textfeld
    // yields `lt3` again — and without this the array is persisted holding the key twice, one
    // of them with a stale `half` width that wins as soon as the order shifts (SHL-18).
    const rest = full.filter((e) => e.key !== key);
    const anchor = toolbarAfterKey != null ? rest.findIndex((e) => e.key === toolbarAfterKey) : -1;
    const next = [...rest];
    next.splice(anchor + 1, 0, entry);
    void persist(next);
  };

  // The toolbar can sit inside the grid after a named section (the dashboard puts it below
  // the Künstler grid — you can't edit that anyway); everywhere else it tops the block.
  const toolbarInGrid = toolbarAfterKey != null && display.some((e) => e.key === toolbarAfterKey);
  /**
   * Where the toolbar's anchor section sits, and therefore the one position in the grid that is
   * fixed. Nothing pinned it before: `mandatoryKeys` only takes the 🗑 away, so ▲ on the section
   * below „Künstler" swapped it above the grid and rendered the toolbar — „✓ Fertig", the only
   * control that leaves arrange mode — halfway down the page (SHL-17).
   */
  const anchorIdx = toolbarInGrid ? display.findIndex((e) => e.key === toolbarAfterKey) : -1;

  const drag = useDragReorder<string>({
    enabled: arranging,
    canDrop: (fromKey, toKey) =>
      anchorIdx < 0 || (fromKey !== toolbarAfterKey && toKey !== toolbarAfterKey),
    onReorder: async (fromKey, toKey) => {
      const next = arrayMoveTo(full, idxInFull(fromKey), idxInFull(toKey));
      // Awaited rather than `void`-ed: the hook awaits what it gets back and toasts a
      // rejection, so a layout that failed to save no longer just snaps back silently (CCL-13).
      if (next !== full) await persist(next);
    },
  });

  const toolbar = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {/* „+ Bereich" is not gated on edit mode — see the `addAction` prop doc. „⌂ Layout" is:
          its actions replace whole arrangements, which is edit-mode business. */}
      {addAction?.({ hiddenKeys, restore, prepend })}
      {arranging && layoutAction?.({ full })}
      <Btn variant="subtle" onClick={() => setArranging((a) => !a)}>
        {arranging ? '✓ Fertig' : '✎ Bereiche bearbeiten'}
      </Btn>
    </div>
  );

  return (
    <>
      {!toolbarInGrid && toolbar}
      <div className="grid grid-cols-1 gap-8 sm:grid-cols-2">
        {display.map((entry, i) => {
          const key = entry.key;
          const canHalf = !fullWidthKeys.includes(key);
          // `[&_.section-title]:hidden`: the strip already names the section — hiding the
          // in-card heading (incl. its action buttons) avoids the double title in edit mode.
          // `outline`, not `ring`: Tailwind implements `ring-*` as a box-shadow, which has no
          // dash style, and `ring-dashed` is not a utility at all — it compiled to nothing and
          // every section got a solid 2px ring instead of the dashed "you are arranging these"
          // affordance it was meant to have (SHL-20).
          const arrangeCls = arranging
            ? `select-none rounded-2xl p-3 outline-2 outline-dashed [&_.section-title]:hidden ${
                drag.isDropTarget(key) ? 'outline-neutral-600' : 'outline-neutral-300'
              } ${drag.isDragging(key) ? 'opacity-40' : ''}`
            : '';
          return (
            <Fragment key={key}>
            <div
              data-section={key}
              data-width={entry.width}
              className={`${entry.width === 'full' ? 'sm:col-span-2' : ''} ${arrangeCls}`}
              {...drag.itemProps(key)}
            >
              {arranging && (
                <div className="mb-3 flex items-center justify-between rounded-lg bg-neutral-100 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-neutral-500">
                  <span className="flex items-center gap-2">
                    {/* `opacity-100`: the strip is not a hover `group`, and this handle is the
                        section's only visible grab affordance. The reorderer runs in the default
                        `mode: 'always'` — the whole section div carries `draggable` — so
                        `handleProps` is empty here and the ⠿ is an affordance, not the trigger. */}
                    <DragHandle className="text-base opacity-100" {...drag.handleProps(key)} />
                    {labelKeys[key] ? label(labelKeys[key]) : (titles[key] ?? key)}
                  </span>
                  <span className="flex items-center gap-1">
                    {canHalf && (
                      <button
                        className="rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-neutral-500 hover:bg-neutral-200"
                        title="Breite umschalten"
                        onClick={() => toggleWidth(key)}
                      >
                        {entry.width === 'half' ? '▭ Volle Breite' : '◧ Halbe Breite'}
                      </button>
                    )}
                    <button
                      className="rounded px-2 py-0.5 text-lg leading-none text-neutral-500 hover:bg-neutral-200 disabled:opacity-30"
                      // The anchor stays put and nothing may pass it, so the section right
                      // below it cannot go up either.
                      disabled={i === 0 || i === anchorIdx || i === anchorIdx + 1}
                      title="Nach oben"
                      aria-label="Nach oben"
                      onClick={() => move(key, -1)}
                    >
                      <ChevronRightIcon className="h-4 w-4 -rotate-90" />
                    </button>
                    <button
                      className="rounded px-2 py-0.5 text-lg leading-none text-neutral-500 hover:bg-neutral-200 disabled:opacity-30"
                      disabled={i === display.length - 1 || i === anchorIdx}
                      title="Nach unten"
                      aria-label="Nach unten"
                      onClick={() => move(key, 1)}
                    >
                      <ChevronRightIcon className="h-4 w-4 rotate-90" />
                    </button>
                    {!mandatoryKeys.includes(key) && (
                      <button
                        className="rounded px-2 py-1 text-neutral-500 hover:bg-neutral-200 hover:text-red-600"
                        title="Bereich entfernen"
                        // Empty sections go right away: built-ins (they have a LabelKey) get a
                        // tombstone entry + undo toast, custom widgets are soft-deleted by the
                        // page (undo toast). Filled ones confirm first — same two paths after.
                        onClick={() => {
                          if (nonEmptyKeys.includes(key)) setRemoving(key);
                          else if (key in labelKeys) void removeBuiltin(key);
                          else onRemoveCustom?.(key);
                        }}
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </span>
                </div>
              )}
              {sections[key]}
            </div>
            {toolbarInGrid && key === toolbarAfterKey && <div className="sm:col-span-2">{toolbar}</div>}
            </Fragment>
          );
        })}
      </div>
      {removing != null &&
        (removing in labelKeys ? (
          // Built-in with rows: the data stays in the database either way, so this is a plain
          // confirm — `primary`, not `danger`, because nothing is destroyed. The old dialog
          // refused outright („Bereich ist nicht leer"), which was one of the four 🗑 outcomes
          // issue #57 exists to collapse.
          <Modal
            title="Bereich entfernen"
            onClose={() => setRemoving(null)}
            footer={
              <>
                <Btn onClick={() => setRemoving(null)}>Abbrechen</Btn>
                <Btn
                  variant="primary"
                  onClick={() => {
                    void removeBuiltin(removing);
                    setRemoving(null);
                  }}
                >
                  Entfernen
                </Btn>
              </>
            }
          >
            <p className="text-sm text-neutral-600">
              „{label(labelKeys[removing]!)}“ wird von der Seite entfernt. Die Inhalte bleiben
              erhalten — der Bereich lässt sich jederzeit über „+ Bereich“ wieder hinzufügen.
            </p>
          </Modal>
        ) : (
          // Custom widget: its content belongs to it and goes with it. Where it goes — and
          // therefore what the dialog may promise — is the page's to say, see `removeCustomCopy`.
          <Modal
            title="Bereich löschen"
            onClose={() => setRemoving(null)}
            footer={
              <>
                <Btn onClick={() => setRemoving(null)}>Abbrechen</Btn>
                <Btn
                  variant="danger"
                  onClick={() => {
                    onRemoveCustom?.(removing);
                    setRemoving(null);
                  }}
                >
                  {removeCustomCopy.confirm}
                </Btn>
              </>
            }
          >
            <p className="text-sm text-neutral-600">
              „{titles[removing] ?? removing}“ {removeCustomCopy.body}
            </p>
          </Modal>
        ))}
    </>
  );
}
