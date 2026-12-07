import { useRef, useState } from 'react';
import type { Season, SeasonCreate } from '../api/types';
import { Modal, Label, TextInput, Select, onEnterKey } from './fields';
import { Btn } from './ui';
import { useSeasonTerm } from '../hooks';

/**
 * A new season: a name, and whose setup it starts from — page types, columns and settings
 * (`setup_from`). Picking pages to carry over (`pages_from`) is the „Neue Saison" dialog of the
 * transfer milestone (M4-C); until then a season starts with its root page only.
 */
export function NewSeasonModal({
  seasons,
  onSubmit,
  onClose,
}: {
  seasons: Season[];
  onSubmit: (body: SeasonCreate) => void | Promise<void>;
  onClose: () => void;
}) {
  const term = useSeasonTerm();
  const [label, setLabel] = useState('');
  const [setupFrom, setSetupFrom] = useState('');
  const [busy, setBusy] = useState(false);

  // A ref, not the `busy` state: Enter auto-repeats faster than a re-render, and each repeat
  // would create its own season file (SHL-08).
  const busyRef = useRef(false);

  const submit = async () => {
    if (!label.trim() || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await onSubmit({ label: label.trim(), ...(setupFrom ? { setup_from: Number(setupFrom) } : {}) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`${term.singular} anlegen`}
      onClose={onClose}
      dirty={label !== '' || setupFrom !== ''}
      footer={
        <>
          <Btn onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" onClick={submit} disabled={busy}>
            Anlegen &amp; wechseln
          </Btn>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label>Bezeichnung</Label>
          <TextInput
            autoFocus
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={onEnterKey(() => void submit())}
            placeholder="z. B. Festival 2027"
          />
        </div>
        <div>
          <Label>Einrichtung übernehmen aus</Label>
          <Select value={setupFrom} onChange={(e) => setSetupFrom(e.target.value)}>
            <option value="">— Standard-Einrichtung —</option>
            {seasons.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </Select>
          <p className="mt-1 text-xs text-neutral-500">
            Seitentypen, Spalten und Einstellungen. Seiten selbst werden nicht übernommen.
          </p>
        </div>
      </div>
    </Modal>
  );
}
