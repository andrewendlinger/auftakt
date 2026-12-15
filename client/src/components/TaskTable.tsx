import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import type {
  CustomColumn,
  ID,
  CustomColumnOption,
  Task,
  TaskSortRule,
  TaskUpdate,
} from '../api/types';
import { customValueOf, doneValueOf, parseColumnOptions } from '../api/types';
import { formatDate } from '../lib/dates';
import { withAlpha } from '../lib/colors';
import { colId, customColId, visibleColumns } from '../lib/taskColumns';
import {
  MANUAL_SORT_ID,
  SORTABLE_TASK_COLUMNS,
  activeSortRules,
  sortRuleState,
} from '../lib/taskSort';
import { arrayMoveTo } from '../lib/arrays';
import { useDragReorder } from '../lib/dragReorder';
import { descendantsOf } from '../lib/taskTree';
import { buildTaskRows, groupRows, type TaskRow } from '../lib/taskRows';
import {
  DONE_SECTION,
  canMoveInto,
  groupColumn,
  groupPatch,
  sectionTasks,
  type TaskSection,
} from '../lib/taskGroups';
import { Markdown } from './Markdown';
import { caretPointIn, RichTextEditor, type CaretPoint } from './RichTextEditor';
import { ColorSwatchPicker } from './ColorSwatchPicker';
import { CHILD_BAND, TREE, TreeGutterCell, spineColorFor } from './TaskTreeGutter';
import { CheckIcon, ChevronRightIcon, CommentIcon, MoreIcon, PlusIcon, TrashIcon } from './icons';
import type { ItemMoveRequest } from './page/arrangeCtx';
import { PillSelect } from './PillSelect';
import { InlineInput } from './InlineInput';
import { EmptyState, Btn, DragHandle, IconButton } from './ui';
import { Modal, onEnterKey } from './fields';
import {
  useAllTasks,
  useCommitOnUnmount,
  useCurrentSeasonId,
  useGuardedAction,
  useInvalidateAll,
  useTaskGroup,
  useTaskSortRules,
  useUndoableDelete,
  useUndoablePatch,
  resourceUndo,
} from '../hooks';
import { RowMoveButton } from './page/MovePickers';

/** Shared modern inline-edit input style (soft border, focus ring). */
const INLINE_INPUT =
  'rounded-lg border border-neutral-300 bg-white px-2 py-1 text-sm text-neutral-800 outline-none transition focus:border-neutral-500 focus:ring-2 focus:ring-neutral-900/5';
/** The same at the comment's size, which is smaller than the title's (`CommentCell`). */
const COMMENT_INPUT = INLINE_INPUT.replace('text-sm', 'text-xs');

/**
 * What a done row adds to each of its cells (WP-58). Both halves have to be set *per cell*,
 * which is why this is a class pair and not two properties on the `<tr>`:
 *
 * - the row's own `text-neutral-400` is pure inheritance, so every cell that carries a `text-*`
 *   of its own — the comment, the timestamps, a custom text value — simply outranked it and
 *   stayed black on an otherwise greyed row;
 * - `line-through` on the `<tr>` reaches none of them: text-decoration does not propagate into
 *   atomic inline boxes, and nearly every leaf here is a `<button>` or an `inline-flex`. That is
 *   why the strike has always sat on the title button rather than on the row.
 *
 * `DONE_PILL` is the third case: `PillSelect` and the checkbox colour themselves from an inline
 * `style` / a UA accent, which no class can outrank, so there the colour is taken out with a
 * filter — and nothing is struck, because a line across a 20 px pill reads as damage.
 *
 * A rendered comment is the fourth, and it is the same failure one level down: `.prose-md
 * blockquote` sets a colour of its own, so a Zitat inside a done comment sat visibly darker than
 * every other cell in the row — struck, but not greyed. That one is fixed where the rule it has
 * to beat lives, as the `.prose-md--done` modifier in `index.css`; nothing else in that block
 * paints text.
 *
 * Deliberately left alone, as chrome or as a destination rather than as the task's content: the
 * drag handle, the chevron, the circle, the colour swatch, the trash can, the „weniger"/„bearbeiten"
 * links — and **links inside a comment**, which keep `EXTERNAL_LINK_CLASS`.
 * A link is where the row leads, not what it says: greying one out reads as „no longer works"
 * while it still navigates, and the strike reaches it anyway (an `<a>` is a non-atomic inline).
 * It is the rule the Archiv applies to its Zuordnung cell, one level down.
 */
const DONE_MUTED = 'text-neutral-400';
const DONE_STRUCK = `${DONE_MUTED} line-through`;
const DONE_PILL = 'opacity-60 grayscale';

/**
 * The done classes for one cell. `filled` is false for a cell showing nothing but its „—"
 * placeholder, which must not be struck: a line through an em dash reads as a second dash.
 */
const doneCell = (done: boolean, filled: boolean) =>
  !done ? '' : filled ? DONE_STRUCK : DONE_MUTED;

/** Where the composer creates a task: a page, and the Bereich on it (NULL = the primary). */
export interface TaskTarget {
  page_id: ID;
  bereich_key: string | null;
}

/** null = follow the configured automatic hierarchy; a rule = a temporary header-click override. */
type SortState = TaskSortRule | null;

/** What every cell component is handed. The column arrives as its id; the rest comes from context. */
interface TaskCellProps {
  row: TaskRow;
  columnId: string;
}

/**
 * One rendered column. `header` is a plain string and `cell` a component *type*, which is the
 * whole column model this table needs — no accessors, because a cell derives its own value from
 * `row.original` and the `CustomColumn` it resolves by id.
 */
interface TaskColumn {
  id: string;
  header: string;
  cell: ComponentType<TaskCellProps>;
  fit: ColumnFit;
}

/**
 * How a column takes width. `text` columns have no width of their own, so the table gives them
 * what the others leave and they wrap; every other column is `w-px`, i.e. as wide as its content.
 */
type ColumnFit = 'text' | 'compact' | 'actions';

const fitOf = (col: CustomColumn): ColumnFit =>
  col.type === 'title' || col.type === 'comment' || col.type === 'text' ? 'text' : 'compact';

const TH_FIT: Record<ColumnFit, string> = { text: 'px-3', compact: 'w-px px-3', actions: 'w-px px-1' };
/** `py-1` keeps the rows compact; `TREE.lineY` is the first text line's centre at this padding. */
const TD_FIT: Record<ColumnFit, string> = {
  text: 'px-3 py-1',
  compact: 'px-3 py-1',
  // `relative`: the anchor of the row's action toolbar (`ROW_ACTIONS`).
  actions: 'group/actions relative px-1 py-1',
};

/**
 * The row's actions as a toolbar unfolding leftwards from the ⋯ in the narrow last column. Not on
 * row hover: there it would cover the last data column's first line wherever the pointer is.
 * Shown only in states that also make it clickable: hover of that column (mouse only — Tailwind
 * gates `group-hover` on `(hover: hover)`), `data-open` (`ActionsCell`), one of its popovers open,
 * or keyboard focus inside — whatever `data-open` says, so a key never acts on a hidden button.
 * `:focus-visible`, not `focus-within`: focus a mouse leaves on ⇄, the swatch or 🗑 held it open
 * over the cell, and the next click on the cell's value hit 🗑.
 */
const ROW_ACTIONS =
  'pointer-events-none absolute right-1 top-1 z-10 flex items-center gap-0.5 rounded-lg bg-white opacity-0 shadow-sm ring-1 ring-black/5 transition group-hover/actions:pointer-events-auto group-hover/actions:opacity-100 data-open:pointer-events-auto data-open:opacity-100 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100';

/** A section heading's key in the table's drag: tasks are keyed by their numeric id. */
const HEADING_PREFIX = 'section:';
const headingKey = (section: string) => `${HEADING_PREFIX}${section}`;

/** The lists whose „Erledigt" is unfolded: kept across navigation, folded again on a restart. */
const openDoneLists = new Set<string>();

/**
 * Which edges of the table's scroller hide columns. Sideways scrolling is the last resort (many
 * custom columns), and an overlay scrollbar shows nothing at rest — so the hidden side gets a shadow.
 */
function useScrollEdges() {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    };
    read();
    el.addEventListener('scroll', read, { passive: true });
    // The scroller for its own width, its content for the table's.
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', read);
      ro.disconnect();
    };
  }, []);
  return { ref, edges };
}

/**
 * Everything a cell needs from its table, handed down as context rather than captured in the
 * `columns` memo.
 *
 * The memo is the whole point. Each column's `cell` is rendered as a component in its own right
 * (`<Cell … />`), so if `cell` is an inline arrow, every rebuild of `columns` hands React a *new
 * component type* and React answers by unmounting and remounting every cell subtree in the
 * table. With the per-render values (callbacks, option lists, the children map) in the dep list,
 * that rebuild happened on every single render: measured on the demo season, one
 * „＋ Unteraufgabe" click — which changes no data — remounted all 60 data cells, and a
 * background refetch tore down an open Titel editor together with the text being typed into it,
 * since removing a focused node fires no blur and nothing commits it (TTU-12, TTU-38).
 *
 * So the cells are stable module-level components and read the moving parts from here. The value
 * is deliberately *not* memoised: a re-render of a mounted cell is cheap and correct, a remount
 * is neither.
 */
