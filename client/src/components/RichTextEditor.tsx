import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useEditor, EditorContent, useEditorState, type Editor } from '@tiptap/react';
import { Extension, escapeForRegEx, posToDOMRect, textInputRule } from '@tiptap/core';
import { Placeholder } from '@tiptap/extensions';
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { api } from '../api/client';
import { useErrorToast } from '../hooks';
import { withSeasonPin, type ImageAlign } from '../lib/imageRef';
import { INDENT_UNIT, outdentWidth } from '../lib/indent';
import { resizeTextImage } from '../lib/image';
import { POPOVER_LAYER, useAnchoredPopover } from '../lib/popover';
import { markdownExtensions } from '../lib/richtext';
import { rovingItem, useRovingFocus } from '../lib/rovingFocus';
import { getWindowSeason } from '../lib/season';
import { TEXT_COLORS, textColorClass } from '../lib/textColor';
import { TYPED_ARROWS } from '../lib/typedArrows';
import { isParsableUrl, normalizeUrl } from '../lib/url';
import { EXTERNAL_LINK_CLASS } from './ui';
import { ImageIcon, IndentIcon, LinkIcon, ListIcon, OutdentIcon, QuoteIcon, SmileIcon, TableIcon, TrashIcon } from './icons';

// Loaded on demand so the emoji dataset stays out of the main bundle.
const EmojiPickerLazy = lazy(() => import('./EmojiPickerLazy'));

/**
 * WYSIWYG editor whose value in and out is a Markdown string, so `Markdown.tsx` and stored content
 * are untouched (WP-Q); the dialect is `../lib/richtext.ts`, guarded by
 * `npm run check:markdown`. `onBlur` fires once when focus truly leaves (toolbar, link bar and emoji
 * picker don't count); `onKeyDown` runs before the editor's keymap so callers keep Esc-cancel. Tab
 * indents, and ⌘↵ blurs and then calls `onSubmit` (WP-49).
 */
const DEFAULT_CONTENT =
  'w-full min-h-20 rounded-lg border border-neutral-300 bg-white px-3 py-1.5 text-sm text-neutral-800 outline-none transition focus:border-neutral-500 focus:ring-2 focus:ring-neutral-900/5';

const linkTitleKey = new PluginKey<DecorationSet>('rteLinkTitle');

/** Where a click landed inside a box, in CSS px from its top-left border-box corner (WP-56). */
export type CaretPoint = { x: number; y: number };

/**
 * Read the click that is about to open an editor, so the caret lands where it pointed (WP-56).
 * Relative to the reader's border box, not the viewport: the editor mounts lower (its toolbar), but
 * both surfaces put their text at the same offset inside their box.
 */
export function caretPointIn(
  el: HTMLElement | null,
  e: { clientX: number; clientY: number },
): CaretPoint | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/**
 * Hover a link while editing to see where it goes (WP-29d). A decoration, not a rendered `title=`:
 * the link mark's schema has a real `title`, so an attribute would be read back on paste and stored
 * as `[text](href "href")`. Decorations never reach the document or the clipboard. Not in
 * `lib/richtext.ts`, which holds only what the headless round-trip check serializes.
 */
const LinkHoverTitle = Extension.create({
  name: 'rteLinkTitle',
  addProseMirrorPlugins() {
    const build = (doc: PMNode) => {
      const decos: Decoration[] = [];
      doc.descendants((node, pos) => {
        if (!node.isText) return;
        const href = node.marks.find((m) => m.type.name === 'link')?.attrs.href;
        if (href) decos.push(Decoration.inline(pos, pos + node.nodeSize, { title: href }));
      });
      return DecorationSet.create(doc, decos);
    };
    return [
      new Plugin({
        key: linkTitleKey,
        // Rebuilt only when the document changed, not on every selection update.
        state: {
          init: (_, state) => build(state.doc),
          apply: (tr, old) => (tr.docChanged ? build(tr.doc) : old),
        },
        props: { decorations: (state) => linkTitleKey.getState(state) },
      }),
    ];
  },
});

/**
 * Indent the text blocks the selection touches, or give one unit back. List items and table cells
 * are skipped: their containers indent them, and characters inside would fight that.
 */
function shiftBlocks(editor: Editor, dir: 1 | -1): boolean {
  return editor.commands.command(({ state, tr, dispatch }) => {
    const { from, to } = state.selection;
    const targets: { pos: number; text: string }[] = [];
    state.doc.nodesBetween(from, to, (node, pos, parent) => {
      if (!node.isTextblock) return true;
      const container = parent?.type.name;
      if (container !== 'listItem' && container !== 'tableCell' && container !== 'tableHeader') {
        targets.push({ pos, text: node.textBetween(0, Math.min(node.content.size, INDENT_UNIT.length)) });
      }
      return false; // a textblock's children are text — nothing below it to visit
    });
    const edits = targets
      .map(({ pos, text }) => ({ pos, width: dir === 1 ? 0 : outdentWidth(text) }))
      .filter(({ width }) => dir === 1 || width > 0);
    if (!edits.length) return false;
    if (dispatch) {
      // Back to front: an edit at the top of the document would move every position below it.
      for (const { pos, width } of edits.reverse()) {
        if (dir === 1) tr.insert(pos + 1, state.schema.text(INDENT_UNIT));
        else tr.delete(pos + 1, pos + 1 + width);
      }
    }
    return true;
  });
}

/**
 * Tab: nest a list item where that applies, indent the block where not (WP-49). The keyboard never
 * reaches the list branch (`ListItem`'s keymap ranks higher); the toolbar's „Einrücken" does.
 */
function indent(editor: Editor): boolean {
  return editor.chain().focus().sinkListItem('listItem').run() || shiftBlocks(editor, 1);
}

function outdent(editor: Editor): boolean {
  return editor.chain().focus().liftListItem('listItem').run() || shiftBlocks(editor, -1);
}

/**
 * Tab indents, Shift-Tab outdents, and neither moves focus (WP-49). `priority: 50` lets `ListItem`'s
 * and `Table`'s Tab go first. Both return `true` regardless: a Tab handed to the browser moves focus
 * out of the note; ⌘↵ is the keyboard way out. A keymap is not dialect, so not in `lib/richtext.ts`.
 */
const Indent = Extension.create({
  name: 'rteIndent',
  priority: 50,
  addKeyboardShortcuts() {
    return {
      Tab: () => {
        indent(this.editor);
        return true;
      },
      'Shift-Tab': () => {
        outdent(this.editor);
        return true;
      },
    };
  },
});

