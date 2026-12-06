import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useInvalidateAll } from '../hooks';
import { announcementQueue, announcementTone, splitSignoff } from '../lib/announcement';
import { APP_VERSION } from '../lib/changelog';
import { ANNOUNCEMENT_DEPTH, registerModalLayer, tabbables, topModalDepth } from './fields';
import { Btn } from './ui';
import { Fireworks } from './Fireworks';
import { Markdown } from './Markdown';

/**
 * „Was ist neu" after an update, and dated announcements from the local configuration (WP-63) —
 * docs/ARCHITECTURE.md „Announcements: two triggers, one card, inert by default". Renders `null`
 * unless there is something to show, which on a fresh database (what `check:browser` drives) there
 * never is: an unexpected overlay would swallow every click in the gate.
 *
 * Mounted in `main.tsx` inside `<ErrorBoundary>`, beside `<Routes>`: it survives navigation, and a
 * defect lands on the German fallback panel. Not built on `Modal` — no title bar or ✕, a canvas
 * behind it, a scrim that changes with `celebrate`, a layer above the toasts — but it keeps
 * `Modal`'s contract: a registered dialog layer (⌘F/⌘K stay out), Escape and backdrop close it,
 * focus starts on confirm.
 */
export function AnnouncementOverlay() {
  /**
   * A one-shot startup question: `staleTime: Infinity` and no focus refetch, or the card would
   * flash through a round trip each time the user came back to the window.
   */
  const { data } = useQuery({
    queryKey: ['announcements'],
    queryFn: api.announcements.get,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const cardRef = useRef<HTMLDivElement>(null);
  // mousedown and mouseup must both land outside the card, as in `Modal`: a drag ending on the
  // backdrop is a text selection, not a dismissal (TTU-17).
  const downOutside = useRef(false);

  /**
   * No canvas when the user asked for less motion — the card alone, on a lighter scrim. Read live:
   * Playwright's `emulateMedia` and the OS setting can change under a mounted page. Unrelated to
   * the boot gesture's reduced-motion escape in `client/index.html`.
   */
  const [reduced, setReduced] = useState(
    () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const queue = useMemo(
    () => announcementQueue(data, APP_VERSION, dismissed),
    [data, dismissed],
  );
  const current = queue[0] ?? null;

  /**
   * The first start ever: record a version and say nothing — a fresh install needs no list of
   * what used to differ. Silent on failure: a lost marker costs one extra card next start, less
   * than a toast as the app opens.
   */
  useEffect(() => {
    if (data?.version === null) void api.announcements.seen({ version: APP_VERSION }).catch(() => {});
  }, [data]);

  /**
   * The marker is registry-wide, so confirming is a cross-window event: `useInvalidateAll`
   * broadcasts, and another window showing the same card refetches „nothing due". After the POST,
   * never beside it — a refetch racing the write would put the card straight back up.
   */
  const invalidateAll = useInvalidateAll();

  const dismiss = useCallback(() => {
    if (!current) return;
    setDismissed((prev) => new Set(prev).add(current.id));
    // A version confirms a version; anything else confirms its id, and the server stamps the day.
    const what = current.version !== undefined ? { version: current.version } : { id: current.id };
    void api.announcements
      .seen(what)
      .then(() => invalidateAll())
      // Silent by design, as above; the local card is gone either way.
      .catch(() => {});
  }, [current, invalidateAll]);

  // A dialog layer for as long as a card is up, and the topmost one — see `ANNOUNCEMENT_DEPTH`.
  useEffect(() => {
    if (!current) return;
    return registerModalLayer(ANNOUNCEMENT_DEPTH);
  }, [current]);

  /**
   * Escape closes the card only while it is the top layer. The card can arrive after a dialog
   * opened, and is then the only layer anyone can act on (it takes every pointer event); one
   * keystroke used to close both. `ANNOUNCEMENT_DEPTH` makes `Modal` stand down; `preventDefault`
   * covers window listeners that do not consult depth.
   */
  useEffect(() => {
    if (!current) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || topModalDepth() !== ANNOUNCEMENT_DEPTH) return;
      e.preventDefault();
      dismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, dismiss]);

  /**
   * Tab cycles inside the card, as in a `Modal`: `aria-modal` promises nothing behind exists, and
   * focus must not walk out to a link hidden behind the backdrop. `Modal`'s `tabbables`, and the
   * same depth test as Escape.
   */
  useEffect(() => {
    if (!current) return;
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || topModalDepth() !== ANNOUNCEMENT_DEPTH) return;
      const card = cardRef.current;
      const active = document.activeElement as HTMLElement | null;
      const loose = !active || active === document.body;
      if (!card || (!loose && !card.contains(active))) return;
      const items = tabbables(card);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (loose || (e.shiftKey ? active === first : active === last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', onTab);
    return () => window.removeEventListener('keydown', onTab);
  }, [current]);

  if (!current) return null;

  const tone = announcementTone(current);
  const { lead, signoff } = splitSignoff(current);
  const celebrate = current.celebrate === true;
  const fireworks = celebrate && !reduced;

  return (
    <div
      // `no-print`, or it prints on page 1 of the Cmd-P sheets; `z-[60]`, above the toasts.
      // Anchored, not centred: a centred card's top edge slides up when a fold („Außerdem")
      // opens, under the reader's eyes. `pt-[20vh]` stays near where centring put it.
      className="no-print fixed inset-0 z-[60] flex items-start justify-center px-6 pb-16 pt-[20vh]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="announcement-title"
      data-announcement={current.id}
      onMouseDown={(e) => {
        // Anywhere outside the card — the scrim and the canvas alike — dismisses it.
        downOutside.current = !cardRef.current?.contains(e.target as Node);
      }}
      onClick={(e) => {
        if (downOutside.current && !cardRef.current?.contains(e.target as Node)) dismiss();
        downOutside.current = false;
      }}
    >
      <div
        aria-hidden="true"
        className={`absolute inset-0 transition-colors duration-500 ${
          celebrate
            ? reduced
              ? // Without the fireworks a near-black screen just looks broken.
                'bg-[rgba(20,23,38,0.80)]'
              : 'bg-[rgba(9,11,20,0.86)]'
            : 'bg-black/30'
        }`}
      />
      {/* Translucent, never opaque: the app has to stay faintly visible behind it so it is
          obvious the user is still inside Auftakt. */}
      {fireworks && <Fireworks />}
      <div
        ref={cardRef}
        // Keyed, so a second queued card remounts: the confirm button's `autoFocus` fires again
        // and a long set of release notes does not open scrolled to where the last one was.
        key={current.id}
        // The ceiling follows the anchor: from 20vh, 80vh less 4rem is all it gets before it
        // scrolls. The 4rem keeps clear the dismiss hint below (`bottom-8`, painted after this
        // card), which would otherwise cover the last line of a long note.
        className={`relative flex max-h-[calc(80vh-4rem)] w-[min(38rem,100%)] flex-col overflow-y-auto rounded-2xl bg-white px-8 pb-6 pt-8 shadow-[0_24px_70px_rgba(0,0,0,0.28)] ${
          tone.centered ? 'text-center' : ''
        }`}
      >
        {tone.eyebrow && (
          <p className="mb-2.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-neutral-500">
            {tone.eyebrow}
          </p>
        )}
        <h2
          id="announcement-title"
          className="mb-3.5 text-[1.55rem] font-semibold leading-tight tracking-tight text-neutral-900"
        >
          {current.title}
        </h2>
        <Markdown className="announcement-body text-neutral-700">{lead}</Markdown>
        {signoff && <Markdown className="announcement-signoff">{signoff}</Markdown>}
        <div className={`mt-6 flex ${tone.centered ? 'justify-center' : 'justify-end'}`}>
          {/* Focused on open, so the keystroke that reaches the card answers *it* — the rule
              `Modal`'s confirm overlay already follows. */}
          <Btn autoFocus variant="primary" onClick={dismiss} data-announcement-confirm>
            {tone.confirm}
          </Btn>
        </div>
      </div>
      <p
        className={`pointer-events-none absolute inset-x-0 bottom-8 text-center text-[11.5px] ${
          celebrate ? 'text-white/50' : 'text-black/55'
        }`}
      >
        Klick irgendwo oder Esc zum Schließen
      </p>
    </div>
  );
}
