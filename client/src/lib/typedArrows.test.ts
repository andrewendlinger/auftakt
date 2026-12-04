import { describe, expect, it } from 'vitest';
import { TYPED_ARROWS, typedArrowAt } from './typedArrows';

describe('typedArrowAt', () => {
  it('turns a typed --> into →', () => {
    expect(typedArrowAt('Probe -->')?.arrow).toBe('→');
  });

  it('turns a typed <-- into ←', () => {
    expect(typedArrowAt('Konzert <--')?.arrow).toBe('←');
  });

  it('says how many characters the arrow replaces', () => {
    expect(typedArrowAt('a-->')?.typed).toBe('-->');
    expect(typedArrowAt('a<--')?.typed).toBe('<--');
  });

  it('only looks at what stands right before the caret', () => {
    expect(typedArrowAt('--> Probe')).toBeNull();
    expect(typedArrowAt('Probe --')).toBeNull();
    expect(typedArrowAt('Probe ->')).toBeNull();
    expect(typedArrowAt('')).toBeNull();
  });

  it('matches nothing once the arrow is in place, so the swap cannot repeat itself', () => {
    for (const { arrow } of TYPED_ARROWS) expect(typedArrowAt(`Probe ${arrow}`)).toBeNull();
  });
});