/**
 * „-->" → „→" and „<--" → „←" while typing — the editor's half of `lib/typedArrows.ts`, which holds
 * the list and the contract. Backspace right after is TipTap's `undoInputRule`. Not dialect either.
 */
const Arrows = Extension.create({
  name: 'rteArrows',
  addInputRules() {
    return TYPED_ARROWS.map(({ typed, arrow }) =>
      textInputRule({ find: new RegExp(`${escapeForRegEx(typed)}$`), replace: arrow }),
    );
  },
});

/** The event ⌘⇧F fires on the editor's own DOM node; `TextColorPicker` is what listens. */
const TEXT_COLOR_EVENT = 'auftakt:schriftfarbe';

/** The same chord as the keymap's `Mod-Shift-f`, for the one place React has to recognise it. */
const isTextColorShortcut = (e: ReactKeyboardEvent) =>
  (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f';

/**
 * The shortcut as the tooltip spells it, per platform: from the bridge in the packaged app, from the
 * user agent on the browser dev server, which has no bridge.
 */
const TEXT_COLOR_HINT =
  (window.auftakt?.platform ?? (navigator.userAgent.includes('Mac') ? 'darwin' : '')) === 'darwin'
    ? '⌘⇧F'
    : 'Strg+Umschalt+F';

/**
 * ⌘⇧F opens the colour picker (WP-62). Every `Btn` is `tabIndex={-1}` (WP-43), defensible only
 * because each has another way in; a popover has no natural key, so it gets this one, and the picker
 * then takes focus into its grid. A DOM event on `view.dom` rather than a callback, because the
 * extension list is frozen at construction (RTE-19). The chord is free in TipTap and Chromium, and
 * the app's only accelerator is ⌘N (`electron/menu.ts`).
 */
const TextColorShortcut = Extension.create({
  name: 'rteTextColor',
  addKeyboardShortcuts() {
    return {
      'Mod-Shift-f': () => {
        this.editor.view.dom.dispatchEvent(new CustomEvent(TEXT_COLOR_EVENT));
        return true;
      },
    };
  },
});

export function RichTextEditor({
  value,
  onChange,
  className = DEFAULT_CONTENT,
  autoFocus,
  onBlur,
  onKeyDown,
  onSubmit,
  placeholder,
  compact = false,
  images = false,
  caretAt,
}: {
  value: string;
  onChange: (v: string) => void;
  className?: string;
  autoFocus?: boolean;
  /** Commit-on-blur. May be async — the editor fires it once and owns nothing after that, so
   *  the callee has to catch its own failure (see `InlineNotes.commit`). */
  onBlur?: () => void | Promise<void>;
  onKeyDown?: (e: KeyboardEvent) => void;
  /**
   * ⌘/Strg+↵, after the editor has blurred (WP-49) — the only keyboard way to „Speichern", since
   * Enter is a paragraph and Tab indents. Blur-committing callers need nothing else; only the
   * dialogs pass this.
   */
  onSubmit?: () => void;
  placeholder?: string;
  /**
   * Small surface (a table cell, a one-line note): trimmed toolbar, compact paragraph spacing. The
   * read-mode `Markdown` on the same surface needs the matching `roomy`, or the text reflows on save.
   */
  compact?: boolean;
  /**
   * Offer „Bild einfügen" (WP-37). Off by default, deliberately: the bytes go into the season
   * database, so the button belongs only where the text lives there too — not in `LandingCards`,
   * whose notes are in the cross-season `seasons.json`. The dialect round-trips images regardless.
   */
  images?: boolean;
  /**
   * Where the click that opened this editor landed, from `caretPointIn` (WP-56). Only with
   * `autoFocus`, for a caller that mounts the editor in place of a reading view; read once, at
   * construction. Without it the editor focuses the end of the text.
   */
  caretAt?: CaretPoint | null;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const showError = useErrorToast();
  // Keep the latest callbacks reachable from the editor's (stable) event hooks.
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onKeyDownRef = useRef(onKeyDown);
  const onSubmitRef = useRef(onSubmit);
  onChangeRef.current = onChange;
  onBlurRef.current = onBlur;
  onKeyDownRef.current = onKeyDown;
  onSubmitRef.current = onSubmit;
  // The last Markdown we emitted, so an echoed `value` prop doesn't reset the doc mid-typing.
  const lastEmitted = useRef(value);
  // Suppress the blur TipTap fires while destroying the view: blur-committing callers set
  // `editing=false` on Esc to *cancel*, and the unmount must not commit the draft. This
  // layout-effect cleanup runs before useEditor's destroy.
  const alive = useRef(true);
  // `useEditor` freezes its extensions at construction (deps default to `[]`; `setOptions` never
  // rebuilds them), so the placeholder is read through a ref instead of re-creating the editor
  // (RTE-19).
  const placeholderRef = useRef(placeholder);
  placeholderRef.current = placeholder;
  // Frozen too: it describes this mount, and a later render must not move a caret the user placed.
  const openedAt = useRef(caretAt ?? null);
  // One commit per departure, whichever path notices it first (see the effect below).
  const blurFired = useRef(false);
  /**
   * „Bild einfügen" opens a native file panel, which is not a departure (WP-37): it takes focus from
   * the whole window, so ProseMirror's `onBlur` fires with `relatedTarget: null`, and `InlineNotes`
   * would unmount the editor behind the panel. Cleared by the input's `change` or `cancel`.
   */
  const pickingImage = useRef(false);
  const fireBlur = () => {
    if (pickingImage.current || blurFired.current || !onBlurRef.current) return;
    blurFired.current = true;
    void onBlurRef.current();
  };
  useLayoutEffect(() => {
    // Re-arm on (re)mount — StrictMode runs setup→cleanup→setup, so a cleanup-only ref would
    // stay stuck `false` and silently swallow every real blur-commit.
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const editor = useEditor({
    extensions: [
      // `resolveSrc` is display-only: the season pin lets the header-less <img> request reach the
      // right database, and the node's `parseHTML` strips it again.
      ...markdownExtensions({
        linkClass: EXTERNAL_LINK_CLASS,
        resolveSrc: (src) => withSeasonPin(src, getWindowSeason()),
      }),
      Placeholder.configure({ placeholder: () => placeholderRef.current ?? '' }),
      LinkHoverTitle,
      Indent,
      TextColorShortcut,
      Arrows,
    ],
    content: value,
    contentType: 'markdown',
    // End of the text only when there is no click to honour: TipTap's autofocus runs from a
    // `setTimeout(0)` after every effect and would drag the caret back to the end (WP-56).
    autofocus: autoFocus && !openedAt.current ? 'end' : false,
    editorProps: {
      attributes: { class: `prose-md ${compact ? '' : 'prose-md--roomy '}rte-content ${className}` },
      // ProseMirror-level: the caller peeks first; if it preventDefaults (Esc) we tell
      // ProseMirror we handled the key so its keymap doesn't also act.
      handleKeyDown: (view, event) => {
        onKeyDownRef.current?.(event);
        if (event.defaultPrevented) return true;
        // ⌘↵: blur first, so a blur-committing caller has stored the draft before `onSubmit`
        // closes the dialog. Not while an input method is composing (`onEnterKey`).
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
          event.preventDefault();
          view.dom.blur();
          onSubmitRef.current?.();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor }) => {
      const md = editor.getMarkdown();
      lastEmitted.current = md;
      onChangeRef.current(md);
    },
    // Focus moving into our own toolbar / link bar / emoji picker is not "left the editor",
    // and neither is the view being torn down on unmount (see `alive`).
    onBlur: ({ event }) => {
      if (!alive.current) return;
      if (rootRef.current?.contains(event.relatedTarget as Node | null)) return;
      fireBlur();
    },
  });

  /**
   * Put the caret where the user clicked (WP-56). The point arrives box-relative (`caretPointIn`)
   * and both surfaces share border, padding and width, so the text wraps identically and one
   * translation suffices. A layout effect, so the first painted frame is right; `TextSelection.near`
   * because a click can land between blocks; no hit (below the last line) falls back to the end.
   */
  useLayoutEffect(() => {
    const at = openedAt.current;
    // Without `autoFocus`, a click point alone must not steal focus on mount.
    if (!editor || !at || !autoFocus) return;
    const { view } = editor;
    const box = view.dom.getBoundingClientRect();
    const hit = view.posAtCoords({ left: box.left + at.x, top: box.top + at.y });
    const end = view.state.doc.content.size;
    const pos = hit ? Math.min(Math.max(hit.pos, 0), end) : end;
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))));
    view.focus();
  }, [editor]);

  /**
   * Commit-on-blur fallback for what ProseMirror cannot see (RTE-02): from the link field or the
   * emoji search (inside `rootRef`, so skipped), leaving moves focus off *that* element, not the
   * view, and the save was silently dropped. `focusin` catches focus landing outside; capture-phase
   * `pointerdown` a click on something unfocusable. `blurFired` makes the three paths one commit,
   * and re-arms when focus comes back.
   */
  useEffect(() => {
    const outside = (target: EventTarget | null) =>
      !!rootRef.current && !rootRef.current.contains(target as Node | null);
    const onFocusIn = (e: FocusEvent) => {
      if (outside(e.target)) fireBlur();
      else blurFired.current = false;
    };
    const onPointerDown = (e: Event) => {
      if (outside(e.target)) fireBlur();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
    // Reads only refs, so it registers once and never needs to re-bind.
  }, []);

  /**
   * Re-arm commit-on-blur when the file panel is cancelled — otherwise the note would stop saving on
   * blur. Native, because `cancel` on `<input type="file">` is not a React event.
   */
  useEffect(() => {
    const input = fileRef.current;
    if (!input) return;
    const rearm = () => {
      pickingImage.current = false;
    };
    input.addEventListener('cancel', rearm);
    return () => input.removeEventListener('cancel', rearm);
  }, [images]);

  // The placeholder decoration is only recomputed when the editor state moves, so nudge it
  // when the prop changes; without this the ref above would be read once and never again.
  useEffect(() => {
    if (!editor) return;
    editor.view.dispatch(editor.state.tr);
  }, [placeholder, editor]);

  // Reflect an *external* value change (undo, a form reset) without clobbering the caret on
  // our own echo. Skip when the incoming Markdown already matches what we emitted or hold.
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmitted.current) return;
    if (value === editor.getMarkdown()) return;
    lastEmitted.current = value;
    editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false });
  }, [value, editor]);

  /**
   * Resize, store, insert (WP-37). The button disables itself while `uploading`, as `ImageField`
   * does, so the ordinary path cannot race a blur-commit. `image/*` admits formats the browser cannot
   * decode (the iPhone `.heic`, CCL-14), so decode and upload both report through the error toast.
   */
  const insertImageFile = async (file: File) => {
    setUploading(true);
    try {
      const resized = await resizeTextImage(file);
      const stored = await api.uploadImage({
        data: resized.dataUrl,
        name: file.name,
        width: resized.width,
        height: resized.height,
      });
      // `InlineNotes` may have unmounted the editor on a blur during the upload; dispatching into
      // the destroyed instance would throw, and the catch would report bytes the server did store
      // (IMG-03). The row stays a harmless orphan; not inserting is what the blur asked for.
      if (!editor || editor.isDestroyed) return;
      editor
        .chain()
        .focus()
        // The server's URL verbatim — season-free, so it survives a season copy. Starts at
        // „Mittel" unless naturally smaller: a width attribute upscales, so a small logo stays
        // natural (null, the „Original" preset).
        .insertContent({
          type: 'image',
          attrs: {
            src: stored.url,
            alt: file.name,
            width: resized.width > IMAGE_WIDTHS.mittel ? IMAGE_WIDTHS.mittel : null,
          },
        })
        .run();
    } catch (err) {
      showError(err, 'Bild konnte nicht gespeichert werden.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div ref={rootRef} className="rte-root">
      {editor && (
        <Toolbar
          editor={editor}
          compact={compact}
          onImage={
            images
              ? () => {
                  // Set *before* the click: the panel opens synchronously and the window's blur
                  // arrives before any of our handlers do.
                  pickingImage.current = true;
                  fileRef.current?.click();
                }
              : undefined
          }
          imageBusy={uploading}
        />
      )}
      {/* Inside `rootRef` on purpose. The blur guard below fires `fireBlur()` on any `focusin` or
          capture-phase `pointerdown` *outside* the root, and opening a file dialog moves focus —
          mounted anywhere else, picking an image would commit the note mid-insert (RTE-02). */}
      {images && (
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            pickingImage.current = false;
            const file = e.target.files?.[0];
            // Cleared before the await, so picking the same file twice in a row still fires.
            e.target.value = '';
            if (file) void insertImageFile(file);
          }}
        />
      )}
      <EditorContent editor={editor} />
      {/* Below the text, not above it: this strip appears and disappears as the caret enters and
          leaves a table, and above the editor that would shove the paragraph being edited up and
          down by a row's height every time. Shown even when `compact`, because a table stored in
          a note can be opened in a cell editor and these are the only controls that can fix it. */}
      {editor && <TableBar editor={editor} />}
      {/* Same reasoning, for a selected image — and not gated on `images`: inserting is limited
          to the season-safe fields, but an image round-trips through every editor, so wherever
          one can legitimately sit it can also be re-sized. */}
      {editor && <ImageBar editor={editor} />}
    </div>
  );
}

