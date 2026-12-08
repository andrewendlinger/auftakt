import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError } from '../../api/client';
import type { Bereich, ID, PageType } from '../../api/types';
import { resourceUndo, useGuardedAction, useInvalidateAll, useTemplateWriter, useUndoableDelete, useUndoablePatch } from '../../hooks';
import { findKey, withoutKey } from '../../lib/arrange';
import { bereichTitle, isContentKind, KIND_META, parseLayout } from '../../lib/bereiche';
import type { PageTree } from '../../lib/pageTree';
import { typeDeleteRefusal } from '../../lib/typeDelete';
import { Modal } from '../fields';
import { PencilIcon, PlusIcon, TrashIcon } from '../icons';
import { useUndo } from '../UndoProvider';
import { Btn, Spinner } from '../ui';
import { EditCtx } from './arrangeCtx';
import { KindIcon } from './ArrangeDialogs';
import { TypeIcon, useTreeIndex } from './atoms';
import { Frame, GroupBody } from './Bereiche';
import { Grid } from './Grid';
import { useArranger } from './useArranger';

const EMOJIS = ['🎪', '🎤', '📋', '🏛️', '🤝', '🏨', '🚐', '🎟️', '📣', '🍽️', '🎨', '🎬', '🎻', '🎭', '🌳', '💶', '🧰', '📦', '🎙️', '⭐'];
const COLORS = ['#be123c', '#c2410c', '#b45309', '#a21caf', '#6d28d9', '#2563eb', '#0369a1', '#0f766e', '#059669', '#4d7c0f', '#525252'];

/** What a new type starts with when it copies no other: a text, contacts and tasks. */
const PLAIN_TEMPLATE: Bereich[] = [
  { key: 'notiz1', kind: 'notiz', x: 0, w: 12, y: 0, title: 'Notizen' },
  { key: 'kontakte', kind: 'kontakte', x: 0, w: 6, y: 1 },
  { key: 'aufgaben', kind: 'aufgaben', x: 0, w: 12, y: 2 },
];

/**
 * Tab „Seitentypen": each type's name, symbol and colour, and its template — arranged with the
 * same grid as a page. A template holds no entries, so removing a Bereich here asks nothing;
 * pages the change would hide content on keep their layout (the server freezes them, the writer
 * says so). Status options are the season's (Kategorien), not a type's.
 */
export function SettingsTypesTab() {
  const { tree, ready } = useTreeIndex();
  const types = useMemo(() => [...tree.types.values()].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id), [tree]);
  const [selected, setSelected] = useState<ID | null>(null);
  const [creating, setCreating] = useState(false);
  if (!ready) return <Spinner />;
  const type = types.find((t) => t.id === selected) ?? types[0];
  const count = (t: PageType) => [...tree.byId.values()].filter((p) => p.type_id === t.id).length;

  return (
    <div className="space-y-5" data-type-editor>
      <p className="max-w-3xl text-sm text-neutral-500">
        Ein Typ gibt Seiten ein Symbol, eine Farbe und eine Vorlage. Eine Seite folgt der Vorlage ihres Typs, bis ihr Layout geändert wird —
        Änderungen an der Vorlage erreichen alle Seiten, die ihr noch folgen.
      </p>
      <div className="flex flex-wrap items-center gap-1.5" role="tablist">
        {types.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === type?.id}
            data-type-tab={t.key}
            onClick={() => setSelected(t.id)}
            className={`inline-flex items-center gap-2 rounded-xl px-3 py-1.5 text-sm font-medium transition ${
              t.id === type?.id ? 'bg-white text-neutral-900 shadow-sm ring-1 ring-black/10' : 'text-neutral-600 hover:bg-black/5'
            }`}
          >
            <TypeIcon icon={t.icon ?? '📄'} color={t.color} size="sm" />
            {t.name}
            <span className="tabular-nums text-xs font-normal text-neutral-400">{count(t)}</span>
          </button>
        ))}
        <Btn variant="ghost" onClick={() => setCreating(true)} data-new-type>
          <PlusIcon className="h-3.5 w-3.5" /> Neuer Typ
        </Btn>
      </div>
      {type && <TypeDetail key={type.id} type={type} types={types} tree={tree} pages={count(type)} onDeleted={() => setSelected(null)} />}
      {creating && (
        <NewTypeDialog
          types={types}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            setSelected(id);
          }}
        />
      )}
    </div>
  );
}

