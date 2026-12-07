import { useState, type ReactNode } from 'react';
import { Btn, DragHandle, EmptyState, HOVER_ACTIONS } from './ui';
import { RecordFormModal, type FieldDef } from './fields';
import { useListReorder } from '../lib/dragReorder';
import { useFitCount } from '../lib/fitCount';
import { api } from '../api/client';
import type { Contact, ContactUpdate, ID } from '../api/types';
import type { ItemTarget } from './EventEditor';
import { linkify } from '../lib/linkify';
import { withAlpha } from '../lib/colors';
import { InlineNotes } from './InlineNotes';
import { ColorSwatchPicker } from './ColorSwatchPicker';
import { MoveIcon, PencilIcon, TrashIcon } from './icons';
import { useCurrentSeasonId, useInvalidateAll, useUndoableDelete, useUndoablePatch, resourceUndo } from '../hooks';
import { useItemMove } from './page/arrangeCtx';

/** Rolled-up rows past this collapse behind „alle N anzeigen". */
const PREVIEW_ROWS = 8;
import { SeasonTransferButton } from './season/TransferDialog';

const FIELDS: FieldDef[] = [
  { name: 'name', label: 'Name', required: true },
  { name: 'role', label: 'Rolle', placeholder: 'z. B. Management, Tech, Tour-Organisation' },
  { name: 'email', label: 'E-Mail', type: 'email' },
  { name: 'phone', label: 'Telefon', type: 'tel' },
  // No notes field: "Allgemeines / Beschreibung" is edited inline on the contact card.
];

/**
 * The one place the modal's `Record<string, string | null>` bag becomes a typed payload. A cast
 * here instead would put CCL-24's hole straight back: an index signature satisfies an
 * all-optional target vacuously, so nothing at all would be checked. `?? ''` is unreachable —
 * `name` is `required: true` and RecordFormModal refuses to submit while it is blank.
 */
function contactPayload(v: Record<string, string | null>): ContactUpdate & { name: string } {
  return { name: v.name ?? '', role: v.role, email: v.email, phone: v.phone };
}

/**
 * A Kontakte Bereich's list: `contacts` are its own rows (editable, draggable); `rolledUp` are
 * other pages' rows from „inkl. Unterseiten", read-only and chipped with their page. „+ Kontakt"
 * lives in the Bereich's header, so `creating` is the caller's state.
 */
