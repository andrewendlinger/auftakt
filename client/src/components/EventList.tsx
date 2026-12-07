import { useState, type ReactNode } from 'react';
import { Btn, DragHandle, EmptyState, HOVER_ACTIONS } from './ui';
import { EventEditor, type ItemTarget } from './EventEditor';
import { api } from '../api/client';
import type { CustomColumnOption, EventItem, ID, UpcomingEvent } from '../api/types';
import { contrastText } from '../lib/colors';
import { formatEventWhen, parseLocal, weekdayShort } from '../lib/dates';
import { useFitCount } from '../lib/fitCount';
import { Markdown } from './Markdown';
import { CopyIcon, MoveIcon, PencilIcon, TrashIcon } from './icons';
import { useCurrentSeasonId, useErrorToast, useInvalidateAll, useUndoableDelete, resourceUndo } from '../hooks';
import { useDragReorder } from '../lib/dragReorder';
import { useItemMove } from './page/arrangeCtx';
import { useUndo } from './UndoProvider';
import { SeasonTransferButton } from './season/TransferDialog';

/** Rows past this collapse behind „alle N anzeigen" — a roll-up over a whole festival is long. */
const PREVIEW_ROWS = 8;

/**
 * A row's second line — the date itself stands in the left column: the time, or the whole span
 * of a multi-day or overnight event, or nothing for a single all-day date.
 */
function whenDetail(ev: UpcomingEvent): string {
  const s = parseLocal(ev.start_at);
  if (!s) return '';
  const e = parseLocal(ev.end_at);
  const sameDay = !e || (s.y === e.y && s.mo === e.mo && s.d === e.d);
  if (!sameDay) return formatEventWhen(ev);
  if (ev.all_day === 1) return '';
  const hm = (p: { h: number; mi: number }) => `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
  return e ? `${hm(s)}–${hm(e)} Uhr` : `${hm(s)} Uhr`;
}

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
  const cappable = rolledUp.length > 0 && rows.length > PREVIEW_ROWS;
  const fit = useFitCount<HTMLUListElement>(PREVIEW_ROWS, cappable && !expanded);
  const shown = rows.slice(0, fit.limit);
  const season = useCurrentSeasonId() ?? null;
  const itemMove = useItemMove();
  const byId = new Map(events.map((e) => [e.id, e]));
  // Termine sort by date, so the ⠿ only carries a row away — onto another Bereich or a page.
  const drag = useDragReorder<number>({
    mode: 'armed',
    canDrop: () => false,
    onReorder: () => {},
    payload: (id) => {
      const e = byId.get(id);
      return e ? { v: 1, what: { kind: 'event', id }, season, page_id: e.page_id, bereich_key: target.bereich_key, label: e.title } : null;
    },
  });

  const renderEvent = (ev: UpcomingEvent & Partial<EventItem>) => {
    const mine = own.has(ev.id) ? events.find((e) => e.id === ev.id) : undefined;
    const opt = typeByValue.get(ev.type);
    const bg = opt?.color ?? '#f1f5f9';
    const start = parseLocal(ev.start_at);
    const detail = whenDetail(ev);
    return (
      <li
        key={ev.id}
        className={`group relative flex items-start gap-2 py-2 ${mine && drag.isDragging(ev.id) ? 'opacity-40' : ''}`}
        data-event={ev.id}
        {...(mine ? drag.itemProps(ev.id) : {})}
      >
        {mine ? (
          <DragHandle className="mt-1 text-base" title="Ziehen: in einen anderen Termine-Bereich oder auf eine Seite" {...drag.handleProps(ev.id)} />
        ) : (
          <span aria-hidden className="invisible mt-1 select-none text-base leading-none">
            ⠿
          </span>
        )}
        {/* Date-less (TBD) events lead the list — they still need scheduling. */}
        <div className="w-11 shrink-0 text-center leading-tight">
          {start ? (
            <>
              <div className="text-[11px] font-medium uppercase text-neutral-400">{weekdayShort(ev.start_at)}</div>
              <div className="text-sm font-semibold tabular-nums text-neutral-700">
                {String(start.d).padStart(2, '0')}.{String(start.mo).padStart(2, '0')}.
              </div>
            </>
          ) : (
            <div className="pt-0.5 text-[10px] font-semibold uppercase leading-tight text-neutral-400">
              Datum
              <br />
              offen
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span
              className="shrink-0 rounded px-1.5 py-px text-[10px] font-semibold"
              style={{ background: bg, color: contrastText(bg) }}
            >
              {opt?.label ?? ev.type}
            </span>
            <span className="min-w-0 text-sm font-medium text-neutral-800">{ev.title}</span>
            {!mine && pageChip?.(ev.page_id)}
          </div>
          {(detail || ev.location) && (
            <div className="mt-0.5 text-xs text-neutral-400">
              {detail}
              {ev.location && (
                <span className="italic">
                  {detail ? ' · ' : ''}📍 {ev.location}
                </span>
              )}
            </div>
          )}
          {/* Roomy to match the modal editor these notes are written in — the row shows them in
              full, so a tighter reading view than the editor would reflow the text on save. */}
          {ev.notes && <Markdown roomy className="mt-1 text-sm text-neutral-600">{ev.notes}</Markdown>}
        </div>
        {mine && (
          <div className={HOVER_ACTIONS}>
            {itemMove && (
              <Btn
                variant="ghost"
                title="Verschieben nach …"
                data-move-row
                onClick={() => itemMove({ what: { kind: 'event', id: ev.id }, page_id: ev.page_id, bereich_key: target.bereich_key, label: ev.title })}
              >
                <MoveIcon className="h-4 w-4" />
              </Btn>
            )}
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
        <div>
          <ul ref={fit.ref} className="divide-y divide-neutral-100">
            {shown.map(renderEvent)}
          </ul>
          {cappable && (expanded || shown.length < rows.length) && (
            <button
              type="button"
              data-show-all
              onClick={() => setExpanded((x) => !x)}
              className="py-1 text-xs font-medium text-neutral-500 transition hover:text-neutral-800"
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