function TypeDetail({
  type,
  types,
  tree,
  pages,
  onDeleted,
}: {
  type: PageType;
  types: readonly PageType[];
  tree: PageTree;
  pages: number;
  onDeleted: () => void;
}) {
  const patch = useUndoablePatch();
  const del = useUndoableDelete();
  const writeTemplate = useTemplateWriter();
  const layout = useMemo(() => parseLayout(type.template), [type.template]);
  const set = (p: Partial<Pick<PageType, 'name' | 'plural' | 'icon' | 'color'>>, label: string) =>
    patch({ res: api.types, row: type, patch: p, label });
  const commit = useCallback((next: Bereich[], label: string) => void writeTemplate(type.id, next, label), [writeTemplate, type.id]);
  const remove = useCallback(
    (key: string) => {
      const b = findKey(layout, key)?.b;
      commit(withoutKey(layout, key), `„${b ? bereichTitle(b, types) : 'Bereich'}“ aus der Vorlage entfernt`);
    },
    [layout, commit, types],
  );
  const arranger = useArranger({ layout, types, commit, remove });
  const { editing, setEditing } = arranger;
  const [cols, setCols] = useState(12);
  const followers = [...tree.byId.values()].filter((p) => p.type_id === type.id && p.layout === null).length;

  return (
    <div className="space-y-5" data-type-detail={type.key}>
      <div className="grid gap-4 rounded-2xl bg-white p-5 shadow-sm ring-1 ring-black/5 sm:grid-cols-[1fr_1fr_auto]">
        <Field label="Name (Einzahl)">
          <CommitInput value={type.name} onCommit={(name) => set({ name }, 'Typ umbenennen')} tag="name" />
        </Field>
        <Field label="Mehrzahl">
          <CommitInput value={type.plural} onCommit={(plural) => set({ plural }, 'Typ umbenennen')} tag="plural" />
        </Field>
        <div className="flex items-end justify-end">
          {type.builtin ? (
            <span className="text-xs text-neutral-400">eingebaut</span>
          ) : (
            <Btn
              variant="danger"
              disabled={pages > 0}
              title={pages > 0 ? 'Es gibt noch Seiten dieses Typs.' : 'Typ löschen'}
              data-delete-type
              onClick={() => {
                void del({
                  label: `Typ „${type.name}“`,
                  ...resourceUndo(api.types, type.id),
                  remove: () =>
                    api.types.remove(type.id).catch(async (err: unknown) => {
                      if (!(err instanceof ApiError) || err.status !== 409) throw err;
                      // Counted fresh: the tree on screen may be behind another window.
                      const live = (await api.pages.tree().catch(() => null))?.filter((p) => p.type_id === type.id).length;
                      if (live === undefined) throw err;
                      throw new ApiError(409, typeDeleteRefusal(err.message, live), err.body);
                    }),
                }).then((ok) => ok && onDeleted());
              }}
            >
              <TrashIcon className="h-4 w-4" /> Löschen
            </Btn>
          )}
        </div>
        <Field label="Symbol" wide>
          <EmojiChoice value={type.icon ?? ''} onChange={(icon) => void set({ icon }, 'Symbol des Typs')} />
        </Field>
        <Field label="Farbe" wide>
          <ColorChoice value={type.color} onChange={(color) => void set({ color }, 'Farbe des Typs')} />
        </Field>
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-semibold text-neutral-800">Vorlage</h2>
          <span className="text-xs text-neutral-500" data-template-followers>
            {followers === 0
              ? `Keine ${type.name}-Seite folgt ihr gerade.`
              : `${followers} von ${pages} ${pages === 1 ? 'Seite folgt' : 'Seiten folgen'} ihr — sie sehen jede Änderung sofort.`}
          </span>
          <div className="ml-auto flex items-center gap-2">
            {editing ? (
              <>
                <Btn variant="subtle" onClick={() => arranger.openCatalog(null)} data-add-bereich>
                  <PlusIcon className="h-4 w-4" /> Bereich
                </Btn>
                <Btn variant="primary" onClick={() => setEditing(false)} data-done>
                  Fertig
                </Btn>
              </>
            ) : (
              <Btn variant="subtle" disabled={cols < 12} onClick={() => setEditing(true)} data-edit-template>
                <PencilIcon className="h-3.5 w-3.5" /> Vorlage bearbeiten
              </Btn>
            )}
          </div>
        </div>
        <div className="rounded-2xl bg-[#f6f6f4] p-4 ring-1 ring-black/5">
          <EditCtx.Provider value={arranger.ctx}>
            {layout.length === 0 && !editing ? (
              <div className="p-8 text-center text-sm text-neutral-400">Die Vorlage ist leer — neue Seiten starten ohne Bereiche.</div>
            ) : (
              <Grid
                layout={layout}
                editing={editing}
                highlight={arranger.highlight}
                onCommit={commit}
                onRemove={remove}
                onColumns={setCols}
                render={(b, width, auto) => <TemplateTile b={b} types={types} width={width} auto={auto} />}
              />
            )}
          </EditCtx.Provider>
        </div>
      </div>
      {arranger.overlays}
    </div>
  );
}

