import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { XIcon } from './icons';
import { Btn, IconButton } from './ui';
import { RichTextEditor } from './RichTextEditor';
import { contrastText } from '../lib/colors';
import { resizeToDataUrl } from '../lib/image';
import { rovingItem, useRovingFocus } from '../lib/rovingFocus';
import { useErrorToast, useGuardedAction } from '../hooks';

// Viewport-relative, so a large window gets a wider dialog; the rem caps keep fields near their
// labels on a very wide monitor.
const MODAL_WIDTH = {
  md: 'w-[min(34rem,92vw)]',
  lg: 'w-[min(64rem,92vw)]',
  xl: 'w-[min(76rem,92vw)]',
} as const;

/**
 * Nesting depth of the `Modal` a subtree sits in — 0 outside any dialog. Only the topmost layer
 * may act on Escape (TTU-16). Depth, not a mount-order stack: React runs effects child-first and
 * would register a nested dialog before its parent.
 */
const ModalDepthCtx = createContext(0);

/** Depth of every mounted Modal, keyed by instance token. Read at keydown time, not render. */
const openModals = new Map<object, number>();

/**
 * Is any dialog up? For app-global shortcuts like ⌘F/⌘K, which must not move focus behind a
 * backdrop. Reads the same map as Escape and Tab, so „a dialog is open" has one definition.
 */
export function anyModalOpen(): boolean {
  return openModals.size > 0;
}

/**
 * The depth of the topmost open layer — 0 when nothing is open. The one test `Modal`'s Escape and
 * Tab handlers and `AnnouncementOverlay`'s share.
 */
export function topModalDepth(): number {
  let top = 0;
  for (const d of openModals.values()) top = Math.max(top, d);
  return top;
}

/**
 * The depth the announcement overlay registers at (WP-63) — above every `Modal`, because it renders
 * above every Modal and depth decides who owns Escape and Tab; see docs/ARCHITECTURE.md
 * „Announcements: two triggers, one card, inert by default". A fixed number, so `ModalDepthCtx`'s
 * 1, 2, 3 nest normally underneath.
 */
export const ANNOUNCEMENT_DEPTH = 1000;

/**
 * Register a layer as „a dialog is open" at a depth: `Modal` with its nesting depth, the
 * announcement overlay with `ANNOUNCEMENT_DEPTH`. Returns the unregister.
 */
export function registerModalLayer(depth: number): () => void {
  const token = {};
  openModals.set(token, depth);
  return () => {
    openModals.delete(token);
  };
}

const FOCUSABLE = 'a[href], button, input, select, textarea, [contenteditable="true"], [tabindex]';

/**
 * What Tab can reach inside `root`, in DOM order (nothing uses a positive `tabIndex`); shared with
 * the announcement overlay (WP-63), and mirrored by `scripts/check-browser/probes.mjs`.
 * `tabIndex >= 0` drops the rich-text toolbar, `[inert]` the form under „Änderungen verwerfen?",
 * `getClientRects()` what is not shown, and a disabled „Speichern" must go or the cycle wraps early.
 */
export function tabbables(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.hasAttribute('disabled') &&
      !el.closest('[inert]') &&
      el.getClientRects().length > 0,
  );
}