export function ContactList({
  contacts,
  rolledUp = [],
  target,
  creating,
  onCreatingDone,
  pageChip,
}: {
  contacts: Contact[];
  rolledUp?: Contact[];
  target: ItemTarget;
  creating: boolean;
  onCreatingDone: () => void;
  pageChip?: (pageId: ID) => ReactNode;
}) {
  const invalidate = useInvalidateAll();
  const undoablePatch = useUndoablePatch();
  const del = useUndoableDelete();
  const [editing, setEditing] = useState<Contact | null>(null);

  const save = async (values: Record<string, string | null>) => {
    if (editing) {
      await undoablePatch({
        res: api.contacts,
        row: editing,
        patch: contactPayload(values),
        label: 'Änderung am Kontakt',
      });
      return;
    }
    await api.contacts.create({ ...contactPayload(values), ...target });
    await invalidate();
  };

  const setColor = async (c: Contact, color: string | null) => {
    await undoablePatch({ res: api.contacts, row: c, patch: { color }, label: 'Farbänderung' });
  };

  // Only the Bereich's own rows: a renumber of rolled-up rows would reorder another page's list.
  // No `canDrop`: unlike links, contacts are not rendered in groups, so every pairing is legal.
  const season = useCurrentSeasonId() ?? null;
  const itemMove = useItemMove();
  const byId = new Map(contacts.map((c) => [c.id, c]));
  const drag = useListReorder(contacts, api.contacts.reorder, undefined, (id) => {
    const c = byId.get(id);
    return c ? { v: 1, what: { kind: 'contact', id }, season, page_id: c.page_id, bereich_key: target.bereich_key, label: c.name } : null;
  });
  const [expanded, setExpanded] = useState(false);
  const cappable = rolledUp.length > PREVIEW_ROWS;
  const fit = useFitCount<HTMLUListElement>(PREVIEW_ROWS, cappable && !expanded);
  const shownRolledUp = rolledUp.slice(0, fit.limit);

  return (
    <div>
      {contacts.length === 0 && rolledUp.length === 0 ? (
        <EmptyState>Keine Kontakte.</EmptyState>
      ) : (
        <ul ref={fit.ref} className="space-y-1">
          {contacts.map((c) => (
            <li
              key={c.id}
              className={`group relative flex items-start gap-3 rounded-lg px-3 py-1.5 shadow-sm ring-1 ring-black/5 transition ${
                c.color ? 'border-l-4' : 'bg-white'
              } ${drag.isDropTarget(c.id) ? 'ring-2 ring-neutral-500' : ''} ${
                drag.isDragging(c.id) ? 'opacity-40' : ''
              }`}
              style={c.color ? { background: withAlpha(c.color, 0.16), borderLeftColor: c.color } : undefined}
              {...drag.itemProps(c.id)}
            >
              {/* items-start above, so the handle stays on the name's line when the row grows a
                  second one for its notes — DocumentRow places its ⠿ the same way. */}
              <DragHandle className="mt-0.5 text-base" {...drag.handleProps(c.id)} />
              <div className="min-w-0 flex-1">
                {/* Name · role · email · phone on one line to keep long contact lists compact. */}
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
                  <span className="font-medium text-neutral-800">{c.name}</span>
                  {c.role && <span className="text-xs text-neutral-500">{c.role}</span>}
                  {c.email && <span className="text-neutral-600">{linkify(c.email)}</span>}
                  {/* Plain text: linkify never matched a phone number, so this was already what
                      rendered — a `tel:` link would mean widening openExternal's allowlist. */}
                  {c.phone && <span className="text-neutral-600">{c.phone}</span>}
                </div>
                {/* Inline-edited; the add placeholder only appears on row hover so contact
                    lists without notes don't grow a button per row. */}
                <div className={`mt-0.5 text-neutral-500 ${c.notes ? '' : 'opacity-0 transition group-hover:opacity-100'}`}>
                  <InlineNotes
                    compact
                    value={c.notes}
                    onSave={(v) =>
                      undoablePatch({ res: api.contacts, row: c, patch: { notes: v }, label: 'Textänderung' })
                    }
                  />
                </div>
              </div>
              <div className={HOVER_ACTIONS}>
                <ColorSwatchPicker value={c.color} onChange={(color) => setColor(c, color)} />
                {itemMove && (
                  <Btn
                    variant="ghost"
                    title="Verschieben nach …"
                    data-move-row
                    onClick={() =>
                      itemMove({ what: { kind: 'contact', id: c.id }, page_id: c.page_id, bereich_key: target.bereich_key, label: c.name })
                    }
                  >
                    <MoveIcon className="h-4 w-4" />
                  </Btn>
                )}
                <Btn variant="ghost" title="Bearbeiten" onClick={() => setEditing(c)}>
                  <PencilIcon className="h-4 w-4" />
                </Btn>
                <SeasonTransferButton size="md" target={{ kind: 'contact', id: c.id, pageId: c.page_id, label: c.name }} />
                <Btn
                  variant="danger"
                  title="Löschen"
                  onClick={() => del({ label: `Kontakt „${c.name}“`, ...resourceUndo(api.contacts, c.id) })}
                >
                  <TrashIcon className="h-4 w-4" />
                </Btn>
              </div>
            </li>
          ))}
          {shownRolledUp.map((c) => (
            <li key={c.id} className="flex items-start gap-3 rounded-lg bg-white px-3 py-1.5 shadow-sm ring-1 ring-black/5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
                  <span className="font-medium text-neutral-800">{c.name}</span>
                  {c.role && <span className="text-xs text-neutral-500">{c.role}</span>}
                  {c.email && <span className="text-neutral-600">{linkify(c.email)}</span>}
                  {c.phone && <span className="text-neutral-600">{c.phone}</span>}
                </div>
              </div>
              {pageChip?.(c.page_id)}
            </li>
          ))}
          {cappable && (expanded || shownRolledUp.length < rolledUp.length) && (
            <li>
              <button
                type="button"
                data-show-all
                onClick={() => setExpanded((x) => !x)}
                className="px-3 py-1 text-xs font-medium text-neutral-500 transition hover:text-neutral-800"
              >
                {expanded ? 'Weniger anzeigen' : `alle ${rolledUp.length} anzeigen`}
              </button>
            </li>
          )}
        </ul>
      )}

      {(creating || editing) && (
        <RecordFormModal
          title={editing ? 'Kontakt bearbeiten' : 'Neuer Kontakt'}
          fields={FIELDS}
          initial={editing ?? undefined}
          onSubmit={save}
          onClose={() => {
            onCreatingDone();
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
