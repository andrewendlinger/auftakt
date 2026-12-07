import { useState, type ReactNode } from 'react';
import { Btn, EmptyState } from './ui';
import { EventEditor, type ItemTarget } from './EventEditor';
import { api } from '../api/client';
import type { CustomColumnOption, EventItem, ID, UpcomingEvent } from '../api/types';
import { contrastText } from '../lib/colors';
import { formatEventWhen, weekdayShort } from '../lib/dates';
import { Markdown } from './Markdown';
import { CopyIcon, PencilIcon, TrashIcon } from './icons';
import { useErrorToast, useInvalidateAll, useUndoableDelete, resourceUndo } from '../hooks';
import { useUndo } from './UndoProvider';
import { SeasonTransferButton } from './season/TransferDialog';

/** Rows past this collapse behind „alle N anzeigen" — a roll-up over a whole festival is long. */
const PREVIEW_ROWS = 8;

/**
 * A Termine Bereich's list. `events` are this Bereich's own rows — full, editable; `rolledUp` are
 * other pages' upcoming rows from the roll-up, read-only and chipped with their page (SPEC §5).
 * „+ Termin" lives in the Bereich's header, so `creating` is the caller's state.
 */
export function EventList({
  events,
  rolledUp = [],
  target,
  eventTypes,
  creating,
  onCreatingDone,
  pageChip,
  emptyLabel = 'Keine Termine.',
}: {
  events: EventItem[];
  rolledUp?: UpcomingEvent[];
  target: ItemTarget;
  /** Coloured event-type options; the chip colour + label are looked up by `events.type`. */
  eventTypes: CustomColumnOption[];
  creating: boolean;
  onCreatingDone: () => void;
  pageChip?: (pageId: ID) => ReactNode;
  emptyLabel?: string;
}) {
  const invalidate = useInvalidateAll();
  const del = useUndoableDelete();
  const report = useErrorToast();
  const { pushWithToast } = useUndo();
  const [editing, setEditing] = useState<EventItem | null>(null);
  const [expanded, setExpanded] = useState(false);
  const typeByValue = new Map(eventTypes.map((o) => [o.value, o]));
  const own = new Set(events.map((e) => e.id));
  // The server orders both lists undated first, then by start; merged here the same way.
  const rows: Array<UpcomingEvent & Partial<EventItem>> = [...events, ...rolledUp.filter((e) => !own.has(e.id))].sort(
    (a, b) =>
      (a.start_at ? 1 : 0) - (b.start_at ? 1 : 0) || (a.start_at ?? '').localeCompare(b.start_at ?? '') || a.id - b.id,
  );
  const capped = rolledUp.length > 0 && !expanded && rows.length > PREVIEW_ROWS;
  const shown = capped ? rows.slice(0, PREVIEW_ROWS) : rows;
  // Date-less (TBD) events form their own block on top — they still need scheduling and
  // should not get lost below the chronology.
  const undated = shown.filter((ev) => !ev.start_at);
  const dated = shown.filter((ev) => ev.start_at);

  const renderEvent = (ev: UpcomingEvent & Partial<EventItem>) => {
    const mine = own.has(ev.id) ? events.find((e) => e.id === ev.id) : undefined;
    const opt = typeByValue.get(ev.type);
    const bg = opt?.color ?? '#f1f5f9';
    return (
      <li
        key={ev.id}
        className="group flex items-start gap-3 rounded-xl bg-white px-3 py-2.5 shadow-sm ring-1 ring-black/5"
      >
        <div className="mt-0.5 w-32 shrink-0 text-xs font-medium text-neutral-500">
          {ev.start_at ? (
            <>
              <span className="mr-1 text-neutral-400">{weekdayShort(ev.start_at)}</span>
              {formatEventWhen(ev)}
            </>
          ) : (
            <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] font-semibold text-neutral-500">
              Datum offen
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="rounded px-1.5 py-0.5 text-[11px] font-semibold"
              style={{ background: bg, color: contrastText(bg) }}
            >
              {opt?.label ?? ev.type}
            </span>
            {!mine && pageChip?.(ev.page_id)}
            <span className="font-medium text-neutral-800">{ev.title}</span>
          </div>
          {ev.location && (
            <div className="text-sm italic text-neutral-500">📍 {ev.location}</div>
          )}
          {/* Roomy to match the modal editor these notes are written in — the row shows them in
              full, so a tighter reading view than the editor would reflow the text on save. */}
          {ev.notes && <Markdown roomy className="mt-1 text-sm text-neutral-600">{ev.notes}</Markdown>}
        </div>
        {mine && (
          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
            <Btn variant="ghost" title="Bearbeiten" onClick={() => setEditing(mine)}>
              <PencilIcon className="h-4 w-4" />
            </Btn>
            <Btn
              variant="ghost"
              title="Duplizieren"
              onClick={async () => {
                let copy: EventItem;
                try {
                  copy = await api.events.duplicate(ev.id);
                } catch (err) {
                  report(err, `Termin „${ev.title}“ konnte nicht dupliziert werden.`);
                  return;
                }
                await invalidate();
                // ⧉ sits 40 px from ✎ and ✕, both undoable — a mis-click here used to leave a
                // copy the user had to spot and delete by hand (SHL-24). Undo soft-deletes that
                // copy and redo restores the same row, so the entry's id stays valid; duplicating
                // again would point it at a different row.
                pushWithToast(
                  {
                    label: `Duplizieren von Termin „${ev.title}“`,
                    apply: async () => {
                      await api.events.restore(copy.id);
                      await invalidate();
                    },
                    revert: async () => {
                      await api.events.remove(copy.id);
                      await invalidate();
                    },
                  },
                  `Termin „${ev.title}“ dupliziert`,
                );
              }}
            >
              <CopyIcon className="h-4 w-4" />
            </Btn>
            <SeasonTransferButton size="md" target={{ kind: 'event', id: ev.id, pageId: ev.page_id, label: ev.title }} />
            <Btn
              variant="danger"
              title="Löschen"
              onClick={() => del({ label: `Termin „${ev.title}“`, ...resourceUndo(api.events, ev.id) })}
            >
              <TrashIcon className="h-4 w-4" />
            </Btn>
          </div>
        )}
      </li>
    );
  };

  return (
    <div>
      {rows.length === 0 ? (
        <EmptyState>{emptyLabel}</EmptyState>
      ) : (
        <div className="space-y-3">
          {undated.length > 0 && (
            <div>
              <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-neutral-400">
                Datum offen
              </div>
              <ul className="space-y-2">{undated.map(renderEvent)}</ul>
            </div>
          )}
          {dated.length > 0 && <ul className="space-y-2">{dated.map(renderEvent)}</ul>}
          {(capped || expanded) && rows.length > PREVIEW_ROWS && (
            <button
              type="button"
              onClick={() => setExpanded((x) => !x)}
              className="px-3 py-1 text-xs font-medium text-neutral-500 transition hover:text-neutral-800"
            >
              {expanded ? 'Weniger anzeigen' : `alle ${rows.length} anzeigen`}
            </button>
          )}
        </div>
      )}

      {(creating || editing) && (
        <EventEditor
          event={editing}
          target={target}
          eventTypes={eventTypes}
          onClose={() => {
            onCreatingDone();
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