export function Modal({
  title,
  children,
  onClose,
  footer,
  wide,
  size,
  dirty = false,
}: {
  title: ReactNode;
  children: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  /** Deprecated shorthand for size="xl". */
  wide?: boolean;
  /** Modal max-width: md (default), lg, or xl. */
  size?: keyof typeof MODAL_WIDTH;
  /** The form holds unsaved input: the *accidental* exits (backdrop, Escape) confirm first. */
  dirty?: boolean;
}) {
  const width = MODAL_WIDTH[size ?? (wide ? 'xl' : 'md')];
  const depth = useContext(ModalDepthCtx) + 1;
  const [confirming, setConfirming] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  // The opener. A lazy initializer, not an effect: by then a child `autoFocus` or the focus effect
  // below has already moved focus into the card.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  // mousedown and mouseup must both land on the backdrop: a drag out of the dialog's text is a
  // selection, not a dismissal (TTU-17).
  const downOnBackdrop = useRef(false);
  // Read from the (stable) window listener, so it never needs to re-register on a keystroke.
  const dirtyRef = useRef(dirty);
  const confirmingRef = useRef(confirming);
  dirtyRef.current = dirty;
  confirmingRef.current = confirming;

  useEffect(() => registerModalLayer(depth), [depth]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A layer that handled the key for itself (RichTextEditor's link bar and emoji picker)
      // marks it; anything below the topmost dialog stays out of the way entirely.
      if (depth !== topModalDepth()) return;
      if (confirmingRef.current) setConfirming(false); // Escape backs out of the question.
      else if (dirtyRef.current) setConfirming(true);
      else onClose();
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose, depth]);

  /**
   * Tab cycles inside the dialog instead of walking out the back of it. The forward wrap goes to
   * the body's first field, not the ✕, which Shift+Tab still reaches. Only the topmost dialog
   * cycles, and only while focus is in this card or nowhere: `PillSelect`'s menu portals to
   * `document.body` with its own arrow-key contract (RTE-11).
   */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented) return;
      if (depth !== topModalDepth()) return;
      const card = cardRef.current;
      const active = document.activeElement as HTMLElement | null;
      const loose = !active || active === document.body;
      if (!card || (!loose && !card.contains(active))) return;
      const items = tabbables(card);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      // While the confirm question is up the body is `inert`, so this falls back to its buttons.
      const start = tabbables(bodyRef.current)[0] ?? first;
      // Focus dropped to the body (the emoji picker and link bar leave it there, RTE-02): Tab
      // comes back into the dialog.
      if (loose || (e.shiftKey ? active === first : active === last)) {
        e.preventDefault();
        (e.shiftKey ? last : start).focus();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [depth]);

  /**
   * The dialog places focus when it opens — body, then footer, then ✕; never nothing, or the next
   * Enter reopens it from the opener (docs/DECISIONS.md „The dialog layer owns the keyboard", WP-42).
   * A child `autoFocus` overrides: React commits it before any effect, so `contains` sees it.
   */
  useEffect(() => {
    const card = cardRef.current;
    if (card && !card.contains(document.activeElement)) {
      (tabbables(bodyRef.current)[0] ?? tabbables(footerRef.current)[0] ?? tabbables(card)[0])?.focus();
    }
    return () => {
      // Back to the opener only when closing would drop focus: at passive cleanup the card is
      // detached and focus is on <body>; the contains-arm covers a future layout effect. Focus the
      // user moved elsewhere (a `PillSelect` menu, RTE-11) is never stolen; a dead opener is skipped.
      const active = document.activeElement;
      const inCard = cardRef.current !== null && cardRef.current.contains(active);
      if (opener?.isConnected && (inCard || !active || active === document.body)) opener.focus();
    };
  }, [opener]);

  const requestClose = () => {
    if (dirty) setConfirming(true);
    else onClose();
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-black/30 p-4 py-10"
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (downOnBackdrop.current && e.target === e.currentTarget) requestClose();
        downOnBackdrop.current = false;
      }}
    >
      {/* Column layout with a scrolling body: height used to be unbounded and the *overlay*
          scrolled, which pushed a long form's own footer off-screen. py-10 above = 5rem. */}
      <div
        ref={cardRef}
        className={`relative ${width} flex max-h-[calc(100vh-5rem)] flex-col rounded-2xl bg-white text-neutral-800 shadow-xl`}
      >
        {/* `inert` while the question is up, on all three sections: the overlay below covers the
            card but is not a focus trap, so without this the caret stays in the field the user
            was typing in — and „Enter saves" then answered „Änderungen verwerfen?" by saving the
            record the user had just asked to throw away (WP-40). */}
        <div
          inert={confirming}
          className="flex shrink-0 items-center justify-between border-b border-neutral-100 px-5 py-3"
        >
          <h3 className="font-semibold text-neutral-800">{title}</h3>
          {/* ✕ and the footer's Abbrechen are deliberate exits and never confirm. */}
          <IconButton onClick={onClose} title="Schließen" aria-label="Schließen" className="-mr-1">
            <XIcon />
          </IconButton>
        </div>
        {/* Covers the footer too, not just the body. The provider used to wrap `children` alone,
            because that was the only place a nested dialog had ever come from — and a Modal
            opened out of the *footer* (RecordFormModal's `danger` slot, WP-34) then read the
            depth of the layer above this one and registered as this dialog's equal. `Math.max`
            found them tied, both listeners passed the topmost test, and one Escape tore down the
            confirm and the form under it in the same keystroke: exactly TTU-16, one slot over. */}
        <ModalDepthCtx.Provider value={depth}>
          <div ref={bodyRef} inert={confirming} className="flex-1 overflow-y-auto px-5 py-4">
            {children}
          </div>
          {footer && (
            <div
              ref={footerRef}
              inert={confirming}
              className="flex shrink-0 justify-end gap-2 border-t border-neutral-100 px-5 py-3"
            >
              {footer}
            </div>
          )}
        </ModalDepthCtx.Provider>
        {confirming && (
          // Inside the dialog rather than as a nested `Modal`: it must not register a depth of
          // its own, and the form underneath has to stay visible while the user decides.
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-white/80 p-4">
            <div className="w-full max-w-sm rounded-xl bg-white p-4 text-sm shadow-lg ring-1 ring-black/10">
              <p className="text-neutral-700">Änderungen verwerfen?</p>
              <p className="mt-1 text-xs text-neutral-500">
                Die eingegebenen Daten gehen verloren.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                {/* Focused, so the keystroke that reaches the question answers *it* — and the
                    safe answer is the one Enter and Space land on. */}
                <Btn autoFocus onClick={() => setConfirming(false)}>
                  Weiter bearbeiten
                </Btn>
                <Btn variant="danger" onClick={onClose}>
                  Verwerfen
                </Btn>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <label className="mb-1 block text-xs font-medium text-neutral-500">{children}</label>;
}

const inputCls =
  'w-full rounded-lg border border-neutral-300 bg-white px-3 py-1.5 text-sm text-neutral-800 outline-none transition focus:border-neutral-500 focus:ring-2 focus:ring-neutral-900/5';

// Swapped, not appended: two `border-*` utilities resolve by stylesheet order, not class order.
const invalidInputCls = inputCls.replace('border-neutral-300', 'border-red-400');

type Invalidatable = { invalid?: boolean };

export function TextInput({
  invalid,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & Invalidatable) {
  return (
    <input
      {...props}
      aria-invalid={invalid || undefined}
      className={`${invalid ? invalidInputCls : inputCls} ${props.className ?? ''}`}
    />
  );
}

/**
 * Plain multi-line text, for text that leaves the app as text (the feedback note, WP-54) — not
 * `FieldType: 'textarea'`, which is the rich-text editor. `TextInput`'s shell; callers add `rows`.
 */
export function TextArea({
  invalid,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & Invalidatable) {
  return (
    <textarea
      {...props}
      aria-invalid={invalid || undefined}
      className={`${invalid ? invalidInputCls : inputCls} ${props.className ?? ''}`}
    />
  );
}

/**
 * Inputs whose native picker reports `value === ''` while incomplete, so a mid-typing Enter would
 * submit a clear (WP-40).
 */
const NO_ENTER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);

/**
 * „Enter saves" for a single-line input: `onKeyDown={onEnterKey(submit)}`. Per input, never on the
 * dialog or grid — `RichTextEditor` and `PillSelect`/`PillsField` own their Enter (RTE-11). The
 * picker types are excluded here, not at each call site, so no caller can forget them.
 */
export function onEnterKey(run: () => void) {
  return (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || NO_ENTER_TYPES.has(e.currentTarget.type)) return;
    // While an input method is composing, Enter confirms the candidate, not the form.
    if (e.nativeEvent.isComposing) return;
    e.preventDefault();
    run();
  };
}

/**
 * The reason a disabled primary button cannot be clicked, in the footer's left slot — not by the
 * field, which a scrolling body can hide (RTE-10).
 */
export function FooterHint({ children }: { children: ReactNode }) {
  return <p className="mr-auto self-center text-xs text-neutral-500">{children}</p>;
}

export function Select({
  children,
  invalid,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & Invalidatable & { children: ReactNode }) {
  return (
    <select
      {...props}
      aria-invalid={invalid || undefined}
      className={`${invalid ? invalidInputCls : inputCls} ${props.className ?? ''}`}
    >
      {children}
    </select>
  );
}

export type FieldType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'pills'
  | 'color'
  | 'date'
  | 'number'
  | 'email'
  | 'tel'
  | 'image';

/**
 * `type: 'pills'` — a one-click alternative to `'select'` for a short, coloured option list that
 * keeps the colours visible. Clicking the selected pill again clears the field, so no "—" entry.
 */
function PillsField({
  value,
  options,
  onChange,
}: {
  value: string;
  options: NonNullable<FieldDef['options']>;
  onChange: (v: string) => void;
}) {
  const roving = useRovingFocus();
  // One tab stop: the chosen pill carries it, the first one while nothing is chosen.
  const stop = options.some((o) => o.value === value) ? value : options[0]?.value;
  return (
    <div ref={roving.ref} onKeyDown={roving.onKeyDown} className="flex flex-wrap gap-1.5 pt-0.5">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            {...rovingItem(o.value === stop)}
            aria-pressed={on}
            title={on ? `„${o.label}" entfernen` : `„${o.label}" wählen`}
            onClick={() => onChange(on ? '' : o.value)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold transition ${
              on ? 'ring-2 ring-neutral-800' : 'text-neutral-600 ring-1 ring-neutral-300 hover:ring-neutral-500'
            }`}
            style={on && o.color ? { background: o.color, color: contrastText(o.color) } : undefined}
          >
            {/* The swatch carries the colour while the pill is unselected, so the fill can stay
                reserved for "this one is set" — two pastel fills apart is not a legible state. */}
            {!on && (
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: o.color ?? '#e5e5e5' }} />
            )}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** File picker that stores a resized data URL, with a round preview + clear button. */
function ImageField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const report = useErrorToast();
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      onChange(await resizeToDataUrl(file));
    } catch (err) {
      // `accept="image/*"` admits what the browser cannot decode (an iPhone .heic), which
      // otherwise failed silently (CCL-14).
      report(err, 'Bild konnte nicht gelesen werden.');
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };
  return (
    <div className="flex items-center gap-3">
      {value ? (
        <img src={value} alt="" className="h-14 w-14 rounded-full object-cover ring-1 ring-black/10" />
      ) : (
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-neutral-100 text-xl text-neutral-300">
          🎭
        </div>
      )}
      <div className="flex flex-col items-start gap-1">
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => pick(e.target.files?.[0])}
        />
        <Btn variant="subtle" type="button" disabled={busy} onClick={() => inputRef.current?.click()}>
          {busy ? 'Wird verarbeitet…' : value ? 'Bild ändern' : 'Bild wählen'}
        </Btn>
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            className="text-xs text-neutral-400 transition hover:text-red-600"
          >
            Entfernen
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Colour input for `type: 'color'`. `fallback` is the colour an empty field still renders (a
 * project inherits a shade of its artist's), previewed with a dashed border and hint for
 * „inherits" versus „explicitly set".
 */
function ColorField({
  value,
  onChange,
  onEnter,
  fallback,
  hint,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  /** „Enter saves", same as every other text box in the dialog — this one renders its own. */
  onEnter?: () => void;
  fallback?: string;
  hint?: string;
  placeholder?: string;
}) {
  const inherited = !value && !!fallback;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          type="color"
          value={value || fallback || '#888888'}
          onChange={(e) => onChange(e.target.value)}
          className={`h-9 w-12 cursor-pointer rounded border ${
            inherited ? 'border-dashed border-neutral-400' : 'border-neutral-300'
          }`}
        />
        <TextInput
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onEnter && onEnterKey(onEnter)}
          placeholder={(inherited ? fallback : null) ?? placeholder ?? '#RRGGBB'}
        />
      </div>
      {inherited && hint && <p className="text-xs text-neutral-400">{hint}</p>}
      {!inherited && fallback && (
        <button
          type="button"
          onClick={() => onChange('')}
          className="self-start text-xs text-neutral-400 transition hover:text-neutral-700"
        >
          Zurücksetzen
        </button>
      )}
    </div>
  );
}

export interface FieldDef {
  name: string;
  label: string;
  type?: FieldType;
  /** `color` is read by `type: 'pills'` only; `'select'` has no way to render it. */
  options?: Array<{ value: string; label: string; color?: string }>;
  required?: boolean;
  placeholder?: string;
  span2?: boolean;
  /** For `type: 'color'`: the colour that renders when the field is empty. Omit where empty means
   *  „no colour" (contacts, links) or the column is NOT NULL with the grey default (artists). */
  fallback?: string;
  /** Sentence shown under an inherited colour field, explaining where the colour comes from. */
  fallbackHint?: string;
}

type Values = Record<string, string>;

/** Generic create/edit modal driven by field definitions. Values are strings; '' → null on submit. */
export function RecordFormModal({
  title,
  fields,
  initial,
  submitLabel = 'Speichern',
  onSubmit,
  onClose,
  danger,
}: {
  title: ReactNode;
  fields: FieldDef[];
  initial?: object;
  submitLabel?: string;
  onSubmit: (values: Record<string, string | null>) => void | Promise<void>;
  onClose: () => void;
  /**
   * Destructive action for the record being edited, hard left in the footer, away from
   * Abbrechen/Speichern (WP-34). Only the button: its confirmation is the caller's
   * (`DeleteRecordAction` in EntityButtons.tsx opens a nested `Modal`).
   */
  danger?: ReactNode;
}) {
  const initialVals = useMemo(() => {
    const src = initial as Record<string, unknown> | undefined;
    const v: Values = {};
    for (const f of fields) {
      const raw = src?.[f.name];
      v[f.name] = raw == null ? '' : String(raw);
    }
    return v;
  }, [fields, initial]);
  const [vals, setVals] = useState<Values>(initialVals);
  const [busy, setBusy] = useState(false);
  // A ref, not `busy`: Enter reaches `submit` directly, and repeat-key events in one tick all read
  // the same stale state. Every submit Enter can reach carries one (TTU-24).
  const inFlight = useRef(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const guard = useGuardedAction();
  const set = (k: string, val: string) => setVals((s) => ({ ...s, [k]: val }));
  // Compared by content, not identity: several call sites build `fields` per render.
  const dirty = fields.some((f) => (vals[f.name] ?? '') !== (initialVals[f.name] ?? ''));
  // Named in the footer, and a visited empty required field is marked (TTU-27).
  const missing = fields.filter((f) => f.required && !vals[f.name]?.trim());

  const submit = async () => {
    if (missing.length) {
      // Marked here too, not only on blur: Enter comes from a field never left, and a blocked save
      // must change something on screen (TTU-27).
      setTouched((t) => ({ ...t, ...Object.fromEntries(missing.map((f) => [f.name, true])) }));
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    const out: Record<string, string | null> = {};
    for (const f of fields) {
      const v = vals[f.name] ?? '';
      out[f.name] = v.trim() === '' ? null : v;
    }
    try {
      if (await guard(`${submitLabel} fehlgeschlagen.`, () => Promise.resolve(onSubmit(out)))) {
        onClose();
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const invalid = (f: FieldDef) => !!f.required && !vals[f.name]?.trim() && !!touched[f.name];
  const markTouched = (name: string) => setTouched((t) => ({ ...t, [name]: true }));

  return (
    <Modal
      title={title}
      onClose={onClose}
      size="lg"
      dirty={dirty}
      footer={
        <>
          {/* `mr-auto` against the footer's `justify-end`: the destructive action sits at the
              opposite end from Speichern, so the two are never neighbours under the pointer. */}
          {danger && <div className="mr-auto">{danger}</div>}
          {missing.length > 0 && (
            <FooterHint>Bitte ausfüllen: {missing.map((f) => f.label).join(', ')}</FooterHint>
          )}
          <Btn onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" onClick={submit} disabled={busy || missing.length > 0}>
            {submitLabel}
          </Btn>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-x-3 gap-y-3">
        {fields.map((f) => (
          <div
            key={f.name}
            className={
              f.span2 || f.type === 'textarea' || f.type === 'image' ? 'col-span-2' : 'col-span-2 sm:col-span-1'
            }
          >
            <Label>
              {f.label}
              {f.required && <span className="text-red-400"> *</span>}
            </Label>
            {f.type === 'image' ? (
              <ImageField value={vals[f.name] ?? ''} onChange={(v) => set(f.name, v)} />
            ) : f.type === 'textarea' ? (
              <RichTextEditor
                value={vals[f.name] ?? ''}
                onChange={(v) => set(f.name, v)}
                placeholder={f.placeholder}
                className={`${inputCls} min-h-40`}
                // Enter is a paragraph and Tab indents (WP-49), so ⌘↵ is the keyboard route to
                // „Speichern" from a notes field.
                onSubmit={submit}
              />
            ) : f.type === 'select' ? (
              <Select
                value={vals[f.name]}
                invalid={invalid(f)}
                onBlur={() => markTouched(f.name)}
                onChange={(e) => set(f.name, e.target.value)}
              >
                <option value="">—</option>
                {f.options?.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            ) : f.type === 'pills' ? (
              <PillsField
                value={vals[f.name] ?? ''}
                options={f.options ?? []}
                onChange={(v) => set(f.name, v)}
              />
            ) : f.type === 'color' ? (
              <ColorField
                value={vals[f.name] ?? ''}
                onChange={(v) => set(f.name, v)}
                onEnter={submit}
                fallback={f.fallback}
                hint={f.fallbackHint}
                placeholder={f.placeholder}
              />
            ) : (
              <TextInput
                type={f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : f.type === 'email' ? 'email' : f.type === 'tel' ? 'tel' : 'text'}
                value={vals[f.name]}
                invalid={invalid(f)}
                onBlur={() => markTouched(f.name)}
                // `onEnterKey` sits out the picker types itself, so `date` needs no carve-out.
                onKeyDown={onEnterKey(submit)}
                onChange={(e) => set(f.name, e.target.value)}
                placeholder={f.placeholder}
              />
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