/** A name field that writes on blur or Enter — once, if changed, never empty. */
function CommitInput({ value, onCommit, tag }: { value: string; onCommit: (v: string) => Promise<void>; tag: string }) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  // A write from elsewhere (undo) replaces the draft.
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  const commit = () => {
    const next = text.trim();
    if (!next) setText(value);
    else if (next !== value) void onCommit(next);
  };
  return (
    <input
      value={text}
      data-type-field={tag}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') setText(value);
      }}
      className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm text-neutral-800 outline-none focus:border-neutral-400"
    />
  );
}

function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'sm:col-span-3' : ''}>
      <span className="mb-1 block text-xs font-medium text-neutral-500">{label}</span>
      {children}
    </div>
  );
}

/** A Bereich of a template: its frame and a sketch of what a page will show in it. */
function TemplateTile({ b, types, width, auto }: { b: Bereich; types: readonly PageType[]; width: number; auto: boolean }) {
  const title = bereichTitle(b, types);
  if (b.kind === 'gruppe')
    return (
      <Frame b={b} title={title} auto={auto}>
        <GroupBody b={b} width={width} auto={auto} renderChild={(c, w) => <TemplateTile b={c} types={types} width={w} auto />} />
      </Frame>
    );
  const filter = b.config?.typeFilter ?? [];
  const what =
    b.kind === 'notiz'
      ? 'Text — jede Seite schreibt ihren eigenen'
      : b.kind === 'unterseiten'
        ? filter.length
          ? `Unterseiten: ${filter.map((k) => types.find((t) => t.key === k)?.plural ?? k).join(', ')}`
          : 'Alle Unterseiten'
        : b.kind === 'aufmerksamkeit'
          ? 'Überfälliges und Dringendes'
          : b.kind === 'statistik'
            ? 'Zahlen zu Aufgaben und Terminen'
            : `${KIND_META[b.kind].label} der Seite`;
  const rollup = b.config?.rollup && (isContentKind(b.kind) || b.kind === 'unterseiten');
  return (
    <Frame b={b} title={title} auto={auto}>
      <div className="flex items-start gap-3 text-neutral-400" data-template-tile={b.key}>
        <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500">
          <KindIcon kind={b.kind} className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-2 pt-0.5">
          <div className="text-xs">
            {what}
            {rollup && <span className="ml-1.5 rounded-full bg-sky-50 px-1.5 py-px text-[10px] font-medium text-sky-700">{b.kind === 'unterseiten' ? 'alle Ebenen' : 'inkl. Unterseiten'}</span>}
          </div>
          <div className="space-y-1.5">
            <div className="h-2 w-11/12 rounded-full bg-neutral-100" />
            <div className="h-2 w-8/12 rounded-full bg-neutral-100" />
            <div className="h-2 w-9/12 rounded-full bg-neutral-100" />
          </div>
        </div>
      </div>
    </Frame>
  );
}

function EmojiChoice({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      {EMOJIS.map((em) => (
        <button
          key={em}
          type="button"
          data-emoji={em}
          onClick={() => onChange(em)}
          className={`inline-flex h-8 w-8 items-center justify-center rounded-lg text-base transition ${
            value === em ? 'bg-neutral-900/10 ring-2 ring-neutral-800' : 'hover:bg-neutral-100'
          }`}
        >
          {em}
        </button>
      ))}
      <input
        value={EMOJIS.includes(value) ? '' : value}
        onChange={(e) => {
          // The last grapheme typed — an emoji is often several code points.
          const last = [...new Intl.Segmenter().segment(e.target.value)].pop()?.segment;
          if (last) onChange(last);
        }}
        placeholder="…"
        title="Eigenes Emoji eintippen"
        className="h-8 w-10 rounded-lg border border-neutral-200 text-center text-base outline-none focus:border-neutral-400"
      />
    </div>
  );
}

