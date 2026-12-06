/**
 * „-->" becomes „→" and „<--" becomes „←" as they are typed, everywhere text is typed: the
 * rich-text editor through an input rule (`RichTextEditor.tsx`), every plain text field through
 * `installTypedArrows`, started once in `main.tsx`.
 *
 * The two halves keep one contract. Only *typing* replaces — a `-->` that arrives by paste, import
 * or restore stays as written — and Backspace straight after the swap gives the typed characters
 * back. The arrows are ordinary characters, so storage, reading view, search and both PDFs need
 * nothing.
 */
export const TYPED_ARROWS = [
  { typed: '-->', arrow: '→' },
  { typed: '<--', arrow: '←' },
] as const;

export type TypedArrow = (typeof TYPED_ARROWS)[number];

/** The arrow `before` — the text in front of the caret — has just been typed into, or `null`. */
export function typedArrowAt(before: string): TypedArrow | null {
  return TYPED_ARROWS.find((a) => before.endsWith(a.typed)) ?? null;
}

type Field = HTMLInputElement | HTMLTextAreaElement;

/**
 * A field a person types words into. `email`, `tel`, `number`, `date` and the rest carry a value
 * rather than prose, and most of them have no caret to read either (`selectionStart` is `null`).
 */
function proseField(target: EventTarget | null): Field | null {
  if (target instanceof HTMLTextAreaElement) return target.readOnly ? null : target;
  if (target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'search')) {
    return target.readOnly ? null : target;
  }
  return null;
}

/**
 * The plain-field half: one listener pair on the document, so no field has to opt in and none
 * added later can be forgotten.
 *
 * The swap goes through `execCommand('insertText')` rather than a `value` assignment. That is the
 * browser's own editing path, so a controlled React input sees an ordinary second `input` event and
 * takes the arrow into its state, and Strg+Z undoes the swap like any keystroke. The listener runs
 * on the document in the bubble phase, i.e. after React has handled the keystroke that completed
 * the sequence.
 *
 * Backspace is caught in the capture phase, before any field's own key handling, and only in the
 * one situation the editor's input rule also undoes: the very next key after a swap, caret still
 * right behind the arrow.
 */
export function installTypedArrows(doc: Document = document): () => void {
  /** The swap just made, so that a Backspace straight after can take it back. */
  let last: { field: Field; at: number; typed: string; arrow: string } | null = null;

  const write = (field: Field, from: number, to: number, text: string) => {
    field.setSelectionRange(from, to);
    // Should the command ever be refused, leave the caret where it was rather than on a selection
    // the next keystroke would type over.
    if (!doc.execCommand('insertText', false, text)) field.setSelectionRange(to, to);
  };

  const onInput = (e: Event) => {
    // Any other edit ends the chance to undo — a paste or a cut from the context menu sends no
    // keydown, and would otherwise leave `last` pointing at text that has since moved.
    last = null;
    // One typed character: not a paste, not a dictated or autocompleted word, not an IME draft.
    if (!(e instanceof InputEvent) || e.inputType !== 'insertText' || e.isComposing || e.data?.length !== 1) return;
    const field = proseField(e.target);
    const at = field?.selectionStart;
    if (!field || at == null || at !== field.selectionEnd) return;
    const hit = typedArrowAt(field.value.slice(0, at));
    if (!hit) return;
    const from = at - hit.typed.length;
    // Synchronously re-enters `onInput` with the arrow as its data, which matches nothing — so
    // `last` is set only after it returns.
    write(field, from, at, hit.arrow);
    last = { field, at: from + hit.arrow.length, typed: hit.typed, arrow: hit.arrow };
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const undo = last;
    last = null;
    if (!undo || e.key !== 'Backspace' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const { field, at, typed, arrow } = undo;
    if (e.target !== field || field.selectionStart !== at || field.selectionEnd !== at) return;
    // …and the arrow is still what the caret stands behind.
    if (field.value.slice(at - arrow.length, at) !== arrow) return;
    e.preventDefault();
    write(field, at - arrow.length, at, typed);
  };

  doc.addEventListener('input', onInput);
  doc.addEventListener('keydown', onKeyDown, true);
  return () => {
    doc.removeEventListener('input', onInput);
    doc.removeEventListener('keydown', onKeyDown, true);
  };
}
