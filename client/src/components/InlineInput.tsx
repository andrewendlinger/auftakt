import { useRef, useState } from 'react';
import { useCommitOnUnmount, useGuardedAction } from '../hooks';

/**
 * What an empty commit means — a parameter, not a default, because all three are in use (RTE-17).
 *
 * - `ignore` — an empty value is a no-op (`EditableText`: a heading may not lose its name).
 * - `clear`  — commits `null` (`EditableFallbackText`: clearing restores the automatic text).
 * - `raw`    — commits `''` verbatim (`EditableLabel`, the task table's text cells: the
 *              consumer turns an empty string back into its own default).
 */
export type EmptyPolicy = 'ignore' | 'clear' | 'raw';

interface Base {
  /** The committed value: the draft's seed, the Escape target and the changed-or-not baseline. */
  value: string;
  /** Leave edit mode. Called when the write lands, on Escape, and on an unchanged commit. */
  onDone: () => void;
  /** `date` renders a native picker and turns on the half-typed guard below. */
  type?: 'text' | 'date';
  className?: string;
  title?: string;
  placeholder?: string;
  /** German, names what failed: „Der Titel konnte nicht gespeichert werden." */
  errorMessage?: string;
  /** Keep the click off a clickable ancestor — headings sit inside clickable cards. */
  stopClicks?: boolean;
}

type Props =
  | (Base & { empty?: 'ignore' | 'raw'; onCommit: (v: string) => void | Promise<void> })
  | (Base & { empty: 'clear'; onCommit: (v: string | null) => void | Promise<void> });

/**
 * The click-to-edit input behind `EditableText`, `EditableFallbackText`, `EditableLabel` and the
 * task table's cells: autofocus, a local draft, commit-if-changed on blur, Enter commits, Escape
 * cancels. Only the input is shared; the display shells differ materially. A rejected write keeps
 * the draft open (RTE-01), and an unmount mid-edit still commits (TTU-38).
 */
export function InlineInput(props: Props) {
  const { value, onDone, type, className = '', title, placeholder, errorMessage, stopClicks } = props;
  const empty: EmptyPolicy = props.empty ?? 'ignore';
  const [text, setText] = useState(value);
  const guard = useGuardedAction();
  // Blur → commit → the shell unmounts us, and the unmount path must not write a second time.
  // Reset on failure so a retry (or the unmount) can still get the text out.
  const settled = useRef(false);
  /**
   * The picker holds digits it does not consider a date yet. A half-typed `type="date"` reports
   * `value === ''`, which every write path would store as a clear (WP-40) — so a half-typed date
   * commits nothing (docs/DECISIONS.md, WP-43). Enter and blur read `validity.badInput` off the
   * element; this ref carries the last reading to the unmount arm, which has none left.
   */
  const incomplete = useRef(false);

  /** The value to write, or `undefined` when there is nothing to commit. */
  const pending = (): string | null | undefined => {
    if (empty === 'raw') return text === value ? undefined : text;
    const trimmed = text.trim();
    if (empty === 'clear') {
      const next = trimmed === '' ? null : text;
      return next === (value.trim() === '' ? null : value) ? undefined : next;
    }
    return trimmed === '' || trimmed === value ? undefined : trimmed;
  };

  const write = async (next: string | null) => {
    const call = props.empty === 'clear' ? props.onCommit(next) : props.onCommit(next as string);
    return guard(errorMessage ?? 'Die Änderung konnte nicht gespeichert werden.', () =>
      Promise.resolve(call),
    );
  };

  const cancel = () => {
    settled.current = true;
    setText(value);
    onDone();
  };

  const commit = async (halfTyped = false) => {
    if (settled.current) return;
    // Leaving a picker mid-date is a cancel, not a clear.
    if (halfTyped) {
      cancel();
      return;
    }
    settled.current = true;
    const next = pending();
    if (next === undefined) {
      onDone();
      return;
    }
    if (await write(next)) onDone();
    else settled.current = false;
  };

  /**
   * The unmount arm writes but never calls `onDone`: StrictMode's mount-time cleanup runs while
   * the editor is open, and an `onDone()` there closed it the instant it appeared. Write-only, the
   * arm is inert when there is nothing to save — the state a spurious cleanup finds.
   */
  useCommitOnUnmount(true, () => {
    if (settled.current || incomplete.current) return;
    const next = pending();
    if (next === undefined) return;
    settled.current = true;
    void write(next);
  });

  return (
    <input
      autoFocus
      type={type}
      className={className}
      value={text}
      title={title}
      placeholder={placeholder}
      onChange={(e) => {
        incomplete.current = e.currentTarget.validity.badInput;
        setText(e.target.value);
      }}
      onClick={stopClicks ? (e) => e.stopPropagation() : undefined}
      onBlur={(e) => void commit(e.currentTarget.validity.badInput)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          // Half-typed: stay open so the date can be finished.
          incomplete.current = e.currentTarget.validity.badInput;
          if (incomplete.current) return;
          (e.target as HTMLInputElement).blur();
        }
        if (e.key === 'Escape') {
          // A `Modal` listens for Escape on window; this keeps it open.
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      }}
    />
  );
}