interface TaskTableApi {
  /** `colId(col)` → the column, so a stable cell component can resolve its own column. */
  colById: Map<string, CustomColumn>;
  doneValue: string;
  /** What un-ticking a task's circle sets: the status a new task gets. */
  openStatus: string;
  /** Whether a Status option is the done one; without it (legacy seasons) there is no circle. */
  hasDone: boolean;
  /**
   * The „Gruppieren nach" column, which has no column of its own while grouped: a subtask stays
   * under its parent's heading, so it carries its own value next to its title instead.
   */
  groupCol: CustomColumn | null;
  statusOptions: CustomColumnOption[];
  priorityOptions: CustomColumnOption[];
  childrenByParent: Map<number, Task[]>;
  /** Returns its promise so an `InlineInput` cell can report a rejected write (RTE-01). */
  commit: (task: Task, patch: Partial<Task>, label: string) => Promise<void>;
  commitCustom: (task: Task, colId: number, value: unknown) => Promise<void>;
  requestDelete: (task: Task) => void;
  toggleExpand: (id: number) => void;
  /** Expand the row and open its inline subtask composer. */
  startSubtask: (id: number) => void;
  /** Open the comment editor under a task's title; `commentAsk` is the latest such request. */
  startComment: (id: number) => void;
  commentAsk: { id: number; n: number } | null;
  /** A marker after the title — the page chip of a row rolled up from another page. */
  titleAside?: (task: Task) => ReactNode;
  /** What a row's move button moves: the row, in the list it shows in here. */
  moveRequest: (task: Task) => ItemMoveRequest;
}

const TaskTableCtx = createContext<TaskTableApi | null>(null);

function useTaskTableApi(): TaskTableApi {
  const api = useContext(TaskTableCtx);
  if (!api) throw new Error('TaskTable cell rendered outside TaskTableCtx');
  return api;
}

function findBuiltin(cols: CustomColumn[], key: string): CustomColumn | undefined {
  return cols.find((c) => c.kind === 'builtin' && c.key === key);
}

/** Map each option value to its position (rank) in the ordered options array. */
function rankMap(options: CustomColumnOption[]): Map<string, number> {
  return new Map(options.map((o, i) => [o.value, i]));
}

/**
 * Build the per-column value accessor used for sorting, once per (columns, options) change.
 * Every option rank (status, priority, each custom Auswahl column) and the column lookup are
 * precomputed here so the comparator does only O(1) map reads instead of re-parsing options and
 * re-scanning columns on every comparison.
 */
function makeSortValue(
  cols: CustomColumn[],
  statusOptions: CustomColumnOption[],
  priorityOptions: CustomColumnOption[],
): (task: Task, id: string) => string | number {
  const statusRank = rankMap(statusOptions);
  const priorityRank = rankMap(priorityOptions);
  const colById = new Map(cols.map((c) => [c.id, c]));
  // …and the same for every custom Auswahl column, from its own options array.
  const selectRanks = new Map(
    cols
      .filter((c) => c.type === 'select')
      .map((c) => [c.id, rankMap(parseColumnOptions(c.options))]),
  );
  return (task, id) => {
    if (id === 'manual') return task.sort_order;
    if (id === 'title') return task.title.toLowerCase();
    if (id === 'status') return statusRank.get(task.status) ?? statusRank.size;
    if (id === 'priority') return priorityRank.get(task.priority) ?? priorityRank.size;
    if (id === 'due') return task.due_date ?? '￿';
    if (id === 'created') return task.created_at ?? '￿';
    if (id === 'updated') return task.updated_at ?? '￿';
    const cid = customColId(id);
    if (cid !== null) {
      const raw = customValueOf(task, cid);
      if (colById.get(cid)?.type === 'checkbox') return raw === 'true' ? 0 : 1;
      // An Auswahl column ranks by its *configured* category order, exactly as status and
      // priority do above — the same OptionsEditor whose ↑ ↓ the user just used to put
      // offen → in Arbeit → fertig in workflow order. Falling through to a string compare
      // returned that column alphabetically, i.e. the reverse of what was configured, with no
      // way to get the intended order out of the column at all (TTU-19). Numbers throughout
      // this branch: compareByRules uses < / >, and a number-vs-string mix reads as "equal".
      const ranks = selectRanks.get(cid);
      if (ranks) {
        if (!raw) return ranks.size + 1; // empty sorts last, past a value no longer in the list
        return ranks.get(raw) ?? ranks.size;
      }
      return raw.toLowerCase() || '￿';
    }
    return 0;
  };
}

/**
 * Compare two tasks under a rule hierarchy, returning 0 when they are of *equal rank*. Done
 * tasks always sink first, regardless of the rules, so the "done at the bottom + crossed out"
 * baseline survives any configuration.
 *
 * Split out from `sortTasks` because equal rank is also what decides whether one row may be
 * dragged onto another: manual order is only ever a tiebreaker, so a drop that would cross a
 * rank boundary has to be refused rather than silently rewrite the task's fields.
 */
function compareByRules(
  a: Task,
  b: Task,
  rules: TaskSortRule[],
  getValue: (task: Task, id: string) => string | number,
  doneValue: string,
): number {
  const da = a.status === doneValue ? 1 : 0;
  const db = b.status === doneValue ? 1 : 0;
  if (da !== db) return da - db;
  for (const rule of rules) {
    const dir = rule.dir === 'asc' ? 1 : -1;
    const va = getValue(a, rule.id);
    const vb = getValue(b, rule.id);
    if (va < vb) return -1 * dir;
    if (va > vb) return 1 * dir;
  }
  return 0;
}

/**
 * Order tasks by a multi-key hierarchy (Settings → Automatische Sortierung, or a single
 * header-click override), reading each key via a precomputed `getValue` accessor. Ties fall
 * through to the manual drag order (`sort_order`) — relying on the sort being stable would
 * instead preserve the *server's* order. An empty rule list leaves that order (manual, done
 * last) untouched, which since WP-32 is the same thing by a shorter route.
 */
function sortTasks(
  tasks: Task[],
  rules: TaskSortRule[],
  getValue: (task: Task, id: string) => string | number,
  doneValue: string,
): Task[] {
  if (rules.length === 0) return tasks;
  return [...tasks].sort(
    (a, b) =>
      compareByRules(a, b, rules, getValue, doneValue) ||
      a.sort_order - b.sort_order ||
      a.id - b.id,
  );
}