// --- toolbar --------------------------------------------------------------------------------

/** Where the link fields open: beside the button that asked for them. */
type LinkPlace = 'toolbar' | 'bubble';

/**
 * A selection the floating bar can format: a range with text in it. Not a caret, and not an
 * image's node selection, which `ImageBar` answers.
 */
function formattableRange(state: EditorState): boolean {
  const { selection, doc } = state;
  if (selection.empty || selection instanceof NodeSelection) return false;
  return doc.textBetween(selection.from, selection.to).length > 0;
}

function Toolbar({
  editor,
  compact,
  onImage,
  imageBusy,
}: {
  editor: Editor;
  compact: boolean;
  /** Present only where images belong — see `RichTextEditor`'s `images` prop. */
  onImage?: () => void;
  imageBusy?: boolean;
}) {
  // `origin` is the text the bar opened with, so `insertLink` can tell an address change from a
  // label change. `setLink` is this state setter, not TipTap's command of that name.
  const [link, setLink] = useState<{
    text: string;
    url: string;
    origin: string;
    existing: boolean;
    place: LinkPlace;
  } | null>(null);
  const [emoji, setEmoji] = useState(false);
  /** The mouse is held down in the text: a selection is being drawn, and the bubble waits for it. */
  const [pressing, setPressing] = useState(false);
  /** Focus is inside the bubble — its link fields, or its palette opened from the keyboard. */
  const [focusInBubble, setFocusInBubble] = useState(false);
  /** The bubble steps aside rather than cover this row. */
  const rowRef = useRef<HTMLDivElement>(null);

  // Re-render the toolbar on selection/content change so active states stay in sync.
  const active = useEditorState({
    editor,
    selector: ({ editor }) => ({
      bold: editor.isActive('bold'),
      italic: editor.isActive('italic'),
      underline: editor.isActive('underline'),
      strike: editor.isActive('strike'),
      bullet: editor.isActive('bulletList'),
      ordered: editor.isActive('orderedList'),
      h1: editor.isActive('heading', { level: 1 }),
      h2: editor.isActive('heading', { level: 2 }),
      h3: editor.isActive('heading', { level: 3 }),
      quote: editor.isActive('blockquote'),
      link: editor.isActive('link'),
      // The id, not a boolean: the trigger shows the colour the caret is in, and the menu marks it.
      textColor: (editor.getAttributes('textColor').color as string | undefined) ?? null,
      range: formattableRange(editor.state),
      // TipTap dispatches a transaction on focus and blur, so this selector sees both.
      focused: editor.isFocused,
    }),
  });

  /**
   * The bubble is up while text is selected and the user is working with it: the caret is in the
   * text, or focus went into the bubble itself. Focus in the toolbar's own link fields or the
   * emoji search is neither, so the bubble gives way to them.
   */
  const bubble =
    !!active?.range && !pressing && (!!active.focused || focusInBubble || link?.place === 'bubble');

  useEffect(() => {
    const dom = editor.view.dom;
    const down = (e: MouseEvent) => {
      if (e.button === 0) setPressing(true);
    };
    const up = () => setPressing(false);
    // On `window`: a selection drawn past the editor's edge is released somewhere else. And a
    // dragged text ends in `dragend`, never `mouseup`.
    const ends = ['mouseup', 'dragend', 'blur'] as const;
    dom.addEventListener('mousedown', down);
    for (const e of ends) window.addEventListener(e, up);
    return () => {
      dom.removeEventListener('mousedown', down);
      for (const e of ends) window.removeEventListener(e, up);
    };
  }, [editor]);

  // A bubble that went away takes its link fields with it, and forgets that it held focus: the
  // element that had it is gone, and no `blur` reports that.
  useEffect(() => {
    if (bubble) return;
    setFocusInBubble(false);
    setLink((l) => (l?.place === 'bubble' ? null : l));
  }, [bubble]);

  const chain = () => editor.chain().focus();

  /**
   * Open the fields on the link the caret is in (WP-29c). The selection is first extended over the
   * whole mark, so editing and inserting both act on exactly the link rather than adding a second.
   */
  const openLink = (place: LinkPlace) => {
    setEmoji(false);
    if (editor.isActive('link')) chain().extendMarkRange('link').run();
    const { from, to } = editor.state.selection;
    const selected = editor.state.doc.textBetween(from, to, ' ');
    const href = (editor.getAttributes('link').href as string | undefined) ?? '';
    const text = selected.includes('\n') ? '' : selected;
    setLink({ text, url: href, origin: text, existing: !!href, place });
  };
  const insertLink = () => {
    if (!link) return;
    // A schemeless `www.beispiel.de` would render as a link and fail `new URL()` on every click:
    // normalise on write (RTE-09).
    if (!isParsableUrl(link.url)) return;
    const url = normalizeUrl(link.url);
    const text = link.text.trim() || url;
    if (text !== '' && text === link.origin) {
      // Label untouched: re-mark the range rather than replace it (one flat text node), so the
      // bold in `[**fett**](…)` survives. `title: null` because `setMark` merges, and an old
      // title must not stick to a new address.
      chain().setMark('link', { href: url, title: null }).run();
    } else {
      chain()
        .insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href: url } }] })
        .run();
    }
    setLink(null);
  };
  /** `unsetLink` extends an empty selection over the mark itself, so a caret inside is enough. */
  const removeLink = () => {
    chain().unsetLink().run();
    setLink(null);
  };

  const insertEmoji = (ch: string) => {
    chain().insertContent(ch).run();
    setEmoji(false);
  };
  /**
   * Dismiss an overlay and put the caret back (`chain()` focuses); left on `document.body`, the
   * editor could not re-arm its blur-commit (RTE-02).
   */
  const closeEmoji = () => {
    setEmoji(false);
    chain().run();
  };
  const closeLink = () => {
    setLink(null);
    chain().run();
  };

  const linkBar = link && (
    <LinkBar
      text={link.text}
      url={link.url}
      onText={(text) => setLink({ ...link, text })}
      onUrl={(url) => setLink({ ...link, url })}
      onInsert={insertLink}
      onCancel={closeLink}
      onRemove={link.existing ? removeLink : undefined}
    />
  );
  const linkBtn = (place: LinkPlace) => (
    <Btn title={active?.link ? 'Link bearbeiten' : 'Link einfügen'} on={active?.link} onClick={() => openLink(place)}>
      <LinkIcon className="h-4 w-4" />
    </Btn>
  );

  return (
    <div className="mb-1">
      <div ref={rowRef} data-rte-toolbar onMouseDown={keepCaret} className="flex flex-wrap items-center gap-0.5">
        <MarkButtons editor={editor} active={active} />
        {/* Beside B/I/U/S and not behind the `compact` gate: a colour is inline formatting like
            those four, not a document-sized construct like a table or an image. ⌘⇧F goes to the
            bubble's picker while there is one, the one beside the text. */}
        <TextColorPicker editor={editor} color={active?.textColor ?? null} shortcut={!bubble} />
        <Sep />
        <Btn title="Aufzählung" on={active?.bullet} onClick={() => chain().toggleBulletList().run()}>
          <ListIcon className="h-4 w-4" />
        </Btn>
        {!compact && (
          <>
            <Btn title="Nummerierte Liste" on={active?.ordered} onClick={() => chain().toggleOrderedList().run()}>
              <span className="text-[11px] font-semibold">1.</span>
            </Btn>
            <Btn title="Einrücken" onClick={() => indent(editor)}>
              <IndentIcon className="h-4 w-4" />
            </Btn>
            <Btn title="Ausrücken" onClick={() => outdent(editor)}>
              <OutdentIcon className="h-4 w-4" />
            </Btn>
          </>
        )}
        {linkBtn('toolbar')}
        {!compact && (
          <>
            <Sep />
            <Btn title="Überschrift 1" on={active?.h1} onClick={() => chain().toggleHeading({ level: 1 }).run()}>
              <span className="text-[11px] font-semibold">H1</span>
            </Btn>
            <Btn title="Überschrift 2" on={active?.h2} onClick={() => chain().toggleHeading({ level: 2 }).run()}>
              <span className="text-[11px] font-semibold">H2</span>
            </Btn>
            <Btn title="Überschrift 3" on={active?.h3} onClick={() => chain().toggleHeading({ level: 3 }).run()}>
              <span className="text-[11px] font-semibold">H3</span>
            </Btn>
            <Btn title="Zitat" on={active?.quote} onClick={() => chain().toggleBlockquote().run()}>
              <QuoteIcon className="h-4 w-4" />
            </Btn>
            <Btn
              title="Tabelle einfügen"
              onClick={() => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
            >
              <TableIcon className="h-4 w-4" />
            </Btn>
            {/* Document-sized, so it sits behind the same `compact` gate as tables and headings:
                a one-line task-comment cell is not where a Saalplan goes. */}
            {onImage && (
              <Btn
                title={imageBusy ? 'Bild wird gespeichert…' : 'Bild einfügen'}
                onClick={onImage}
                disabled={imageBusy}
              >
                <ImageIcon className="h-4 w-4" />
              </Btn>
            )}
          </>
        )}
        <Sep />
        <Btn
          title="Emoji"
          on={emoji}
          onClick={() => {
            setLink(null);
            if (emoji) closeEmoji();
            else setEmoji(true);
          }}
        >
          <SmileIcon className="h-4 w-4" />
        </Btn>
      </div>

      {link?.place === 'toolbar' && linkBar}

      {emoji && (
        // Inside rootRef so the blur guard treats picker focus as "still in the editor", and
        // absolutely positioned so WP-K's scrolling dialog body doesn't reflow around it.
        <div className="relative">
          <div
            className={`absolute left-0 ${POPOVER_LAYER} mt-1`}
            // Only `input` is exempt: focusable emoji buttons would open a new blur-commit path.
            onMouseDown={keepCaret}
            // LinkBar's guard: the picker autofocuses its own search, so Escape skips the editor's
            // `handleKeyDown` and would reach Modal's window listener, closing the dialog (RTE-05).
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              closeEmoji();
            }}
          >
            <Suspense fallback={<div className="rounded-lg bg-neutral-100 p-3 text-xs text-neutral-400">Emoji lädt…</div>}>
              <EmojiPickerLazy onPick={insertEmoji} />
            </Suspense>
          </div>
        </div>
      )}

      {bubble && (
        <SelectionBubble editor={editor} avoid={rowRef} onFocusInside={setFocusInBubble}>
          <div className="flex items-center gap-0.5">
            <MarkButtons editor={editor} active={active} />
            <TextColorPicker editor={editor} color={active?.textColor ?? null} />
            {linkBtn('bubble')}
          </div>
          {/* A width of its own: the fields are `flex-1` and would shrink to nothing in a box
              that is only as wide as its buttons. */}
          {link?.place === 'bubble' && <div className="w-[26rem] max-w-[calc(100vw-2rem)]">{linkBar}</div>}
        </SelectionBubble>
      )}
    </div>
  );
}

