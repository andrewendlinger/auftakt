import { describe, expect, it } from 'vitest';
import { TYPE_IN_USE, typeDeleteRefusal } from './typeDelete';

describe('typeDeleteRefusal', () => {
  it('names the Papierkorb when only trashed pages hold the type', () => {
    expect(typeDeleteRefusal(TYPE_IN_USE, 0)).toBe('Seiten dieses Typs liegen noch im Papierkorb');
  });

  it('keeps the server’s sentence when live pages use the type after all', () => {
    expect(typeDeleteRefusal(TYPE_IN_USE, 2)).toBe(TYPE_IN_USE);
  });

  it('keeps any other refusal as the server said it', () => {
    const builtin = 'Eingebaute Seitentypen lassen sich nicht löschen.';
    expect(typeDeleteRefusal(builtin, 0)).toBe(builtin);
  });
});