export function TaskTable({
  tasks,
  customColumns,
  target,
  titleAside,
}: {
  tasks: Task[];
  /** The full, ordered set of columns (built-in + custom). Hidden ones are filtered out below. */
  customColumns: CustomColumn[];
  /** Where „Neue Aufgabe" creates; absent = no composer. */
  target?: TaskTarget;
  titleAside?: (task: Task) => ReactNode;
}) {
  const invalidate = useInvalidateAll();
  const del = useUndoableDelete();
  const undoablePatch = useUndoablePatch();
  const sortRules = useTaskSortRules();
  const season = useCurrentSeasonId() ?? null;
  const [sort, setSort] = useState<SortState>(null);
  // Effective ordering: a header click (`sort`) is a temporary single-key override; otherwise
  // follow the configured automatic hierarchy from Settings (empty → leave server order).
  //
  // Filtered through `activeSortRules`, because a rule whose column is hidden or gone must not
  // order the table (WP-32) — for a season written before it, two of the three stored rules.
  //
  // The override is *resolved first* rather than filtered alongside the hierarchy. A header only
  // exists for a visible column, but the column can be hidden while this table stays mounted (the
  // „Spalten verwalten" modal sits on the same page), and `sort` outlives it. Filtering it later
  // left a table that had silently snapped back to the default order while `drag.enabled` still
  // read `sort !== null` and refused every drop — with the header whose third click clears the
  // override (TTU-18) no longer rendered, leaving no way out but a navigation. So an override
  // whose column went away *is* no override, for the ordering and for dragging alike. Grouping by
  // the sorted column takes its header away too, so that is no override either.
  const groupId = useTaskGroup().value;
  const groupCol = useMemo(() => groupColumn(groupId, customColumns), [groupId, customColumns]);
  const override =
    sort && sortRuleState(sort.id, customColumns) === 'active' && !(groupCol && sort.id === colId(groupCol))
      ? sort
      : null;
  const activeRules = useMemo(
    () => (override ? [override] : activeSortRules(sortRules, customColumns)),
    [override, sortRules, customColumns],
  );
  // Subtask UI state: collapsed parents, the parent currently getting a new subtask,
  // and the parent awaiting a delete-with-children confirmation.
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [addingChildFor, setAddingChildFor] = useState<number | null>(null);
  const [commentAsk, setCommentAsk] = useState<{ id: number; n: number } | null>(null);
  const startComment = useCallback((id: number) => setCommentAsk((a) => ({ id, n: (a?.n ?? 0) + 1 })), []);
  const [confirmDelete, setConfirmDelete] = useState<{ task: Task; children: Task[] } | null>(null);

  // Live + archived — the only list that shows the whole subtree.
  const { tasks: allTasks, loaded: treeLoaded } = useAllTasks();

  const doneValue = useMemo(() => doneValueOf(customColumns), [customColumns]);
  const statusOptions = useMemo(
    () => parseColumnOptions(findBuiltin(customColumns, 'status')?.options),
    [customColumns],
  );
  const priorityOptions = useMemo(
    () => parseColumnOptions(findBuiltin(customColumns, 'priority')?.options),
    [customColumns],
  );
  const getSortValue = useMemo(
    () => makeSortValue(customColumns, statusOptions, priorityOptions),
    [customColumns, statusOptions, priorityOptions],
  );

  const commit = useCallback(
    async (task: Task, patch: TaskUpdate, label: string) => {
      await undoablePatch({ res: api.tasks, row: task, patch, label });
    },
    [undoablePatch],
  );

  /**
   * Write one custom column's value. Only the changed key travels — the server merges it into
   * the row's own blob (`tasks` transform in server/src/routes/entities.ts).
   *
   * Sending the whole blob is what made two quick edits lose one of them: the object was rebuilt
   * from the `task` captured at render time, so ticking „Vertrag" and then „Bezahlt" before the
   * first refetch had landed sent a pre-„Vertrag" snapshot and silently un-ticked it, with no
   * error and no undo affordance for the value that vanished (TTU-23).
   */
  const commitCustom = useCallback(
    async (task: Task, colId: number, value: unknown) => {
      await commit(task, { custom_values: { [String(colId)]: value } }, 'Änderung');
    },
    [commit],
  );

  // --- subtask grouping (one level) ---
  const idSet = useMemo(() => new Set(tasks.map((t) => t.id)), [tasks]);
  /**
   * The parent a task is actually *rendered* under: its own, unless that parent isn't in this
   * list (soft-deleted — including via the delete dialog's „Nur diese Aufgabe" — or archived), in
   * which case the task is promoted to top level rather than hidden. Never hide a task just
   * because its parent is gone.
   *
   * The single definition of that promotion, because every consumer has to agree on it: the row
   * grouping, `siblingsOf` and `canDrop` each spelled it out separately — and `canDrop` did not.
   */
  const effectiveParent = useCallback(
    (t: Task): number | null => (t.parent_id != null && idSet.has(t.parent_id) ? t.parent_id : null),
    [idSet],
  );
  const childrenByParent = useMemo(() => {
    const m = new Map<number, Task[]>();
    for (const t of tasks) {
      const pid = effectiveParent(t);
      if (pid === null) continue;
      const arr = m.get(pid);
      if (arr) arr.push(t);
      else m.set(pid, [t]);
    }
    return m;
  }, [tasks, effectiveParent]);
  const topLevel = useMemo(
    () => tasks.filter((t) => effectiveParent(t) === null),
    [tasks, effectiveParent],
  );
  const sortedTop = useMemo(
    () => sortTasks(topLevel, activeRules, getSortValue, doneValue),
    [topLevel, activeRules, getSortValue, doneValue],
  );
  const sortedChildren = useMemo(() => {
    const m = new Map<number, Task[]>();
    for (const [pid, arr] of childrenByParent) {
      m.set(pid, sortTasks(arr, activeRules, getSortValue, doneValue));
    }
    return m;
  }, [childrenByParent, activeRules, getSortValue, doneValue]);

  // The sorted top-level tasks in sections: by a column's categories when „Gruppieren nach" is
  // set, then the done ones under „Erledigt". A subtask stays with its parent, whatever its own
  // value.
  const sections = useMemo<TaskSection[]>(
    () => sectionTasks(sortedTop, groupCol, doneValue),
    [groupCol, sortedTop, doneValue],
  );
  const sectionOf = useMemo(
    () => new Map(sections.flatMap((s) => s.tasks.map((t) => [t.id, s.key] as const))),
    [sections],
  );
  // „Erledigt" starts folded. Unfolded, it stays so for the session, per list.
  const listKey = target ? `${target.page_id}:${target.bereich_key ?? ''}` : '';
  const [doneOpen, setDoneOpen] = useState(() => openDoneLists.has(listKey));
  const toggleDone = () => {
    if (doneOpen) openDoneLists.delete(listKey);
    else openDoneLists.add(listKey);
    setDoneOpen(!doneOpen);
  };

  // --- manual reordering ---
  // A row may only be dropped on a sibling of equal rank: same list (both top-level, or the same
  // parent's children) and indistinguishable under the active rules.
  //
  // The rules are *truncated* at `manual`, not filtered of it. `manual` is near-unique, so once
  // it decides an ordering nothing after it can ever fire — with [Manuelle Reihenfolge, Status]
  // the table is fully hand-ordered, yet filtering left rankRules = [Status] and refused every
  // drop between two visibly adjacent rows of different status: the user dragged a row one slot
  // onto its neighbour and the drop landed on the floor with no highlight and no explanation
  // (TTU-33). Truncating also drops `manual` itself, which as the tiebreaker differs for every
  // pair and would forbid every drop.
  //
  // With no rules *in effect* — none configured, or every one of them pointing at a hidden column
  // — what remains is the server's own order, and since WP-32 that is `sort_order` itself
  // (`TASK_ORDER`, server/src/lib/queries.ts). An empty rank list is exactly right for it: every
  // pair of the same doneness is a tie, so every drop is allowed and the renumber really does put
  // the row where it was dropped. This used to need a SERVER_DEFAULT_RULES mirror of the server's
  // priority→due ordering, and getting that mirror wrong is TTU-07: drops accepted against an
  // ordering the server did not have, `reorder` renumbering the whole sibling list, and the
  // refetch snapping the row back as if the drag had done nothing — while every sibling's
  // sort_order had in fact been rewritten. The two orderings are still kept in step by comment
  // only; there is simply nothing left to restate.
  const rankRules = useMemo(() => {
    const manualAt = activeRules.findIndex((r) => r.id === MANUAL_SORT_ID);
    return manualAt === -1 ? activeRules : activeRules.slice(0, manualAt);
  }, [activeRules]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const siblingsOf = useCallback(
    (task: Task) => {
      const pid = effectiveParent(task);
      return pid === null ? sortedTop : sortedChildren.get(pid) ?? [];
    },
    [effectiveParent, sortedChildren, sortedTop],
  );
  // Rows are dragged by their task id; a section heading is a drop target only, keyed by
  // `headingKey`, and a drop there gives the task that heading's category.
  const sectionAt = (key: number | string) =>
    typeof key === 'string' ? key.slice(HEADING_PREFIX.length) : sectionOf.get(key);
  const drag = useDragReorder<number | string>({
    mode: 'armed',
    // Under a header-click sort a row may still be carried away (no order involved) — only the
    // in-table reorder is off, in `canDrop` (TTU-04). Without a target there is nowhere to carry it.
    enabled: override === null || !!target,
    // The same grab also carries the row onto another Bereich or page (`components/page/dropTargets.ts`).
    payload: target
      ? (id) => {
          const t = typeof id === 'number' ? byId.get(id) : undefined;
          if (!t) return null;
          return {
            v: 1,
            what: { kind: 'task', id: t.id },
            season,
            page_id: t.page_id,
            bereich_key: t.page_id === target.page_id ? target.bereich_key : t.bereich_key,
            sub: t.parent_id !== null,
            label: t.title,
          };
        }
      : undefined,
    canDrop: (fromKey, toKey) => {
      const from = typeof fromKey === 'number' ? byId.get(fromKey) : undefined;
      if (!from) return false;
      // Under another heading, the drop gives the task that heading's category and orders
      // nothing, so neither the rank nor a header-click sort has a say. Only a top-level task
      // carries a section (a subtask stays with its parent), and only an open one: „Erledigt"
      // is the circle's business, both ways.
      const fromSection = sectionOf.get(from.id);
      const toSection = sectionAt(toKey);
      if (typeof toKey === 'string' || (fromSection !== undefined && toSection !== undefined && toSection !== fromSection)) {
        return (
          !!groupCol &&
          fromSection !== undefined &&
          fromSection !== DONE_SECTION &&
          toSection !== undefined &&
          toSection !== fromSection &&
          canMoveInto(groupCol, toSection)
        );
      }
      // `sort_order` may only ever be renumbered against an ordering the user actually configured.
      // A header click is a temporary *view*: dragging under it renumbered every top-level task to
      // match the peeked-at order, so clicking „Titel" to eyeball the list alphabetically and then
      // nudging one row permanently replaced a hand-curated order with the alphabetical one — no
      // undo entry, unrecoverable (TTU-04). The third header click (TTU-18) is the way back.
      if (override) return false;
      const to = byId.get(toKey);
      if (!to) return false;
      // *Effective* parents, the same promotion the rows are grouped by. Comparing raw parent_id
      // made an orphan a sibling of nobody: it renders among the top-level rows and `siblingsOf`
      // counts it as one, but no drop target ever highlighted, so it snapped back at opacity-40
      // and stayed stuck wherever sort_order had left it, with no explanation (TTU-14).
      if (effectiveParent(from) !== effectiveParent(to)) return false;
      if (from.page_id !== to.page_id) return false;
      return compareByRules(from, to, rankRules, getSortValue, doneValue) === 0;
    },
    onReorder: async (fromKey, toKey) => {
      const from = typeof fromKey === 'number' ? byId.get(fromKey) : undefined;
      if (!from) return;
      const toSection = sectionAt(toKey);
      if (groupCol && toSection !== undefined && toSection !== sectionOf.get(from.id)) {
        await commit(from, groupPatch(groupCol, toSection), groupCol.type === 'status' ? 'Statusänderung' : 'Änderung');
        return;
      }
      if (typeof toKey !== 'number') return;
      const fromId = from.id;
      const toId = toKey;
      // A roll-up shows several pages' tasks; the renumber stays within the dragged one's page.
      const siblings = siblingsOf(from).filter((t) => t.page_id === from.page_id);
      const next = arrayMoveTo(
        siblings,
        siblings.findIndex((t) => t.id === fromId),
        siblings.findIndex((t) => t.id === toId),
      );
      if (next === siblings) return;
      // Renumber the whole sibling list by displayed position, so sort_order always mirrors
      // what the user is looking at and stays meaningful once the rules re-sort it.
      await api.tasks.reorder(next.map((t) => t.id));
      await invalidate();
    },
  });

  const toggleExpand = useCallback((id: number) => {
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }, []);

  /**
   * The delete dialog has to count the *whole* subtree, which is not what this table renders.
   *
   * `childrenByParent` is built from the page list — `scope: 'live'`, so a done child past
   * ARCHIVE_AFTER_DAYS is missing — and it is one level deep. Counting from it undercounted the
   * „+ N Unteraufgaben löschen" button, deleted only what it had counted, and left the archived
   * child behind under a soft-deleted parent: a row listed for ever in „Archiv" that no delete
   * affordance could reach, and that `purgeExpired()` never touched because it was never
   * soft-deleted. When *every* child was archived it was worse — `kids.length === 0`, so the
   * parent went with no dialog at all and the user was never told subtasks existed (TTU-05).
   *
   * Until the scope-all list lands, the live map is the fallback: it can undercount, but the
   * server recomputes the closure for the actual delete, so it can never half-delete.
   */
  const requestDelete = useCallback(
    (task: Task) => {
      const kids = treeLoaded
        ? descendantsOf(allTasks, task.id)
        : childrenByParent.get(task.id) ?? [];
      if (kids.length === 0) {
        void del({ label: `Aufgabe „${task.title}“`, ...resourceUndo(api.tasks, task.id) });
      } else {
        setConfirmDelete({ task, children: kids });
      }
    },
    [allTasks, treeLoaded, childrenByParent, del],
  );

  const visibleCols = useMemo(() => visibleColumns(customColumns), [customColumns]);

  const colById = useMemo(
    () => new Map(visibleCols.map((c) => [colId(c), c])),
    [visibleCols],
  );
  const startSubtask = useCallback((id: number) => {
    setCollapsed((s) => {
      const n = new Set(s);
      n.delete(id);
      return n;
    });
    setAddingChildFor(id);
  }, []);

  /**
   * Which columns exist, and nothing else — every `cell` is a stable module-level component that
   * reads the moving parts from `TaskTableCtx`. See the interface's docstring for why the dep
   * list must stay this short (TTU-12).
   */
  const groupColId = groupCol ? colId(groupCol) : null;
  const columns = useMemo<TaskColumn[]>(() => {
    const cols: TaskColumn[] = [];
    for (const col of visibleCols) {
      const id = colId(col);
      // Not columns of their own: the comment sits under the title (`TitleBlock`), and the
      // grouping column's value is the heading its row sits under.
      if (id === 'comment' || id === groupColId) continue;
      cols.push({
        id,
        header: col.icon ? `${col.icon} ${col.name}` : col.name,
        cell: DataCell,
        fit: fitOf(col),
      });
    }
    cols.push({ id: 'actions', header: '', cell: ActionsCell, fit: 'actions' });
    return cols;
  }, [visibleCols, groupColId]);
  const scroll = useScrollEdges();

  // Display order and default status are separate concerns. OptionsEditor's ↑ ↓ exist so users
  // can order the pill dropdown (and with it `status asc` sorting), so taking whatever sits
  // first meant that moving „Erledigt" to the top made every new task be born done: greyed out
  // and struck through, stamped erledigt_am by the server transform, sunk to the bottom of the
  // table and on its way to the archive in 30 days (TTU-36).
  const defaultStatus = (statusOptions.find((o) => !o.done) ?? statusOptions[0])?.value ?? 'new';
  // Derived the same way, because the Priorität column's options are just as user-editable:
  // a hardcoded 'mittel' stopped matching any option the moment that category was deleted or
  // renamed (replacing hoch/mittel/niedrig with A/B/C is enough, since normalizeOptions derives
  // the value from the label). PillSelect then rendered the grey placeholder instead of a pill
  // and makeSortValue ranked the task at priorityRank.size, sorting every new task to the
  // bottom of the priority key with no indication why (TTU-11).
  //
  // The *middle* option, not the first: taking the first meant every new task claimed the top
  // rank — „hoch" ab Werk — which nobody had said and which the user only discovers the day the
  // Priorität column is shown (WP-32). Rounding down never picks the top once there is a choice
  // (3 options → the middle, 2 → the lower, 1 → the only one), and it stays a configured value,
  // which is the half of TTU-11 that still matters.
  const defaultPriority =
    priorityOptions[Math.floor(priorityOptions.length / 2)]?.value ?? 'mittel';

  const cellApi: TaskTableApi = {
    colById,
    doneValue,
    openStatus: defaultStatus,
    hasDone: statusOptions.some((o) => o.done),
    groupCol,
    statusOptions,
    priorityOptions,
    childrenByParent,
    commit,
    commitCustom,
    requestDelete,
    toggleExpand,
    startSubtask,
    startComment,
    commentAsk,
    titleAside,
    moveRequest: (t) => ({
      what: { kind: 'task', id: t.id },
      page_id: t.page_id,
      bereich_key: target && t.page_id === target.page_id ? target.bereich_key : t.bereich_key,
      label: t.title,
      sub: t.parent_id !== null,
    }),
  };

  // The rendered rows, per section: the sorted tree flattened depth-first, minus whatever is
  // folded away. The lists arrive already sorted, so this only decides depth and visibility.
  const sectionRows = useMemo(
    () => sections.map((section) => ({ section, groups: groupRows(buildTaskRows(section.tasks, sortedChildren, collapsed)) })),
    [sections, sortedChildren, collapsed],
  );

  const sortableIds = new Set([
    ...SORTABLE_TASK_COLUMNS.map((c) => c.id),
    ...visibleCols.filter((c) => c.kind === 'custom').map(colId),
  ]);
  /**
   * asc → desc → off. Without the third state a single header click made the configured
   * automatic hierarchy unreachable for the rest of the table's life — nothing else ever set
   * `sort` back to null, so the only way out was to navigate away and come back (TTU-18).
   */
  const toggleSort = (id: string) => {
    if (!sortableIds.has(id)) return;
    setSort((s) => {
      if (s?.id !== id) return { id, dir: 'asc' };
      return s.dir === 'asc' ? { id, dir: 'desc' } : null;
    });
  };


  return (
    <TaskTableCtx.Provider value={cellApi}>
    {/* No card of its own: the Bereich around it is the card. */}
    <div className="relative">
    <div ref={scroll.ref} className="overflow-x-auto">
      {/* `min-w-min` = min-width: min-content, which is the table's own minimum — so the add row
          above it stretches to the width the table actually took instead of stopping at the
          container's edge, and scrolling right no longer leaves „Neue Aufgabe" and its bottom
          border ending in mid-air (WP-55). `w-max` here would be wrong: that is the table's
          *preferred* width, i.e. nothing wraps any more and every table scrolls further than it
          has to. On a display with room, min-content is under the container and nothing changes. */}
      <div className="min-w-min">
        {/* Add row at the top so new tasks don't require scrolling past the done items. */}
        {target && (
          <AddTaskRow
            target={target}
            defaultStatus={defaultStatus}
            defaultPriority={defaultPriority}
            onAdded={invalidate}
          />
        )}
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-neutral-100 text-left text-xs uppercase tracking-wide text-neutral-400">
              {/* Gutter header. Rendered outside the map so it carries no sort handler. */}
              <th className="p-0" style={{ width: TREE.width, minWidth: TREE.width }} aria-hidden />
              {columns.map(({ id, header, fit }) => {
                const active = sort?.id === id;
                return (
                  <th
                    key={id}
                    className={`${TH_FIT[fit]} py-2 font-semibold ${sortableIds.has(id) ? 'cursor-pointer select-none hover:text-neutral-600' : ''}`}
                    title={sortableIds.has(id) ? 'Sortieren: aufsteigend → absteigend → Standard' : undefined}
                    onClick={() => toggleSort(id)}
                  >
                    <span className="inline-flex items-center gap-1">
                      {header}
                      {active && <span>{sort?.dir === 'asc' ? '▲' : '▼'}</span>}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          {/* One <tbody> per top-level task, so a task and its subtasks form one framed group;
              grouped, each section opens with a <tbody> of its own for the heading. Sections are
              keyed: one that appears or goes would otherwise remount the rows after it and close
              an editor open there. */}
          {sectionRows.map(({ section, groups }, si) => (
            <Fragment key={section.key}>{[
            section.key === DONE_SECTION ? (
              <DoneHeading
                key="done"
                count={section.tasks.length}
                open={doneOpen}
                onToggle={toggleDone}
                colSpan={columns.length + 1}
                first={si === 0}
              />
            ) : (
              groupCol && (
                <SectionHeading
                  key={headingKey(section.key)}
                  section={section}
                  colSpan={columns.length + 1}
                  first={si === 0}
                  dropTarget={drag.isDropTarget(headingKey(section.key))}
                  dropProps={drag.itemProps(headingKey(section.key))}
                />
              )
            ),
            ...(section.key === DONE_SECTION && !doneOpen ? [] : groups).map((group) => {
              const head = group[0]!;
              const spineColor = spineColorFor(head.original.color);
              const composerOpen = addingChildFor === head.original.id;
              const lastIdx = group.length - 1;
              return (
                <tbody key={head.id} data-group-id={head.original.id}>
                  {group.map((row, i) => {
                    const done = row.original.status === doneValue;
                    const color = row.original.color;
                    const colored = !done && !!color;
                    const child = row.depth > 0;
                    const closesGroup = i === lastIdx && !composerOpen;
                    // Three cues, three channels that cannot overwrite one another: `done` owns
                    // background-color, the colour tint and the nesting band composite as
                    // background-image layers, and the colour accent moves to the gutter cell.
                    const layers: string[] = [];
                    if (colored) {
                      const tint = withAlpha(color, 0.16);
                      layers.push(`linear-gradient(${tint}, ${tint})`);
                    }
                    if (child) layers.push(CHILD_BAND);
                    return (
                      <tr
                        key={row.id}
                        data-task-id={row.original.id}
                        data-depth={row.depth}
                        className={`group border-b align-top ${
                          closesGroup ? 'border-neutral-200/60' : 'border-neutral-100/70'
                        } ${
                          done
                            ? 'bg-neutral-50/60 text-neutral-400'
                            : child
                              ? 'hover:bg-neutral-50/70'
                              : 'hover:bg-neutral-50/40'
                        } ${
                          drag.isDropTarget(row.original.id)
                            ? 'outline outline-2 -outline-offset-2 outline-neutral-500'
                            : ''
                        } ${drag.isDragging(row.original.id) ? 'opacity-40' : ''}`}
                        style={layers.length ? { backgroundImage: layers.join(', ') } : undefined}
                        {...drag.itemProps(row.original.id)}
                      >
                        <TreeGutterCell
                          // A subtask that has subtasks of its own gets the connector *and* a
                          // chevron. The UI only builds two levels, but an import can produce more,
                          // and without the third kind those rows rendered exactly like their own
                          // children and could not be folded (TTU-37).
                          kind={
                            child
                              ? row.canExpand
                                ? 'branch'
                                : 'child'
                              : row.canExpand
                                ? 'parent'
                                : 'leaf'
                          }
                          expanded={row.isExpanded}
                          continues={i < lastIdx || composerOpen}
                          spineColor={spineColor}
                          accentColor={colored ? color : null}
                          onToggle={() => toggleExpand(row.original.id)}
                          dragHandle={
                            // `override`, not `sort`: an override whose column has been hidden no
                            // longer orders anything, so a handle explaining itself with „Spalten-
                            // sortierung aktiv" would point at a header that is not on screen to
                            // click a third time.
                            override && !target ? (
                              <DragHandle
                                disabled
                                title="Spaltensortierung aktiv — zum Verschieben die Sortierung zurücksetzen (Spaltenkopf erneut klicken)"
                              />
                            ) : override ? (
                              <DragHandle
                                title="Ziehen: in einen anderen Bereich oder auf eine Seite — umsortieren erst ohne Spaltensortierung (Spaltenkopf erneut klicken)"
                                {...drag.handleProps(row.original.id)}
                              />
                            ) : (
                              <DragHandle {...drag.handleProps(row.original.id)} />
                            )
                          }
                        />
                        {columns.map(({ id, cell: Cell, fit }) => (
                          <td key={id} className={TD_FIT[fit]}>
                            <Cell row={row} columnId={id} />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                  {composerOpen && (
                    <SubtaskAddRow
                      parentTask={head.original}
                      /* Data columns only — the composer supplies its own gutter cell. */
                      colSpan={columns.length}
                      spineColor={spineColor}
                      defaultStatus={defaultStatus}
                      defaultPriority={defaultPriority}
                      onAdded={invalidate}
                      onClose={() => setAddingChildFor(null)}
                    />
                  )}
                </tbody>
              );
              }),
          ]}</Fragment>
          ))}
        </table>
      </div>

      {tasks.length === 0 && <div className="p-3"><EmptyState>Keine Aufgaben.</EmptyState></div>}


      {confirmDelete && (
        <Modal
          title="Aufgabe löschen"
          onClose={() => setConfirmDelete(null)}
          footer={
            <>
              <Btn onClick={() => setConfirmDelete(null)}>Abbrechen</Btn>
              <Btn
                onClick={() => {
                  const { task } = confirmDelete;
                  void del({ label: `Aufgabe „${task.title}“`, ...resourceUndo(api.tasks, task.id) });
                  setConfirmDelete(null);
                }}
              >
                Nur diese Aufgabe
              </Btn>
              <Btn
                variant="danger"
                onClick={() => {
                  const { task, children } = confirmDelete;
                  const n = children.length;
                  // One transactional request, not a `Promise.all` of per-row DELETEs: a request
                  // that failed part-way used to leave the tree half-deleted, and because
                  // `Promise.all` rejects at the first failure, `useUndoableDelete` never reached
                  // its invalidate or its toast — no error, no „Rückgängig", and the only way
                  // back was the archive's trash (TTU-35).
                  //
                  // The undo restores exactly what the delete took, so a subtask that was already
                  // in the Papierkorb is not resurrected with it. The ids are only known once the
                  // request answers, hence the closure variable; a redo re-runs `remove` and
                  // recomputes them.
                  let removed: number[] = [];
                  void del({
                    label: `Aufgabe „${task.title}“ + ${n} Unteraufgabe${n === 1 ? '' : 'n'}`,
                    remove: async () => {
                      const res = await api.tasks.removeTree(task.id);
                      removed = res.ids;
                      return res;
                    },
                    restore: () => api.tasks.restoreTree(task.id, removed),
                  });
                  setConfirmDelete(null);
                }}
              >
                + {confirmDelete.children.length} Unteraufgabe{confirmDelete.children.length === 1 ? '' : 'n'} löschen
              </Btn>
            </>
          }
        >
          <p className="text-sm text-neutral-600">
            „{confirmDelete.task.title}“ hat {confirmDelete.children.length} Unteraufgabe
            {confirmDelete.children.length === 1 ? '' : 'n'}. Sollen die Unteraufgaben auch gelöscht werden?
          </p>
        </Modal>
      )}
    </div>
    {scroll.edges.left && (
      <div
        data-scroll-cue="left"
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-8 bg-linear-to-r from-black/20 to-transparent"
      />
    )}
    {scroll.edges.right && (
      <div
        data-scroll-cue="right"
        aria-hidden
        className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-black/20 to-transparent"
      />
    )}
    </div>
    </TaskTableCtx.Provider>
  );
}

/**
 * A „Gruppieren nach" section's heading: the category, as its pill menu shows it, and its count.
 * Also a drop target: a task dropped on it takes that category.
 */
function SectionHeading({
  section,
  colSpan,
  first,
  dropTarget,
  dropProps,
}: {
  section: TaskSection;
  colSpan: number;
  first: boolean;
  dropTarget: boolean;
  dropProps: object;
}) {
  return (
    <tbody data-task-section={section.key} {...dropProps}>
      <tr
        className={`border-b border-neutral-200 ${dropTarget ? 'outline outline-2 -outline-offset-2 outline-neutral-500' : ''}`}
      >
        <th scope="rowgroup" colSpan={colSpan} className={`px-3 pb-1.5 text-left ${first ? 'pt-3' : 'pt-6'}`}>
          <span className="inline-flex items-center gap-2">
            {section.color ? (
              <span aria-hidden className="h-3 w-3 shrink-0 rounded-full" style={{ background: section.color }} />
            ) : (
              <span aria-hidden className="h-3 w-3 shrink-0 rounded-full ring-1 ring-inset ring-neutral-300" />
            )}
            <span className="text-sm font-semibold text-neutral-800">{section.label}</span>
            <span className={COUNT_BADGE}>{section.tasks.length}</span>
          </span>
        </th>
      </tr>
    </tbody>
  );
}

const COUNT_BADGE = 'rounded-full bg-neutral-100 px-1.5 text-[11px] font-semibold tabular-nums text-neutral-500';

/** „Erledigt": the done tasks at the end of every list, folded by default. */
function DoneHeading({
  count,
  open,
  onToggle,
  colSpan,
  first,
}: {
  count: number;
  open: boolean;
  onToggle: () => void;
  colSpan: number;
  first: boolean;
}) {
  return (
    <tbody data-done-section data-open={open || undefined}>
      <tr className={open ? 'border-b border-neutral-200' : ''}>
        <th scope="rowgroup" colSpan={colSpan} className={`px-3 pb-1.5 text-left ${first ? 'pt-3' : 'pt-6'}`}>
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            title={open ? 'Erledigte einklappen' : 'Erledigte zeigen'}
            className="inline-flex items-center gap-2 rounded-lg text-sm font-semibold text-neutral-500 transition hover:text-neutral-800"
          >
            <ChevronRightIcon className={`h-3 w-3 transition-transform ${open ? 'rotate-90' : ''}`} />
            Erledigt
            <span className={COUNT_BADGE}>{count}</span>
          </button>
        </th>
      </tr>
    </tbody>
  );
}

/* ---------- cell components ---------- */
/* Module-level and therefore stable component *types* — see TaskTableApi's docstring (TTU-12). */

/**
 * Any data column. Resolves its own `CustomColumn` from the column id; the Titel column is a
 * `TitleBlock`. The hierarchy chrome lives in the leading gutter, so all a data cell adds to it is
 * the subtask counter: a property of the task itself, and the one cue that stays meaningful
 * wherever the user has ordered the Titel column.
 */
function DataCell({ row, columnId }: TaskCellProps) {
  const api = useTaskTableApi();
  const col = api.colById.get(columnId);
  if (!col) return null;
  // The one place „is this row done" is derived, and it is derived from *context* — never from
  // the column model, whose memo has to stay `[visibleCols]`-shallow or every cell in the table
  // remounts on every render (TTU-12/TTU-38; see `TaskTableApi`). A cell already has its row.
  const done = row.original.status === api.doneValue;
  if (col.kind === 'builtin' && col.key === 'title') return <TitleBlock row={row} done={done} />;
  return (
    <ColumnCell
      task={row.original}
      col={col}
      done={done}
      statusOptions={api.statusOptions}
      priorityOptions={api.priorityOptions}
      commit={api.commit}
      commitCustom={api.commitCustom}
    />
  );
}

/**
 * The Aufgabe cell: the circle that ticks the task off, the title, and the comment under it, small
 * and grey (WP-56 still holds there: its reading box and its editor are one box). The comment
 * shows only while the Kommentar column is switched on. A parent also carries its subtask counter,
 * and while the list is grouped a subtask its own value of the grouping column.
 */
function TitleBlock({ row, done }: { row: TaskRow; done: boolean }) {
  const api = useTaskTableApi();
  const task = row.original;
  const commentAsked = api.commentAsk?.id === task.id ? api.commentAsk.n : 0;
  const withComment = api.colById.has('comment');
  const kids = api.childrenByParent.get(task.id) ?? [];
  const doneKids = kids.filter((k) => k.status === api.doneValue).length;
  const isExpanded = row.isExpanded;
  const pct = kids.length ? Math.round((doneKids / kids.length) * 100) : 0;
  return (
    <div className="flex items-start gap-2">
      <DoneCircle task={task} done={done} />
      <div className="min-w-0 flex-1">
        <TitleCell
          task={task}
          isChild={row.depth > 0}
          done={done}
          onCommit={(v) => api.commit(task, { title: v }, 'Titeländerung')}
        />
        {withComment && (
          <CommentCell
            task={task}
            done={done}
            asked={commentAsked}
            onCommit={(v) => api.commit(task, { comment: v }, 'Kommentaränderung')}
          />
        )}
      </div>
      {row.depth > 0 && api.groupCol && (
        <div className="shrink-0">
          <ColumnCell
            task={task}
            col={api.groupCol}
            done={done}
            statusOptions={api.statusOptions}
            priorityOptions={api.priorityOptions}
            commit={api.commit}
            commitCustom={api.commitCustom}
          />
        </div>
      )}
      {kids.length > 0 && (
        // A second, larger disclosure target for anyone who never notices the chevron.
        <button
          type="button"
          onClick={() => api.toggleExpand(task.id)}
          title={`${doneKids} von ${kids.length} Unteraufgaben erledigt — ${isExpanded ? 'einklappen' : 'ausklappen'}`}
          className={`mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums transition ${
            isExpanded
              ? 'text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600'
              : 'text-neutral-600 ring-1 ring-neutral-200 ring-inset hover:ring-neutral-300'
          }`}
          // Expanded the children speak for themselves, so the pill recedes. Collapsed it
          // carries the progress it is standing in for, as its own fill.
          style={
            isExpanded
              ? undefined
              : {
                  backgroundImage: `linear-gradient(to right, rgb(229 229 229) ${pct}%, rgb(245 245 245) ${pct}%)`,
                }
          }
        >
          {doneKids}/{kids.length}
        </button>
      )}
    </div>
  );
}

/**
 * The circle in front of a title: a click ticks the task off (the done status), and on a done
 * task opens it again with the status a new task gets.
 */
function DoneCircle({ task, done }: { task: Task; done: boolean }) {
  const api = useTaskTableApi();
  if (!api.hasDone) return null;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-label={done ? 'Wieder öffnen' : 'Abhaken'}
      title={done ? 'Erledigt – Klick: wieder öffnen' : 'Abhaken'}
      data-done-circle
      onClick={() => void api.commit(task, { status: done ? api.openStatus : api.doneValue }, 'Statusänderung')}
      className={`mt-px flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] transition ${
        done
          ? 'border-neutral-400 bg-neutral-400 text-white hover:border-neutral-500 hover:bg-neutral-500'
          : 'border-neutral-300 text-transparent hover:border-neutral-500 hover:text-neutral-400'
      }`}
    >
      <CheckIcon className="h-3 w-3" />
    </button>
  );
}

/**
 * Trailing row actions: add subtask, move, colour, delete — a ⋯ at rest, the toolbar on demand
 * (`ROW_ACTIONS`; docs/DECISIONS.md „The task table fits its Bereich").
 * The ⋯ is a button, so touch and keyboard can open the toolbar without hover. Open: a click on ⋯,
 * or keyboard focus (`:focus-visible`) entering the actions from outside. Closed: ⋯ again, a
 * pointerdown outside the cell, Escape (focus back to ⋯), an action, or focus leaving the cell.
 */
function ActionsCell({ row }: TaskCellProps) {
  const api = useTaskTableApi();
  const task = row.original;
  const [open, setOpen] = useState(false);
  const cellRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const inCell = (n: EventTarget | null) => n instanceof Node && !!cellRef.current?.contains(n);
  useEffect(() => {
    if (!open) return;
    // Capture: a popover's backdrop or a row's own handler must not swallow it first.
    const onDown = (e: PointerEvent) => {
      if (!inCell(e.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);
  const run = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <div
      ref={cellRef}
      // Native containment, not React's tree: focus coming back from a portalled popover counts
      // as entering, so a keyboard close of the swatch grid leaves the toolbar open and clickable.
      onFocus={(e) => {
        if (inCell(e.relatedTarget) || !e.target.closest('[data-row-actions]')) return;
        if (e.target.matches(':focus-visible')) setOpen(true);
      }}
      onBlur={(e) => {
        if (!inCell(e.relatedTarget) && inCell(e.target)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        moreRef.current?.focus();
      }}
    >
      <div data-row-actions data-open={open || undefined} className={ROW_ACTIONS}>
        {/* Subtasks are one level deep, so only a task that is not itself a subtask can get one.
            The test is `parent_id`, not `row.depth === 0`: depth is a *render position*, and
            `topLevel` promotes orphans — subtasks whose parent is soft-deleted or archived — to
            depth 0, so the depth test offered this button on exactly the rows that must not become
            parents. Restore the parent from „Archiv" afterwards and the list holds a three-level
            tree the table was never built to render (TTU-15). */}
        {task.parent_id == null && (
          <IconButton
            size="sm"
            title="Unteraufgabe hinzufügen"
            aria-label="Unteraufgabe hinzufügen"
            onClick={run(() => api.startSubtask(task.id))}
          >
            <PlusIcon className="h-4 w-4" />
          </IconButton>
        )}
        {/* An empty comment takes no line under the title, so it is started from here. */}
        {!task.comment && api.colById.has('comment') && (
          <IconButton
            size="sm"
            title="Kommentar hinzufügen"
            aria-label="Kommentar hinzufügen"
            onClick={run(() => api.startComment(task.id))}
          >
            <CommentIcon className="h-4 w-4" />
          </IconButton>
        )}
        <RowMoveButton dense req={api.moveRequest(task)} />
        <ColorSwatchPicker
          value={task.color}
          onChange={(color) => {
            setOpen(false);
            api.commit(task, { color }, 'Farbänderung');
          }}
        />
        <IconButton variant="danger" size="sm" title="Löschen" onClick={run(() => api.requestDelete(task))}>
          <TrashIcon className="h-4 w-4" />
        </IconButton>
        {/* Room for the ⋯ below, which sits over the toolbar's right end. */}
        <span aria-hidden className="h-7 w-6 shrink-0" />
      </div>
      <button
        ref={moreRef}
        type="button"
        aria-label="Aktionen"
        title="Aktionen"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`relative z-20 flex h-7 w-6 items-center justify-center rounded-lg text-neutral-400 transition-opacity hover:text-neutral-700 group-hover:opacity-100 ${
          open ? 'opacity-100' : 'opacity-40'
        }`}
      >
        <MoreIcon className="h-4 w-4" />
      </button>
    </div>
  );
}

/* ---------- cell dispatch ---------- */

function ColumnCell({
  task,
  col,
  done,
  statusOptions,
  priorityOptions,
  commit,
  commitCustom,
}: {
  task: Task;
  col: CustomColumn;
  /** The row is erledigt: every cell greys out, and the ones holding text are struck (WP-58). */
  done: boolean;
  statusOptions: CustomColumnOption[];
  priorityOptions: CustomColumnOption[];
  commit: (task: Task, patch: Partial<Task>, label: string) => Promise<void>;
  commitCustom: (task: Task, colId: number, value: unknown) => Promise<void>;
}) {
  if (col.kind === 'builtin') {
    switch (col.key) {
      case 'status':
        return (
          <PillSelect
            value={task.status}
            options={statusOptions}
            muted={done}
            onChange={(v) => commit(task, { status: v }, 'Statusänderung')}
          />
        );
      case 'priority':
        return (
          <PillSelect
            value={task.priority}
            options={priorityOptions}
            placeholder="Priorität"
            muted={done}
            onChange={(v) => commit(task, { priority: v }, 'Prioritätsänderung')}
          />
        );
      case 'due':
        return (
          <DueCell
            task={task}
            done={done}
            onCommit={(v) => commit(task, { due_date: v }, 'Datumsänderung')}
          />
        );
      case 'created':
        return <TimestampCell value={task.created_at} done={done} />;
      case 'updated':
        return <TimestampCell value={task.updated_at} done={done} />;
    }
  }
  return (
    <CustomCell task={task} column={col} done={done} onCommit={(v) => commitCustom(task, col.id, v)} />
  );
}

/* ---------- editable cells ---------- */

function TitleCell({
  task,
  isChild,
  done,
  onCommit,
}: {
  task: Task;
  isChild: boolean;
  done: boolean;
  onCommit: (v: string) => void | Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const aside = useTaskTableApi().titleAside?.(task);
  if (editing) {
    // `empty: 'ignore'` — a task may not lose its title, which is what this cell hand-rolled
    // before it shared the input (WP-43): same trim-and-commit-if-changed, plus the Escape
    // `stopPropagation`, the rejected-write toast and the unmount commit it did not have.
    return (
      <InlineInput
        value={task.title}
        onCommit={onCommit}
        onDone={() => setEditing(false)}
        errorMessage="Der Titel konnte nicht gespeichert werden."
        className={`w-full min-w-36 ${INLINE_INPUT}`}
      />
    );
  }
  const title = (
    <button
      className={`min-w-36 max-w-md text-left ${
        done ? DONE_STRUCK : isChild ? 'text-neutral-600' : 'font-medium text-neutral-800'
      }`}
      onClick={() => setEditing(true)}
    >
      {task.title}
    </button>
  );
  if (!aside) return title;
  return (
    <span className="inline-flex items-start gap-2">
      {title}
      {aside}
    </span>
  );
}

/** Read-only cell for the built-in "Erstellt am" / "Zuletzt bearbeitet" timestamp columns. */
function TimestampCell({ value, done }: { value: string | null; done: boolean }) {
  if (!value) return <span className="text-sm text-neutral-300">—</span>;
  return (
    <span className={`whitespace-nowrap text-sm ${done ? DONE_STRUCK : 'text-neutral-500'}`}>
      {formatDate(value)}
    </span>
  );
}

function DueCell({
  task,
  done,
  onCommit,
}: {
  task: Task;
  done: boolean;
  onCommit: (v: string | null) => void | Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    // `empty: 'clear'` — an emptied Fällig field is „kein Datum", not a no-op. Enter and Escape
    // come with the shared input; a half-typed date commits nothing (see `InlineInput`).
    return (
      <InlineInput
        type="date"
        empty="clear"
        value={task.due_date ?? ''}
        onCommit={onCommit}
        onDone={() => setEditing(false)}
        errorMessage="Das Datum konnte nicht gespeichert werden."
        className={INLINE_INPUT}
      />
    );
  }
  return (
    <button
      className={`whitespace-nowrap text-sm ${doneCell(done, !!task.due_date)}`}
      onClick={() => setEditing(true)}
    >
      {task.due_date ? formatDate(task.due_date) : <span className="text-neutral-300">—</span>}
    </button>
  );
}

/**
 * The comment under a task's title. The reading box and the editor are the same box, pulled left
 * by its border and padding so the text starts where the title does.
 */
const COMMENT_SPOT = '-mb-1 -ml-[9px] max-w-md min-w-48';

function CommentCell({
  task,
  done,
  asked,
  onCommit,
}: {
  task: Task;
  done: boolean;
  /** The number of the table's latest „Kommentar hinzufügen" while it is aimed at this row, else 0. */
  asked: number;
  onCommit: (v: string | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [value, setValue] = useState(task.comment ?? '');
  const boxRef = useRef<HTMLDivElement>(null);
  // The double click that opened the editor, resolved into a caret once it has mounted (WP-56).
  const [clickedAt, setClickedAt] = useState<CaretPoint | null>(null);
  const next = () => (value.trim() === '' ? null : value);
  useCommitOnUnmount(editing, () => {
    if (next() !== (task.comment ?? null)) onCommit(next());
  });
  // The point travels with the *way in*: „bearbeiten" and „Kommentar hinzufügen" point at no
  // text, and must clear whatever the last double click left behind or the caret would honour
  // that one. The comment folds back to its one line once edited, so the row is compact again.
  const edit = (at: CaretPoint | null) => {
    setValue(task.comment ?? ''); // not a draft from before an undo or another window's write
    setClickedAt(at);
    setExpanded(false);
    setEditing(true);
  };
  const seenAsk = useRef(asked);
  useEffect(() => {
    if (asked === seenAsk.current) return;
    seenAsk.current = asked;
    // Dropping back to 0 means the ask moved to another row; reopening here would put a second
    // editor on screen, and the typing could land in this task's comment.
    if (asked > 0) edit(null);
  }, [asked]);

  if (editing) {
    return (
      <div className={COMMENT_SPOT}>
      <RichTextEditor
        autoFocus
        caretAt={clickedAt}
        compact
        value={value}
        onChange={setValue}
        // The size and the padding are the reading view's, not decoration: the caret is resolved
        // from the click after this mounts, so a different width or font would wrap the text
        // elsewhere and a different padding would move it (WP-56).
        className={`min-h-24 w-full ${COMMENT_INPUT}`}
        onBlur={() => {
          setEditing(false);
          if (next() !== (task.comment ?? null)) onCommit(next());
        }}
        // Enter is a paragraph here, so cancelling takes Escape and saving takes ⌘↵ — the editor
        // owns that one itself since WP-49 and blurs on it, which lands on the commit above.
        // Escape resets the draft first, which also disarms the unmount commit (it reads the
        // current render's `value`), and `RichTextEditor` runs a caller's handler ahead of its
        // own keymap so this gets the key first.
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setValue(task.comment ?? '');
            setEditing(false);
          }
        }}
      />
      </div>
    );
  }
  // Empty, it takes no line: „Kommentar hinzufügen" in the row's actions opens the editor.
  if (!task.comment) return null;
  // At rest a comment is one line, so the row stays one line high; a click shows all of it and
  // its links. Not a click on a link, and not the one that ends a text selection.
  const unfold = (e: MouseEvent) => {
    if (expanded || (e.target as Element).closest('a') || window.getSelection()?.isCollapsed === false) return;
    setExpanded(true);
  };
  return (
    <div className={COMMENT_SPOT}>
      {/* The strike goes on the wrapper, not on the rendered nodes: text-decoration *does*
          propagate into in-flow block descendants, which is what Markdown produces (p, li,
          blockquote), so one class covers a whole comment however it is formatted. The grey
          travels the other way, by inheritance — which `prose-md--done` is here to keep intact
          past the one rule that would break it. */}
      <div
        ref={boxRef}
        data-comment-box
        // Same box as the editor above — see the note on its className.
        className={`rounded-lg border border-transparent px-2 py-1 text-xs ${expanded ? 'cursor-text' : 'cursor-pointer'} ${
          done ? DONE_STRUCK : 'text-neutral-500'
        }`}
        title={expanded ? undefined : 'Klick: ganzer Kommentar · Doppelklick: bearbeiten'}
        {...(!expanded && {
          role: 'button',
          tabIndex: 0,
          'aria-expanded': false,
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            setExpanded(true);
          },
        })}
        onClick={unfold}
        onDoubleClick={(e) => edit(caretPointIn(boxRef.current, e))}
      >
        {/* Collapsed by whole lines, not by a height: see `.prose-md--clamp`. */}
        <Markdown className={`${done ? 'prose-md--done' : ''} ${expanded ? '' : 'prose-md--clamp'}`}>{task.comment}</Markdown>
      </div>
      {expanded && (
        <div className="-mt-0.5 mb-1 ml-[9px] flex gap-2 text-[11px] text-neutral-400">
          <button className="hover:text-neutral-600" onClick={() => setExpanded(false)}>
            weniger
          </button>
          <button className="hover:text-neutral-600" onClick={() => edit(null)}>
            bearbeiten
          </button>
        </div>
      )}
    </div>
  );
}

function CustomCell({
  task,
  column,
  done,
  onCommit,
}: {
  task: Task;
  column: CustomColumn;
  done: boolean;
  /** Returns its promise so `InlineInput` can report a rejected write instead of dropping it. */
  onCommit: (v: unknown) => void | Promise<void>;
}) {
  const raw = customValueOf(task, column.id);
  if (column.type === 'checkbox') {
    return (
      <input
        type="checkbox"
        // The tick is the UA's accent colour, so it takes the pill's treatment rather than the
        // text one — there is no text here to grey or to strike.
        className={`h-4 w-4 cursor-pointer ${done ? DONE_PILL : ''}`}
        checked={raw === 'true'}
        onChange={(e) => onCommit(e.target.checked)}
      />
    );
  }
  if (column.type === 'select') {
    return (
      <PillSelect
        value={raw}
        options={parseColumnOptions(column.options)}
        allowEmpty
        muted={done}
        onChange={(v) => onCommit(v)}
      />
    );
  }
  if (column.type === 'date') {
    return <EditableDateCell value={raw} done={done} onCommit={(v) => onCommit(v)} />;
  }
  return <EditableTextCell value={raw} done={done} onCommit={(v) => onCommit(v)} />;
}

/** A custom text cell's box, at rest and as the sizer under its editor. */
const TEXT_CELL = 'inline-block min-w-24 text-left text-sm';

function EditableTextCell({
  value,
  done,
  onCommit,
}: {
  value: string;
  done: boolean;
  onCommit: (v: string) => void | Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      // The rest view's text stays as an invisible sizer under the input, so the column keeps its
      // width: an input's own intrinsic width (20 characters) widened it on the click that opened it.
      <div className="relative">
        <span aria-hidden className={`invisible ${TEXT_CELL}`}>
          {value || '—'}
        </span>
        {/* `empty: 'raw'` — clearing a custom text column stores the empty value, it is not a no-op. */}
        <InlineInput
          empty="raw"
          value={value}
          onCommit={onCommit}
          onDone={() => setEditing(false)}
          errorMessage="Die Änderung konnte nicht gespeichert werden."
          // Up by its border and padding, so its text sits on the rest view's first line.
          className={`absolute inset-x-0 -top-[5px] w-full ${INLINE_INPUT}`}
        />
      </div>
    );
  }
  return (
    <button
      // `doneCell` is empty on an open row, which is where the cell's own colour belongs.
      className={`${TEXT_CELL} ${
        doneCell(done, !!value) || 'text-neutral-700 hover:text-neutral-900'
      }`}
      onClick={() => setEditing(true)}
    >
      {value || <span className="text-neutral-300">—</span>}
    </button>
  );
}

function EditableDateCell({
  value,
  done,
  onCommit,
}: {
  value: string;
  done: boolean;
  onCommit: (v: string) => void | Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    // `empty: 'raw'` — like the text cell beside it, a cleared custom column stores the empty
    // value rather than `null`; the blob keeps the key.
    return (
      <InlineInput
        type="date"
        empty="raw"
        value={value}
        onCommit={onCommit}
        onDone={() => setEditing(false)}
        errorMessage="Das Datum konnte nicht gespeichert werden."
        className={INLINE_INPUT}
      />
    );
  }
  return (
    <button
      className={`whitespace-nowrap text-sm ${doneCell(done, !!value)}`}
      onClick={() => setEditing(true)}
    >
      {value ? formatDate(value) : <span className="text-neutral-300">—</span>}
    </button>
  );
}

function AddTaskRow({
  target,
  defaultStatus,
  defaultPriority,
  onAdded,
}: {
  target: TaskTarget;
  defaultStatus: string;
  defaultPriority: string;
  onAdded: () => Promise<void>;
}) {
  const { title, setTitle, submit } = useTaskComposer(
    (title) =>
      api.tasks.create({
        title,
        page_id: target.page_id,
        bereich_key: target.bereich_key,
        priority: defaultPriority,
        status: defaultStatus,
      }),
    onAdded,
  );
  const onEnter = onEnterKey(() => void submit());
  return (
    // Width comes from the `min-w-min` box this shares with the <table> (see TaskTable): as a
    // block-level sibling it would otherwise take the scroll container's width, not the table's.
    <div className="flex items-center gap-2 border-b border-neutral-100 px-3 py-2">
      <PlusIcon className="h-4 w-4 shrink-0 text-neutral-300" />
      {/* No `autoFocus`, deliberately (WP-43): this row is permanently visible, so focusing it on
          mount would take the caret on every page the user opened to read —
          and scroll it into view besides. Escape therefore clears the draft rather than closing
          anything; there is nothing here to close. */}
      <input
        className="flex-1 bg-transparent px-1 py-1 text-sm outline-none placeholder:text-neutral-300"
        placeholder="Neue Aufgabe … (Enter)"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          onEnter(e);
          if (e.key === 'Escape') setTitle('');
        }}
      />
    </div>
  );
}

/**
 * Controlled title input that creates a task — shared by the top add-row and the indented
 * subtask composer. `create` receives the trimmed title.
 *
 * Two things it has to get right, both of which it used to get wrong (TTU-24):
 *
 * - **One task per Enter.** The old order was read `title` → `await create` → *then* clear, and
 *   `title` is controlled state, so every keydown before the POST resolved saw the same non-empty
 *   string. Holding Enter for a second created ~15 identical tasks. The title is cleared before
 *   the await now, and `busy` is a ref rather than state so a burst inside one tick cannot slip
 *   past it — the sibling forms in this codebase (`AddColumnForm.add`, `ColumnEditModal.save`,
 *   `RecordFormModal.submit`) all gate the same way.
 * - **A failure is visible.** Both call sites `void submit()`, so a rejected POST — the 400 from
 *   the `parent_id` guard, a server restarting mid-season-switch — surfaced as nothing at all:
 *   the row simply never appeared. It goes through `useGuardedAction` now, and the typed title is
 *   put back so the user can retry rather than retype.
 */
function useTaskComposer(create: (title: string) => Promise<unknown>, onAdded: () => Promise<void>) {
  const [title, setTitle] = useState('');
  const busy = useRef(false);
  const guard = useGuardedAction();
  const submit = async () => {
    const t = title.trim();
    if (!t || busy.current) return;
    busy.current = true;
    setTitle('');
    try {
      if (await guard('Die Aufgabe konnte nicht angelegt werden.', () => create(t))) await onAdded();
      else setTitle(t);
    } finally {
      busy.current = false;
    }
  };
  return { title, setTitle, submit };
}

/** Inline composer for a subtask, rendered as the last row of its parent's group so that it
 *  extends the group rather than splitting it. `colSpan` covers the data columns only. */
function SubtaskAddRow({
  parentTask,
  colSpan,
  spineColor,
  defaultStatus,
  defaultPriority,
  onAdded,
  onClose,
}: {
  parentTask: Task;
  colSpan: number;
  spineColor: string;
  defaultStatus: string;
  defaultPriority: string;
  onAdded: () => Promise<void>;
  onClose: () => void;
}) {
  // The server puts a subtask on its parent's page and Bereich; `page_id` only satisfies `required`.
  const { title, setTitle, submit } = useTaskComposer(
    (title) =>
      api.tasks.create({
        title,
        parent_id: parentTask.id,
        page_id: parentTask.page_id,
        priority: defaultPriority,
        status: defaultStatus,
      }),
    onAdded,
  );
  const onEnter = onEnterKey(() => void submit());
  return (
    <tr className="border-b border-neutral-200/60" style={{ backgroundImage: CHILD_BAND }}>
      <TreeGutterCell kind="composer" spineColor={spineColor} />
      <td colSpan={colSpan} className="px-3 py-0">
        <div className="flex items-center gap-2">
          <PlusIcon className="h-4 w-4 shrink-0 text-neutral-300" />
          <input
            autoFocus
            className="flex-1 bg-transparent px-1 py-1 text-sm outline-none placeholder:text-neutral-300"
            placeholder="Neue Unteraufgabe … (Enter)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              onEnter(e);
              if (e.key === 'Escape') onClose();
            }}
            onBlur={() => {
              if (!title.trim()) onClose();
            }}
          />
        </div>
      </td>
    </tr>
  );
}