/** B/I/U/S — the first four of the toolbar, and of the bubble over a selection. */
function MarkButtons({
  editor,
  active,
}: {
  editor: Editor;
  active: { bold: boolean; italic: boolean; underline: boolean; strike: boolean } | undefined;
}) {
  const chain = () => editor.chain().focus();
  return (
    <>
      <Btn title="Fett" on={active?.bold} onClick={() => chain().toggleBold().run()}>
        <span className="font-bold">B</span>
      </Btn>
      <Btn title="Kursiv" on={active?.italic} onClick={() => chain().toggleItalic().run()}>
        <span className="italic">I</span>
      </Btn>
      <Btn title="Unterstrichen" on={active?.underline} onClick={() => chain().toggleUnderline().run()}>
        <span className="underline">U</span>
      </Btn>
      {/* `~~…~~` in the stored Markdown — the dialect has always read and written it (StarterKit's
          strike, ⌘⇧S), only the button was missing. */}
      <Btn title="Durchgestrichen" on={active?.strike} onClick={() => chain().toggleStrike().run()}>
        <span className="line-through">S</span>
      </Btn>
    </>
  );
}

/** Space kept between the bubble and the selection, and between the bubble and the window's edge. */
const BUBBLE_GAP = 8;

/**
 * The band of the window in which `el` can be seen: the viewport, cut by every ancestor that clips
 * — a dialog's scrolling body, a Bereich with a fixed height. Vertical only; the bubble is clamped
 * into the window sideways anyway.
 */
