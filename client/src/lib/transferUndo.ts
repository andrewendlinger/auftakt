import type { AcrossResult } from '../api/types';

/*
 * The undo entry of a run of transfers, kept apart from React so `check:unit` reaches it. Undo
 * replays the run's tokens newest first; redo runs the requests again and takes their new tokens.
 */

export interface TransferRun {
  results: AcrossResult[];
  /** The request that stopped the run — nothing after it ran. */
  error?: unknown;
  /** A move that reached the target but failed in the source: in both seasons, no token. */
  sourceError?: string;
}

/** `UndoProvider`'s entry, structurally. */
export interface TransferUndoEntry {
  label: string;
  apply: () => Promise<void>;
  revert: () => Promise<void>;
}

export interface TransferUndoDeps {
  label: string;
  /** Requests in a full run. */
  total: number;
  /** The requests again, refreshed after — a redo. */
  rerun: () => Promise<TransferRun>;
  undoToken: (token: string) => Promise<unknown>;
  /** After an undo, whether it went or not. */
  settle: () => Promise<void>;
  /** An undo the server refused: its sentence says why; the stack's own toast only that it failed. */
  onUndoFailed: (err: unknown) => void;
  /** `pushWithToast`. */
  register: (entry: TransferUndoEntry, message: string) => void;
}

export const tokensOf = (results: readonly AcrossResult[]): string[] => results.flatMap((r) => (r.token ? [r.token] : []));

/** „nur 2 von 3 — der Rest ließ sich nicht übertragen" — said wherever a run stopped partway. */
export function partialNote(done: number, total: number): string {
  return `nur ${done} von ${total} — der Rest ließ sich nicht übertragen`;
}

/**
 * Put a run that produced `tokens` on the undo stack. A redo that stops partway cannot keep this
 * entry (the stack drops it with the throw), so what did run gets an entry of its own and stays
 * undoable.
 */
export function registerTransfer(deps: TransferUndoDeps, tokens: readonly string[], message: string): void {
  let current = [...tokens];
  deps.register(
    {
      label: deps.label,
      revert: async () => {
        try {
          for (const t of [...current].reverse()) await deps.undoToken(t);
        } catch (err) {
          deps.onUndoFailed(err);
          throw err;
        } finally {
          await deps.settle();
        }
      },
      apply: async () => {
        const again = await deps.rerun();
        const got = tokensOf(again.results);
        const failure = again.error ?? (again.sourceError !== undefined ? new Error(again.sourceError) : undefined);
        if (failure === undefined) {
          current = got;
          return;
        }
        if (got.length) registerTransfer(deps, got, `${deps.label}: ${partialNote(again.results.length, deps.total)}`);
        throw failure;
      },
    },
    message,
  );
}
