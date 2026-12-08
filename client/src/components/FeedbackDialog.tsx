import { useEffect, useRef, useState } from 'react';
import { Btn, ExternalLink } from './ui';
import { Label, Modal, TextArea } from './fields';
import { useToast } from './Toast';
import { type Diagnostics } from '../lib/external';
import {
  FEEDBACK_NOTE_MAX,
  FEEDBACK_TO,
  feedbackMailto,
  feedbackRef,
  feedbackReport,
  type FeedbackContext,
} from '../lib/feedbackMail';

/**
 * Reporting something, in two clicks (WP-54, WP-66, WP-75): open · „Bericht speichern" · „Fertig".
 * One click puts the file — full log, version, machine — on the desktop; a word about it is
 * optional. Then the address on a copy button and two sentences saying to attach the file.
 *
 * Nothing on this path opens anything (WP-66): webmail is the normal case, so the step hands over
 * the address and the file, and the `mailto:` survives as one optional link. Both decisions are in
 * docs/DECISIONS.md (the WP-66 reversal, and „Zwei Klicks bis zum Bericht — die Fragen sind
 * gestrichen"). One dialog in two states: the handover replaces the one-box form.
 */
export function FeedbackDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [version, setVersion] = useState('');
  // What main really wrote — the only thing the handover is composed from, never a prediction.
  // `null` is the form; an `attachment` of '' means no file (browser build, failed write).
  const [sent, setSent] = useState<{ attachment: string; failed: boolean } | null>(null);
  // Pressed, main not back yet: disables the button rather than guess the name in a handover.
  const [saving, setSaving] = useState(false);
  // Report text → the bundle name main gave it. Keyed by text: a corrected text writes a second
  // bundle, while returning to a text already on the desktop names that file.
  const written = useRef(new Map<string, string>());
  // Cleared on a timer below; a failed copy says so in a toast instead, because there is
  // nothing to confirm.
  const [copied, setCopied] = useState(false);
  // Stamped once at open: a second save from this dialog keeps the reference, so main's
  // `uniqueBundleName` answers `…-2.txt`.
  const [ref] = useState(() => feedbackRef(new Date()));
  // The bridge, not the method: without a preload there is no desktop to write to, and the
  // dialog then hands over an address and nothing else.
  const canSave = typeof window.auftakt?.saveDiagnostics === 'function';

  // Same shape as UpdateCard's mount effect: optional-chained twice over, because there is no
  // bridge in browser dev and an older packaged preload would not carry these members.
  useEffect(() => {
    void window.auftakt
      ?.getVersion?.()
      .then(setVersion)
      .catch(() => {});
    void window.auftakt
      ?.getDiagnostics?.()
      .then(setDiag)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2500);
    return () => window.clearTimeout(t);
  }, [copied]);

  const ctx: FeedbackContext = {
    ref,
    version,
    platform: window.auftakt?.platform ?? '',
    system: diag?.system ?? '',
    // Reaches the mail only when no file was written (`feedbackBody`).
    diagnostics: diag?.summary ?? '',
    attachment: sent?.attachment ?? '',
  };

  /**
   * The one click: write the file, *then* show what to do with it. The handover waits for main's
   * answer, because everything in it names the file and only the first bundle's name is
   * predictable (`…-2.txt` after that). Written here and only here: the file must exist before the
   * customer switches to their mail, and merely opening the dialog writes nothing.
   */
  const save = () => {
    if (!canSave) {
      setSent({ attachment: '', failed: false });
      return;
    }
    const report = feedbackReport(note);
    const already = written.current.get(report);
    if (already !== undefined) {
      setSent({ attachment: already, failed: false });
      return;
    }
    setSaving(true);
    // Main answers `{ ok: false }`, but a missing channel rejects, which would leave the button
    // disabled for good. A failed write is a mail without an attachment, never a dead button.
    void window.auftakt
      ?.saveDiagnostics?.(ref, report)
      .catch(() => null)
      .then((saved) => {
        if (saved?.ok) written.current.set(report, saved.name);
        setSent({ attachment: saved?.ok ? saved.name : '', failed: !saved?.ok });
        setSaving(false);
      });
  };

  const copyAddress = async () => {
    try {
      await navigator.clipboard.writeText(FEEDBACK_TO);
      setCopied(true);
    } catch {
      setCopied(false);
      // The address is on screen in full beside the button, so there is something for „von
      // Hand markieren" to point at — which is why this row needs no fallback of its own.
      toast.show({
        message: 'Kopieren hat nicht geklappt — die Adresse steht im Dialog und lässt sich von Hand markieren.',
      });
    }
  };

  // The dialog closes on the customer's own „Fertig", so nothing here can claim the mail was
  // sent. What outlives the dialog is the file, so that is what the reminder is about.
  const finish = () => {
    if (sent?.attachment) {
      toast.show({
        message: `Die Datei ${sent.attachment} liegt auf deinem Schreibtisch — bitte an die E-Mail anhängen und abschicken.`,
      });
    }
    onClose();
  };

  return (
    <Modal
      title="Feedback & Diagnose"
      onClose={onClose}
      // Guard only words that exist nowhere but in this box: a report in `written` is on the
      // desktop. A *failed* write never reached a file, so closing from the handover still asks
      // (PR157-review finding 1).
      dirty={(sent === null || sent.failed) && note.trim() !== '' && !written.current.has(feedbackReport(note))}
      footer={
        sent === null ? (
          <>
            <Btn onClick={onClose}>Abbrechen</Btn>
            {/* Disabled *and* re-labelled while main is writing: the handover is composed from
                the name main returns, so it opens once and opens correct — but the wait is up
                to two seconds when the GPU process is the thing that is wedged
                (`collectSystemFacts` races `getGPUInfo` against a 2 s timeout, and a wedged GPU
                is exactly what gets reported). A primary button that only greys out for that
                long reads as a dead button, and the person watching it is the one already
                having a bad time. */}
            <Btn variant="primary" onClick={save} disabled={saving}>
              {saving ? 'Speichert…' : canSave ? 'Bericht speichern' : 'Weiter'}
            </Btn>
          </>
        ) : (
          <>
            {/* Not „Zurück": the only reason to go back is to say something, and naming it is
                what stops the second save from being a mystery. It writes a second bundle
                unless the text is one already on the desktop. */}
            <Btn onClick={() => setSent(null)}>Text ergänzen</Btn>
            <Btn variant="primary" onClick={finish}>
              Fertig
            </Btn>
          </>
        )
      }
    >
      {sent === null ? (
        <div className="space-y-4">
          <p className="text-sm text-neutral-600">
            {canSave
              ? 'Auftakt legt einen Bericht auf deinen Schreibtisch. Den schickst du uns per E-Mail — wie das geht, steht im nächsten Schritt.'
              : 'Im Browser-Modus legt Auftakt keinen Bericht an — das tut nur die Desktop-App. Die Adresse steht im nächsten Schritt.'}
          </p>

          <div>
            {/* Optional, and it says so where the question is asked rather than in a hint
                somewhere under it: „(optional)" in the label is the difference between a form
                to fill in and a box to use if there is something to say. */}
            <Label>Was ist passiert? (optional)</Label>
            <TextArea
              rows={4}
              maxLength={FEEDBACK_NOTE_MAX}
              className="resize-y"
              placeholder="z. B. „Nach dem Verschieben fehlt eine Aufgabe.“"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <p className="mt-1 text-xs text-neutral-400">
              Kann leer bleiben — der Bericht allein hilft schon weiter.
            </p>
          </div>

          {canSave && (
            <details className="text-xs text-neutral-500">
              <summary className="cursor-pointer select-none font-medium text-neutral-600">
                Was steht im Bericht?
              </summary>
              {/* The same promise the file itself opens with, made before it is written:
                  „technische Angaben" is not something to ask anyone to take on trust in an app
                  holding a festival's contact data. */}
              <p className="mt-2">
                Auftakt-Version, Betriebssystem, Bildschirm, die Protokolle der letzten
                Programmstarts — und was du oben schreibst. Keine privaten oder vertraulichen
                Daten; du kannst die Datei vor dem Anhängen in Ruhe durchlesen.
              </p>
              {diag?.summary && (
                <pre className="mt-2 overflow-x-auto rounded-lg bg-neutral-50 p-3 text-xs text-neutral-600">
                  {diag.summary}
                </pre>
              )}
            </details>
          )}
        </div>
      ) : (
        /* The handover: where the file is, where to send it, and not one thing that happens on
           its own (WP-66). Three lines of it, because the customer is now in their mail
           program and everything said here has to survive the walk over. */
        <div className="space-y-4 text-sm text-neutral-600">
          {sent.attachment ? (
            /* The name on its own line, not inside the sentence: it is what the customer has to
               find among everything else on their desktop, and a file name broken across a line
               wrap in the middle of a paragraph is one they cannot match by eye. */
            <div>
              <p>Der Bericht liegt jetzt auf deinem Schreibtisch:</p>
              <p className="mt-1.5">
                <code className="break-all rounded bg-neutral-100 px-1.5 py-1 font-medium text-neutral-800">
                  {sent.attachment}
                </code>
              </p>
            </div>
          ) : sent.failed ? (
            <p>Der Bericht ließ sich diesmal nicht speichern — schreib uns bitte trotzdem.</p>
          ) : (
            <p>Ohne Desktop-App gibt es keine Berichtsdatei — schreib uns einfach direkt.</p>
          )}

          {/* Focused, so the first Tab and the first Enter land on the first thing to do — the
              WP-42 rule („the dialog's first field"), which this state has to place itself:
              the body changed under a `Modal` that places focus only when it opens. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-neutral-200 px-3 py-2.5">
            <span className="w-8 shrink-0 text-xs font-medium text-neutral-400">An</span>
            <span className="min-w-0 flex-1 break-words text-neutral-800">{FEEDBACK_TO}</span>
            <Btn autoFocus onClick={() => void copyAddress()}>
              {copied ? 'Kopiert ✓' : 'Adresse kopieren'}
            </Btn>
          </div>

          {sent.attachment ? (
            <p className="font-medium text-neutral-800">
              Häng die Datei an eine E-Mail an diese Adresse und schick sie ab. Sie enthält
              keine privaten oder vertraulichen Daten.
            </p>
          ) : (
            <p className="font-medium text-neutral-800">
              Schreib eine E-Mail an diese Adresse — am besten mit einem Satz dazu, was passiert
              ist.
            </p>
          )}

          {/* Last, small, and a link rather than a button: on the machines this feature is for
              there is often no mail client at all, and an offer that opens nothing is worse
              than no offer. For whoever does have one it saves the copying. */}
          <p className="text-xs text-neutral-500">
            Oder einfach <ExternalLink href={feedbackMailto(note, ctx)}>hier klicken</ExternalLink>,
            um einen E-Mail-Entwurf zu öffnen
            {sent.attachment ? ' — die Datei anhängen musst du aber noch selbst.' : '.'}
          </p>
        </div>
      )}
    </Modal>
  );
}