function visibleBand(el: HTMLElement): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let p: HTMLElement | null = el; p; p = p.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(p);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const r = p.getBoundingClientRect();
    top = Math.max(top, r.top);
    bottom = Math.min(bottom, r.bottom);
  }
  return { top, bottom };
}

/**
 * Centre the bubble over the selection; below it when above would leave the window or cover the
 * toolbar (the first line of a one-line comment sits right under it). A selection taller than what
 * is visible of it is anchored at its moving end, where the mouse or the arrow keys stopped.
 * Hidden, not closed, while that anchor is scrolled out of sight.
 */
function placeBubble(el: HTMLElement, view: EditorView, avoid: HTMLElement | null) {
  const { from, to, head } = view.state.selection;
  const band = visibleBand(view.dom);
  const range = posToDOMRect(view, from, to);
  const anchor = range.top >= band.top && range.bottom <= band.bottom ? range : posToDOMRect(view, head, head);
  if (anchor.bottom < band.top || anchor.top > band.bottom) {
    el.style.visibility = 'hidden';
    return;
  }
  const { width, height } = el.getBoundingClientRect();
  const maxLeft = document.documentElement.clientWidth - BUBBLE_GAP - width;
  const left = Math.max(BUBBLE_GAP, Math.min(anchor.left + anchor.width / 2 - width / 2, maxLeft));
  const bar = avoid?.getBoundingClientRect();
  const free = (top: number) =>
    top >= BUBBLE_GAP &&
    top + height <= window.innerHeight - BUBBLE_GAP &&
    !(bar && top < bar.bottom && top + height > bar.top && left < bar.right && left + width > bar.left);
  const above = anchor.top - BUBBLE_GAP - height;
  const below = anchor.bottom + BUBBLE_GAP;
  const top = free(above)
    ? above
    : free(below)
      ? below
      : Math.max(BUBBLE_GAP, Math.min(above, window.innerHeight - BUBBLE_GAP - height));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  el.style.visibility = 'visible';
}

