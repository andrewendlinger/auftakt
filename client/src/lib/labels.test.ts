import { describe, expect, it } from 'vitest';
import { LABEL_DEFAULTS, labelText, resolveLabels } from './labels';

describe('resolveLabels', () => {
  it('renders the shipped default when nothing is stored', () => {
    expect(labelText(resolveLabels([]), 'landing.notizen')).toBe(LABEL_DEFAULTS['landing.notizen']);
  });

  it('prefers an override over the default', () => {
    const m = resolveLabels([{ key: 'landing.dokumente', label: 'Unterlagen' }]);
    expect(labelText(m, 'landing.dokumente')).toBe('Unterlagen');
  });

  // A v1 section label (`dash.*`, `artist.*`, `project.*`) left in a converted season's `labels`
  // setting, or an id written by a newer build: dropped on read, never rendered.
  it('ignores an id this build does not know', () => {
    const m = resolveLabels([
      { key: 'dash.artists', label: 'Musiker' },
      { key: 'artist.kicker', label: 'Act' },
    ]);
    expect(m.size).toBe(0);
  });
});
