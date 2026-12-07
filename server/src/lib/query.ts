/**
 * Shared query-param parsing for list endpoints. A malformed filter is a 400, never a silent
 * fallback to *every* row, nor a 500 from a repeated param (`?x=1&x=2` parses to an array) reaching
 * SQLite (SRV-09). The error middleware in index.ts maps HttpError to its status.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * Parse a query param to a number: absent (`undefined`/empty) → `undefined`; an array/object
 * (repeated or nested param) or a non-finite value → 400. A well-behaved integer id passes.
 */
export function numParam(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  if (typeof v !== 'string') throw new HttpError(400, 'Ungültiger Filterparameter');
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, 'Ungültiger Filterparameter');
  return n;
}

const TASK_SCOPES = ['live', 'archive', 'all'] as const;
/** Which slice of the task table a list request wants: the active view, the archive, or both. */
export type TaskScope = (typeof TASK_SCOPES)[number];

/**
 * Parse `?scope=`: absent/empty → `'live'`, an unknown value → 400 — a cast let a typo'd value
 * silently mix archived tasks into the live table (SDL-04).
 */
export function scopeParam(v: unknown): TaskScope {
  if (v == null || v === '') return 'live';
  if (typeof v === 'string' && (TASK_SCOPES as readonly string[]).includes(v)) return v as TaskScope;
  throw new HttpError(400, 'Ungültiger Scope-Parameter');
}

const TASK_ORDERS = ['table', 'due'] as const;
/** Which ordering a list request wants — see TASK_ORDER / TASK_ORDER_DUE in lib/queries.ts. */
export type TaskOrder = (typeof TASK_ORDERS)[number];

/**
 * Parse `?order=`: absent/empty → `'table'`, an unknown value → 400, validated like `scopeParam`
 * because the `'due'` callers (Archiv, Export, Druckbögen) are the ones nobody re-checks.
 */
export function orderParam(v: unknown): TaskOrder {
  if (v == null || v === '') return 'table';
  if (typeof v === 'string' && (TASK_ORDERS as readonly string[]).includes(v)) return v as TaskOrder;
  throw new HttpError(400, 'Ungültiger Order-Parameter');
}

/** `?below=1` (or `true`): the request spans the page's roll-up scope, not only the page. */
export function belowParam(v: unknown): boolean {
  return v === '1' || v === 'true';
}