/**
 * The inline marks again, floating over the selection, so a word deep in a long note is formatted
 * where it stands rather than from the toolbar scrolled out of sight above it. `Toolbar` decides
 * when it shows and owns the state both bars share; this only places it.
 *
 * `fixed` but not portalled, for `TextColorPicker`'s reason: anything under `document.body` is
 * outside `rootRef`, and a click there commits the note (RTE-02). And never moved by `transform`,
 * which would make this box the containing block of the palette inside, itself `fixed`.
 */
function SelectionBubble({
  editor,
  avoid,
  onFocusInside,
  children,
}: {
  editor: Editor;
  avoid: React.RefObject<HTMLElement | null>;
  onFocusInside: (inside: boolean) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const place = useCallback(() => {
    if (ref.current && !editor.isDestroyed) placeBubble(ref.current, editor.view, avoid.current);
  }, [editor, avoid]);

  // Measured, not assumed: the link fields change the bubble's size, so every render re-places it,
  // before it is painted.
  useLayoutEffect(() => {
    place();
  });

  // A new selection need not re-render anything (the same marks on another word), so the editor's
  // transactions move the bubble directly; ProseMirror has drawn the new state by then.
  useEffect(() => {
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    editor.on('transaction', place);
    // Capture: the text may scroll inside a dialog body or a Bereich, and `scroll` does not bubble.
    window.addEventListener('scroll', later, true);
    window.addEventListener('resize', later);
    return () => {
      cancelAnimationFrame(frame);
      editor.off('transaction', place);
      window.removeEventListener('scroll', later, true);
      window.removeEventListener('resize', later);
    };
  }, [editor, place]);

  return (
    <div
      ref={ref}
      data-rte-bubble
      onMouseDown={keepCaret}
      onFocus={() => onFocusInside(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusInside(false);
      }}
      className={`fixed ${POPOVER_LAYER} rounded-xl bg-white p-1 shadow-lg ring-1 ring-black/10`}
    >
      {children}
    </div>
  );
}

/**
 * „Schriftfarbe" — a closed palette, applied as a mark (WP-62). `ColorSwatchPicker`'s mechanism
 * (anchored popover, roving grid, tab stop on the current value) with `lib/textColor.ts`'s colours.
 * Each swatch is a chip painted `bg-current` under the very class it writes, so no hex leaves
 * `index.css` — a fill, not an „A": a glyph inks ~6 % of its cell, too little to tell the eight
 * apart (WP-74). No „eigene Farbe": a free colour could only be a `style`, which the dialect refuses.
 *
 * Positioned `fixed` but *not* portalled, unlike every other popover: focus under `document.body`
 * would leave `rootRef` and commit the note (RTE-02). `fixed` still escapes a dialog's scrolling body
 * (RTE-13), as no ancestor here establishes a containing block. No backdrop, so the dismissing click
 * also does what it was aimed at.
 */
function TextColorPicker({
  editor,
  color,
  shortcut = true,
}: {
  editor: Editor;
  color: string | null;
  /** Whether ⌘⇧F opens this one. Never two at once: the toolbar's steps back while the bubble is up. */
  shortcut?: boolean;
}) {
  const { open, pos, anchorRef, menuRef, openPopover, closePopover, toggle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >();
  const roving = useRovingFocus();
  /** True while the menu was opened from the keyboard, i.e. while it owns focus and must give it back. */
  const holdsFocus = useRef(false);

  /** Close and put the caret back — every exit that is not a pick goes through here. */
  const dismiss = useCallback(() => {
    holdsFocus.current = false;
    closePopover();
    editor.commands.focus();
  }, [closePopover, editor]);

  /**
   * The shortcut toggles, from either side of the focus boundary. In the text it reaches TipTap's
   * keymap, which fires `TEXT_COLOR_EVENT` here. Once the menu owns focus the keymap never sees it,
   * so the menu's `onKeyDown` answers and stops the key — otherwise a window-level shortcut listener
   * takes it, focus leaves `rootRef`, and the note commits and unmounts.
   */
  useEffect(() => {
    if (!shortcut) return;
    const dom = editor.view.dom;
    const onShortcut = () => {
      if (open) {
        dismiss();
        return;
      }
      holdsFocus.current = true;
      openPopover();
    };
    dom.addEventListener(TEXT_COLOR_EVENT, onShortcut);
    return () => dom.removeEventListener(TEXT_COLOR_EVENT, onShortcut);
  }, [editor, shortcut, open, openPopover, dismiss]);

  // Click-away, capture phase, without preventDefault — see the missing backdrop above.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      closePopover();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, closePopover, menuRef, anchorRef]);

  /**
   * Focus in on the keyboard path, and back out (the mouse path never moves it: `Btn` cancels
   * `mousedown`). Out to the text, because `useAnchoredPopover`'s Escape lands on the `tabIndex={-1}`
   * trigger; focus the user moved somewhere real is never stolen, as in `ColorSwatchPicker`/`Modal`.
   */
  useLayoutEffect(() => {
    if (!holdsFocus.current) return;
    if (open) {
      const items = Array.from(roving.ref.current?.querySelectorAll<HTMLElement>('[data-roving]') ?? []);
      (items.find((el) => el.dataset.color === color) ?? items[0])?.focus();
      return;
    }
    holdsFocus.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || active === anchorRef.current) editor.commands.focus();
    // Keyed on `open` alone: `color` changes as the caret moves through the text, and re-running
    // this would pull focus off whatever the user is doing.
  }, [open]);

  const pick = (id: string | null) => {
    holdsFocus.current = false;
    closePopover();
    const chain = editor.chain().focus();
    (id ? chain.setMark('textColor', { color: id }) : chain.unsetMark('textColor')).run();
  };
  // The tab stop sits on the current colour, so arrowing starts where the value already is.
  const stop = TEXT_COLORS.find((c) => c.id === color)?.id ?? TEXT_COLORS[0]?.id;

  return (
    <>
      <Btn
        ref={anchorRef}
        title={`Schriftfarbe (${TEXT_COLOR_HINT})`}
        on={open}
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {/* While the menu is open the button itself is dark, so the glyph drops the colour class
            and rides on `currentColor` — a #1d4ed8 „A" on #262626 is not a preview of anything. */}
        <span className={`flex flex-col items-center leading-none ${!open && color ? textColorClass(color) : ''}`}>
          {/* Only the bar carries the colour (WP-74). Painting the letter *and* a rule under it in
              the same colour is precisely how „coloured, underlined text" is drawn, and that is
              what the customer read it as. The letter therefore keeps `Btn`'s own ink — an
              explicit colour on the child, so the inherited `tc-…` never reaches it — and the
              wrapper keeps the class, which is what still makes the bar the preview. */}
          <span className={`text-[13px] font-semibold ${open ? '' : 'text-neutral-600'}`}>A</span>
          <span aria-hidden className="mt-[2px] h-1 w-4 rounded-sm bg-current" />
        </span>
      </Btn>
      {open && pos && (
        <div
          ref={menuRef}
          role="dialog"
          aria-label="Schriftfarbe"
          // The other half of the toggle. React listens below `window`, so stopping it here keeps
          // it from the global ⌘F.
          onKeyDown={(e) => {
            if (!isTextColorShortcut(e)) return;
            e.preventDefault();
            e.stopPropagation();
            dismiss();
          }}
          className={`fixed ${POPOVER_LAYER} overflow-y-auto rounded-xl bg-white p-2 text-neutral-600 shadow-lg ring-1 ring-black/10`}
          style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight }}
        >
          <div ref={roving.ref} onKeyDown={roving.onKeyDown} className="grid grid-cols-4 gap-0.5">
            {TEXT_COLORS.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={color === id}
                data-color={id}
                {...rovingItem(id === stop)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(id)}
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition hover:bg-neutral-100 ${
                  color === id ? 'ring-1 ring-neutral-400' : ''
                } ${textColorClass(id)}`}
              >
                {/* The fill, not a glyph — see the note above. `bg-current` under the button's own
                    `tc-…` is what keeps the hex in the stylesheet, and the hairline is for the two
                    lightest tones, which would otherwise float on the white card without an edge.
                    `aria-hidden`: the button's name is the German colour, and a chip has no text. */}
                <span aria-hidden className="h-5 w-5 rounded-md bg-current ring-1 ring-black/10" />
              </button>
            ))}
          </div>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(null)}
            className="mt-1 w-full rounded-lg px-2 py-1 text-xs transition hover:bg-neutral-100"
          >
            Standard
          </button>
        </div>
      )}
    </>
  );
}

/**
 * Row and column controls, visible only while the caret sits in a table. Its own `useEditorState`,
 * so entering a table re-renders only this strip. `Btn`s because they cancel `mousedown`: a plain
 * button would blur the view and commit mid-edit (RTE-02).
 */
function TableBar({ editor }: { editor: Editor }) {
  const inTable = useEditorState({ editor, selector: ({ editor }) => editor.isActive('table') });
  if (!inTable) return null;
  const chain = () => editor.chain().focus();
  return (
    <div onMouseDown={keepCaret} className="mt-1 flex flex-wrap items-center gap-0.5">
      <span className="mr-1 text-[11px] text-neutral-400">Tabelle</span>
      <Btn title="Zeile darunter einfügen" onClick={() => chain().addRowAfter().run()}>
        <span className="text-[11px] font-semibold">Zeile +</span>
      </Btn>
      <Btn title="Zeile löschen" onClick={() => chain().deleteRow().run()}>
        <span className="text-[11px] font-semibold">Zeile −</span>
      </Btn>
      <Sep />
      <Btn title="Spalte rechts einfügen" onClick={() => chain().addColumnAfter().run()}>
        <span className="text-[11px] font-semibold">Spalte +</span>
      </Btn>
      <Btn title="Spalte löschen" onClick={() => chain().deleteColumn().run()}>
        <span className="text-[11px] font-semibold">Spalte −</span>
      </Btn>
      <Sep />
      <Btn title="Tabelle löschen" onClick={() => chain().deleteTable().run()}>
        <TrashIcon className="h-4 w-4" />
      </Btn>
    </div>
  );
}

/**
 * The widths the size buttons write, in CSS px, stored as `?w=` (lib/imageRef.ts). A doubling scale
 * under the 1200 px capture cap (lib/image.ts), so „Groß" stays sharp on a 2× display. „Original"
 * is no width: natural size, bounded by the column and 60vh (`.prose-md img`).
 */
const IMAGE_WIDTHS = { klein: 192, mittel: 384, gross: 768 } as const;

/**
 * Size controls while an image node is selected — `TableBar`'s pattern, `Btn` included.
 * `updateAttributes` is one transaction, so one ⌘Z undoes a re-size.
 */
function ImageBar({ editor }: { editor: Editor }) {
  // `null` = no image selected (hide the bar); inside, `width`/`align` null = the default state.
  const img = useEditorState({
    editor,
    selector: ({ editor }) =>
      editor.isActive('image')
        ? {
            width: (editor.getAttributes('image').width as number | null) ?? null,
            align: (editor.getAttributes('image').align as ImageAlign | null) ?? null,
          }
        : null,
  });
  if (!img) return null;
  // Re-select in the same chain: `updateAttributes` replaces the node and the NodeSelection would
  // not survive, hiding the bar after one click. Attrs-only, so the position is stable.
  const set = (attrs: { width?: number | null; align?: ImageAlign | null }) => {
    const pos = editor.state.selection.from;
    editor.chain().focus().updateAttributes('image', attrs).setNodeSelection(pos).run();
  };
  // Alignment toggles like the toolbar's marks: clicking the active one returns to text flow.
  const toggleAlign = (align: ImageAlign) => set({ align: img.align === align ? null : align });
  return (
    <div onMouseDown={keepCaret} className="mt-1 flex flex-wrap items-center gap-0.5">
      <span className="mr-1 text-[11px] text-neutral-400">Bildgröße</span>
      <Btn title={`Klein (${IMAGE_WIDTHS.klein} px)`} on={img.width === IMAGE_WIDTHS.klein} onClick={() => set({ width: IMAGE_WIDTHS.klein })}>
        <span className="text-[11px] font-semibold">Klein</span>
      </Btn>
      <Btn title={`Mittel (${IMAGE_WIDTHS.mittel} px)`} on={img.width === IMAGE_WIDTHS.mittel} onClick={() => set({ width: IMAGE_WIDTHS.mittel })}>
        <span className="text-[11px] font-semibold">Mittel</span>
      </Btn>
      <Btn title={`Groß (${IMAGE_WIDTHS.gross} px)`} on={img.width === IMAGE_WIDTHS.gross} onClick={() => set({ width: IMAGE_WIDTHS.gross })}>
        <span className="text-[11px] font-semibold">Groß</span>
      </Btn>
      <Sep />
      <Btn title="Originalgröße (an die Spalte angepasst)" on={img.width === null} onClick={() => set({ width: null })}>
        <span className="text-[11px] font-semibold">Original</span>
      </Btn>
      <Sep />
      <span className="mx-1 text-[11px] text-neutral-400">Ausrichtung</span>
      <Btn title="Links, vom Text umflossen (erneut klicken: zurücksetzen)" on={img.align === 'left'} onClick={() => toggleAlign('left')}>
        <span className="text-[11px] font-semibold">Links</span>
      </Btn>
      <Btn title="Zentriert (erneut klicken: zurücksetzen)" on={img.align === 'center'} onClick={() => toggleAlign('center')}>
        <span className="text-[11px] font-semibold">Mitte</span>
      </Btn>
      <Btn title="Rechts, vom Text umflossen (erneut klicken: zurücksetzen)" on={img.align === 'right'} onClick={() => toggleAlign('right')}>
        <span className="text-[11px] font-semibold">Rechts</span>
      </Btn>
    </div>
  );
}

/**
 * A click on a bar's padding or between its buttons must not take focus from the text, or the note
 * commits and closes (RTE-02). Inputs are exempt: a cancelled default leaves them unfocusable (RTE-15).
 */
function keepCaret(e: React.MouseEvent) {
  if (!(e.target as HTMLElement).closest('input')) e.preventDefault();
}

function Sep() {
  return <span className="mx-0.5 h-4 w-px bg-neutral-200" aria-hidden />;
}

function Btn({
  title,
  on,
  onClick,
  children,
  disabled,
  ref,
  ...aria
}: {
  title: string;
  on?: boolean;
  onClick: () => void;
  children: React.ReactNode;
  /** Only „Bild einfügen" uses this today, while its upload is in flight. */
  disabled?: boolean;
  /** Only „Schriftfarbe" uses this: its popover is positioned against this button's rect. */
  ref?: React.Ref<HTMLButtonElement>;
  'aria-haspopup'?: 'dialog';
  'aria-expanded'?: boolean;
}) {
  return (
    <button
      {...aria}
      ref={ref}
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={on}
      // Out of the tab order: a dozen stops between a dialog's fields and the text itself (WP-43).
      // Formatting keeps its keyboard route through the editor's own ⌘B/⌘I/⌘U/⌘⇧S.
      tabIndex={-1}
      // Keep focus in the editor so an onBlur-to-save never fires on a toolbar click.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      disabled={disabled}
      // `min-w-7` rather than `w-7`: the single-glyph buttons stay square, the table strip's
      // word labels get to be as wide as they need.
      className={`flex h-7 min-w-7 items-center justify-center rounded-lg px-1 text-sm transition disabled:opacity-40 ${
        on ? 'bg-neutral-800 text-white' : 'text-neutral-600 hover:bg-neutral-200'
      }`}
    >
      {children}
    </button>
  );
}

/**
 * The "insert link" fields — an inline row, not a popover, which the dialog's scrolling body would
 * clip and which would float over an editor that saves on blur.
 */
function LinkBar({
  text,
  url,
  onText,
  onUrl,
  onInsert,
  onCancel,
  onRemove,
}: {
  text: string;
  url: string;
  onText: (v: string) => void;
  onUrl: (v: string) => void;
  onInsert: () => void;
  onCancel: () => void;
  /** Only passed when the bar opened on an existing link — otherwise there is nothing to strip. */
  onRemove?: () => void;
}) {
  const field =
    'min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs text-neutral-800 outline-none transition focus:border-neutral-500';
  // Immediate feedback beats a broken link discovered days later.
  const usable = isParsableUrl(url);
  const badUrl = url.trim() !== '' && !usable;
  // Swapped, not appended: two `border-*` utilities are resolved by stylesheet order.
  const urlField = badUrl ? field.replace('border-neutral-300', 'border-red-400') : field;

  const keys = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // Modal listens for Escape on window — stopPropagation so closing the link bar doesn't
    // close the whole dialog.
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      onInsert();
    }
  };

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1 rounded-lg bg-neutral-100 p-1.5">
      <input
        autoFocus={!text}
        value={text}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={keys}
        placeholder="Text"
        aria-label="Link-Text"
        className={field}
      />
      <input
        autoFocus={!!text}
        value={url}
        onChange={(e) => onUrl(e.target.value)}
        onKeyDown={keys}
        placeholder="https://…"
        aria-label="Link-Adresse"
        aria-invalid={badUrl}
        className={`${urlField} flex-[2]`}
      />
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onInsert}
        disabled={!usable}
        className="rounded-md bg-neutral-800 px-2 py-1 text-xs font-medium text-white transition hover:bg-neutral-700 disabled:opacity-40"
      >
        Einfügen
      </button>
      {onRemove && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onRemove}
          className="rounded-md px-2 py-1 text-xs text-neutral-500 transition hover:text-red-600"
        >
          Entfernen
        </button>
      )}
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onCancel}
        className="rounded-md px-2 py-1 text-xs text-neutral-500 transition hover:text-neutral-800"
      >
        Abbrechen
      </button>
    </div>
  );
}
