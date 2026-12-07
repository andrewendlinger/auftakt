import { describe, expect, it } from 'vitest';
import type { AcrossResult } from '../api/types';
import { partialNote, registerTransfer, type TransferRun, type TransferUndoDeps, type TransferUndoEntry } from './transferUndo';

const ok = (token: string | null): AcrossResult => ({ id: 1, key: null, created_bereich: null, created_types: [], created_columns: [], token });

function harness(reruns: TransferRun[]) {
  const undone: string[] = [];
  const entries: Array<{ entry: TransferUndoEntry; message: string }> = [];
  const deps: TransferUndoDeps = {
    label: 'Kopieren nach 2027',
    total: 2,
    rerun: async () => reruns.shift()!,
    undoToken: async (t) => void undone.push(t),
    settle: async () => undefined,
    onUndoFailed: () => undefined,
    register: (entry, message) => void entries.push({ entry, message }),
  };
  return { deps, undone, entries };
}

describe('registerTransfer', () => {
  it('undoes newest first and takes the new tokens on a full redo', async () => {
    const h = harness([{ results: [ok('c'), ok('d')] }]);
    registerTransfer(h.deps, ['a', 'b'], '2 Kontakte nach 2027 kopiert');
    const { entry } = h.entries[0]!;
    await entry.revert();
    await entry.apply();
    await entry.revert();
    expect(h.undone).toEqual(['b', 'a', 'd', 'c']);
    expect(h.entries).toHaveLength(1);
  });

  it('keeps what a partial redo did undoable, and says it was partial', async () => {
    const boom = new Error('409');
    const h = harness([{ results: [ok('c')], error: boom }]);
    registerTransfer(h.deps, ['a', 'b'], '2 Kontakte nach 2027 kopiert');
    const first = h.entries[0]!.entry;
    await first.revert();
    await expect(first.apply()).rejects.toBe(boom);
    expect(h.entries).toHaveLength(2);
    expect(h.entries[1]!.message).toBe(`Kopieren nach 2027: ${partialNote(1, 2)}`);
    await h.entries[1]!.entry.revert();
    expect(h.undone).toEqual(['b', 'a', 'c']);
  });

  it('registers nothing more when a redo got nowhere, or only into both seasons', async () => {
    const h = harness([{ results: [], error: new Error('x') }, { results: [ok(null)], sourceError: 'locked' }]);
    registerTransfer(h.deps, ['a'], 'm');
    const e = h.entries[0]!.entry;
    await expect(e.apply()).rejects.toThrow('x');
    await expect(e.apply()).rejects.toThrow('locked');
    expect(h.entries).toHaveLength(1);
  });
});