function ColorChoice({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {COLORS.map((c) => (
        <button
          key={c}
          type="button"
          aria-label={c}
          data-type-color={c}
          onClick={() => onChange(c)}
          className={`h-7 w-7 rounded-full transition ${value.toLowerCase() === c ? 'ring-2 ring-neutral-800 ring-offset-2' : 'hover:scale-110'}`}
          style={{ background: c }}
        />
      ))}
    </div>
  );
}

function NewTypeDialog({ types, onClose, onCreated }: { types: readonly PageType[]; onClose: () => void; onCreated: (id: ID) => void }) {
  const guard = useGuardedAction();
  const invalidate = useInvalidateAll();
  const { pushWithToast } = useUndo();
  const [name, setName] = useState('');
  const [plural, setPlural] = useState('');
  const [icon, setIcon] = useState('🏛️');
  const [color, setColor] = useState(COLORS[3]!);
  const [from, setFrom] = useState<ID | null>(null);
  const clean = name.trim();
  const taken = types.some((t) => t.name.toLowerCase() === clean.toLowerCase());
  const ok = clean.length > 0 && !taken;
  const submit = () => {
    if (!ok) return;
    const template = from === null ? PLAIN_TEMPLATE : parseLayout(types.find((t) => t.id === from)?.template);
    let created: PageType | null = null;
    void guard('Der Typ konnte nicht angelegt werden.', async () => {
      created = await api.types.create({ name: clean, plural: plural.trim() || clean, icon, color, template });
      await invalidate();
    }).then((done) => {
      const row = created as PageType | null;
      if (!done || !row) return;
      pushWithToast(
        {
          label: `Typ „${row.name}“ anlegen`,
          apply: async () => {
            await api.types.restore(row.id);
            await invalidate();
          },
          revert: async () => {
            await api.types.remove(row.id);
            await invalidate();
          },
        },
        `Typ „${row.name}“ angelegt`,
      );
      onCreated(row.id);
    });
  };

  return (
    <Modal
      title="Neuer Typ"
      onClose={onClose}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Abbrechen
          </Btn>
          <Btn variant="primary" disabled={!ok} onClick={submit} data-create-type>
            Typ anlegen
          </Btn>
        </>
      }
    >
      <form
        className="space-y-4"
        data-new-type-dialog
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">Name (Einzahl)</span>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="z. B. Spielstätte"
              data-new-type-name
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">Mehrzahl</span>
            <input
              value={plural}
              onChange={(e) => setPlural(e.target.value)}
              placeholder={clean || 'z. B. Spielstätten'}
              className="w-full rounded-lg border border-neutral-200 px-3 py-1.5 text-sm outline-none focus:border-neutral-400"
            />
          </label>
        </div>
        {taken && <div className="-mt-2 text-xs text-red-600">Diesen Typ gibt es schon.</div>}
        <div>
          <span className="mb-1 block text-xs font-medium text-neutral-500">Symbol</span>
          <EmojiChoice value={icon} onChange={setIcon} />
        </div>
        <div>
          <span className="mb-1 block text-xs font-medium text-neutral-500">Farbe</span>
          <ColorChoice value={color} onChange={setColor} />
        </div>
        <div>
          <span className="mb-1 block text-xs font-medium text-neutral-500">Vorlage — womit startet eine neue Seite?</span>
          <div className="grid grid-cols-2 gap-1.5">
            <TemplateChoice active={from === null} onClick={() => setFrom(null)} title="Schlicht" hint="Notizen, Kontakte, Aufgaben" />
            {types.map((t) => (
              <TemplateChoice
                key={t.id}
                active={from === t.id}
                onClick={() => setFrom(t.id)}
                title={`wie ${t.name}`}
                hint={`${parseLayout(t.template).length} Bereiche`}
                icon={t.icon ?? undefined}
              />
            ))}
          </div>
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function TemplateChoice({ active, onClick, title, hint, icon }: { active: boolean; onClick: () => void; title: string; hint: string; icon?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm ring-1 transition ${
        active ? 'bg-neutral-50 ring-neutral-800' : 'ring-black/10 hover:bg-neutral-50'
      }`}
    >
      {icon && <span className="text-base leading-none">{icon}</span>}
      <span className="min-w-0">
        <span className="block font-medium text-neutral-800">{title}</span>
        <span className="block text-xs text-neutral-500">{hint}</span>
      </span>
    </button>
  );
}
